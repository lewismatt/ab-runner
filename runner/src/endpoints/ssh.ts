/**
 * Another Linux machine as an endpoint (AB-158): the runner reaches it over
 * SSH on the tailnet, clones the repo into a workspace there, and runs the
 * harness CLI there with its input and output streamed back through the SSH
 * session, so live output, transcripts and run replies work as for any run.
 *
 * Credentials: the remote machine runs on its own sign-ins, as the runner's
 * own machine does (the CLIs' logins, `gh` and git there). The runner sends it
 * nothing secret: only the run's AGENT_BOARD_* facts, and it refuses to start
 * a command whose environment carries a credential-named variable.
 */
import type { ChildProcess } from "node:child_process"
import { spawn as nodeSpawn } from "node:child_process"
import type { Env } from "../exec"
import { PASSED, SECRET_NAME } from "../sandbox/credentials"
import {
  shellLine,
  shellQuote,
  type Executor,
  type OpenInput,
  type Workspace,
} from "./executor"
import { collect, lastLine, type Spawn } from "./process"

export type SshSettings = {
  /** The endpoint's name, as requests name it. */
  name: string
  /** The SSH destination, such as `agent@gpu-box` (its tailnet name). */
  host: string
  /** The folder on the remote machine for run workspaces, from its home. */
  dir: string
  /** A private key on the runner's machine for this host; unset, SSH's own config. */
  identity?: string
  /** The SSH client (default `ssh`). */
  command?: string
}

export const SSH_HOST =
  /^(?:[a-z_][a-z0-9_.-]{0,31}@)?[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/
export const REMOTE_DIR =
  /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]{1,200}$/

/** The SSH options every call uses: no prompts, a dead link noticed within two minutes. */
export function sshArgs(settings: SshSettings): string[] {
  return [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=4",
    ...(settings.identity
      ? ["-i", settings.identity, "-o", "IdentitiesOnly=yes"]
      : []),
    settings.host,
  ]
}

/** The environment a CLI gets on the remote machine: the run's facts, nothing of this machine's. */
export function remoteEnv(env: Env): Record<string, string> {
  const vars: Record<string, string> = { GIT_TERMINAL_PROMPT: "0" }
  for (const [key, value] of Object.entries(env))
    if (PASSED.test(key) && value !== undefined) vars[key] = value
  for (const key of Object.keys(vars))
    if (SECRET_NAME.test(key))
      throw new Error(`The remote environment would carry ${key}`)
  return vars
}

/** Clones the repo on the task's branch, as the Sandbox does, then prints where it is. */
function openScript(input: OpenInput, workspace: string): string {
  const vars = [
    `AB_WS=${shellQuote(workspace)}`,
    ...(input.scratch || !input.repo
      ? []
      : [
          `AB_REPO=${shellQuote(input.repo)}`,
          `AB_BRANCH=${shellQuote(input.branch)}`,
        ]),
  ]
  const body =
    input.scratch || !input.repo
      ? `mkdir -p -m 700 "$AB_WS"`
      : `mkdir -p "$(dirname "$AB_WS")"
git clone --quiet "https://github.com/$AB_REPO.git" "$AB_WS"
cd "$AB_WS"
if git ls-remote --exit-code --heads origin "$AB_BRANCH" >/dev/null 2>&1; then
  git checkout --quiet -B "$AB_BRANCH" "origin/$AB_BRANCH"
else
  git checkout --quiet -B "$AB_BRANCH" origin/main
fi`
  return `set -eu\n${vars.join("\n")}\n${body}\ncd "$AB_WS" && pwd\n`
}

export function sshExecutor(
  settings: SshSettings,
  deps: { spawn?: Spawn; env?: Env } = {}
): Executor {
  const spawn = deps.spawn ?? nodeSpawn
  const ssh = settings.command ?? "ssh"
  // The SSH client needs this machine's PATH, home and agent, and nothing of the runner's.
  const clientEnv: Env = Object.fromEntries(
    Object.entries(deps.env ?? process.env).filter(
      ([key]) =>
        ["PATH", "HOME", "USER", "LANG", "SSH_AUTH_SOCK"].includes(key) &&
        !key.startsWith("RUNNER_")
    )
  )
  const remote = (script: string) =>
    collect(spawn, ssh, [...sshArgs(settings), "sh -s"], {
      env: clientEnv,
      input: script,
    })
  return {
    type: "ssh",
    async open(input): Promise<Workspace> {
      const relative = `${settings.dir}/${input.run}`
      const opened = await remote(openScript(input, relative))
      const path = opened.stdout.trim().split("\n").at(-1) ?? ""
      if (opened.code !== 0 || !path.startsWith("/"))
        throw new Error(
          `opening the workspace on ${settings.host} failed (exit ${opened.code ?? "none"})${opened.stderr ? `: ${lastLine(opened.stderr)}` : ""}`
        )
      const pidFile = `${path}.pid`
      return {
        type: "ssh",
        path,
        onMachine: false,
        bubblewrap: false,
        where: ` on ${settings.name} (${settings.host}) over SSH`,
        spawn(command, args, env) {
          const vars = remoteEnv(env)
          // The CLI replaces the shell, so the pid it writes names its process group.
          const line = `cd ${shellQuote(path)} && echo $$ > ${shellQuote(pidFile)} && exec env ${Object.entries(
            vars
          )
            .map(([k, v]) => `${k}=${shellQuote(v)}`)
            .join(" ")} ${shellLine([command, ...args])}`
          return spawn(ssh, [...sshArgs(settings), line], {
            env: clientEnv as NodeJS.ProcessEnv,
            stdio: ["pipe", "pipe", "pipe"],
            detached: true,
          }) as ChildProcess
        },
        async handoffScripts() {
          const read = await remote(
            `cat ${shellQuote(`${path}/package.json`)}\n`
          )
          if (read.code !== 0) return false
          try {
            const scripts = JSON.parse(read.stdout).scripts
            return Boolean(scripts?.handoff && scripts?.review)
          } catch {
            return false
          }
        },
        async close() {
          // Ends whatever the CLI left running there, then the workspace: the branch is the record.
          const closed = await remote(
            `pid=$(cat ${shellQuote(pidFile)} 2>/dev/null || true)
if [ -n "$pid" ]; then kill -TERM -- "-$pid" 2>/dev/null || true; sleep 2; kill -KILL -- "-$pid" 2>/dev/null || true; fi
rm -rf -- ${shellQuote(path)} ${shellQuote(pidFile)}
`
          )
          if (closed.code !== 0)
            throw new Error(
              `cleaning up on ${settings.host} failed${closed.stderr ? `: ${lastLine(closed.stderr)}` : ""}`
            )
          return {}
        },
      }
    },
  }
}

/** A probe command run on the remote machine, for its own model catalog (AB-158). */
export function sshVia(settings: SshSettings): string[] {
  return [settings.command ?? "ssh", ...sshArgs(settings)]
}
