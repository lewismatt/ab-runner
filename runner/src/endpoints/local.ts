/**
 * The machine itself as an endpoint (AB-158): the run's worktree on this
 * machine, the CLI in bubblewrap in its own process group (D17, D43). This is
 * how every run worked before endpoints had types.
 */
import { spawn as nodeSpawn } from "node:child_process"
import { mkdirSync } from "node:fs"
import { hasHandoffScripts } from "../prompt"
import type { PreparedWorktree, WorktreePlan } from "../worktree"
import type { Executor, Workspace } from "./executor"

export function localExecutor(deps: {
  prepareWorktree: (plan: WorktreePlan) => Promise<PreparedWorktree | void>
  spawn?: typeof nodeSpawn
}): Executor {
  return {
    type: "local",
    async open({ plan, scratch }): Promise<Workspace> {
      if (scratch) mkdirSync(plan.path, { mode: 0o700 })
      const prepared = scratch ? undefined : await deps.prepareWorktree(plan)
      return {
        type: "local",
        path: plan.path,
        onMachine: true,
        ...(prepared?.localBranch ? { localBranch: prepared.localBranch } : {}),
        bubblewrap: true,
        where: "",
        spawn: (command, args, env) =>
          (deps.spawn ?? nodeSpawn)(command, args, {
            cwd: plan.path,
            env: env as NodeJS.ProcessEnv,
            stdio: ["pipe", "pipe", "pipe"],
            detached: true, // its own process group, so a stop ends everything it started
          }),
        handoffScripts: async () => hasHandoffScripts(plan.path),
        close: async () => ({}),
      }
    },
  }
}
