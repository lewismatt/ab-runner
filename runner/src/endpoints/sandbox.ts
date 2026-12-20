/**
 * A Vercel Sandbox as an endpoint (AB-152): `SandboxHost` makes one Sandbox per
 * run, and this puts it behind the executor interface (AB-158).
 */
import type { ChildProcess } from "node:child_process"
import type { SandboxHost } from "../sandbox/host"
import type { Executor, Workspace } from "./executor"

export function sandboxExecutor(host: Pick<SandboxHost, "open">): Executor {
  return {
    type: "sandbox",
    async open(input): Promise<Workspace> {
      const box = await host.open({
        run: input.run,
        machine: input.machine,
        repo: input.scratch ? null : input.repo,
        branch: input.branch,
        onLimit: input.onLimit,
      })
      return {
        type: "sandbox",
        path: box.workspace,
        onMachine: false,
        bubblewrap: false,
        where: ` in Vercel Sandbox ${box.name}`,
        spawn: (command, args, env, harness) =>
          box.spawn(command, args, env, harness) as unknown as ChildProcess,
        handoffScripts: () => box.handoffScripts(),
        close: async () => ({ sandbox: await box.close() }),
      }
    },
  }
}
