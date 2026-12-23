/**
 * The runner's local web server (DESIGN §14.7, D42, AB-66): serves live
 * session streams (`GET /runs/:id/events`), saved local logs
 * (`GET /runs/:id/log`), status probes (`GET /health`, `GET /probe`), and
 * direct-open fallback pages (`GET /`, `GET /runs/:id`), and a run's
 * worktree, read-only (`GET /runs/:id/tree`, `/file`, `/diff`, AB-71), and
 * the files it marked as output (`GET /runs/:id/artifacts`, and each file at
 * `/runs/:id/artifacts/<token>/<path>`, AB-72).
 *
 * Bound only to systemd's root-owned `0600` Unix socket, `127.0.0.1`, or a
 * Unix socket of the runner's own that answers only root (ABR-28, read-only),
 * published to the tailnet with `tailscale serve`. Every request must pass
 * `authorizeRequest` (Tailscale proxy check + board origin / CORS rules, D48);
 * replies, Stop and Cancel also need the owner's login (D53). Anything else
 * gets 403. What a run printed goes out masked (AB-139).
 */
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs"
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { RUN_ID } from "@ab-runner/protocol/runs/records"
import {
  endsTurn,
  parseSessionEvent,
  type PartialMessage,
  type SessionEvent,
} from "@ab-runner/protocol/runs/session-events"
import type { RunnerListenTarget } from "../config"
import { maskPartialText, maskValue } from "../mask"
import type { Control } from "../run"
import type { SessionLog } from "../log"
import {
  artifactHeaders,
  checkArtifactToken,
  artifactToken,
  isServableArtifact,
  newArtifactSecret,
  readArtifactBody,
  requestHost,
  scanArtifacts,
} from "./artifacts"
import {
  authorizeRequest,
  authorizeTailnet,
  defaultProxyCheck,
  type ProxyCheck,
} from "./auth"
import {
  changedFile,
  DiffError,
  diffSummary,
  filePatch,
  listDirectory,
  readWorktreeFile,
  readWorktreeRecord,
  resolveInWorktree,
  safeSegments,
  worktreeExists,
} from "./files"
import { renderIndexPage, renderRunPage } from "./pages"
import { listenUnix } from "./unix-peer"

export type RunnerStateSnapshot = {
  slots: number
  free: number
  running: string[]
  waiting: string[]
}

export type RunnerServerOptions = {
  machine: string
  version: string
  logDir: string
  /** Where the runner makes worktrees; a run's recorded worktree must be inside (AB-71). */
  reposDir: string
  boardOrigin: string
  state: () => RunnerStateSnapshot
  /** Never take a reply, Stop or Cancel, whoever sends it (ABR-28). */
  readOnly?: boolean
  controlLogin?: string
  control?: (id: string, input: Control) => boolean
  activeLog: (runId: string) => SessionLog | null
  /** Override for tests; defaults to `defaultProxyCheck` for the listen target. */
  isProxy?: ProxyCheck
  /** Signs artifact capability tokens (AB-72); a fresh one per process by default. */
  artifactSecret?: Buffer
  /** SSE keepalive comment interval while a run is live (default 15 s). */
  keepaliveMs?: number
  log?: (line: string) => void
}

export type RunningWebServer = {
  readonly server: Server
  /** Bound TCP port when listening on `127.0.0.1`, or null on a Unix socket. */
  readonly port: number | null
  close: () => Promise<void>
}

const BASE_SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
}

const HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
  headOnly = false
): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    ...BASE_SECURITY_HEADERS,
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    ...extraHeaders,
  })
  res.end(headOnly ? undefined : payload)
}

function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  extraHeaders: Record<string, string>,
  headOnly: boolean
): void {
  res.writeHead(status, {
    ...BASE_SECURITY_HEADERS,
    "cache-control": "no-store",
    "content-security-policy": HTML_CSP,
    "content-type": "text/html; charset=utf-8",
    "content-length": String(Buffer.byteLength(html)),
    ...extraHeaders,
  })
  res.end(headOnly ? undefined : html)
}

function parseAfterCursor(req: IncomingMessage, url: URL): number {
  const header = req.headers["last-event-id"]
  const raw =
    (typeof header === "string" ? header.trim() : "") ||
    (url.searchParams.get("after")?.trim() ?? "")
  if (!/^\d+$/.test(raw)) return 0
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 0 ? n : 0
}

function listSavedRuns(logDir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(logDir)
  } catch {
    return []
  }
  const entries: { id: string; mtimeMs: number }[] = []
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue
    const id = name.slice(0, -".jsonl".length)
    if (!RUN_ID.test(id)) continue
    try {
      entries.push({ id, mtimeMs: statSync(join(logDir, name)).mtimeMs })
    } catch {
      // disappeared mid-scan
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return entries.map((e) => e.id)
}

/**
 * What the live stream and the log send, masked like files, diffs and
 * transcripts (AB-139): a session's output can hold a secret the agent printed.
 */
function masked(value: unknown): string {
  return JSON.stringify(maskValue(value))
}

function formatSseEvent(event: SessionEvent, seq: number): string {
  return `id: ${seq}\ndata: ${masked(event)}\n\n`
}

/** Reply text under way (AB-94): a named event with no id, so a resume's `Last-Event-ID` skips it. */
function formatSsePartial(partial: PartialMessage): string {
  return `event: partial\ndata: ${masked(partial)}\n\n`
}

function formatSseEnd(runId: string): string {
  return `event: end\ndata: ${JSON.stringify({ run: runId })}\n\n`
}

/** Creates the HTTP server handler without binding yet (useful in tests and `startRunnerServer`). */
export function createRunnerHttpServer(
  options: RunnerServerOptions & { isProxy: ProxyCheck }
): { server: Server; closeStreams: () => void } {
  const keepaliveMs = options.keepaliveMs ?? 15_000
  const artifactSecret = options.artifactSecret ?? newArtifactSecret()
  const activeStreams = new Set<() => void>()

  const resolveLogPath = (runId: string): string | null => {
    if (!RUN_ID.test(runId)) return null
    const candidate = join(options.logDir, `${runId}.jsonl`)
    return existsSync(candidate) ? candidate : null
  }

  /** Answers `/tree`, `/file` and `/diff` for one run's worktree. */
  const serveWorktree = async (
    route: "tree" | "file" | "diff",
    runId: string,
    url: URL,
    send: (status: number, body: unknown) => void
  ): Promise<void> => {
    const record = readWorktreeRecord(options.logDir, runId, options.reposDir)
    if (!record) return send(404, { error: "worktree_not_found", run: runId })
    if (!worktreeExists(record))
      return send(410, { error: "worktree_gone", run: runId })
    const asked = url.searchParams.get("path") ?? ""

    if (route === "diff") {
      try {
        if (!asked)
          return send(200, { run: runId, ...(await diffSummary(record)) })
        if (!safeSegments(asked)) return send(403, { error: "path_refused" })
        const file = await changedFile(record, asked)
        if (!file) return send(404, { error: "not_changed", path: asked })
        return send(200, { run: runId, ...(await filePatch(record, file)) })
      } catch (error) {
        if (error instanceof DiffError)
          return send(error.code === "no_base" ? 409 : 500, {
            error: error.code,
            message: error.message,
          })
        throw error
      }
    }

    const resolved = resolveInWorktree(record.path, asked)
    if (!resolved.ok)
      return resolved.reason === "refused"
        ? send(403, { error: "path_refused" })
        : send(404, { error: "path_not_found", path: asked })

    if (route === "tree") {
      let listing
      try {
        listing = listDirectory(record.path, resolved.abs, resolved.rel)
      } catch {
        return send(400, { error: "not_a_folder", path: resolved.rel })
      }
      return send(200, { run: runId, branch: record.branch, ...listing })
    }
    const file = readWorktreeFile(resolved.abs, resolved.rel)
    if (file === "not-file")
      return send(400, { error: "not_a_file", path: resolved.rel })
    return send(200, { run: runId, ...file })
  }

  /**
   * One artifact file, raw (AB-72). Loaded by `<img>`, frames and a preview's
   * own subresources, which send no board `Origin`: the tailnet gates and the
   * run's capability token stand in for the origin check.
   */
  const serveArtifactFile = (
    req: IncomingMessage,
    res: ServerResponse,
    runId: string,
    token: string,
    rawPath: string
  ): void => {
    const deny = (status: number, error: string) =>
      sendJson(res, status, { error }, {}, req.method === "HEAD")
    const tailnet = authorizeTailnet(req, options.isProxy)
    if (!tailnet.ok) return deny(403, "forbidden")
    if (req.method !== "GET" && req.method !== "HEAD")
      return deny(405, "method_not_allowed")
    if (!checkArtifactToken(artifactSecret, runId, token))
      return deny(404, "artifact_not_found")
    let path: string
    try {
      path = rawPath.split("/").map(decodeURIComponent).join("/")
    } catch {
      return deny(400, "bad_path")
    }
    const record = readWorktreeRecord(options.logDir, runId, options.reposDir)
    if (!record) return deny(404, "worktree_not_found")
    if (!worktreeExists(record)) return deny(410, "worktree_gone")
    const resolved = resolveInWorktree(record.path, path)
    if (!resolved.ok)
      return resolved.reason === "refused"
        ? deny(403, "path_refused")
        : deny(404, "artifact_not_found")
    const { artifacts } = scanArtifacts(record.path)
    if (!isServableArtifact(artifacts, resolved.rel))
      return deny(404, "artifact_not_found")
    const body = readArtifactBody(resolved.abs, resolved.rel)
    if (!body.ok) return deny(body.status, body.error)
    const host = requestHost(
      typeof req.headers.host === "string" ? req.headers.host : undefined
    )
    const headers = artifactHeaders(resolved.rel, options.boardOrigin, host)
    // The board page itself may read a file (CORS) when it sends its origin.
    if (req.headers.origin === options.boardOrigin) {
      headers["access-control-allow-origin"] = options.boardOrigin
      headers.vary = "Origin"
    }
    res.writeHead(200, {
      ...headers,
      "content-length": String(body.body.length),
    })
    res.end(req.method === "HEAD" ? undefined : body.body)
  }

  const server = createServer((req, res) => {
    const artifactFile =
      /^\/runs\/(r_[0-9a-f]{10})\/artifacts\/([^/]+)\/(.+)$/.exec(
        (req.url ?? "").split("?")[0]
      )
    if (artifactFile) {
      try {
        serveArtifactFile(
          req,
          res,
          artifactFile[1],
          artifactFile[2],
          artifactFile[3]
        )
      } catch (error) {
        options.log?.(`artifact for ${artifactFile[1]}: ${String(error)}`)
        if (!res.headersSent) sendJson(res, 500, { error: "artifact_failed" })
        else res.end()
      }
      return
    }
    const auth = authorizeRequest(req, {
      boardOrigin: options.boardOrigin,
      isProxy: options.isProxy,
    })
    if (!auth.ok) {
      sendJson(res, 403, { error: "forbidden", reason: auth.reason })
      return
    }
    if (auth.isPreflight) {
      res.writeHead(204, {
        ...BASE_SECURITY_HEADERS,
        ...auth.headers,
      })
      res.end()
      return
    }

    const method = req.method ?? "GET"
    if (method === "POST" && !options.readOnly) {
      const match = /^\/runs\/(r_[0-9a-f]{10})\/control$/.exec(req.url ?? "")
      if (
        !auth.user ||
        auth.user !== options.controlLogin ||
        req.headers.origin !== options.boardOrigin
      ) {
        sendJson(res, 403, { error: "forbidden" }, auth.headers)
        return
      }
      if (!match) {
        sendJson(res, 404, { error: "not_found" }, auth.headers)
        return
      }
      if (req.headers["content-type"] !== "application/json") {
        sendJson(res, 415, { error: "json_required" }, auth.headers)
        return
      }
      void readControl(req).then((input) => {
        if (!input) {
          sendJson(res, 400, { error: "invalid_control" }, auth.headers)
          return
        }
        const accepted = options.control?.(match[1], input)
        sendJson(
          res,
          accepted ? 202 : 409,
          { accepted: !!accepted },
          auth.headers
        )
      })
      return
    }
    if (method !== "GET" && method !== "HEAD") {
      sendJson(
        res,
        405,
        { error: "method_not_allowed" },
        {
          ...auth.headers,
          allow: options.readOnly
            ? "GET, HEAD, OPTIONS"
            : "GET, HEAD, POST, OPTIONS",
        }
      )
      return
    }
    const headOnly = method === "HEAD"

    let url: URL
    try {
      url = new URL(req.url ?? "/", "http://runner.local")
    } catch {
      sendJson(res, 400, { error: "bad_url" }, auth.headers, headOnly)
      return
    }
    const path = url.pathname

    // 1. JSON health check (`fetch()` probe + status).
    if (path === "/health") {
      const snap = options.state()
      sendJson(
        res,
        200,
        {
          ok: true,
          machine: options.machine,
          runner: options.version,
          user: auth.user,
          ...snap,
        },
        auth.headers,
        headOnly
      )
      return
    }

    // 2. Instant SSE probe (`EventSource` check from the board origin even with 0 runs).
    if (path === "/probe") {
      res.writeHead(200, {
        ...BASE_SECURITY_HEADERS,
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        ...auth.headers,
      })
      if (!headOnly) {
        res.write(
          `id: 1\nevent: probe\ndata: ${JSON.stringify({ ok: true, machine: options.machine, user: auth.user })}\n\nevent: end\ndata: {}\n\n`
        )
      }
      res.end()
      return
    }

    // 3. Direct-open fallback index (`GET /`).
    if (path === "/") {
      const snap = options.state()
      const html = renderIndexPage({
        machine: options.machine,
        version: options.version,
        user: auth.user,
        slots: snap.slots,
        free: snap.free,
        running: snap.running,
        savedRuns: listSavedRuns(options.logDir),
      })
      sendHtml(res, 200, html, auth.headers, headOnly)
      return
    }

    // 4. Run routes: `/runs/:id`, `/runs/:id/events`, `/runs/:id/log`.
    const runMatch =
      /^\/runs\/([^/]+)(?:\/(events|log|tree|file|diff|artifacts))?$/.exec(path)
    if (!runMatch) {
      sendJson(res, 404, { error: "not_found" }, auth.headers, headOnly)
      return
    }

    const [, rawRunId, subroute] = runMatch
    let runId: string
    try {
      runId = decodeURIComponent(rawRunId)
    } catch {
      sendJson(res, 400, { error: "bad_run_id" }, auth.headers, headOnly)
      return
    }
    if (!RUN_ID.test(runId)) {
      sendJson(res, 404, { error: "run_not_found" }, auth.headers, headOnly)
      return
    }

    // 4-artifacts. The files the run marked as output (AB-72).
    if (subroute === "artifacts") {
      const send = (status: number, body: unknown) =>
        sendJson(res, status, body, auth.headers, headOnly)
      try {
        const record = readWorktreeRecord(
          options.logDir,
          runId,
          options.reposDir
        )
        if (!record)
          return send(404, { error: "worktree_not_found", run: runId })
        if (!worktreeExists(record))
          return send(410, { error: "worktree_gone", run: runId })
        const scan = scanArtifacts(record.path)
        return send(200, {
          run: runId,
          base: `/runs/${runId}/artifacts/${artifactToken(artifactSecret, runId)}/`,
          ...scan,
        })
      } catch (error) {
        options.log?.(`artifacts for ${runId}: ${String(error)}`)
        return send(500, { error: "artifacts_failed" })
      }
    }

    // 4-files. The run's worktree, read-only (AB-71).
    if (subroute === "tree" || subroute === "file" || subroute === "diff") {
      const send = (status: number, body: unknown) =>
        sendJson(res, status, body, auth.headers, headOnly)
      void serveWorktree(subroute, runId, url, send).catch((error) => {
        options.log?.(`worktree ${subroute} for ${runId}: ${String(error)}`)
        if (!res.headersSent) send(500, { error: "worktree_failed" })
      })
      return
    }

    const liveLog = options.activeLog(runId)
    const savedPath = liveLog ? liveLog.path : resolveLogPath(runId)
    if (!liveLog && !savedPath) {
      sendJson(
        res,
        404,
        { error: "run_not_found", run: runId },
        auth.headers,
        headOnly
      )
      return
    }

    // 4a. Direct-open fallback live viewer page (`GET /runs/:id`).
    if (!subroute) {
      const html = renderRunPage({
        machine: options.machine,
        runId,
        user: auth.user,
        live: Boolean(liveLog),
      })
      sendHtml(res, 200, html, auth.headers, headOnly)
      return
    }

    // 4b. Saved local log (`GET /runs/:id/log`, NDJSON).
    if (subroute === "log") {
      res.writeHead(200, {
        ...BASE_SECURITY_HEADERS,
        "cache-control": "no-store",
        "content-type": "application/x-ndjson; charset=utf-8",
        ...auth.headers,
      })
      if (headOnly) {
        res.end()
        return
      }
      if (liveLog) {
        for (const event of liveLog.events()) {
          res.write(`${masked(event)}\n`)
        }
        res.end()
        return
      }
      const stream = createReadStream(savedPath!, { encoding: "utf8" })
      const rl = createInterface({ input: stream, crlfDelay: Infinity })
      const abortRead = () => {
        rl.close()
        stream.destroy()
      }
      res.on("close", abortRead)
      rl.on("line", (line) => {
        if (!line) return
        const parsed = parseSessionEvent(line)
        if (parsed && !res.writableEnded) res.write(`${masked(parsed)}\n`)
      })
      rl.on("close", () => {
        if (!res.writableEnded) res.end()
      })
      stream.on("error", () => {
        if (!res.writableEnded) res.end()
      })
      return
    }

    // 4c. Live SSE session stream (`GET /runs/:id/events`).
    const after = parseAfterCursor(req, url)
    res.writeHead(200, {
      ...BASE_SECURITY_HEADERS,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...auth.headers,
    })
    if (headOnly) {
      res.end()
      return
    }

    if (liveLog) {
      let ended = false
      let unsubscribe = () => {}
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write(": keepalive\n\n")
      }, keepaliveMs)
      timer.unref?.()

      const cleanup = () => {
        if (ended) return
        ended = true
        clearInterval(timer)
        unsubscribe()
        activeStreams.delete(forceClose)
      }
      const forceClose = () => {
        cleanup()
        if (!res.writableEnded) res.end()
      }
      activeStreams.add(forceClose)
      res.on("close", cleanup)

      const partialState = new Map<string, { raw: string; sent: string }>()
      const formatBufferedPartial = (
        partial: PartialMessage
      ): string | null => {
        const key = partial.parent ?? ""
        const prev = partialState.get(key) ?? { raw: "", sent: "" }
        const raw =
          partial.replace !== undefined
            ? partial.replace
            : prev.raw + (partial.append ?? "")
        const next = maskPartialText(raw)
        partialState.set(key, { raw, sent: next })
        if (next === prev.sent) return null
        const base = {
          run: partial.run,
          ...(partial.parent ? { parent: partial.parent } : {}),
        }
        if (prev.sent === "" || !next.startsWith(prev.sent)) {
          return formatSsePartial({ ...base, replace: next })
        }
        return formatSsePartial({
          ...base,
          append: next.slice(prev.sent.length),
        })
      }

      unsubscribe = liveLog.follow({
        after,
        onEvent: (event, seq) => {
          if (event.type === "message" && event.role === "assistant") {
            partialState.delete(event.parent ?? "")
          }
          if (endsTurn(event)) {
            partialState.clear()
          }
          if (!res.writableEnded) res.write(formatSseEvent(event, seq))
        },
        onPartial: (partial) => {
          if (res.writableEnded) return
          const frame = formatBufferedPartial(partial)
          if (frame) res.write(frame)
        },
        onClose: () => {
          cleanup()
          if (!res.writableEnded) {
            res.write(formatSseEnd(runId))
            res.end()
          }
        },
      })
      return
    }

    // Finished run on disk: replay valid lines after `after`, emit `end`, close.
    const stream = createReadStream(savedPath!, { encoding: "utf8" })
    const rl = createInterface({ input: stream, crlfDelay: Infinity })
    let seq = 0
    const forceClose = () => {
      rl.close()
      stream.destroy()
      activeStreams.delete(forceClose)
      if (!res.writableEnded) res.end()
    }
    activeStreams.add(forceClose)
    res.on("close", () => {
      activeStreams.delete(forceClose)
      rl.close()
      stream.destroy()
    })
    rl.on("line", (line) => {
      if (!line) return
      const parsed = parseSessionEvent(line)
      if (!parsed) return
      seq += 1
      if (seq > after && !res.writableEnded) {
        res.write(formatSseEvent(parsed, seq))
      }
    })
    rl.on("close", () => {
      activeStreams.delete(forceClose)
      if (!res.writableEnded) {
        res.write(formatSseEnd(runId))
        res.end()
      }
    })
    stream.on("error", () => {
      activeStreams.delete(forceClose)
      if (!res.writableEnded) res.end()
    })
  })

  return {
    server,
    closeStreams: () => {
      for (const close of [...activeStreams]) close()
    },
  }
}

/** Starts the runner web server on the configured systemd socket, loopback port or own socket. */
export async function startRunnerServer(
  target: RunnerListenTarget,
  options: RunnerServerOptions
): Promise<RunningWebServer> {
  const isProxy = options.isProxy ?? defaultProxyCheck(target.kind)
  const { server, closeStreams } = createRunnerHttpServer({
    ...options,
    isProxy,
  })

  if (target.kind === "unix") {
    const listener = await listenUnix(server, target.path)
    return {
      server,
      port: null,
      close: () => {
        closeStreams()
        return listener.close()
      },
    }
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening)
      reject(err)
    }
    const onListening = () => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    if (target.kind === "systemd") {
      server.listen({ fd: target.fd })
    } else {
      server.listen(target.port, target.host)
    }
  })

  const addr = server.address()
  const port = typeof addr === "object" && addr !== null ? addr.port : null

  return {
    server,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        closeStreams()
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

async function readControl(req: IncomingMessage): Promise<Control | null> {
  try {
    let body = ""
    req.setEncoding("utf8")
    for await (const chunk of req) {
      body += chunk
      if (body.length > 65536) return null
    }
    const { action, text } = JSON.parse(body)
    if (action === "stop" || action === "cancel") return { action }
    if (
      action === "reply" &&
      typeof text === "string" &&
      text.trim() &&
      text.length <= 8000
    )
      return { action, text: text.trim() }
  } catch {
    return null
  }
  return null
}
