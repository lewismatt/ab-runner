/** Running a short helper command for an executor: its exit code and output. */
import { spawn as nodeSpawn } from "node:child_process"
import type { Env } from "../exec"

export type Spawn = typeof nodeSpawn

export async function collect(
  spawn: Spawn,
  command: string,
  args: string[],
  options: { env: Env; input?: string; timeoutMs?: number }
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(command, args, {
    env: options.env as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: options.timeoutMs ?? 10 * 60_000,
    killSignal: "SIGKILL",
  })
  let stdout = ""
  let stderr = ""
  child.stdout?.on("data", (d) => (stdout += String(d)))
  child.stderr?.on("data", (d) => (stderr += String(d).slice(0, 4000)))
  child.stdin?.on("error", () => {})
  child.stdin?.end(options.input ?? "")
  const code = await new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null))
    child.on("close", (c) => resolve(c))
  })
  return { code, stdout, stderr: stderr.trim() }
}

/** The last line of a helper's stderr, for an error message. */
export function lastLine(text: string): string {
  return text.trim().split("\n").at(-1)?.slice(0, 300) ?? ""
}
