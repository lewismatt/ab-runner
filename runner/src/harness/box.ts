import { existsSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import type { RunPaths } from "./types"

/**
 * What a run writes outside its worktree, under the agent user's home:
 * The harness folder (sessions, and its login, which it refreshes), the board
 * CLI's claim store (the agent renews and releases the runner's claim), the
 * Vercel CLI's sign-in, which it refreshes, and pnpm's store, pnpm's own state
 * and the tools' caches. Missing folders are left out. Never the home itself,
 * `.claude`, `.ssh`, the runner's config, the rest of `~/.local/state` (the
 * runner's logs and ledgers, AB-101), or another clone or worktree.
 */
export const SHARED_DIRS = [
  ".config/board",
  ".local/share/com.vercel.cli",
  ".local/share/pnpm",
  ".local/state/pnpm",
  ".cache",
] as const

/** Where each boxed harness keeps its login, which its own CLI may refresh. */
export const LOGIN_DIRS = {
  codex: [".codex"],
  grok: [".grok"],
  antigravity: [".gemini/antigravity-cli", ".gemini/config"],
} as const

/** The folders a run's commands may write: its worktree, the git directory, SHARED_DIRS. */
export function writableDirs(
  harness: keyof typeof LOGIN_DIRS,
  run: RunPaths,
  exists: (path: string) => boolean = existsSync
): string[] {
  return [
    run.worktree,
    run.gitDir,
    ...(run.tmp ? [run.tmp] : []),
    ...[...LOGIN_DIRS[harness], ...SHARED_DIRS].map((p) => join(run.home, p)),
  ].filter((p) => exists(p))
}

/**
 * What a run may not change in the clone's git directory, though the rest of
 * it is writable (AB-139): hooks and config name commands that git runs, and
 * the runner runs git in that clone outside any box (`worktree add`, `fetch`,
 * `worktree remove`). `info` holds `attributes`, which can name a filter.
 */
export const GIT_READ_ONLY = ["hooks", "config", "info"] as const

/** The runner's own configuration, its env file with the Blob token (AB-139). */
export const RUNNER_CONFIG_DIR = ".config/ab-runner"

/** `path` is strictly inside `dir`. */
const inside = (path: string, dir: string) =>
  resolve(path).startsWith(resolve(dir) + sep)

/**
 * The bubblewrap arguments that box one run in (D50); the command follows `--`.
 * The runner's own folder (`run.runner`, its logs and ledgers) is hidden behind
 * an empty, read-only tmpfs (AB-101), wherever it is, even inside a writable
 * folder; only the run's own `TMPDIR` in it is bound back, writable. The
 * clone's hooks, config and info stay read-only, and the runner's own
 * configuration folder is hidden the same way (AB-139).
 * GitHub CLI uses the agent user's existing login through the read-only root.
 */
export function boxArgs(
  run: Pick<RunPaths, "worktree" | "runner"> &
    Partial<Pick<RunPaths, "gitDir" | "home">>,
  writable: string[],
  exists: (path: string) => boolean = existsSync
): string[] {
  const hidden = run.runner
  const within = hidden ? writable.filter((d) => inside(d, hidden)) : []
  const bind = (dirs: string[]) => dirs.flatMap((d) => ["--bind", d, d])
  // Bound back read-only over the writable git directory (AB-139).
  const gitLocked =
    run.gitDir && writable.includes(run.gitDir)
      ? GIT_READ_ONLY.map((p) => join(run.gitDir!, p)).filter((p) => exists(p))
      : []
  const config = run.home ? join(run.home, RUNNER_CONFIG_DIR) : undefined
  return [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--unshare-pid",
    "--unshare-ipc",
    "--die-with-parent",
    ...bind(writable.filter((d) => !within.includes(d))),
    ...gitLocked.flatMap((p) => ["--ro-bind", p, p]),
    ...(config && exists(config)
      ? ["--tmpfs", config, "--remount-ro", config]
      : []),
    ...(hidden
      ? ["--tmpfs", hidden, ...bind(within), "--remount-ro", hidden]
      : []),
    "--chdir",
    run.worktree,
    "--",
  ]
}
