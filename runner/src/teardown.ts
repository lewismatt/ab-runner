/**
 * What a run leaves behind, taken down when it ends (AB-86, DESIGN §14.3 step 7).
 *
 * Every process a run starts carries `AGENT_BOARD_RUN=<run id>` in its
 * environment, which children inherit whatever process group or session they
 * put themselves in: a dev server an agent backgrounds survives the CLI's
 * process group being signalled, but not this. Its scratch goes in its own
 * `TMPDIR` (`<log dir>/tmp/<run id>`), and its Docker resources carry a private ownership label.
 * Teardown signals only processes of this user that name the run, so it never
 * reaches another run's or a person's; the sweep (`sweepLeftovers`) does the
 * same for runs this runner no longer tracks, after a crash.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
} from "node:fs"
import { basename, join, resolve, sep } from "node:path"
import { readLedger } from "./cleanup"
import type { Exec } from "./exec"
import { cleanDocker } from "./docker"
import { removeBrowserDir } from "./browser"

const RUN_ID = /^r_[0-9a-f]{10}$/

/** A process a run started. */
export type RunProcess = { pid: number; run: string; command: string }

export type ProcessTable = {
  /** Every process the runner can see: its pid, environment and executable. */
  list(): { pid: number; environ: string; cmdline: string }[]
  /** `process.kill`: throws when the pid is gone. */
  kill(pid: number, signal: NodeJS.Signals | 0): void
}

/** The real process table, from `/proc` (Linux); empty elsewhere. */
export function procTable(procDir = "/proc"): ProcessTable {
  return {
    list() {
      let names: string[]
      try {
        names = readdirSync(procDir)
      } catch {
        return []
      }
      const out: { pid: number; environ: string; cmdline: string }[] = []
      for (const name of names) {
        if (!/^\d+$/.test(name)) continue
        try {
          // Unreadable for other users' processes: those are never ours.
          const environ = readFileSync(join(procDir, name, "environ"), "latin1")
          const cmdline = readlinkSync(join(procDir, name, "exe"))
          out.push({ pid: Number(name), environ, cmdline })
        } catch {
          // gone, or not ours
        }
      }
      return out
    },
    kill: (pid, signal) => process.kill(pid, signal),
  }
}

/** The processes that name a run in `AGENT_BOARD_RUN`, never the runner itself. */
export function runProcesses(
  table: ProcessTable,
  self: number = process.pid
): RunProcess[] {
  const found: RunProcess[] = []
  for (const { pid, environ, cmdline } of table.list()) {
    if (pid === self || pid === 1) continue
    const run = environ
      .split("\0")
      .find((v) => v.startsWith("AGENT_BOARD_RUN="))
      ?.slice("AGENT_BOARD_RUN=".length)
    if (!run || !RUN_ID.test(run)) continue
    const command = basename(cmdline.split("\0", 1)[0]).replace(
      /[^a-zA-Z0-9._-]/g,
      "_"
    )
    found.push({ pid, run, command })
  }
  return found
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Stops the processes of the runs `which` picks: SIGTERM, then SIGKILL for
 * any still there after `graceMs` (looked up again first, so a pid reused
 * meanwhile is never hit). Answers what it stopped.
 */
export async function stopRunProcesses(
  which: (run: string) => boolean,
  options: { table?: ProcessTable; graceMs?: number; self?: number } = {}
): Promise<RunProcess[]> {
  const table = options.table ?? procTable()
  const graceMs = options.graceMs ?? 5000
  const targets = runProcesses(table, options.self).filter((p) => which(p.run))
  const signal = (pids: RunProcess[], sig: NodeJS.Signals) => {
    for (const p of pids)
      try {
        table.kill(p.pid, sig)
      } catch {
        // already gone
      }
  }
  if (targets.length === 0) return []
  signal(targets, "SIGTERM")
  const remaining = () =>
    runProcesses(table, options.self).filter((p) => which(p.run))
  const seen = new Map(targets.map((p) => [p.pid, p]))
  for (let waited = 0; waited < graceMs && remaining().length; waited += 100)
    await sleep(Math.min(100, graceMs - waited))
  // A supervisor can replace a listener even during escalation.
  for (let attempt = 0; attempt < 10; attempt++) {
    const live = remaining()
    if (!live.length) return [...seen.values()]
    for (const p of live) seen.set(p.pid, p)
    signal(live, "SIGKILL")
    await sleep(100)
  }
  const survivors = remaining()
  if (survivors.length)
    throw new Error(
      `Run processes still alive: ${survivors.map((p) => p.pid).join(", ")}`
    )
  return [...seen.values()]
}

/** The run's own `TMPDIR`. */
export const runTmpDir = (logDir: string, run: string) =>
  join(logDir, "tmp", run)

/** Makes the run's `TMPDIR`, private to the agent user. */
export function makeRunTmp(logDir: string, run: string): string {
  const dir = runTmpDir(logDir, run)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/**
 * Removes the run's `TMPDIR`, and its browser folder (AB-134). Answers whether
 * there was a `TMPDIR`.
 */
export function removeRunTmp(
  logDir: string,
  run: string,
  browserRoot?: string
): boolean {
  if (!RUN_ID.test(run)) return false
  removeBrowserDir(run, browserRoot)
  const dir = runTmpDir(logDir, run)
  if (!existsSync(dir)) return false
  rmSync(dir, { recursive: true, force: true })
  return true
}

const within = (path: string, folders: readonly string[]) =>
  folders.some((f) => {
    const dir = resolve(f)
    const p = resolve(path)
    return p === dir || p.startsWith(dir + sep)
  })

export type TeardownResult = {
  processes: RunProcess[]
  tmp: boolean
  containers: string[]
}

export type Teardown = (run: {
  id: string
  logDir: string
}) => Promise<TeardownResult>

/**
 * Takes down what one run left: its processes, its `TMPDIR`, and, given an
 * `exec` for `docker`, its containers.
 */
export function teardown(
  options: { table?: ProcessTable; exec?: Exec; graceMs?: number } = {}
): Teardown {
  return async ({ id, logDir }) => {
    const processes = await stopRunProcesses((run) => run === id, options)
    const containers = await cleanDocker(runTmpDir(logDir, id), options.exec)
    const tmp = removeRunTmp(logDir, id)
    return { processes, tmp, containers }
  }
}

/** One line for the session reply, or "" when the run left nothing. */
export function teardownWords(result: TeardownResult): string {
  const parts: string[] = []
  const n = result.processes.length
  if (n > 0) {
    const names = [
      ...new Set(
        result.processes.map((p) => p.command.split(" ")[0].split("/").pop())
      ),
    ]
      .slice(0, 3)
      .join(", ")
    parts.push(
      `stopped ${n} process${n === 1 ? "" : "es"} it left running (${names})`
    )
  }
  if (result.containers.length > 0)
    parts.push(`removed ${result.containers.join(", ")}`)
  return parts.length > 0 ? `Cleaned up: ${parts.join("; ")}.` : ""
}

export type LeftoverResult = {
  processes: RunProcess[]
  tmp: string[]
  containers: string[]
  /** Worktrees in the D17 layout the runner didn't make: reported, never touched. */
  untracked?: string[]
  pending?: string[]
}

/** Worktrees under `reposDir` in the D17 layout (`<clone>.wt/<harness>/<branch>`). */
function d17Worktrees(reposDir: string): string[] {
  const found: string[] = []
  const dirs = (p: string) => {
    try {
      return readdirSync(p, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => join(p, d.name))
    } catch {
      return []
    }
  }
  for (const wt of dirs(reposDir).filter((p) => p.endsWith(".wt")))
    for (const harness of dirs(wt)) found.push(...dirs(harness))
  return found
}

/**
 * Reaps what runs this runner no longer tracks left (a crash, a SIGKILL, a
 * runner from before AB-86): processes naming a run whose log is in `logDir`
 * and that isn't live, `TMPDIR`s of runs that aren't live, and their labelled Docker resources. A run of
 * another runner (another log folder) is never touched.
 */
export async function sweepLeftovers(options: {
  logDir: string
  reposDir: string
  liveRuns: () => ReadonlySet<string>
  liveWorktrees: () => readonly string[]
  table?: ProcessTable
  exec?: Exec
  graceMs?: number
}): Promise<LeftoverResult> {
  const { logDir } = options
  const known = (run: string) =>
    existsSync(join(logDir, `${run}.jsonl`)) ||
    existsSync(join(logDir, `${run}.upload.json`)) ||
    existsSync(runTmpDir(logDir, run))
  const processes = await stopRunProcesses(
    (run) => !options.liveRuns().has(run) && known(run),
    options
  )
  const containers: string[] = []
  const tmp: string[] = []
  const pending: string[] = []
  const tmpRoot = join(logDir, "tmp")
  if (existsSync(tmpRoot))
    for (const run of readdirSync(tmpRoot))
      if (RUN_ID.test(run) && !options.liveRuns().has(run)) {
        try {
          containers.push(
            ...(await cleanDocker(runTmpDir(logDir, run), options.exec))
          )
          removeRunTmp(logDir, run)
          tmp.push(run)
        } catch {
          pending.push(run)
        }
      }
  const ledger = readLedger(logDir, options.reposDir).map((e) =>
    resolve(e.path)
  )
  const untracked = d17Worktrees(options.reposDir).filter(
    (p) =>
      !ledger.some((l) => l === p || l.startsWith(p + sep)) &&
      !within(p, options.liveWorktrees())
  )
  return { processes, tmp, containers, untracked, pending }
}
