import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

/**
 * The options every git command the runner itself runs starts with (AB-139).
 * The runner runs git outside any box in clones that boxed runs write to, so
 * no hook or fsmonitor command in them may run: `git worktree add` would
 * otherwise run a `post-checkout` hook a run planted. Inside the box the
 * clone's hooks and config are read-only too (`harness/box.ts`).
 */
export const SAFE_GIT = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
] as const

/** `args` for `git`, after the options that keep a clone's hooks from running. */
export function safeGit(args: readonly string[]): string[] {
  return [...SAFE_GIT, ...args]
}

/**
 * Where git keeps the state of `worktree`, one of `clone`'s linked worktrees:
 * the folder under `<clone>/.git/worktrees` whose `gitdir` names it, or null
 * when none does or its `commondir` points away from the clone (AB-139). Found without asking git, because git would follow
 * the worktree's `.git` file and the folder's `commondir`, and a boxed run can
 * write both: pointed at a repository of its own, a filter or hook in that
 * repository's config would run outside the box when the runner runs git.
 */
export function worktreeGitDir(clone: string, worktree: string): string | null {
  const admins = join(clone, ".git", "worktrees")
  let names: string[]
  try {
    names = readdirSync(admins)
  } catch {
    return null
  }
  // The worktree's folder, not its `.git`: a run may have swapped that for a link.
  const want = real(worktree)
  for (const name of names) {
    const admin = join(admins, name)
    try {
      // A real folder in the clone, not a link a run made to somewhere else.
      if (!lstatSync(admin).isDirectory()) continue
      const gitdir = readFileSync(join(admin, "gitdir"), "utf8").trim()
      if (basename(gitdir) !== ".git" || real(dirname(gitdir)) !== want)
        continue
      // GIT_COMMON_DIR pins the config, but git still takes refs from this
      // file: one pointing anywhere else is a worktree to leave alone.
      const common = readFileSync(join(admin, "commondir"), "utf8").trim()
      if (real(resolve(admin, common)) !== real(join(clone, ".git")))
        return null
      return admin
    } catch {
      continue
    }
  }
  return null
}

/**
 * The environment that pins git to `clone`'s own state for one of its
 * worktrees: its folder under `.git/worktrees`, the clone's `.git` (and so its
 * config, read-only in the box) and the worktree itself. Null when the
 * worktree isn't one of the clone's. Use it for every git command the runner
 * runs in a worktree a run has written to.
 */
export function pinnedWorktreeEnv(
  clone: string,
  worktree: string
): Record<string, string> | null {
  const admin = worktreeGitDir(clone, worktree)
  if (!admin) return null
  return {
    GIT_DIR: admin,
    GIT_COMMON_DIR: join(clone, ".git"),
    GIT_WORK_TREE: worktree,
  }
}

/**
 * For a git command run from the clone that git may carry into a worktree
 * (`git worktree remove` checks the worktree with a `git status` of its own):
 * the clone's own `.git`, so a `commondir` a run rewrote isn't followed.
 */
export const pinnedCloneEnv = (clone: string): Record<string, string> => ({
  GIT_COMMON_DIR: join(clone, ".git"),
})

/** Never into a submodule: git runs a fresh git there, in a repository a run controls. */
export const NO_SUBMODULES = "--ignore-submodules=all"

function real(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}
