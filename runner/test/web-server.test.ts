import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { createServer as createNetServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import {
  parseSessionEvent,
  type SessionEvent,
} from "@agent-board/protocol/runs/session-events"
import { SessionLog } from "../src/log"
import {
  findTcpPeerUid,
  linuxLoopbackPeerUid,
  parseBoardOrigin,
} from "../src/web/auth"
import {
  startRunnerServer,
  type RunnerServerOptions,
  type RunningWebServer,
} from "../src/web/server"

const BOARD_ORIGIN = "https://board.example.com"
const TAILNET_USER = "owner@example.com"
const RUN = "r_0123456789"

type TestHarness = {
  dir: string
  logDir: string
  web: RunningWebServer
  url: string
  activeLogs: Map<string, SessionLog>
}

let current: TestHarness | undefined

afterEach(async () => {
  if (!current) return
  await current.web.close()
  for (const log of current.activeLogs.values()) {
    await log.close().catch(() => {})
  }
  rmSync(current.dir, { recursive: true, force: true })
  current = undefined
})

async function startTestServer(
  overrides: Partial<RunnerServerOptions> = {}
): Promise<TestHarness> {
  const dir = mkdtempSync(join(tmpdir(), "runner-web-"))
  const logDir = join(dir, "runs")
  const activeLogs = new Map<string, SessionLog>()
  const web = await startRunnerServer(
    { kind: "tcp", host: "127.0.0.1", port: 0 },
    {
      machine: "linux1",
      version: "0.1.0",
      logDir,
      reposDir: join(dir, "repos"),
      boardOrigin: BOARD_ORIGIN,
      state: () => ({
        slots: 2,
        free: 2 - activeLogs.size,
        running: [...activeLogs.keys()],
        waiting: [],
      }),
      activeLog: (id) => activeLogs.get(id) ?? null,
      isProxy: () => true,
      keepaliveMs: 60_000,
      ...overrides,
    }
  )
  current = {
    dir,
    logDir,
    web,
    url: `http://127.0.0.1:${web.port}`,
    activeLogs,
  }
  return current
}

/** Raw HTTP request helper so tests can set `Origin`, `Sec-Fetch-*`, and Funnel headers freely. */
function rawGet(
  port: number,
  path: string,
  options: {
    method?: string
    headers?: Record<string, string | string[]>
  } = {}
): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        )
      }
    )
    req.on("error", reject)
    req.end()
  })
}

function parseSseFrames(raw: string): {
  id?: string
  event: string
  data: string
}[] {
  const frames: { id?: string; event: string; data: string }[] = []
  for (const block of raw.split("\n\n")) {
    const lines = block.split("\n").filter((l) => l && !l.startsWith(":"))
    if (lines.length === 0) continue
    let id: string | undefined
    let event = "message"
    const data: string[] = []
    for (const line of lines) {
      if (line.startsWith("id: ")) id = line.slice(4)
      else if (line.startsWith("event: ")) event = line.slice(7)
      else if (line.startsWith("data: ")) data.push(line.slice(6))
    }
    frames.push({ ...(id ? { id } : {}), event, data: data.join("\n") })
  }
  return frames
}

describe("local proxy isolation (§14.7, AC 3)", () => {
  const header =
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode"

  it("trusts /proc/net/tcp only for active full-socket states owned by root (tailscaled)", () => {
    // localPort = 4200 (0x1068), remotePort = 51234 (0xC822)
    const table = (state: string, uid: number) =>
      [
        header,
        `   0: 0100007F:C822 0100007F:1068 ${state} 00000000:00000000 00:00000000 00000000     ${uid}        0 12345 1 0000000000000000 20 0 0 10 0`,
      ].join("\n")

    for (const state of ["01", "04", "05"]) {
      expect(findTcpPeerUid(table(state, 0), 4200, 51234)).toBe(0)
      expect(findTcpPeerUid(table(state, 1001), 4200, 51234)).toBe(1001)
    }
    // TIME_WAIT (06) and NEW_SYN_RECV (0C) kernel mini-sockets print uid 0 in Linux regardless of owner: never trust them.
    for (const miniSocketState of ["06", "0C", "0A", "07"]) {
      expect(findTcpPeerUid(table(miniSocketState, 0), 4200, 51234)).toBeNull()
    }
  })

  it("rejects non-loopback remote addresses before reading /proc/net/tcp", () => {
    let reads = 0
    expect(
      linuxLoopbackPeerUid(
        { remoteAddress: "100.64.0.10", localPort: 4200, remotePort: 50000 },
        () => (reads++, "")
      )
    ).toBeNull()
    expect(reads).toBe(0)
  })

  it("blocks a local non-root process on 127.0.0.1 from posing as tailscaled", async () => {
    if (process.getuid?.() === 0) return
    const h = await startTestServer({ isProxy: undefined })
    const res = await rawGet(h.web.port!, "/health", {
      headers: {
        "tailscale-user-login": TAILNET_USER,
        origin: BOARD_ORIGIN,
      },
    })
    expect(res.status).toBe(403)
    expect(JSON.parse(res.body)).toEqual({
      error: "forbidden",
      reason: "not_tailscale_proxy",
    })
    expect(res.headers["access-control-allow-origin"]).toBeUndefined()
  })

  it("ships a root-owned 0600 systemd socket unit that User=agent processes cannot open", () => {
    const socketUnit = readFileSync(
      fileURLToPath(
        new URL("../systemd/ab-runner.socket", import.meta.url)
      ),
      "utf8"
    )
    expect(socketUnit).toContain(
      "ListenStream=/run/ab-runner/runner.sock"
    )
    expect(socketUnit).toContain("SocketUser=root")
    expect(socketUnit).toContain("SocketGroup=root")
    expect(socketUnit).toContain("SocketMode=0600")

    const serviceUnit = readFileSync(
      fileURLToPath(
        new URL("../systemd/ab-runner.service", import.meta.url)
      ),
      "utf8"
    )
    expect(serviceUnit).toContain("Requires=ab-runner.socket")
    expect(serviceUnit).toContain("User=agent")
  })

  it("serves over a pre-bound Unix domain socket (systemd socket activation)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-sock-"))
    const sockPath = join(dir, "runner.sock")
    const holder = createNetServer()
    await new Promise<void>((resolve) => holder.listen(sockPath, resolve))
    const fd = (holder as unknown as { _handle: { fd: number } })._handle.fd
    expect(fd).toBeGreaterThan(0)
    await new Promise<void>((resolve) => holder.close(() => resolve()))

    const { createRunnerHttpServer } = await import("../src/web/server")
    const { defaultProxyCheck } = await import("../src/web/auth")
    const { server, closeStreams } = createRunnerHttpServer({
      machine: "linux1",
      version: "0.1.0",
      logDir: join(dir, "runs"),
      reposDir: join(dir, "repos"),
      boardOrigin: BOARD_ORIGIN,
      state: () => ({ slots: 2, free: 2, running: [], waiting: [] }),
      activeLog: () => null,
      isProxy: defaultProxyCheck("systemd"),
    })
    await new Promise<void>((resolve) => server.listen(sockPath, resolve))

    try {
      const res = await new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              socketPath: sockPath,
              path: "/health",
              headers: {
                "tailscale-user-login": TAILNET_USER,
                origin: BOARD_ORIGIN,
              },
            },
            (r) => {
              let body = ""
              r.setEncoding("utf8")
              r.on("data", (c) => (body += c))
              r.on("end", () => resolve({ status: r.statusCode ?? 0, body }))
            }
          )
          req.on("error", reject)
          req.end()
        }
      )
      expect(res.status).toBe(200)
      expect(JSON.parse(res.body)).toMatchObject({
        ok: true,
        machine: "linux1",
        user: TAILNET_USER,
      })
    } finally {
      closeStreams()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("Tailscale proxy and tailnet-only auth (D48, AC 2, AC 7)", () => {
  it("accepts any tailnet device via tailscale serve (user-owned or tagged), and rejects non-proxy and Funnel requests with 403", async () => {
    const h = await startTestServer()
    const port = h.web.port!

    // User-owned tailnet node (Tailscale-User-Login present)
    const userNode = await rawGet(port, "/health", {
      headers: {
        "tailscale-user-login": "Owner@Example.com",
        origin: BOARD_ORIGIN,
      },
    })
    expect(userNode.status).toBe(200)
    expect(JSON.parse(userNode.body)).toMatchObject({
      ok: true,
      user: TAILNET_USER,
    })

    // Tagged tailnet node (no Tailscale-User-Login header)
    const taggedNode = await rawGet(port, "/health", {
      headers: { origin: BOARD_ORIGIN },
    })
    expect(taggedNode.status).toBe(200)
    expect(JSON.parse(taggedNode.body)).toMatchObject({
      ok: true,
      user: null,
    })

    // Public Tailscale Funnel request -> 403 with zero CORS headers
    const funnel = await rawGet(port, "/health", {
      headers: {
        "tailscale-funnel-request": "?1",
        origin: BOARD_ORIGIN,
      },
    })
    expect(funnel.status).toBe(403)
    expect(JSON.parse(funnel.body)).toEqual({
      error: "forbidden",
      reason: "funnel_forbidden",
    })
    expect(funnel.headers["access-control-allow-origin"]).toBeUndefined()

    // Non-proxy connection -> 403 with zero CORS headers
    const nonProxy = await startTestServer({ isProxy: () => false })
    const spoofed = await rawGet(nonProxy.web.port!, "/health", {
      headers: {
        "tailscale-user-login": TAILNET_USER,
        origin: BOARD_ORIGIN,
      },
    })
    expect(spoofed.status).toBe(403)
    expect(JSON.parse(spoofed.body).reason).toBe("not_tailscale_proxy")
    expect(spoofed.headers["access-control-allow-origin"]).toBeUndefined()
  })
})

describe("browser origin, CORS, and Private Network Access rules (AC 4, AC 7)", () => {
  it("validates configured board origins strictly", () => {
    expect(parseBoardOrigin("https://board.example.com")).toBe(
      "https://board.example.com"
    )
    expect(parseBoardOrigin("https://board.example.com/")).toBe(
      "https://board.example.com"
    )
    for (const bad of [
      "",
      "*",
      "http://board.example.com",
      "ws://localhost:3166",
      "https://board.example.com/t/AB-66",
      "https://board.example.com?x=1",
      "https://user:pass@board.example.com",
    ]) {
      expect(parseBoardOrigin(bad), bad).toBeNull()
    }
  })

  it.each(["127.0.0.1", "localhost", "[::1]"])(
    "accepts an HTTP board origin on %s",
    (host) => {
      const origin = `http://${host}:3166`
      expect(parseBoardOrigin(origin)).toBe(origin)
    }
  )

  it("lets only the board's production origin read cross-origin, including PNA preflights", async () => {
    const h = await startTestServer()
    const port = h.web.port!

    // Allowed preflight with Private Network Access
    const preflight = await rawGet(port, `/runs/${RUN}/events`, {
      method: "OPTIONS",
      headers: {
        origin: BOARD_ORIGIN,
        "access-control-request-method": "GET",
        "access-control-request-private-network": "true",
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers["access-control-allow-origin"]).toBe(BOARD_ORIGIN)
    expect(preflight.headers["access-control-allow-private-network"]).toBe(
      "true"
    )
    expect(preflight.headers["vary"]).toBe("Origin")

    // Disallowed origins: preview deployment, localhost, another site, sandboxed null origin
    for (const wrongOrigin of [
      "https://agent-board-git-branch-example-team.vercel.app",
      "https://evil.example",
      "http://localhost:3000",
      "null",
    ]) {
      for (const method of ["GET", "OPTIONS"]) {
        const res = await rawGet(port, "/health", {
          method,
          headers: { origin: wrongOrigin },
        })
        expect(res.status, `${method} ${wrongOrigin}`).toBe(403)
        expect(res.headers["access-control-allow-origin"]).toBeUndefined()
        expect(
          res.headers["access-control-allow-private-network"]
        ).toBeUndefined()
      }
    }

    // Cross-site no-cors subresource probe (no Origin header, Sec-Fetch-Site: cross-site, Mode: no-cors)
    const noCorsProbe = await rawGet(port, "/health", {
      headers: {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "no-cors",
      },
    })
    expect(noCorsProbe.status).toBe(403)
    expect(JSON.parse(noCorsProbe.body).reason).toBe("cross_site_subresource")

    // Direct top-level navigation from a link on the board to the fallback page (Mode: navigate) succeeds without CORS headers
    const directNav = await rawGet(port, "/", {
      headers: {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
      },
    })
    expect(directNav.status).toBe(200)
    expect(directNav.headers["access-control-allow-origin"]).toBeUndefined()
    expect(directNav.headers["cross-origin-resource-policy"]).toBe(
      "same-origin"
    )
  })
})

describe("live session SSE stream, saved local log, and fallback pages (AC 1, AC 6)", () => {
  it("streams reply text as it's written without logging it, then the final message (AB-94)", async () => {
    const h = await startTestServer()
    const log = new SessionLog(
      h.logDir,
      RUN,
      () => new Date("2026-12-17T12:00:00.000Z")
    )
    h.activeLogs.set(RUN, log)
    log.write({ type: "status", state: "started" })
    // A word goes out once the next one starts (AB-139), so these end in spaces.
    log.partial({ text: "Hello " })
    log.partial({ text: "Plan ", parent: "toolu_sub" })

    let logClosed = Promise.resolve()
    const body = await new Promise<string>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: h.web.port!,
          path: `/runs/${RUN}/events`,
          headers: { origin: BOARD_ORIGIN },
        },
        (res) => {
          let text = ""
          let triggered = false
          res.setEncoding("utf8")
          res.on("data", (chunk) => {
            text += chunk
            if (!triggered && text.includes("toolu_sub")) {
              triggered = true
              log.partial({ text: "world " })
              log.write({
                type: "message",
                role: "assistant",
                text: "Hello world",
              })
              h.activeLogs.delete(RUN)
              logClosed = log.close()
            }
          })
          res.on("end", () => resolve(text))
        }
      )
      req.on("error", reject)
      req.end()
    })
    await logClosed

    const frames = parseSseFrames(body)
    expect(frames.map((f) => [f.id, f.event])).toEqual([
      ["1", "message"],
      [undefined, "partial"],
      [undefined, "partial"],
      [undefined, "partial"],
      ["2", "message"],
      [undefined, "end"],
    ])
    // What was typed before this browser joined comes whole, then each addition.
    expect(frames.slice(1, 4).map((f) => JSON.parse(f.data))).toEqual([
      { run: RUN, replace: "Hello " },
      { run: RUN, parent: "toolu_sub", replace: "Plan " },
      { run: RUN, append: "world " },
    ])

    // The log, and so the saved transcript, has the final message only.
    const lines = readFileSync(log.path, "utf8").trim().split("\n")
    expect(lines).toHaveLength(2)
    expect(lines.join("\n")).not.toContain('Hello "')
    expect(parseSessionEvent(lines[1])).toMatchObject({
      type: "message",
      text: "Hello world",
    })
    expect(log.events()).toHaveLength(2)
  })

  it("masks what a run printed in the stream and the log, live and saved (AB-139)", async () => {
    const h = await startTestServer()
    const log = new SessionLog(
      h.logDir,
      RUN,
      () => new Date("2026-12-19T18:00:00.000Z")
    )
    h.activeLogs.set(RUN, log)
    const token = `ghp_${"A".repeat(36)}`
    log.write({ type: "status", state: "started" })
    log.write({
      type: "tool_result",
      id: "tc_1",
      ok: true,
      output: `GITHUB_TOKEN=${token}`,
    })
    const get = (path: string) =>
      rawGet(h.web.port!, `/runs/${RUN}/${path}`, {
        headers: { origin: BOARD_ORIGIN },
      })

    const live = await get("log")
    expect(live.body).not.toContain(token)
    expect(live.body).toContain("[masked]")

    h.activeLogs.delete(RUN)
    await log.close()
    // The log on disk keeps what happened; only what is served is masked.
    expect(readFileSync(log.path, "utf8")).toContain(token)
    for (const path of ["log", "events"]) {
      const saved = await get(path)
      expect(saved.status, path).toBe(200)
      expect(saved.body, path).not.toContain(token)
      expect(saved.body, path).toContain("[masked]")
    }
  })

  it("masks split partial tokens, after punctuation too, on live SSE streams and mid-reply reconnects (AB-139)", async () => {
    const h = await startTestServer()
    const log = new SessionLog(
      h.logDir,
      RUN,
      () => new Date("2026-12-19T18:05:00.000Z")
    )
    h.activeLogs.set(RUN, log)
    const tokenHead = "ghp_"
    const tokenMid = "A".repeat(12)
    const tokenTail = "B".repeat(24)
    const fullToken = `${tokenHead}${tokenMid}${tokenTail}`
    const envSecret = "SuperSecretValue123"
    log.write({ type: "status", state: "started" })

    const connect = () =>
      new Promise<{ body: string; wait: Promise<string> }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port: h.web.port!,
              path: `/runs/${RUN}/events`,
              headers: { origin: BOARD_ORIGIN },
            },
            (res) => {
              let text = ""
              let settled = false
              res.setEncoding("utf8")
              const wait = new Promise<string>((done) => {
                res.on("end", () => done(text))
              })
              res.on("data", (chunk) => {
                text += chunk
                if (!settled && text.includes('"started"')) {
                  settled = true
                  resolve({ body: text, wait })
                }
              })
            }
          )
          req.on("error", reject)
          req.end()
        }
      )

    const sub1 = await connect()
    // The token follows a full stop, as in `see.ghp_…`: still held back.
    log.partial({ text: "Using see." })
    log.partial({ text: tokenHead })
    log.partial({ text: tokenMid })

    // A second subscriber reconnects mid-reply while the token is incomplete.
    const sub2 = await connect()

    log.partial({ text: tokenTail })
    log.partial({ text: " and GITHUB_TOKEN=Super" })
    // A URL's password with a token inside it, split across pieces.
    log.partial({ text: "SecretValue123 via https://user:ordinary-" })
    log.partial({ text: `secret-${tokenHead}${tokenMid}` })
    log.partial({ text: `${tokenTail}@example.test done.` })
    log.write({
      type: "message",
      role: "assistant",
      text: `Using see.${fullToken} and GITHUB_TOKEN=${envSecret} via https://user:ordinary-secret-${fullToken}@example.test done.`,
    })
    h.activeLogs.delete(RUN)
    await log.close()

    const [body1, body2] = await Promise.all([sub1.wait, sub2.wait])
    for (const [label, body] of [
      ["live", body1],
      ["reconnect", body2],
    ] as const) {
      expect(body, label).not.toContain(tokenHead)
      expect(body, label).not.toContain(tokenMid)
      expect(body, label).not.toContain(tokenTail)
      expect(body, label).not.toContain(fullToken)
      expect(body, label).not.toContain("Super")
      expect(body, label).not.toContain(envSecret)
      expect(body, label).not.toContain("ordinary")

      const partials = parseSseFrames(body)
        .filter((f) => f.event === "partial")
        .map((f) => JSON.parse(f.data) as { replace?: string; append?: string })
      let reconstructed = ""
      for (const p of partials) {
        reconstructed =
          p.replace !== undefined ? p.replace : reconstructed + (p.append ?? "")
      }
      expect(reconstructed, label).toBe(
        // The last word waits for the final message.
        "Using see.[masked] and GITHUB_TOKEN=[masked] via https://user:[masked]@example.test "
      )
    }
  })

  it("replays buffered events, streams live writes in order, supports Last-Event-ID, and closes on log end", async () => {
    const h = await startTestServer()
    const log = new SessionLog(
      h.logDir,
      RUN,
      () => new Date("2026-12-15T20:00:00.000Z")
    )
    h.activeLogs.set(RUN, log)

    log.write({ type: "status", state: "started", text: "claude on linux1" })
    log.write({ type: "message", role: "assistant", text: "first message" })

    let logClosed = Promise.resolve()
    const liveStreamPromise = new Promise<{
      status: number
      headers: Record<string, string | string[] | undefined>
      body: string
    }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: h.web.port!,
          path: `/runs/${RUN}/events`,
          headers: { origin: BOARD_ORIGIN },
        },
        (res) => {
          let body = ""
          let triggered = false
          res.setEncoding("utf8")
          res.on("data", (chunk) => {
            body += chunk
            if (!triggered && body.includes("first message")) {
              triggered = true
              log.write({
                type: "tool_call",
                id: "tc_1",
                name: "Bash",
                input: { cmd: "pnpm test" },
              })
              log.write({
                type: "message",
                role: "assistant",
                text: "live step",
              })
              h.activeLogs.delete(RUN)
              logClosed = log.close()
            }
          })
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body })
          )
        }
      )
      req.on("error", reject)
      req.end()
    })

    const liveRes = await liveStreamPromise
    await logClosed
    expect(liveRes.status).toBe(200)
    expect(liveRes.headers["access-control-allow-origin"]).toBe(BOARD_ORIGIN)
    expect(liveRes.headers["content-type"]).toContain("text/event-stream")

    const frames = parseSseFrames(liveRes.body)
    expect(frames.map((f) => [f.id, f.event])).toEqual([
      ["1", "message"],
      ["2", "message"],
      ["3", "message"],
      ["4", "message"],
      [undefined, "end"],
    ])
    const events = frames
      .filter((f) => f.event === "message")
      .map((f) => parseSessionEvent(f.data)!)
    expect(events.map((e: SessionEvent) => e.type)).toEqual([
      "status",
      "message",
      "tool_call",
      "message",
    ])

    appendFileSync(log.path, '{"v":1,"torn":')

    const resumed = await rawGet(h.web.port!, `/runs/${RUN}/events`, {
      headers: {
        origin: BOARD_ORIGIN,
        "last-event-id": "2",
      },
    })
    expect(resumed.status).toBe(200)
    const resumedFrames = parseSseFrames(resumed.body)
    expect(resumedFrames.map((f) => [f.id, f.event])).toEqual([
      ["3", "message"],
      ["4", "message"],
      [undefined, "end"],
    ])

    const rawLog = await rawGet(h.web.port!, `/runs/${RUN}/log`, {
      headers: { origin: BOARD_ORIGIN },
    })
    expect(rawLog.status).toBe(200)
    expect(rawLog.headers["content-type"]).toContain("application/x-ndjson")
    const ndjsonLines = rawLog.body.trim().split("\n")
    expect(ndjsonLines).toHaveLength(4)
    expect(ndjsonLines.every((l) => parseSessionEvent(l) !== null)).toBe(true)

    const indexPage = await rawGet(h.web.port!, "/")
    expect(indexPage.status).toBe(200)
    expect(indexPage.headers["content-security-policy"]).toContain(
      "default-src 'none'"
    )
    expect(indexPage.body).toContain(RUN)
    expect(indexPage.body).toContain("tailnet")

    const runPage = await rawGet(h.web.port!, `/runs/${RUN}`)
    expect(runPage.status).toBe(200)
    expect(runPage.body).toContain(
      `/runs/" + encodeURIComponent(runId) + "/events`
    )

    for (const missingPath of [
      "/runs/r_ffffffffff/events",
      "/runs/r_ffffffffff/log",
      "/runs/..%2F..%2Fetc%2Fpasswd/log",
    ]) {
      const notFound = await rawGet(h.web.port!, missingPath, {
        headers: { origin: BOARD_ORIGIN },
      })
      expect(notFound.status, missingPath).toBe(404)
      expect(notFound.headers["access-control-allow-origin"]).toBe(BOARD_ORIGIN)
    }
  })
})

it("requires the configured login and exact board origin for session controls", async () => {
  const received: unknown[] = []
  const { url } = await startTestServer({
    controlLogin: TAILNET_USER,
    control: (id, input) => {
      received.push([id, input])
      return true
    },
  })
  const post = (login: string, origin: string, body = "{}") =>
    fetch(url + "/runs/r_0123456789/control", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "tailscale-user-login": login,
      },
      body,
    }).then((r) => r.status)
  expect(await post("", BOARD_ORIGIN)).toBe(403)
  expect(await post("other@example.com", BOARD_ORIGIN)).toBe(403)
  expect(await post(TAILNET_USER, "https://other.example.com")).toBe(403)
  expect(await post(TAILNET_USER, BOARD_ORIGIN, "bad")).toBe(400)
  expect(
    await post(
      TAILNET_USER,
      BOARD_ORIGIN,
      JSON.stringify({ action: "reply", text: " hi " })
    )
  ).toBe(202)
  expect(received).toEqual([["r_0123456789", { action: "reply", text: "hi" }]])
})
