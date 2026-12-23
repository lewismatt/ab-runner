/**
 * Is the whole machine shutting down or rebooting (AB-78)? Then a SIGTERM
 * stops runs at once instead of draining them: the unit's
 * `TimeoutStopSec=infinity` would otherwise hold the shutdown for as long as
 * the runs take. Asks systemd, which answers `stopping` during a shutdown.
 * No answer within the timeout (or a failed `systemctl`) counts as a shutdown
 * only under systemd (`underSystemd`), so it errs toward stopping at once
 * rather than holding a reboot; elsewhere (a terminal) it means no.
 */
import { execFile, type Exec } from "./exec"

/**
 * How long a runner with a grace deadline reserves after draining stops to
 * terminate running CLIs (killGraceMs is 10s), stop Sandboxes, release claims,
 * upload transcripts and post the closing session reply.
 */
export const SETTLE_GRACE_MS = 45_000

/**
 * How long to wait after SIGTERM before forcing live runs to stop and settle.
 * Never negative: when `graceMs` is shorter than `settleMs`, stop at once.
 */
export function drainDeadlineMs(
  graceMs: number,
  settleMs = SETTLE_GRACE_MS
): number {
  return Math.max(0, graceMs - settleMs)
}

export async function machineShuttingDown(
  exec: Exec = execFile,
  options: { timeoutMs?: number; underSystemd?: boolean } = {}
): Promise<boolean> {
  const {
    timeoutMs = 3000,
    underSystemd = Boolean(process.env.INVOCATION_ID),
  } = options
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs)
  })
  try {
    const answer = await Promise.race([
      exec("systemctl", ["is-system-running"]).catch(() => null),
      timeout,
    ])
    if (!answer?.output.trim()) return underSystemd
    return answer.output.trim() === "stopping"
  } finally {
    clearTimeout(timer)
  }
}
