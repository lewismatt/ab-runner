/**
 * A run's workspace (DESIGN §14.3 step 4, D17): a git worktree at
 * `<clone>.wt/<harness>/<branch>`, from `origin/main`, or from the PR's branch
 * when the task already has `branch=`, with the ports for the task's number.
 * When another worktree of the clone already has the task's branch checked out
 * (another harness implemented it, and AB-81 keeps that worktree until the task
 * is done), the run gets its own local branch `<branch>-<harness>` from the
 * PR's head instead (AB-85), as the handoff commands do; it pushes to
 * `HEAD:<branch>`.
 * Git runs with arguments as an array, never through a shell, and every name
 * that reaches it is checked first: task text is never run as commands (§9.5).
 */
import { existsSync, mkdirSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { execFile, type Exec } from "./exec"
import { pinnedWorktreeEnv, safeGit } from "./git"

/** Dev server and local board ports for a task number (`skills/agent-board/references/worktrees.md`). */
export function portsFor(
  taskNumber: number | null
): { dev: number; board: number } | null {
  if (taskNumber === null) return null
  return { dev: 3100 + taskNumber, board: 4100 + taskNumber }
}

/** `AB-64` → 64. */
export function taskNumber(key: string | null | undefined): number | null {
  const match = /^[A-Z][A-Z0-9]{1,5}-(\d{1,5})$/.exec(key ?? "")
  return match ? Number(match[1]) : null
}

const BRANCH = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/i
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/
const HARNESS = /^[a-z][a-z0-9-]{0,31}$/

export class WorktreeError extends Error {
  override name = "WorktreeError"
}

export type WorktreePlan = {
  repo: string
  clone: string
  path: string
  branch: string
  /** Continue the PR's branch (`origin/<branch>`) rather than start from `origin/main`. */
  fromBranch: boolean
  /** The local branch for when another worktree holds `branch` (AB-85). */
  ownBranch: string
}

/** What `prepareWorktree` checked out: `branch`, or `ownBranch` when another worktree holds it. */
export type PreparedWorktree = { localBranch: string }

export function planWorktree(input: {
  reposDir: string
  repo: string
  harness: string
  branch: string
  fromBranch: boolean
}): WorktreePlan {
  const { reposDir, repo, harness, branch, fromBranch } = input
  if (!REPO.test(repo)) throw new WorktreeError(`Unsafe repo name: ${repo}`)
  if (!HARNESS.test(harness))
    throw new WorktreeError(`Unsafe harness name: ${harness}`)
  if (!BRANCH.test(branch) || branch.includes(".."))
    throw new WorktreeError(`Unsafe branch name: ${branch}`)
  const clone = join(reposDir, basename(repo))
  return {
    repo,
    clone,
    path: join(`${clone}.wt`, harness, branch),
    branch,
    fromBranch,
    ownBranch: `${branch}-${harness}`,
  }
}

/**
 * The `owner/repo` a GitHub remote URL names (https, `git@github.com:` or
 * `ssh://`), lowercased; null for anything else.
 */
export function githubRepoOf(url: string): string | null {
  const match =
    /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(
      url.trim()
    )
  return match ? match[1].toLowerCase() : null
}

/** The branches other worktrees of the clone have checked out (`git worktree list --porcelain`). */
export function checkedOutBranches(porcelain: string): Set<string> {
  const branches = new Set<string>()
  for (const line of porcelain.split("\n")) {
    const match = /^branch refs\/heads\/(.+)$/.exec(line.trim())
    if (match) branches.add(match[1])
  }
  return branches
}

/**
 * Makes the clone if it's missing, fetches, and adds the worktree, or reuses
 * one already there. A clone whose `origin` isn't `plan.repo`, or a path that
 * isn't that clone's worktree on the task's branch (or the run's own branch
 * for it), is refused rather than worked in: two repos can share a folder
 * name (`a/foo`, `b/foo`). Answers the local branch it checked out.
 */
export async function prepareWorktree(
  plan: WorktreePlan,
  exec: Exec = execFile
): Promise<PreparedWorktree> {
  const git = async (args: string[], env?: Record<string, string>) => {
    const { code, output } = await exec(
      "git",
      safeGit(args),
      env ? { env } : undefined
    )
    if (code !== 0)
      throw new WorktreeError(
        `git ${args.join(" ")} exited ${code}: ${output.trim().slice(0, 500)}`
      )
    return output
  }
  if (!existsSync(join(plan.clone, ".git"))) {
    mkdirSync(dirname(plan.clone), { recursive: true })
    await git(["clone", `https://github.com/${plan.repo}.git`, plan.clone])
  }
  const origin = (
    await git(["-C", plan.clone, "remote", "get-url", "origin"])
  ).trim()
  const cloned = githubRepoOf(origin)
  if (cloned !== plan.repo.toLowerCase())
    // Named by repo only: a remote URL can carry a token, and this text reaches the board.
    throw new WorktreeError(
      `The clone at ${plan.clone} is of ${cloned ?? "a remote that isn't a GitHub repo"}, not ${plan.repo}: refusing to work in it.`
    )
  await git(["-C", plan.clone, "fetch", "origin"])

  if (existsSync(plan.path)) {
    // A run on this task before: keep its work, if it's this clone's worktree on this branch.
    // Found in the clone, not by asking git in the worktree, which a run can repoint (AB-139).
    const pinned = pinnedWorktreeEnv(plan.clone, plan.path)
    if (!pinned)
      throw new WorktreeError(
        `${plan.path} isn't a worktree of ${plan.clone}: refusing to work in it.`
      )
    const head = (
      await git(["-C", plan.path, "symbolic-ref", "--short", "HEAD"], pinned)
    ).trim()
    if (head !== plan.branch && head !== plan.ownBranch)
      throw new WorktreeError(
        `${plan.path} is on ${head}, not ${plan.branch}: refusing to work in it.`
      )
    return { localBranch: head }
  }

  mkdirSync(dirname(plan.path), { recursive: true })
  const exists = async (ref: string) =>
    (
      await exec(
        "git",
        safeGit(["-C", plan.clone, "rev-parse", "--verify", "--quiet", ref])
      )
    ).code === 0
  if (await exists(`refs/heads/${plan.branch}`)) {
    const held = checkedOutBranches(
      await git(["-C", plan.clone, "worktree", "list", "--porcelain"])
    )
    if (!held.has(plan.branch)) {
      await git(["-C", plan.clone, "worktree", "add", plan.path, plan.branch])
      return { localBranch: plan.branch }
    }
    // Another worktree holds the branch: this run gets its own (AB-85).
    if (held.has(plan.ownBranch))
      throw new WorktreeError(
        `${plan.ownBranch} is checked out in another worktree: refusing to share it.`
      )
    if (await exists(`refs/heads/${plan.ownBranch}`)) {
      // An earlier run's, whose worktree was removed: its commits stay.
      await git([
        "-C",
        plan.clone,
        "worktree",
        "add",
        plan.path,
        plan.ownBranch,
      ])
    } else {
      // The PR's head when it's pushed; otherwise the branch as the other worktree left it.
      const start = (await exists(`refs/remotes/origin/${plan.branch}`))
        ? `origin/${plan.branch}`
        : plan.branch
      await git([
        "-C",
        plan.clone,
        "worktree",
        "add",
        "-b",
        plan.ownBranch,
        plan.path,
        start,
      ])
    }
    return { localBranch: plan.ownBranch }
  }
  if (plan.fromBranch) {
    await git([
      "-C",
      plan.clone,
      "worktree",
      "add",
      "-b",
      plan.branch,
      plan.path,
      `origin/${plan.branch}`,
    ])
  } else {
    await git([
      "-C",
      plan.clone,
      "worktree",
      "add",
      "-b",
      plan.branch,
      plan.path,
      "origin/main",
    ])
  }
  return { localBranch: plan.branch }
}
