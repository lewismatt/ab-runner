/**
 * `--check` for the runner's other endpoints (AB-158): whether each one can
 * be reached, and how keys reach its agent, without reading any secret.
 */
import type { Env } from "../exec"
import { loadConfig, type RemoteEndpoint } from "../config"
import { sshArgs } from "./ssh"

type Succeeds = (command: string, args: string[], env: Env) => Promise<boolean>
type Result = {
  name: string
  status: "ok" | "missing" | "optional"
  required: boolean
  message: string
  fix?: string
}

/** A credential-named variable baked into an image (`docker image inspect`'s `Config.Env`). */
const IMAGE_HAS_SECRET = `docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$0" | grep -Eiq '^[^=]*(API_KEY|TOKEN|SECRET|PASSWORD|OAUTH|CREDENTIAL)[^=]*='`

export async function checkEndpoints(
  base: Env,
  env: Env,
  succeeds: Succeeds
): Promise<Result[]> {
  if (!base.RUNNER_ENDPOINTS?.trim()) return []
  let remotes: RemoteEndpoint[]
  try {
    remotes = loadConfig(base).remotes
  } catch (error) {
    // The configuration's problems name settings, never their values.
    const lines = String(error instanceof Error ? error.message : error)
      .split("\n")
      .filter((l) => /RUNNER_ENDPOINT/.test(l))
    return [
      {
        name: "endpoints",
        status: "missing",
        required: true,
        message:
          lines.length > 0
            ? `RUNNER_ENDPOINTS is set but invalid:${lines.map((l) => `\n  ${l.replace(/^- /, "")}`).join("")}`
            : "RUNNER_ENDPOINTS is set, but the runner's configuration is invalid.",
        fix: "Fix the settings named above in the runner's environment file (docs/configuration.md).",
      },
    ]
  }
  return Promise.all(
    remotes.map(async (remote): Promise<Result> => {
      const name = `endpoint ${remote.endpoint.environment}`
      if ("ssh" in remote) {
        const ok = await succeeds(
          remote.ssh.command ?? "ssh",
          [...sshArgs(remote.ssh), "true"],
          env
        )
        return {
          name,
          status: ok ? "ok" : "missing",
          required: true,
          message: ok
            ? `${remote.ssh.host} answers over SSH. Keys: the machine's own sign-ins; the runner sends it none.`
            : `${remote.ssh.host} doesn't answer over SSH without a prompt.`,
          ...(ok
            ? {}
            : {
                fix: `ssh-copy-id ${remote.ssh.host} as this user (or set its IDENTITY), and check the tailnet name.`,
              }),
        }
      }
      const dockerEnv: Env = {
        ...env,
        ...(remote.docker.host ? { DOCKER_HOST: remote.docker.host } : {}),
      }
      const docker = remote.docker.command ?? "docker"
      const pulled = await succeeds(
        docker,
        ["image", "inspect", remote.docker.image],
        dockerEnv
      )
      if (!pulled)
        return {
          name,
          status: "missing",
          required: true,
          message: `${remote.docker.image} isn't on ${remote.docker.host ?? "this machine's Docker"}.`,
          fix: `docker pull ${remote.docker.image}${remote.docker.host ? ` with DOCKER_HOST=${remote.docker.host}` : ""}`,
        }
      const baked = await succeeds(
        "sh",
        ["-c", IMAGE_HAS_SECRET, remote.docker.image],
        dockerEnv
      )
      const keys = [
        "GH_TOKEN",
        "VERCEL_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN (Claude)",
        ...(remote.docker.keys.openai
          ? ["OPENAI_API_KEY and CODEX_API_KEY (Codex)"]
          : []),
      ].join(", ")
      return baked
        ? {
            name,
            status: "missing",
            required: true,
            message: `${remote.docker.image} carries a credential-named variable in its environment.`,
            fix: "Rebuild the image without keys or tokens: the runner passes them to each run.",
          }
        : {
            name,
            status: "ok",
            required: true,
            message: `${remote.docker.image} is ready and holds no credential variables. Keys: ${keys}, passed by name into each run's docker exec, never in the image.`,
          }
    })
  )
}
