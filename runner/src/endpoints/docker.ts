/**
 * A container on a Linux server as an endpoint (AB-158): one container per
 * run, from the endpoint's declared image, on this machine's Docker or a
 * server's (`DOCKER_HOST`, such as `ssh://agent@lab`). The repo is cloned in
 * the container, the harness CLI runs there through `docker exec` with its
 * input and output bridged through the runner, and the container is removed
 * when the run ends.
 *
 * Credentials: the image holds none. Docker can't add a key to a request
 * from outside the container, as a Sandbox's firewall does, so the keys the
 * run needs go into the CLI's own environment for that one `docker exec`:
 * passed by name (`-e NAME`) from the Docker client's environment, never on
 * a command line, never written to the image or a file in the container.
 * Which keys each run gets: a repo-scoped GitHub token for git and `gh`, a
 * Vercel token for the agent's board CLI, the owner's Claude login for Claude (as in a Sandbox, decision AB-152), an
 * OpenAI key for Codex, which is paid there as in a Sandbox.
 */
import type { ChildProcess } from "node:child_process"
import { spawn as nodeSpawn } from "node:child_process"
import type { Env } from "../exec"
import { PASSED, SECRET_NAME } from "../sandbox/credentials"
import type { Executor, OpenInput, Workspace } from "./executor"
import { collect, lastLine, type Spawn } from "./process"

export type DockerSettings = {
  /** The endpoint's name, as requests name it. */
  name: string
  /** The image every run starts from; it needs git, Node and the harness CLIs. */
  image: string
  /** The Docker server, when it isn't this machine's (`DOCKER_HOST`). */
  host?: string
  /** The Docker client (default `docker`). */
  command?: string
  /** CPUs and memory for the container, as Docker takes them (`2`, `4g`). */
  cpus?: string
  memory?: string
  gitName: string
  gitEmail: string
  /** Passed into each `docker exec` by name; never in the image. */
  keys: {
    github?: string
    /** A Vercel token for the agent's board CLI. */
    vercel?: string
    claudeLogin?: string
    openai?: string
  }
}

export const DOCKER_IMAGE = /^[a-z0-9][a-z0-9._/:@-]{0,254}$/
export const DOCKER_HOST =
  /^(?:ssh:\/\/[A-Za-z0-9_.@-]+(?::\d{1,5})?|unix:\/\/\/[A-Za-z0-9._/-]+|tcp:\/\/[A-Za-z0-9.-]+:\d{1,5})$/

/** Where the run works in its container. */
export const CONTAINER_WORKSPACE = "/work"

/** The variables each key becomes in the CLI's environment. */
const KEY_VARS = {
  github: ["GH_TOKEN"],
  vercel: ["VERCEL_TOKEN"],
  claudeLogin: ["CLAUDE_CODE_OAUTH_TOKEN"],
  openai: ["OPENAI_API_KEY", "CODEX_API_KEY"],
} as const

/** git reads the GitHub token from the environment each time: none is stored in the container. */
const CREDENTIAL_HELPER = `!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f`

const CLONE = `set -eu
git config --global credential.helper '${CREDENTIAL_HELPER}'
git config --global user.name "$AB_GIT_NAME"
git config --global user.email "$AB_GIT_EMAIL"
git clone --quiet "https://github.com/$AB_REPO.git" "$AB_DIR"
cd "$AB_DIR"
if git ls-remote --exit-code --heads origin "$AB_BRANCH" >/dev/null 2>&1; then
  git checkout --quiet -B "$AB_BRANCH" "origin/$AB_BRANCH"
else
  git checkout --quiet -B "$AB_BRANCH" origin/main
fi
`

/** The container's name: one per run. */
export function containerName(run: string): string {
  return `ab-run-${run}`
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, "-")
    .slice(0, 60)
}

export function dockerExecutor(
  settings: DockerSettings,
  deps: { spawn?: Spawn; env?: Env } = {}
): Executor {
  const spawn = deps.spawn ?? nodeSpawn
  const docker = settings.command ?? "docker"
  const base = deps.env ?? process.env
  // The Docker client needs this machine's PATH and home, the server's address, and the keys by name.
  const clientEnv = (keys: Partial<Record<string, string>> = {}): Env => ({
    ...Object.fromEntries(
      Object.entries(base).filter(([key]) =>
        ["PATH", "HOME", "USER", "LANG", "SSH_AUTH_SOCK"].includes(key)
      )
    ),
    ...(settings.host ? { DOCKER_HOST: settings.host } : {}),
    ...keys,
  })
  /** The keys a harness's CLI gets, as `-e NAME` flags and the client's environment. */
  const keysFor = (harness: string | null) => {
    const names: string[] = []
    const values: Record<string, string> = {}
    const add = (key: keyof typeof KEY_VARS) => {
      const value = settings.keys[key]?.trim()
      if (!value) return
      for (const name of KEY_VARS[key]) {
        names.push(name)
        values[name] = value
      }
    }
    add("github")
    if (harness !== null) add("vercel")
    if (harness === "claude") add("claudeLogin")
    if (harness === "codex") add("openai")
    return { names, values }
  }
  const run = (args: string[], keys: Record<string, string> = {}) =>
    collect(spawn, docker, args, { env: clientEnv(keys) })

  return {
    type: "docker",
    async open(input: OpenInput): Promise<Workspace> {
      const name = containerName(input.run)
      const started = await run([
        "run",
        "--detach",
        "--init",
        "--name",
        name,
        "--label",
        `agent-board.endpoint=${settings.name}`,
        "--label",
        `agent-board.run=${input.run}`,
        ...(settings.cpus ? ["--cpus", settings.cpus] : []),
        ...(settings.memory ? ["--memory", settings.memory] : []),
        "--workdir",
        CONTAINER_WORKSPACE,
        "--entrypoint",
        "sleep",
        settings.image,
        "infinity",
      ])
      if (started.code !== 0)
        throw new Error(
          `starting a container from ${settings.image} failed${started.stderr ? `: ${lastLine(started.stderr)}` : ""}`
        )
      const remove = () => run(["rm", "--force", name])
      try {
        const github = keysFor(null)
        const prepared =
          input.scratch || !input.repo
            ? await run(["exec", name, "mkdir", "-p", CONTAINER_WORKSPACE])
            : await run(
                [
                  "exec",
                  ...github.names.flatMap((n) => ["-e", n]),
                  "-e",
                  `AB_REPO=${input.repo}`,
                  "-e",
                  `AB_BRANCH=${input.branch}`,
                  "-e",
                  `AB_DIR=${CONTAINER_WORKSPACE}`,
                  "-e",
                  `AB_GIT_NAME=${settings.gitName}`,
                  "-e",
                  `AB_GIT_EMAIL=${settings.gitEmail}`,
                  "--workdir",
                  "/",
                  name,
                  "sh",
                  "-c",
                  CLONE,
                ],
                github.values
              )
        if (prepared.code !== 0)
          throw new Error(
            input.repo && !input.scratch
              ? `cloning ${input.repo} in the container failed (exit ${prepared.code ?? "none"})`
              : `making the container workspace failed (exit ${prepared.code ?? "none"})`
          )
      } catch (error) {
        await remove()
        throw error
      }
      return {
        type: "docker",
        path: CONTAINER_WORKSPACE,
        onMachine: false,
        bubblewrap: false,
        where: ` in container ${name} (${settings.name})`,
        spawn(command, args, env, harness) {
          const keys = keysFor(harness)
          const facts = Object.entries(env).filter(
            ([key, value]) => PASSED.test(key) && value !== undefined
          ) as [string, string][]
          for (const [key] of facts)
            if (SECRET_NAME.test(key))
              throw new Error(`The container environment would carry ${key}`)
          return spawn(
            docker,
            [
              "exec",
              "--interactive",
              "--workdir",
              CONTAINER_WORKSPACE,
              "-e",
              "GIT_TERMINAL_PROMPT=0",
              ...facts.flatMap(([k, v]) => ["-e", `${k}=${v}`]),
              ...keys.names.flatMap((n) => ["-e", n]),
              name,
              command,
              ...args,
            ],
            {
              env: clientEnv(keys.values) as NodeJS.ProcessEnv,
              stdio: ["pipe", "pipe", "pipe"],
              detached: true,
            }
          ) as ChildProcess
        },
        async handoffScripts() {
          const read = await run([
            "exec",
            name,
            "cat",
            `${CONTAINER_WORKSPACE}/package.json`,
          ])
          if (read.code !== 0) return false
          try {
            const scripts = JSON.parse(read.stdout).scripts
            return Boolean(scripts?.handoff && scripts?.review)
          } catch {
            return false
          }
        },
        async close() {
          // Removing the container ends everything the run started in it.
          const removed = await remove()
          if (removed.code !== 0)
            throw new Error(
              `removing container ${name} failed${removed.stderr ? `: ${lastLine(removed.stderr)}` : ""}`
            )
          return {}
        },
      }
    },
  }
}
