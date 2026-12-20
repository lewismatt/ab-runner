/**
 * A run's artifacts (DESIGN §14.10, AB-72): files the agent marks as output
 * (screenshots, HTML previews, reports) that open beside the session.
 *
 * An agent marks a file by putting it in `.agent-board/artifacts/` in its
 * worktree, or by listing it in `.agent-board/artifacts.json`:
 *
 * ```json
 * { "artifacts": [{ "path": "docs/report.md", "title": "Coverage report" }] }
 * ```
 *
 * Shared by the runner (which reads the folder and the manifest) and the app
 * (which shows them). Client-safe: no board, no secrets.
 */

export const ARTIFACTS_DIR = ".agent-board/artifacts"
export const ARTIFACTS_MANIFEST = ".agent-board/artifacts.json"
/** The runner lists at most this many artifacts per run. */
export const MAX_ARTIFACTS = 200
const MAX_TITLE = 120

export type ArtifactKind =
  "image" | "markdown" | "pdf" | "html" | "text" | "other"

const KIND_BY_EXTENSION: Record<string, ArtifactKind> = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  avif: "image",
  svg: "image",
  md: "markdown",
  markdown: "markdown",
  pdf: "pdf",
  html: "html",
  htm: "html",
  txt: "text",
  log: "text",
  json: "text",
  csv: "text",
}

/** What a file is, by its extension. */
export function artifactKind(path: string): ArtifactKind {
  const name = path.split("/").at(-1) ?? ""
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return "other"
  return KIND_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? "other"
}

/** The content type the runner serves an artifact with. */
export function artifactContentType(path: string): string {
  const ext = (path.split(".").at(-1) ?? "").toLowerCase()
  const types: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    svg: "image/svg+xml",
    pdf: "application/pdf",
    html: "text/html; charset=utf-8",
    htm: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    mjs: "text/javascript; charset=utf-8",
    json: "application/json; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    markdown: "text/markdown; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    log: "text/plain; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    woff: "font/woff",
    woff2: "font/woff2",
    ttf: "font/ttf",
    mp4: "video/mp4",
    webm: "video/webm",
  }
  return types[ext] ?? "application/octet-stream"
}

/** One manifest entry, before the runner checks the file is there. */
type ManifestEntry = { path: string; title: string | null }

type ParsedManifest = {
  entries: ManifestEntry[]
  /** Why entries (or the whole file) were skipped, for the viewer to say. */
  problems: string[]
}

/**
 * The worktree-relative form of a manifest path, or null when it is refused:
 * absolute, NUL, backslashes, `..` or `.git` segments, or empty.
 */
export function normalizeArtifactPath(input: unknown): string | null {
  if (typeof input !== "string" || input.length > 4096) return null
  if (input.includes("\0") || input.includes("\\")) return null
  if (input.startsWith("/") || /^[A-Za-z]:/.test(input)) return null
  const segments = input.split("/").filter((s) => s !== "" && s !== ".")
  if (segments.length === 0) return null
  if (segments.some((s) => s === ".." || s.toLowerCase() === ".git"))
    return null
  return segments.join("/")
}

/**
 * Reads `.agent-board/artifacts.json`. It is written by the agent, so nothing
 * in it is trusted: bad entries are skipped with a reason, never thrown.
 * Accepts `{ "artifacts": [...] }` or a bare array; each entry is a path
 * string or `{ "path", "title"? }`.
 */
export function parseArtifactManifest(text: string): ParsedManifest {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return {
      entries: [],
      problems: [`${ARTIFACTS_MANIFEST} isn't valid JSON.`],
    }
  }
  const list = Array.isArray(raw)
    ? raw
    : raw &&
        typeof raw === "object" &&
        Array.isArray((raw as Record<string, unknown>).artifacts)
      ? ((raw as Record<string, unknown>).artifacts as unknown[])
      : null
  if (!list)
    return {
      entries: [],
      problems: [`${ARTIFACTS_MANIFEST} needs an "artifacts" list.`],
    }
  const entries: ManifestEntry[] = []
  const problems: string[] = []
  const seen = new Set<string>()
  list.forEach((item, i) => {
    const obj =
      typeof item === "string"
        ? { path: item }
        : item && typeof item === "object"
          ? (item as Record<string, unknown>)
          : null
    const path = obj ? normalizeArtifactPath(obj.path) : null
    if (!path) {
      problems.push(`Entry ${i + 1} has no usable path inside the worktree.`)
      return
    }
    if (seen.has(path)) return
    seen.add(path)
    const title =
      obj && typeof obj.title === "string" && obj.title.trim()
        ? obj.title.trim().slice(0, MAX_TITLE)
        : null
    entries.push({ path, title })
  })
  return { entries, problems }
}

/** One artifact as the runner lists it. */
export type Artifact = {
  path: string
  title: string | null
  kind: ArtifactKind
  size: number
  /** Last change, ms since the epoch. */
  modified: number
  /** Where it was marked. */
  source: "folder" | "manifest"
}

type ArtifactListing = {
  run: string
  /**
   * The runner path that serves this run's artifact files, ending in `/`:
   * `/runs/<run>/artifacts/<token>/`. A capability: the token is what lets an
   * `<img>` or a sandboxed frame load them without an `Origin` (§14.7).
   */
  base: string
  artifacts: Artifact[]
  problems: string[]
  truncated: boolean
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null

const KINDS = new Set<ArtifactKind>([
  "image",
  "markdown",
  "pdf",
  "html",
  "text",
  "other",
])

/** Shape check for the runner's answer: the browser trusts nothing it reads. */
export const isArtifactListing = (v: unknown): v is ArtifactListing =>
  isObject(v) &&
  typeof v.base === "string" &&
  /^\/runs\/r_[0-9a-f]{10}\/artifacts\/[0-9a-f]{32}\/$/.test(v.base) &&
  Array.isArray(v.problems) &&
  v.problems.every((p) => typeof p === "string") &&
  Array.isArray(v.artifacts) &&
  v.artifacts.every(
    (a) =>
      isObject(a) &&
      typeof a.path === "string" &&
      normalizeArtifactPath(a.path) === a.path &&
      (a.title === null || typeof a.title === "string") &&
      typeof a.kind === "string" &&
      KINDS.has(a.kind as ArtifactKind) &&
      typeof a.size === "number" &&
      typeof a.modified === "number"
  )

/** The runner's artifact routes for a run. */
export function artifactUrls(address: string, run: string) {
  const origin = `https://${address}`
  return {
    list: `${origin}/runs/${encodeURIComponent(run)}/artifacts`,
    /** One file, from the listing's capability `base`. */
    file: (base: string, path: string) =>
      `${origin}${base}${path.split("/").map(encodeURIComponent).join("/")}`,
  }
}

/**
 * The sandbox an HTML preview runs in: its scripts run, but with an opaque
 * origin (no `allow-same-origin`), so it can't read the board's cookies,
 * storage or DOM, or the runner's other routes; no top navigation, popups,
 * forms or downloads. The runner's `Content-Security-Policy: sandbox`
 * header applies the same even if the file is opened on its own.
 */
export const HTML_PREVIEW_SANDBOX = "allow-scripts"

/** The props of the frame an HTML preview is shown in. */
export function htmlPreviewFrameProps(src: string, title: string) {
  return {
    src,
    title,
    sandbox: HTML_PREVIEW_SANDBOX,
    referrerPolicy: "no-referrer" as const,
    allow: "",
    loading: "lazy" as const,
  }
}

/** A display name: the title, or the file name. */
export const artifactName = (a: Pick<Artifact, "path" | "title">) =>
  a.title ?? a.path.split("/").at(-1) ?? a.path

export const ARTIFACT_KIND_WORDS: Record<ArtifactKind, string> = {
  image: "Image",
  markdown: "Markdown",
  pdf: "PDF",
  html: "HTML preview",
  text: "Text",
  other: "File",
}
