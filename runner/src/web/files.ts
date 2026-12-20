/**
 * A run's worktree, read-only, for the Session tab's Files view (DESIGN
 * §14.10, AB-71): a directory listing, one file's text, and the diff against
 * the branch's base (`git merge-base origin/main HEAD`, so a continued PR
 * branch shows everything the PR changes, committed or not).
 *
 * Every path comes from the browser, so it is untrusted: `resolveInWorktree`
 * refuses absolute paths, `..`, `.git` and anything that resolves (through
 * symlinks too) outside the worktree. Git runs with arguments as an array,
 * never a shell (§9.5), with external diff drivers, textconv and fsmonitor
 * off, since the worktree's config is the agent's to write, and without the
 * runner's own `RUNNER_*` environment. Text leaving the machine is masked
 * like transcripts are (`mask.ts`): an agent may have written a key to a file.
 */
import { spawn } from "node:child_process"
import {
  existsSync,
  lstatSync,
  openSync,
  closeSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { RUN_ID } from "@agent-board/protocol/runs/records"
import { NO_SUBMODULES, pinnedWorktreeEnv, SAFE_GIT } from "../git"
import { maskText } from "../mask"

/** Where a run worked, written beside its log when the worktree is ready. */
export type WorktreeRecord = {
  run: string
  path: string
  branch: string
  /** What the diff compares with: the merge base of this ref and HEAD. */
  baseRef: string
  /**
   * The clone the worktree belongs to, worked out from `path` when the record
   * is read (`<repos>/<name>.wt/…` is `<repos>/<name>`'s), never stored.
   */
  clone?: string
}

export const MAX_FILE_BYTES = 512 * 1024
export const MAX_PATCH_BYTES = 1024 * 1024
export const MAX_ENTRIES = 2000
export const MAX_CHANGED_FILES = 1000

export const worktreeRecordPath = (logDir: string, run: string) =>
  join(logDir, `${run}.worktree.json`)

/** Records a run's worktree, so the Files view finds it during the run and after. */
export function writeWorktreeRecord(
  logDir: string,
  record: WorktreeRecord
): void {
  writeFileSync(
    worktreeRecordPath(logDir, record.run),
    `${JSON.stringify(record)}\n`,
    { mode: 0o600 }
  )
}

/**
 * The run's worktree record, or null when there is none, it doesn't parse, or
 * it names a folder outside `reposDir` (the runner only ever makes worktrees
 * there).
 */
export function readWorktreeRecord(
  logDir: string,
  run: string,
  reposDir: string
): WorktreeRecord | null {
  if (!RUN_ID.test(run)) return null
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(worktreeRecordPath(logDir, run), "utf8"))
  } catch {
    return null
  }
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  if (
    r.run !== run ||
    typeof r.path !== "string" ||
    typeof r.branch !== "string" ||
    typeof r.baseRef !== "string" ||
    !isAbsolute(r.path) ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(r.baseRef) ||
    r.baseRef.includes("..")
  )
    return null
  const repos = resolve(reposDir)
  const path = resolve(r.path)
  if (!path.startsWith(repos + sep)) return null
  const top = relative(repos, path).split(sep)[0]
  const clone =
    top.endsWith(".wt") && top.length > 3
      ? join(repos, top.slice(0, -3))
      : undefined
  return { run, path, branch: r.branch, baseRef: r.baseRef, clone }
}

export type Resolved =
  | { ok: true; abs: string; rel: string }
  | { ok: false; reason: "refused" | "missing" }

/**
 * The segments of a browser-supplied path, or null when it is refused:
 * absolute, NUL, backslashes, `..` or `.git` segments. `""` and `"."` are the
 * root (no segments).
 */
export function safeSegments(input: unknown): string[] | null {
  if (typeof input !== "string" || input.length > 4096) return null
  if (input.includes("\0") || input.includes("\\")) return null
  if (input.startsWith("/") || isAbsolute(input)) return null
  const segments = input.split("/").filter((s) => s !== "" && s !== ".")
  if (segments.some((s) => s === ".." || s.toLowerCase() === ".git"))
    return null
  return segments
}

/**
 * Resolves a browser-supplied path inside the worktree `root`. `""` and `"."`
 * are the root itself. Refused: absolute paths, NUL, backslashes, `..` and
 * `.git` segments, and anything whose real path (symlinks followed) leaves
 * the worktree. A path that doesn't exist is `missing`.
 */
export function resolveInWorktree(root: string, input: string): Resolved {
  const segments = safeSegments(input)
  if (!segments) return { ok: false, reason: "refused" }
  const rel = segments.join("/")

  let realRoot: string
  try {
    realRoot = realpathSync(root)
  } catch {
    return { ok: false, reason: "missing" }
  }
  const abs = resolve(realRoot, ...segments)
  if (abs !== realRoot && !abs.startsWith(realRoot + sep))
    return { ok: false, reason: "refused" }
  let real: string
  try {
    real = realpathSync(abs)
  } catch {
    // Missing, or a dangling symlink.
    return { ok: false, reason: "missing" }
  }
  if (real !== realRoot && !real.startsWith(realRoot + sep))
    return { ok: false, reason: "refused" }
  const realRel = relative(realRoot, real).split(sep).join("/")
  if (realRel.split("/").some((s) => s.toLowerCase() === ".git"))
    return { ok: false, reason: "refused" }
  return { ok: true, abs: real, rel }
}

export type TreeEntry = {
  name: string
  /** Path from the worktree root, `/`-separated. */
  path: string
  type: "dir" | "file" | "link"
  size: number | null
}

export type TreeListing = {
  path: string
  entries: TreeEntry[]
  truncated: boolean
}

/**
 * One folder's entries: folders first, then files, by name; `.git` never
 * shows. A symlink shows as what it points at when that is inside the
 * worktree, and as a plain link (which refuses to open) when it leads out.
 */
export function listDirectory(
  root: string,
  abs: string,
  rel: string
): TreeListing {
  const dirents = readdirSync(abs, { withFileTypes: true })
  const entries: TreeEntry[] = []
  for (const d of dirents) {
    if (d.name.toLowerCase() === ".git") continue
    const path = rel ? `${rel}/${d.name}` : d.name
    if (d.isDirectory())
      entries.push({ name: d.name, path, type: "dir", size: null })
    else if (d.isSymbolicLink()) {
      let type: TreeEntry["type"] = "link"
      const target = resolveInWorktree(root, path)
      if (target.ok) {
        try {
          type = statSync(target.abs).isDirectory() ? "dir" : "file"
        } catch {
          // gone mid-scan
        }
      }
      entries.push({ name: d.name, path, type, size: null })
    } else if (d.isFile()) {
      let size: number | null = null
      try {
        size = statSync(join(abs, d.name)).size
      } catch {
        // gone mid-scan
      }
      entries.push({ name: d.name, path, type: "file", size })
    }
  }
  entries.sort((a, b) =>
    a.type === "dir" && b.type !== "dir"
      ? -1
      : b.type === "dir" && a.type !== "dir"
        ? 1
        : a.name.localeCompare(b.name)
  )
  const truncated = entries.length > MAX_ENTRIES
  return { path: rel, entries: entries.slice(0, MAX_ENTRIES), truncated }
}

export type FileView = {
  path: string
  size: number
  binary: boolean
  truncated: boolean
  masked: boolean
  text: string | null
}

/** A file's text, up to `MAX_FILE_BYTES`, masked; binary files come back without text. */
export function readWorktreeFile(
  abs: string,
  rel: string
): FileView | "not-file" {
  const stat = statSync(abs)
  if (!stat.isFile()) return "not-file"
  const want = Math.min(stat.size, MAX_FILE_BYTES)
  const buffer = Buffer.alloc(want)
  const fd = openSync(abs, "r")
  let read = 0
  try {
    while (read < want) {
      const n = readSync(fd, buffer, read, want - read, read)
      if (n === 0) break
      read += n
    }
  } finally {
    closeSync(fd)
  }
  const bytes = buffer.subarray(0, read)
  if (isBinary(bytes))
    return {
      path: rel,
      size: stat.size,
      binary: true,
      truncated: false,
      masked: false,
      text: null,
    }
  const raw = bytes.toString("utf8")
  const text = maskText(raw)
  return {
    path: rel,
    size: stat.size,
    binary: false,
    truncated: stat.size > read,
    masked: text !== raw,
    text,
  }
}

function isBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8000).includes(0)
}

type GitResult = { code: number | null; stdout: Buffer; overflow: boolean }

/** The environment git runs with: the runner's own, less its `RUNNER_*` settings. */
function gitEnv(): NodeJS.ProcessEnv {
  const env = {} as NodeJS.ProcessEnv
  for (const [k, v] of Object.entries(process.env))
    if (!k.startsWith("RUNNER_") && !k.startsWith("GIT_")) env[k] = v
  env.GIT_TERMINAL_PROMPT = "0"
  env.GIT_OPTIONAL_LOCKS = "0"
  env.GIT_CONFIG_NOSYSTEM = "1"
  return env
}

/**
 * Git, read-only, in the worktree `record` names; stdout only, capped at
 * `maxBytes`. Pinned to the clone's own state (AB-139): the worktree's `.git`
 * and its folder's `commondir` are a run's to write, and a repository a run
 * pointed them at could have a filter in its config that runs here, outside
 * the box.
 */
export function git(
  record: WorktreeRecord,
  args: string[],
  maxBytes = MAX_PATCH_BYTES
): Promise<GitResult> {
  const pinned = record.clone
    ? pinnedWorktreeEnv(record.clone, record.path)
    : null
  if (!pinned)
    return Promise.reject(
      new DiffError("git_failed", "The worktree isn't its clone's any more.")
    )
  const cwd = record.path
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      "git",
      [...SAFE_GIT, "-c", "core.quotePath=false", "--no-pager", ...args],
      {
        cwd,
        env: { ...gitEnv(), ...pinned },
        stdio: ["ignore", "pipe", "ignore"],
      }
    )
    const chunks: Buffer[] = []
    let size = 0
    let overflow = false
    child.stdout.on("data", (chunk: Buffer) => {
      if (overflow) return
      if (size + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - size))
        size = maxBytes
        overflow = true
        child.kill()
        return
      }
      chunks.push(chunk)
      size += chunk.length
    })
    child.on("error", reject)
    child.on("close", (code) =>
      resolvePromise({ code, stdout: Buffer.concat(chunks), overflow })
    )
  })
}

const DIFF_FLAGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  NO_SUBMODULES,
  "-M",
]

export type ChangeStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "type-changed"
  | "untracked"

export type ChangedFile = {
  path: string
  /** The old path of a rename or copy. */
  oldPath: string | null
  status: ChangeStatus
  /** Null for binary files. */
  additions: number | null
  deletions: number | null
}

export type DiffSummary = {
  baseRef: string
  /** The merge-base commit the diff compares with. */
  base: string
  head: string
  branch: string
  files: ChangedFile[]
  truncated: boolean
}

export class DiffError extends Error {
  override name = "DiffError"
  constructor(
    readonly code: "no_base" | "git_failed",
    message: string
  ) {
    super(message)
  }
}

const STATUS: Record<string, ChangeStatus> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type-changed",
}

/** The merge base of `baseRef` and HEAD, and HEAD. */
async function baseOf(record: WorktreeRecord) {
  const baseRef = record.baseRef
  const base = await git(record, ["merge-base", baseRef, "HEAD"], 4096)
  if (base.code !== 0)
    throw new DiffError("no_base", `No merge base with ${baseRef}.`)
  const head = await git(record, ["rev-parse", "HEAD"], 4096)
  if (head.code !== 0)
    throw new DiffError("git_failed", "git rev-parse failed.")
  return {
    base: base.stdout.toString("utf8").trim(),
    head: head.stdout.toString("utf8").trim(),
  }
}

/** Splits `git … -z` output. */
const zFields = (out: Buffer) => out.toString("utf8").split("\0")

/**
 * The files changed since the branch's base: tracked changes in the working
 * tree (committed or not) and untracked files git doesn't ignore.
 */
export async function diffSummary(
  record: WorktreeRecord
): Promise<DiffSummary> {
  const root = record.path
  const { base, head } = await baseOf(record)

  const names = await git(record, [
    "diff",
    ...DIFF_FLAGS,
    "--name-status",
    "-z",
    base,
  ])
  const nums = await git(record, [
    "diff",
    ...DIFF_FLAGS,
    "--numstat",
    "-z",
    base,
  ])
  if (names.code !== 0 || nums.code !== 0)
    throw new DiffError("git_failed", "git diff failed.")

  const files: ChangedFile[] = []
  const byPath = new Map<string, ChangedFile>()
  const nameFields = zFields(names.stdout)
  for (let i = 0; i < nameFields.length;) {
    const code = nameFields[i++]
    if (!code) continue
    const letter = code[0]
    const status = STATUS[letter] ?? "modified"
    let oldPath: string | null = null
    let path: string
    if (letter === "R" || letter === "C") {
      oldPath = nameFields[i++] ?? ""
      path = nameFields[i++] ?? ""
    } else path = nameFields[i++] ?? ""
    if (!path) continue
    const file: ChangedFile = {
      path,
      oldPath,
      status,
      additions: null,
      deletions: null,
    }
    files.push(file)
    byPath.set(path, file)
  }
  // numstat -z: "<add>\t<del>\t<path>\0", or "<add>\t<del>\t\0<old>\0<new>\0" for a rename.
  const numFields = zFields(nums.stdout)
  for (let i = 0; i < numFields.length;) {
    const field = numFields[i++]
    if (!field) continue
    const [add, del, rest] = field.split("\t")
    let path = rest
    if (rest === "") {
      i++ // old path
      path = numFields[i++] ?? ""
    }
    const file = byPath.get(path)
    if (!file) continue
    file.additions = add === "-" ? null : Number(add)
    file.deletions = del === "-" ? null : Number(del)
  }

  const others = await git(record, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ])
  if (others.code === 0)
    for (const path of zFields(others.stdout)) {
      if (!path || byPath.has(path)) continue
      const file: ChangedFile = {
        path,
        oldPath: null,
        status: "untracked",
        additions: countLines(join(root, path)),
        deletions: 0,
      }
      files.push(file)
      byPath.set(path, file)
    }

  files.sort((a, b) => a.path.localeCompare(b.path))
  const truncated = files.length > MAX_CHANGED_FILES
  return {
    baseRef: record.baseRef,
    base,
    head,
    branch: record.branch,
    files: files.slice(0, MAX_CHANGED_FILES),
    truncated,
  }
}

function countLines(abs: string): number | null {
  try {
    const stat = lstatSync(abs)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null
    const bytes = readFileSync(abs)
    if (isBinary(bytes)) return null
    if (bytes.length === 0) return 0
    let n = 0
    for (const b of bytes) if (b === 10) n++
    return bytes[bytes.length - 1] === 10 ? n : n + 1
  } catch {
    return null
  }
}

export type FilePatch = {
  path: string
  patch: string
  truncated: boolean
  masked: boolean
}

/**
 * One changed file's patch against the branch's base. `path` must already be
 * checked: it's either in the diff summary or resolved inside the worktree.
 */
export async function filePatch(
  record: WorktreeRecord,
  file: ChangedFile
): Promise<FilePatch> {
  let out: GitResult
  if (file.status === "untracked") {
    // `--no-index` against /dev/null: exit 1 means "differs", which is the point.
    out = await git(record, [
      "diff",
      ...DIFF_FLAGS,
      "--no-index",
      "--",
      "/dev/null",
      file.path,
    ])
    if (out.code !== 0 && out.code !== 1 && !out.overflow)
      throw new DiffError("git_failed", "git diff failed.")
  } else {
    const { base } = await baseOf(record)
    const paths = file.oldPath ? [file.oldPath, file.path] : [file.path]
    out = await git(record, ["diff", ...DIFF_FLAGS, base, "--", ...paths])
    if (out.code !== 0 && !out.overflow)
      throw new DiffError("git_failed", "git diff failed.")
  }
  const raw = out.stdout.toString("utf8")
  const patch = maskText(raw)
  return {
    path: file.path,
    patch,
    truncated: out.overflow,
    masked: patch !== raw,
  }
}

/** A changed file by path, from a fresh summary; null when that path didn't change. */
export async function changedFile(
  record: WorktreeRecord,
  path: string
): Promise<ChangedFile | null> {
  const segments = safeSegments(path)
  if (!segments || segments.length === 0) return null
  const wanted = segments.join("/")
  const { files } = await diffSummary(record)
  return files.find((f) => f.path === wanted) ?? null
}

/** Whether the worktree is still on disk. */
export const worktreeExists = (record: WorktreeRecord) =>
  existsSync(record.path) && statSync(record.path).isDirectory()
