import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Exec } from "./exec"

const key = "agent-board.owner"

/**
 * The supported Docker CLI surface for a run. No pulls, builds or Compose:
 * the shared daemon cannot attribute their cache entries to a single run.
 * Use preloaded images without explicit mounts or volume creation.
 * This is a lifecycle convention, not a sandbox against direct daemon access.
 */
export function dockerEnvironment(tmp: string, path = "/usr/bin:/bin") {
  const bin = join(tmp, "bin")
  mkdirSync(bin, { recursive: true })
  const owner = join(tmp, "docker-owner")
  if (!existsSync(owner)) writeFileSync(owner, randomUUID(), { mode: 0o600 })
  const token = readFileSync(owner, "utf8")
  if (!/^[a-f0-9-]{36}$/.test(token)) throw new Error("Invalid Docker owner")
  const label = key + "=" + token
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
set -eu
export PATH="$AGENT_BOARD_HOST_PATH"
deny() { echo 'Runner Docker uses preloaded images only; builds, pulls, volume creation and mounts are not supported.' >&2; exit 2; }
for arg do
  case "$arg" in
    *${key}*|--label-file*|--context*|--host*|-H*) deny ;;
  esac
done
case "$1" in
  container) shift; case "$1" in volume) deny ;; esac ;;
  volume) case "$2" in
    ls|inspect) exec docker "$@" ;;
    *) deny ;;
  esac ;;
esac
case "$1" in
  run|create)
    action=$1; shift
    for arg do
      case "$arg" in
        --pull*|--mount*|--volume*|-v*|-[a-zA-Z]*v*) deny ;;
      esac
    done
    set -- "$action" --pull=never --label ${label} "$@" ;;
  version|info|inspect|ps|images|logs|wait|exec|stats|top|port|--version) exec docker "$@" ;;
  *) deny ;;
esac
docker info >/dev/null
touch "$AGENT_BOARD_DOCKER_PENDING"
exec docker "$@"
`,
    { mode: 0o700 }
  )
  return {
    PATH: bin + ":" + path,
    AGENT_BOARD_HOST_PATH: path,
    AGENT_BOARD_DOCKER_PENDING: join(tmp, "docker-pending"),
  }
}

/** Keep the receipt for a later sweep if the daemon or a removal fails. */
export async function cleanDocker(tmp: string, exec?: Exec): Promise<string[]> {
  if (!existsSync(join(tmp, "docker-pending"))) return []
  const owner = readFileSync(join(tmp, "docker-owner"), "utf8")
  if (!exec || !/^[a-f0-9-]{36}$/.test(owner))
    throw new Error("Missing Docker client or invalid owner")
  const filter = "label=" + key + "=" + owner
  const run = async (args: string[]) => {
    const result = await exec("docker", args)
    if (result.code !== 0)
      throw new Error("Docker cleanup incomplete, retry on sweep")
    return result.output.trim().split("\n").filter(Boolean)
  }
  const removed: string[] = []
  for (const kind of ["container", "volume"]) {
    const container = kind === "container"
    const ids = await run([
      kind,
      "ls",
      ...(container ? ["-aq", "--no-trunc"] : ["-q"]),
      "--filter",
      filter,
    ])
    for (const id of ids) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id))
        throw new Error("Invalid Docker identifier")
      const field = container ? "Config.Labels" : "Labels"
      const [actual] = await run([
        kind,
        "inspect",
        "--format",
        `{{index .${field} "${key}"}}`,
        id,
      ])
      if (actual !== owner) continue
      await run([kind, "rm", ...(container ? ["-f", "-v"] : []), id])
      removed.push(kind + " " + id)
    }
  }
  return removed
}
