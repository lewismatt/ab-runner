/**
 * A run's artifacts, for the Session tab's Artifacts view (DESIGN §14.10,
 * AB-72): the files the agent marked as output, in `.agent-board/artifacts/`
 * or listed in `.agent-board/artifacts.json`, and those files served raw.
 *
 * The listing (`GET /runs/:id/artifacts`) is read like the Files view, behind
 * the board-origin rules. The files themselves
 * (`GET /runs/:id/artifacts/<token>/<path>`) are loaded by `<img>`, `<iframe>`
 * and a sandboxed HTML preview's own subresources, which send no board
 * `Origin`; so that route takes a capability instead: a token derived from a
 * secret the runner makes at start and the run id, handed out only in the
 * listing. Every path still resolves through `resolveInWorktree`, and only
 * marked files, the artifacts folder, and the folder around a marked HTML
 * file are served. HTML is served with `Content-Security-Policy: sandbox
 * allow-scripts`, so even opened on its own it gets an opaque origin and
 * can't reach the runner's other routes or the board; text is masked like
 * the Files view.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs"
import { join } from "node:path"
import {
  ARTIFACTS_DIR,
  ARTIFACTS_MANIFEST,
  type Artifact,
  artifactContentType,
  artifactKind,
  MAX_ARTIFACTS,
  parseArtifactManifest,
} from "@agent-board/protocol/runs/artifacts"
import { RUN_ID } from "@agent-board/protocol/runs/records"
import { maskText } from "../mask"
import { resolveInWorktree } from "./files"

/** Files larger than this aren't served (a preview, not a download site). */
export const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024
/** Text is masked before it's served; text larger than this isn't served. */
export const MAX_MASKED_BYTES = 5 * 1024 * 1024
const MAX_DEPTH = 6
const MAX_MANIFEST_BYTES = 256 * 1024

/** A secret for this runner process; tokens die with it. */
export const newArtifactSecret = () => randomBytes(32)

/** The capability token for one run's artifact files: 32 hex characters. */
export function artifactToken(secret: Buffer, run: string): string {
  return createHmac("sha256", secret)
    .update(`artifacts:${run}`)
    .digest("hex")
    .slice(0, 32)
}

/** Whether `token` is this run's, in constant time. */
export function checkArtifactToken(
  secret: Buffer,
  run: string,
  token: string
): boolean {
  if (!RUN_ID.test(run) || !/^[0-9a-f]{32}$/.test(token)) return false
  const want = Buffer.from(artifactToken(secret, run))
  const got = Buffer.from(token)
  return want.length === got.length && timingSafeEqual(want, got)
}

export type ArtifactScan = {
  artifacts: Artifact[]
  problems: string[]
  truncated: boolean
}

/** The files in `.agent-board/artifacts/`, recursively, symlinks checked. */
function folderArtifacts(root: string): string[] {
  const top = resolveInWorktree(root, ARTIFACTS_DIR)
  if (!top.ok) return []
  const found: string[] = []
  const walk = (rel: string, abs: string, depth: number) => {
    if (depth > MAX_DEPTH || found.length > MAX_ARTIFACTS) return
    let names: string[]
    try {
      names = readdirSync(abs, { encoding: "utf8" })
    } catch {
      return
    }
    for (const name of names.sort()) {
      if (name.startsWith(".")) continue
      const child = `${rel}/${name}`
      const resolved = resolveInWorktree(root, child)
      if (!resolved.ok) continue
      let stat
      try {
        stat = statSync(resolved.abs)
      } catch {
        continue
      }
      if (stat.isDirectory()) walk(child, resolved.abs, depth + 1)
      else if (stat.isFile()) found.push(child)
    }
  }
  walk(ARTIFACTS_DIR, top.abs, 0)
  return found
}

/**
 * The run's marked files: the artifacts folder's, then the manifest's, newest
 * first. A manifest entry that is missing, a folder, or outside the worktree
 * is skipped with a reason.
 */
export function scanArtifacts(root: string): ArtifactScan {
  const problems: string[] = []
  const byPath = new Map<string, Artifact>()
  const add = (
    path: string,
    title: string | null,
    source: Artifact["source"]
  ): boolean => {
    const resolved = resolveInWorktree(root, path)
    if (!resolved.ok) return false
    let stat
    try {
      stat = statSync(resolved.abs)
    } catch {
      return false
    }
    if (!stat.isFile()) return false
    const existing = byPath.get(path)
    if (existing) {
      if (title) existing.title = title
      return true
    }
    byPath.set(path, {
      path,
      title,
      kind: artifactKind(path),
      size: stat.size,
      modified: Math.round(stat.mtimeMs),
      source,
    })
    return true
  }

  for (const path of folderArtifacts(root)) add(path, null, "folder")

  const manifest = resolveInWorktree(root, ARTIFACTS_MANIFEST)
  if (manifest.ok) {
    let text: string | null = null
    try {
      const stat = statSync(manifest.abs)
      if (!stat.isFile()) problems.push(`${ARTIFACTS_MANIFEST} isn't a file.`)
      else if (stat.size > MAX_MANIFEST_BYTES)
        problems.push(`${ARTIFACTS_MANIFEST} is too large to read.`)
      else text = readFileSync(manifest.abs, "utf8")
    } catch {
      problems.push(`${ARTIFACTS_MANIFEST} couldn't be read.`)
    }
    if (text !== null) {
      const parsed = parseArtifactManifest(text)
      problems.push(...parsed.problems)
      for (const entry of parsed.entries)
        if (!add(entry.path, entry.title, "manifest"))
          problems.push(
            `${entry.path} is listed in ${ARTIFACTS_MANIFEST} but isn't a file in the worktree.`
          )
    }
  } else if (manifest.reason === "refused")
    problems.push(`${ARTIFACTS_MANIFEST} leads outside the worktree.`)

  const artifacts = [...byPath.values()].sort(
    (a, b) => b.modified - a.modified || a.path.localeCompare(b.path)
  )
  return {
    artifacts: artifacts.slice(0, MAX_ARTIFACTS),
    problems,
    truncated: artifacts.length > MAX_ARTIFACTS,
  }
}

/**
 * Whether a file may be served raw: a marked file, anything in the artifacts
 * folder, or anything in (or under) the folder of a marked HTML file, so a
 * preview's own CSS, scripts and images load.
 */
export function isServableArtifact(
  artifacts: readonly Pick<Artifact, "path" | "kind">[],
  path: string
): boolean {
  if (path === ARTIFACTS_DIR || path.startsWith(`${ARTIFACTS_DIR}/`))
    return true
  for (const a of artifacts) {
    if (a.path === path) return true
    if (a.kind !== "html") continue
    const dir = a.path.includes("/")
      ? a.path.slice(0, a.path.lastIndexOf("/"))
      : ""
    if (dir === "" || path.startsWith(`${dir}/`)) return true
  }
  return false
}

const TEXT_TYPE = /^(text\/|application\/json|image\/svg\+xml)/

/**
 * The headers an artifact file is served with. Every file may be framed only
 * by the board (`frame-ancestors`), and may be embedded cross-origin
 * (`Cross-Origin-Resource-Policy: cross-origin`) since the board page shows
 * it. HTML runs sandboxed with no network but its own folder; everything else
 * except PDFs (whose viewer a sandbox blocks) gets a script-less sandbox.
 */
export function artifactHeaders(
  path: string,
  boardOrigin: string,
  runnerHost: string | null
): Record<string, string> {
  const type = artifactContentType(path)
  const self = runnerHost ? `'self' https://${runnerHost}` : "'self'"
  const kind = artifactKind(path)
  const csp =
    kind === "html"
      ? [
          "sandbox allow-scripts",
          "default-src 'none'",
          `script-src ${self} 'unsafe-inline'`,
          `style-src ${self} 'unsafe-inline'`,
          `img-src ${self} data: blob:`,
          `font-src ${self} data:`,
          `media-src ${self} data: blob:`,
          "connect-src 'none'",
          "frame-src 'none'",
          "form-action 'none'",
          "base-uri 'none'",
          `frame-ancestors ${boardOrigin}`,
        ].join("; ")
      : type === "application/pdf"
        ? `frame-ancestors ${boardOrigin}`
        : `sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors ${boardOrigin}`
  return {
    "content-type": type,
    "content-security-policy": csp,
    "cross-origin-resource-policy": "cross-origin",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
  }
}

export type ArtifactBody =
  | { ok: true; body: Buffer; masked: boolean }
  | { ok: false; status: 404 | 413; error: string }

/** A served file's bytes; text types are masked like the Files view. */
export function readArtifactBody(abs: string, path: string): ArtifactBody {
  let stat
  try {
    stat = statSync(abs)
  } catch {
    return { ok: false, status: 404, error: "artifact_not_found" }
  }
  if (!stat.isFile())
    return { ok: false, status: 404, error: "artifact_not_found" }
  const text = TEXT_TYPE.test(artifactContentType(path))
  if (stat.size > (text ? MAX_MASKED_BYTES : MAX_ARTIFACT_BYTES))
    return { ok: false, status: 413, error: "artifact_too_large" }
  const bytes = readFileSync(abs)
  if (!text) return { ok: true, body: bytes, masked: false }
  const raw = bytes.toString("utf8")
  const masked = maskText(raw)
  return { ok: true, body: Buffer.from(masked, "utf8"), masked: masked !== raw }
}

/** The `Host` a request came in on, when it looks like a host name. */
export function requestHost(host: string | undefined): string | null {
  if (!host || !/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host)) return null
  return host.toLowerCase()
}

/**
 * Keeps `.agent-board/` out of commits in every worktree of `clone`, through
 * the clone's own `info/exclude` (shared by its worktrees), so an agent's
 * screenshots never land in a PR by accident.
 */
export function excludeArtifactsFolder(clone: string): void {
  const info = join(clone, ".git", "info")
  const exclude = join(info, "exclude")
  const line = "/.agent-board/"
  const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : ""
  if (current.split("\n").some((l) => l.trim() === line)) return
  mkdirSync(info, { recursive: true })
  appendFileSync(
    exclude,
    `${current && !current.endsWith("\n") ? "\n" : ""}# Agent Board run artifacts (AB-72)\n${line}\n`
  )
}
