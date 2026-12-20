import {
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

/**
 * Browser state for one run (AB-134), so `agent-browser` works in a run and
 * two runs never share a daemon or a session.
 *
 * Everything the browser writes goes under `/tmp/agent-board-<run>`, not the
 * run's `TMPDIR`: Chrome makes its singleton socket in a new folder under
 * `TMPDIR`, and a socket path can't pass 107 bytes, which the run's `TMPDIR`
 * (inside the runner's log folder) already nearly reaches. In a box (D50)
 * `/tmp` is the box's own tmpfs and goes with it; outside one, teardown
 * removes the folder with the run's `TMPDIR`.
 *
 * - `AGENT_BROWSER_SOCKET_DIR`: the daemon's socket and lock, not the shared
 *   (and, in a box, read-only) `~/.agent-browser`.
 * - `CHROME_CONFIG_HOME`: Chrome's config and crash reports, not the read-only
 *   `~/.config/google-chrome-for-testing`. Chrome's own variable, so the board,
 *   GitHub and Vercel CLIs keep their `XDG_CONFIG_HOME` logins.
 * - `AGENT_BROWSER_ARGS=--no-sandbox`: Chrome's sandbox can't nest in
 *   bubblewrap, and AppArmor blocks it outside one; the box is the boundary.
 * - An `agent-browser` in the run's `bin` (first on `PATH`) points `TMPDIR`
 *   at the folder, so the daemon and Chrome inherit it, then runs the real one.
 */
const RUN_ID = /^r_[0-9a-f]{10}$/

export const browserDir = (run: string, root = "/tmp") =>
  join(root, `agent-board-${run}`)

/** The run's browser variables, after writing its `agent-browser`; none for an id that isn't a run's. */
export function browserEnvironment(
  tmp: string,
  run: string,
  root = "/tmp"
): Record<string, string> {
  // The id goes into a shell script.
  if (!RUN_ID.test(run)) return {}
  const dir = browserDir(run, root)
  const bin = join(tmp, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "agent-browser"),
    `#!/bin/sh
set -eu
export PATH="$AGENT_BOARD_HOST_PATH"
dir='${dir}'
mkdir -m 700 "$dir" 2>/dev/null || true
if [ -L "$dir" ] || [ ! -d "$dir" ] || [ ! -O "$dir" ]; then
  echo "agent-browser: $dir is not this run's own folder" >&2
  exit 2
fi
export TMPDIR="$dir"
exec agent-browser "$@"
`,
    { mode: 0o700 }
  )
  return {
    AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
    CHROME_CONFIG_HOME: join(dir, "config"),
    AGENT_BROWSER_ARGS: "--no-sandbox",
  }
}

/** Removes the run's browser folder, never following a link. Answers whether there was one. */
export function removeBrowserDir(run: string, root = "/tmp"): boolean {
  if (!RUN_ID.test(run)) return false
  const dir = browserDir(run, root)
  let stat
  try {
    stat = lstatSync(dir)
  } catch {
    return false
  }
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) return false
  rmSync(dir, { recursive: true, force: true })
  return !existsSync(dir)
}
