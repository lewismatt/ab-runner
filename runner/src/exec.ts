/** Runs a command with arguments as an array, never through a shell (DESIGN §9.5). */
import { spawn } from "node:child_process"

export type Exec = (
  command: string,
  args: string[],
  options?: { env?: Record<string, string> }
) => Promise<{ code: number | null; output: string }>

/**
 * Runs `command` and collects stdout and stderr together. With `timeoutMs`, a
 * command still going then is killed (SIGTERM, then SIGKILL 5s later) and
 * resolves with `code: null` and a note in its output, so a hung `docker` or
 * `pnpm` can't hold up a run's teardown or the runner (AB-86).
 */
export function execFile(
  command: string,
  args: string[],
  options: {
    timeoutMs?: number
    killGraceMs?: number
    /** Set on top of the runner's own environment. */
    env?: Record<string, string>
  } = {}
): ReturnType<Exec> {
  const killGraceMs = options.killGraceMs ?? 5_000
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
    })
    let output = ""
    let timedOut = false
    let kill: NodeJS.Timeout | undefined
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true
            child.kill("SIGTERM")
            kill = setTimeout(() => child.kill("SIGKILL"), killGraceMs)
            kill.unref()
          }, options.timeoutMs)
    child.stdout.on("data", (d: Buffer) => (output += d.toString()))
    child.stderr.on("data", (d: Buffer) => (output += d.toString()))
    child.on("error", (error) => {
      clearTimeout(timer)
      clearTimeout(kill)
      reject(error)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      clearTimeout(kill)
      if (timedOut)
        output += `\n${command} timed out after ${options.timeoutMs}ms and was killed`
      resolve({ code: timedOut ? null : code, output })
    })
  })
}

/** `execFile` bounded by `timeoutMs`, as an `Exec`. */
export const execWithTimeout =
  (timeoutMs: number): Exec =>
  (command, args) =>
    execFile(command, args, { timeoutMs })

/** An environment: `process.env`, or a plain object in tests. */
export type Env = Record<string, string | undefined>
