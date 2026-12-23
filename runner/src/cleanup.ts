/**
 * Removes a run's worktree once its task is done (DESIGN §14.3 step 7, AB-81).
 *
 * The runner keeps a small ledger of the worktrees it made for tasks, one JSON
 * file per worktree in `<log dir>/worktrees/`, so it only ever touches its own:
 * worktrees agents make by hand in the same D17 layout are never in it. A
 * sweep removes each one whose task is completed or cancelled, unless a run is
 * live on the task, or the worktree has uncommitted changes (except untracked
 * root findings.md, summary.md and verdict.md, which are discarded) or commits on no
 * `origin` branch; those are kept, with one short reply on the task saying
 * why. The local branch goes too when it is merged into `origin/main` or gone
 * from `origin`. Git runs with arguments as an array, never a shell (§9.5).
 * Removal is forced after keepReason checks for changes and unpushed commits.
 */
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { isAbsolute, join, resolve, sep } from "node:path"
import { parseRunLabel } from "@ab-runner/protocol/runs/records"
import type { RunnerBoard } from "./board"
import { execFile, type Exec } from "./exec"
import {
  NO_SUBMODULES,
  pinnedCloneEnv,
  pinnedWorktreeEnv,
  safeGit,
} from "./git"
import { LIVE_RUN_STATES } from "./stale"
import { readWorktreeRecord } from "./web/files"

/** One worktree the runner made for a task. */
export type LedgerEntry = {
  path: string
  clone: string
  branch: string
  /** The local branch checked out, when it isn't `branch` (AB-85: `<branch>-<harness>`). */
  localBranch?: string
  harness: string
  /** The task the worktree was made for. */
  taskId: string
  /** Why it was last kept, once a reply has said so: a reply is posted once per reason. */
  kept?: KeepReason
}

export type KeepReason = "uncommitted" | "unpushed"

const DONE_STATES = ["completed", "canceled"]

export const ledgerDir = (logDir: string) => join(logDir, "worktrees")

const entryFile = (logDir: string, path: string) =>
  join(
    ledgerDir(logDir),
    `${createHash("sha256").update(resolve(path)).digest("hex").slice(0, 16)}.json`
  )

/** Notes a worktree the runner made (or reused) for a task. */
export function recordWorktree(logDir: string, entry: LedgerEntry): void {
  mkdirSync(ledgerDir(logDir), { recursive: true, mode: 0o700 })
  const file = entryFile(logDir, entry.path)
  // A run on the same task again keeps what an earlier sweep said about it.
  const kept = readEntry(file)?.kept
  writeFileSync(
    file,
    `${JSON.stringify({ ...entry, ...(kept ? { kept } : {}) })}\n`,
    { mode: 0o600 }
  )
}

function readEntry(file: string): LedgerEntry | null {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const strings = ["path", "clone", "branch", "harness", "taskId"] as const
  if (strings.some((k) => typeof r[k] !== "string" || !r[k])) return null
  return {
    path: r.path as string,
    clone: r.clone as string,
    branch: r.branch as string,
    harness: r.harness as string,
    taskId: r.taskId as string,
    ...(typeof r.localBranch === "string" &&
    r.localBranch === `${r.branch as string}-${r.harness as string}`
      ? { localBranch: r.localBranch }
      : {}),
    ...(r.kept === "uncommitted" || r.kept === "unpushed"
      ? { kept: r.kept }
      : {}),
  }
}

/**
 * The ledger's entries that name a worktree in the D17 layout under
 * `reposDir` (`<clone>.wt/<harness>/<branch>`): anything else is skipped,
 * whatever the file says.
 */
export function readLedger(logDir: string, reposDir: string): LedgerEntry[] {
  const dir = ledgerDir(logDir)
  if (!existsSync(dir)) return []
  const entries: LedgerEntry[] = []
  for (const name of readdirSync(dir)) {
    if (!/^[0-9a-f]{16}\.json$/.test(name)) continue
    const entry = readEntry(join(dir, name))
    if (entry && inLayout(entry, reposDir)) entries.push(entry)
  }
  return entries
}

function forget(logDir: string, path: string): void {
  rmSync(entryFile(logDir, path), { force: true })
}

function inLayout(entry: LedgerEntry, reposDir: string): boolean {
  const repos = resolve(reposDir)
  return (
    isAbsolute(entry.path) &&
    isAbsolute(entry.clone) &&
    resolve(entry.clone).startsWith(repos + sep) &&
    resolve(entry.path) ===
      join(`${resolve(entry.clone)}.wt`, entry.harness, entry.branch)
  )
}

/**
 * Adds to the ledger the task worktrees that runs from before AB-81 recorded
 * for the Files view (`<run>.worktree.json`, beside the transcript marker that
 * names the run's thread). Chat worktrees and records that don't fit the D17
 * layout are left alone. Answers how many it added.
 */
export function adoptRunRecords(logDir: string, reposDir: string): number {
  if (!existsSync(logDir)) return 0
  const known = new Set(readLedger(logDir, reposDir).map((e) => e.path))
  let added = 0
  for (const name of readdirSync(logDir)) {
    const run = /^(r_[0-9a-f]{10})\.worktree\.json$/.exec(name)?.[1]
    if (!run) continue
    const record = readWorktreeRecord(logDir, run, reposDir)
    if (!record || record.branch.startsWith("chat-")) continue
    if (known.has(resolve(record.path))) continue
    const match = /^(.+)\.wt\/([a-z][a-z0-9-]{0,31})\/(.+)$/.exec(
      resolve(record.path)
    )
    if (!match || match[3] !== record.branch) continue
    let taskId: unknown
    try {
      taskId = JSON.parse(
        readFileSync(join(logDir, `${run}.upload.json`), "utf8")
      )?.thread
    } catch {
      continue
    }
    if (typeof taskId !== "string" || !taskId) continue
    const entry = {
      path: resolve(record.path),
      clone: match[1],
      harness: match[2],
      branch: record.branch,
      taskId,
    }
    if (!inLayout(entry, reposDir)) continue
    recordWorktree(logDir, entry)
    known.add(entry.path)
    added++
  }
  return added
}

export type SweepOptions = {
  board: RunnerBoard
  machine: string
  logDir: string
  reposDir: string
  /** Tasks a run in this process is live on: their worktrees are never touched. */
  liveTasks: () => ReadonlySet<string>
  /** When given, check only ledger entries for these tasks (ABR-16). */
  taskIds?: ReadonlySet<string>
  exec?: Exec
  signal?: AbortSignal
  log?: (line: string) => void
}

export type SweepResult = {
  removed: string[]
  kept: { path: string; reason: KeepReason }[]
}

/**
 * One pass over the ledger: removes the worktree of every completed or
 * cancelled task that is safe to remove, and keeps (and says why, once) the
 * rest. Never throws for one worktree: a failure is logged and the worktree
 * is tried again next sweep.
 */
export async function sweepWorktrees(
  options: SweepOptions
): Promise<SweepResult> {
  const exec = options.exec ?? execFile
  const log = options.log ?? (() => {})
  const result: SweepResult = { removed: [], kept: [] }
  const git = (args: string[], env?: Record<string, string>) =>
    exec("git", safeGit(args), env ? { env } : undefined)
  const fetched = new Map<string, boolean>()

  for (const entry of readLedger(options.logDir, options.reposDir)) {
    if (options.signal?.aborted) break
    if (options.taskIds && !options.taskIds.has(entry.taskId)) continue
    if (options.liveTasks().has(entry.taskId)) continue
    try {
      const message = await options.board.threadRoot(entry.taskId)
      if (!DONE_STATES.includes(message.task?.state ?? "")) continue
      const label = parseRunLabel(message.labels?.run)
      if (
        label?.machine === options.machine &&
        LIVE_RUN_STATES.includes(label.state)
      )
        continue // the board says a run is live here; the startup scan settles stale ones

      if (!existsSync(entry.path)) {
        // Removed by hand: forget it, and tidy what git still remembers.
        if (existsSync(join(entry.clone, ".git"))) {
          await git(["-C", entry.clone, "worktree", "prune"])
          await removeBranch(entry, git, fetched, log)
        }
        forget(options.logDir, entry.path)
        continue
      }
      // Found in the clone, not by asking git in the worktree, which a run can repoint (AB-139).
      const pinned = pinnedWorktreeEnv(entry.clone, entry.path)
      if (!pinned) {
        log(
          `worktree ${entry.path} isn't a worktree of ${entry.clone} any more: leaving it`
        )
        forget(options.logDir, entry.path)
        continue
      }

      const reason = await keepReason(entry.path, (args) => git(args, pinned))
      if (reason) {
        result.kept.push({ path: entry.path, reason: reason.kind })
        if (entry.kept !== reason.kind) {
          const { replies } = await options.board.thread(entry.taskId)
          const already = replies.some(
            (r) =>
              !r.deleted &&
              r.labels?.kind === "worktree" &&
              r.labels.machine === options.machine &&
              r.labels.status === "kept" &&
              r.labels.reason === reason.kind
          )
          if (!already)
            await options.board.reply(
              entry.taskId,
              `Kept the worktree \`${entry.harness}/${entry.branch}\` on ${options.machine}: ${reason.words}. Remove it by hand once that's dealt with.`,
              {
                kind: "worktree",
                machine: options.machine,
                status: "kept",
                reason: reason.kind,
              }
            )
          recordWorktree(options.logDir, { ...entry, kept: reason.kind })
        }
        continue
      }

      // A run may have started on the task while we looked.
      if (options.liveTasks().has(entry.taskId)) continue
      // Forced: keepReason found no changes to keep or unpushed commits. Unforced, git
      // checks it again with a `git status` that goes into submodules, where it
      // runs a fresh git in a repository a run controls (AB-139).
      const removed = await git(
        ["-C", entry.clone, "worktree", "remove", "--force", entry.path],
        pinnedCloneEnv(entry.clone)
      )
      if (removed.code !== 0) {
        log(
          `removing worktree ${entry.path} failed: ${removed.output.trim().slice(0, 300)}`
        )
        continue
      }
      result.removed.push(entry.path)
      log(`removed worktree ${entry.path} (task ${entry.taskId} is done)`)
      await removeBranch(entry, git, fetched, log)
      forget(options.logDir, entry.path)
    } catch (error) {
      log(`tidying worktree ${entry.path} failed: ${String(error)}`)
    }
  }
  return result
}

/** Untracked root files a review run writes as scratch (ABR-19): never kept. */
const SCRATCH = new Set(["findings.md", "summary.md", "verdict.md"])

/** Why a worktree must stay: changes not committed, or commits on no `origin` branch. */
async function keepReason(
  path: string,
  git: (args: string[]) => ReturnType<Exec>
): Promise<{ kind: KeepReason; words: string } | null> {
  const status = await git(["-C", path, "status", "--porcelain", NO_SUBMODULES])
  if (status.code !== 0) throw new Error(`git status failed in ${path}`)
  // Review scratch is not work worth keeping a worktree for (ABR-19).
  const dirty = status.output
    .split("\n")
    .filter(
      (line) =>
        line.trim() &&
        !(line.startsWith("?? ") && SCRATCH.has(line.slice(3).trim()))
    )
  if (dirty.length)
    return { kind: "uncommitted", words: "it has uncommitted changes" }
  const ahead = await git([
    "-C",
    path,
    "rev-list",
    "--count",
    "HEAD",
    "--not",
    "--remotes=origin",
  ])
  const count = Number(ahead.output.trim())
  if (ahead.code !== 0 || !Number.isInteger(count))
    throw new Error(`git rev-list failed in ${path}`)
  if (count > 0)
    return {
      kind: "unpushed",
      words: `it has ${count} commit${count === 1 ? "" : "s"} not pushed to origin`,
    }
  return null
}

/**
 * Deletes the worktree's local branch when it is merged into `origin/main` or
 * the task's branch is gone from `origin`, and every commit on it is on an
 * `origin` branch. A branch another worktree has checked out stays (git
 * refuses to delete it). A run's own `<branch>-<harness>` (AB-85) is never on
 * `origin` itself: the task's branch decides.
 */
async function removeBranch(
  entry: LedgerEntry,
  git: (args: string[]) => ReturnType<Exec>,
  fetched: Map<string, boolean>,
  log: (line: string) => void
): Promise<void> {
  const local = entry.localBranch ?? entry.branch
  const ref = `refs/heads/${local}`
  const exists = await git([
    "-C",
    entry.clone,
    "rev-parse",
    "--verify",
    "--quiet",
    ref,
  ])
  if (exists.code !== 0) return
  const unpushed = await git([
    "-C",
    entry.clone,
    "rev-list",
    "--count",
    ref,
    "--not",
    "--remotes=origin",
  ])
  if (unpushed.code !== 0 || unpushed.output.trim() !== "0") return

  if (!fetched.has(entry.clone)) {
    // --no-prune: a branch's old tracking ref is how its pushed commits are known.
    const fetch = await git([
      "-C",
      entry.clone,
      "fetch",
      "--no-prune",
      "origin",
    ])
    fetched.set(entry.clone, fetch.code === 0)
  }
  if (!fetched.get(entry.clone)) return
  const merged = await git([
    "-C",
    entry.clone,
    "merge-base",
    "--is-ancestor",
    ref,
    "refs/remotes/origin/main",
  ])
  let done = merged.code === 0
  if (!done) {
    const remote = await git([
      "-C",
      entry.clone,
      "ls-remote",
      "--exit-code",
      "--heads",
      "origin",
      `refs/heads/${entry.branch}`,
    ])
    done = remote.code === 2 // no such branch on origin
  }
  if (!done) return
  const deleted = await git(["-C", entry.clone, "branch", "-D", local])
  if (deleted.code === 0) log(`deleted branch ${local}`)
  else
    log(
      `deleting branch ${local} failed: ${deleted.output.trim().slice(0, 300)}`
    )
}
