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
