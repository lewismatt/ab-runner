/**
 * The board tools checkout: a detached worktree of the board app's repository
 * at `origin/main`, refreshed before each run, that a run's agent uses to file
 * follow-up tasks (`pnpm task`) and log nits (`pnpm nit`) whatever repository
 * it works in. An old clone writes the board by old rules: agents once picked
 * task keys by hand and reused ones a Backlog item held, and a reviewer's
 * stale checkout failed to log a nit. The runner keeps this copy current so
 * the brief can name it.
 *
 * It lives next to the clone (`<clone>.tools`), apart from people's clones and
 * run worktrees. Dependencies are installed with `--ignore-scripts`, outside
 * any box, only when the lockfile changes: no code from the repository runs
 * here. Git runs with arguments as an array, never through a shell.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { execFile, type Exec } from "./exec"
import { pinnedWorktreeEnv, safeGit } from "./git"
import { githubRepoOf } from "./worktree"

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/

/** Where the installed lockfile's hash is kept, inside the checkout's ignored `node_modules`. */
const STAMP = join("node_modules", ".ab-runner-tools-lock")

export class ToolsError extends Error {
  override name = "ToolsError"
}

/** The clone and the tools checkout for the board app's `owner/repo`. */
export function toolsPaths(reposDir: string, repo: string) {
  if (!REPO.test(repo)) throw new ToolsError(`Unsafe repo name: ${repo}`)
  const clone = join(reposDir, basename(repo))
  return { clone, path: `${clone}.tools` }
}

let pending: Promise<unknown> = Promise.resolve()

/**
 * Brings the tools checkout to `origin/main` and installs its dependencies
 * when the lockfile changed; answers its path. Calls are serialized, so two
 * runs starting together refresh it once after the other.
 */
export function prepareTools(
  input: { reposDir: string; repo: string },
  exec: Exec = execFile
): Promise<string> {
  const next = pending.then(
    () => refresh(input, exec),
    () => refresh(input, exec)
  )
  pending = next.catch(() => {})
  return next
}

async function refresh(
  { reposDir, repo }: { reposDir: string; repo: string },
  exec: Exec
): Promise<string> {
  const { clone, path } = toolsPaths(reposDir, repo)
  const run = async (
    command: string,
    args: string[],
    env?: Record<string, string>
  ) => {
    const { code, output } = await exec(command, args, env ? { env } : {})
    if (code !== 0)
      throw new ToolsError(
        `${command} ${args.slice(-6).join(" ")} exited ${code}: ${output.trim().slice(0, 300)}`
      )
    return output
  }
  const git = (args: string[], env?: Record<string, string>) =>
    run("git", safeGit(args), env)

  if (!existsSync(join(clone, ".git"))) {
    mkdirSync(dirname(clone), { recursive: true })
    await git(["clone", `https://github.com/${repo}.git`, clone])
  }
  const origin = githubRepoOf(
    (await git(["-C", clone, "remote", "get-url", "origin"])).trim()
  )
  if (origin !== repo.toLowerCase())
    // Named by repo only: a remote URL can carry a token.
    throw new ToolsError(
      `The clone at ${clone} is of ${origin ?? "a remote that isn't a GitHub repo"}, not ${repo}.`
    )
  // An explicit refspec: a clone's own (say, one branch only) may not update origin/main.
  await git([
    "-C",
    clone,
    "fetch",
    "origin",
    "+refs/heads/main:refs/remotes/origin/main",
  ])

  if (!existsSync(path)) {
    await git(["-C", clone, "worktree", "add", "--detach", path, "origin/main"])
  } else {
    // Found in the clone, not by asking git in the folder, which a run could repoint.
    const pinned = pinnedWorktreeEnv(clone, path)
    if (!pinned) throw new ToolsError(`${path} isn't a worktree of ${clone}.`)
    // `-C` too, so the checkout can only ever act on this folder.
    await git(
      ["-C", path, "checkout", "--detach", "--force", "origin/main"],
      pinned
    )
  }

  const lock = join(path, "pnpm-lock.yaml")
  if (existsSync(lock)) {
    const hash = createHash("sha256").update(readFileSync(lock)).digest("hex")
    const stamp = join(path, STAMP)
    const installed = existsSync(stamp)
      ? readFileSync(stamp, "utf8").trim()
      : ""
    if (installed !== hash) {
      await run("pnpm", [
        "--dir",
        path,
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
      ])
      mkdirSync(dirname(stamp), { recursive: true })
      writeFileSync(stamp, `${hash}\n`)
    }
  }
  return path
}
