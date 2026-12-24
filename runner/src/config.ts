/**
 * The runner's own configuration, from its environment (the systemd unit's
 * `EnvironmentFile`). Settings that the owner changes from the board (runs at
 * once, harnesses) come from the machine's thread instead (§14.9); these are
 * the machine's fixed facts. Blob and paid credentials are service environment secrets (AB-151).
 */
import { FAILED_CALL_LIMITS, type FailedCallLimits } from "./failed-calls"
import {
  declaration,
  HOME,
  MAX_ENDPOINT_SLOTS,
  MAX_ENDPOINTS,
  SANDBOX,
  validCents,
  type Endpoint,
} from "@ab-runner/protocol/runs/endpoints"
import type { SandboxSettings } from "./sandbox/host"
import { REMOTE_DIR, SSH_HOST, type SshSettings } from "./endpoints/ssh"
import {
  DOCKER_HOST,
  DOCKER_IMAGE,
  type DockerSettings,
} from "./endpoints/docker"
import { localCli } from "./board/cli"
import type { Env } from "./exec"
import { homedir } from "node:os"
import { join, normalize } from "node:path"
import { HARNESS_NAME, MACHINE_NAME } from "@ab-runner/protocol/runs/records"
import { TEAM_SLUG } from "@ab-runner/protocol/runs/profiles"
import { parseBoardOrigin } from "./web/auth"

/** A setting's value, or undefined when it's unset or blank (`KEY=` in a unit file). */
function setting(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

export type RunnerListenTarget =
  | { kind: "systemd"; fd: number }
  | { kind: "tcp"; host: "127.0.0.1"; port: number }
  /** A socket the runner makes itself, for a container's host to open (ABR-28). */
  | { kind: "unix"; path: string }

export type RunnerWebConfig = {
  listen: RunnerListenTarget
  /** Exact board origin allowed to read cross-origin (`https://…`). */
  boardOrigin: string
}

/** An endpoint on another machine or in a container (AB-158), with how to reach it. */
export type RemoteEndpoint =
  | { endpoint: Endpoint; ssh: SshSettings }
  | { endpoint: Endpoint; docker: DockerSettings }

export type RunnerConfig = {
  /** The default endpoint (AB-151). */
  endpoint: Endpoint
  sandboxOnly: boolean
  /** Other machines and containers this runner dispatches to (AB-158). */
  remotes: RemoteEndpoint[]
  /** Every endpoint this runner offers, its own first (AB-152). */
  endpoints: Endpoint[]
  graceMs?: number
  healthPort?: number
  machine: string
  /** The runner's own board profile (`runner-linux1`, §14.1). */
  profile: string
  team: string
  /** The board app's production principal, for checking who wrote a request. */
  appPrincipal: string
  acceptOwnUser: boolean
  harnesses: string[]
  reposDir: string
  /** The board app's `owner/repo`, for the board tools checkout (ABR-09); unset, runs get none. */
  toolsRepo?: string
  logDir: string
  idleMinutes: number
  /** When a task's run stops because its tool calls keep failing (ABR-36). */
  failedCallLimits: FailedCallLimits
  /** The board CLI the runner claims through, as the agent's CLI does. */
  boardCli: string[]
  claudeCommand: string
  claudeModel?: string
  /** Live session web server behind `tailscale serve` (AB-66); null when disabled. */
  web: RunnerWebConfig | null
  codexCommand: string
  codexModel?: string
  antigravityCommand: string
  antigravityModel?: string
  /** Where finished transcripts go (AB-69); null keeps them on the machine only. */
  transcripts: TranscriptTarget | null
  /** The Vercel Sandbox endpoint's settings (AB-152); null for a home endpoint. */
  sandbox: SandboxSettings | null
}

export type TranscriptTarget =
  /** The private Blob store, with a read-write token scoped to it (§14.8). */
  | { kind: "blob"; token: string }
  /** A local folder, for development against a local board only. */
  | { kind: "dir"; dir: string }

export class ConfigError extends Error {
  override name = "ConfigError"
}

const PROJECT_ID = /^prj_[A-Za-z0-9]+$/
const SD_LISTEN_FDS_START = 3
/** The kernel's limit on a socket's path (`sun_path`, with its final NUL). */
const MAX_SOCKET_PATH = 107

function parseListenTarget(
  env: Env,
  pid: number,
  problems: string[]
): RunnerListenTarget | null {
  const listenFds = env.LISTEN_FDS?.trim()
  const listenPid = env.LISTEN_PID?.trim()
  if (listenFds && listenPid && Number(listenPid) === pid) {
    const count = Number(listenFds)
    if (!Number.isInteger(count) || count !== 1) {
      problems.push(
        `LISTEN_FDS must pass 1 socket from systemd, not "${listenFds}"`
      )
      return null
    }
    return { kind: "systemd", fd: SD_LISTEN_FDS_START }
  }

  const raw = env.RUNNER_LISTEN?.trim() ?? ""
  if (!raw || raw === "off") return null

  const parsePort = (portText: string): number | null => {
    if (!/^\d+$/.test(portText)) return null
    const port = Number(portText)
    return port >= 1 && port <= 65535 ? port : null
  }

  if (raw.startsWith("unix:")) {
    const path = raw.slice("unix:".length)
    if (
      path === normalize(path) &&
      /^\/[^\s]*[^\s/]$/.test(path) &&
      Buffer.byteLength(path) <= MAX_SOCKET_PATH
    )
      return { kind: "unix", path }
    problems.push(
      `RUNNER_LISTEN: unix: needs an absolute socket path of at most ${MAX_SOCKET_PATH} bytes, without .. or spaces`
    )
    return null
  }

  if (/^\d+$/.test(raw)) {
    const port = parsePort(raw)
    if (port !== null) return { kind: "tcp", host: "127.0.0.1", port }
  } else {
    const match = /^([^:]+):(\d+)$/.exec(raw)
    if (match) {
      const [, host, portText] = match
      const port = parsePort(portText)
      if ((host === "127.0.0.1" || host === "localhost") && port !== null) {
        return { kind: "tcp", host: "127.0.0.1", port }
      }
    }
  }

  problems.push(
    "RUNNER_LISTEN must be a localhost port (127.0.0.1:<port> or <port>), unix:<path> or off, never a network address"
  )
  return null
}

/** The harnesses a comma-separated list enables; unset means `claude` alone. */
export function parseHarnesses(raw: string | undefined): string[] {
  return (raw ?? "claude")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean)
}

/**
 * The team board's CLI: `RUNNER_BOARD_CLI` (such as `vb` in the image), with
 * `--scope <team>` added when it names no scope; unset, the Vercel CLI's
 * `vercel --scope <team> board` (decision AB-153).
 */
export function boardCommand(env: Env, team: string): string[] {
  const cli = env.RUNNER_BOARD_CLI?.trim().split(/\s+/) ?? []
  if (!cli.length || !cli[0]) return ["vercel", "--scope", team, "board"]
  return cli.includes("--scope") ? cli : [...cli, "--scope", team]
}

export function loadConfig(
  env: Env,
  pid: number = process.pid,
  uid: number | undefined = process.getuid?.()
): RunnerConfig {
  const problems: string[] = []
  const machine = env.RUNNER_MACHINE?.trim() ?? ""
  if (!MACHINE_NAME.test(machine))
    problems.push(
      "RUNNER_MACHINE must be the machine's name from Settings (letters, digits, hyphens)"
    )

  const boardUrl = env.BOARD_URL?.trim()
  // A local board (BOARD_URL) has no team; the team board needs its slug.
  const team = env.RUNNER_TEAM?.trim() || (boardUrl ? "local" : "")
  if (!TEAM_SLUG.test(team))
    problems.push(
      "RUNNER_TEAM must be the board's Vercel team slug, as `vercel --scope` takes it"
    )
  // On a local board (BOARD_URL) there is no Vercel project: name the principal outright.
  let appPrincipal = env.RUNNER_APP_PRINCIPAL?.trim() ?? ""
  if (!appPrincipal) {
    const id = env.RUNNER_APP_PROJECT_ID?.trim() ?? ""
    if (PROJECT_ID.test(id)) appPrincipal = `vercel:project:${id}:production`
    else
      problems.push(
        "RUNNER_APP_PROJECT_ID must be the agent-board Vercel project's id (prj_…)"
      )
  }

  const harnesses = parseHarnesses(env.RUNNER_HARNESSES)
  const toolsRepo = env.RUNNER_TOOLS_REPO?.trim() ?? ""
  if (toolsRepo && !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(toolsRepo))
    throw new ConfigError(
      "RUNNER_TOOLS_REPO must be the board app's GitHub owner/repo"
    )
  for (const h of harnesses)
    if (!HARNESS_NAME.test(h))
      problems.push(`RUNNER_HARNESSES: "${h}" isn't a harness name`)

  const idleMinutes = Number(env.RUNNER_IDLE_MINUTES ?? 45)
  if (!Number.isFinite(idleMinutes) || idleMinutes < 1)
    problems.push("RUNNER_IDLE_MINUTES must be a number of minutes, at least 1")

  const failedCalls = (name: string, fallback: number): number => {
    const value = Number(env[name]?.trim() || fallback)
    if (!Number.isInteger(value) || value < 0)
      problems.push(
        `${name} must be a whole number of calls, or 0 for no limit`
      )
    return value
  }
  const failedCallLimits: FailedCallLimits = {
    inARow: failedCalls("RUNNER_MAX_FAILED_CALLS", FAILED_CALL_LIMITS.inARow),
    same: failedCalls("RUNNER_MAX_SAME_FAILED_CALLS", FAILED_CALL_LIMITS.same),
  }

  const listen = parseListenTarget(env, pid, problems)
  const rawOrigin = env.RUNNER_BOARD_ORIGIN?.trim() ?? ""
  const boardOrigin = rawOrigin ? parseBoardOrigin(rawOrigin) : null
  if (rawOrigin && !boardOrigin)
    problems.push(
      "RUNNER_BOARD_ORIGIN must be the board's exact HTTPS origin (e.g. https://board.example.com)"
    )

  if (listen && !rawOrigin) {
    problems.push(
      "RUNNER_BOARD_ORIGIN must be the board's HTTPS origin when the web server is enabled"
    )
  }

  // On a hosted Daemon, the variable Vercel sets when a Blob store is connected
  // to the project stands in, so nobody copies the store's token (ABR-02).
  const blobToken =
    env.RUNNER_BLOB_TOKEN?.trim() ||
    (env.RUNNER_SANDBOX_ONLY?.trim() === "on"
      ? env.BLOB_READ_WRITE_TOKEN?.trim()
      : "") ||
    ""
  const transcriptDir = env.RUNNER_TRANSCRIPT_DIR?.trim() ?? ""
  if (blobToken && !/^vercel_blob_rw_[A-Za-z0-9_]+$/.test(blobToken))
    problems.push(
      "RUNNER_BLOB_TOKEN must be the agent-board-sessions store's read-write token (vercel_blob_rw_…)"
    )
  if (blobToken && transcriptDir)
    problems.push(
      "Set RUNNER_BLOB_TOKEN or RUNNER_TRANSCRIPT_DIR, not both: one place for transcripts"
    )
  if (transcriptDir && !boardUrl)
    problems.push(
      "RUNNER_TRANSCRIPT_DIR is for development with a local board (BOARD_URL); the team board's runs upload to Blob"
    )
  // The machine's own endpoint (AB-151).
  let endpoint: Endpoint = HOME
  try {
    endpoint = declaration(
      [
        setting(env.RUNNER_ENVIRONMENT) ?? "home",
        setting(env.RUNNER_OUTPUT) ?? "tailnet",
        setting(env.RUNNER_CLAUDE_CENTS) ?? "0",
      ].join(":")
    )
  } catch {
    problems.push(
      "RUNNER_ENVIRONMENT, RUNNER_OUTPUT and RUNNER_CLAUDE_CENTS must declare an endpoint: a name of letters, digits, _ or -, output push or tailnet, and whole cents"
    )
  }
  if (endpoint.environment === SANDBOX)
    problems.push(
      "RUNNER_ENVIRONMENT names the machine's own endpoint; turn on Vercel Sandboxes with RUNNER_SANDBOX=on (decision AB-152)"
    )
  // Vercel Sandboxes this runner hosts, as a second endpoint (AB-152).
  const sandboxOn = env.RUNNER_SANDBOX?.trim() === "on"
  const sandboxOnly = env.RUNNER_SANDBOX_ONLY?.trim() === "on"
  const codexRaw = env.RUNNER_SANDBOX_CODEX_CENTS?.trim()
  const codexCents = codexRaw ? Number(codexRaw) : 0
  if (codexRaw && (!/^\d+$/.test(codexRaw) || !validCents(codexCents)))
    problems.push("RUNNER_SANDBOX_CODEX_CENTS must be whole cents")
  const sandboxEndpoint: Endpoint | null = sandboxOn
    ? {
        environment: SANDBOX,
        output: endpoint.output,
        claudeCents: 0,
        ...(codexCents ? { codexCents } : {}),
      }
    : null
  const sandbox = sandboxEndpoint
    ? sandboxSettings(env, machine, sandboxEndpoint, blobToken, problems)
    : null
  // Other machines over SSH and containers (AB-158).
  const remotes = remoteEndpoints(env, machine, endpoint, blobToken, problems)
  if (
    !sandboxOn &&
    Object.keys(env).some(
      (k) =>
        k !== "RUNNER_SANDBOX_ONLY" &&
        k.startsWith("RUNNER_SANDBOX_") &&
        env[k]?.trim()
    )
  )
    problems.push("RUNNER_SANDBOX_* settings need RUNNER_SANDBOX=on")
  if (sandboxOnly) {
    if (
      !sandboxOn ||
      endpoint.output !== "push" ||
      listen ||
      remotes.length ||
      endpoint.claudeCents
    )
      problems.push(
        "RUNNER_SANDBOX_ONLY=on needs RUNNER_SANDBOX=on, RUNNER_OUTPUT=push, no live-view listener, no remote endpoints and no local paid Claude"
      )
  }
  if (listen?.kind === "unix") {
    // It answers only root, which must not be the user that runs run as.
    if (uid === 0)
      problems.push(
        "RUNNER_LISTEN=unix: needs a runner that isn't root: as root, every run could pose as Tailscale (set AB_RUNNER_UID to another user)"
      )
    if (endpoint.output !== "push")
      problems.push(
        "RUNNER_LISTEN=unix: serves files beside push output: set RUNNER_OUTPUT=push"
      )
  }
  if (endpoint.output === "push" && !blobToken && !transcriptDir)
    problems.push("Push output needs a transcript store")
  if (
    Boolean(endpoint.claudeCents) !==
      Boolean(env.RUNNER_CLAUDE_API_KEY?.trim()) ||
    (endpoint.claudeCents && !blobToken)
  )
    problems.push(
      "Paid Claude needs RUNNER_CLAUDE_CENTS, RUNNER_CLAUDE_API_KEY and RUNNER_BLOB_TOKEN together"
    )
  const graceRaw = setting(env.RUNNER_GRACE_SECONDS)
  const graceSeconds = graceRaw === undefined ? undefined : Number(graceRaw)
  if (
    graceSeconds !== undefined &&
    (!Number.isInteger(graceSeconds) ||
      graceSeconds < 1 ||
      graceSeconds > 86400)
  )
    problems.push("RUNNER_GRACE_SECONDS must be whole seconds, 1 to 86400")
  const graceMs = graceSeconds === undefined ? undefined : graceSeconds * 1000
  const healthRaw = setting(env.RUNNER_HEALTH_PORT)
  const healthPort = healthRaw === undefined ? undefined : Number(healthRaw)
  if (
    healthPort !== undefined &&
    (!Number.isInteger(healthPort) || healthPort < 1 || healthPort > 65535)
  )
    problems.push("Invalid RUNNER_HEALTH_PORT")
  if (problems.length > 0)
    throw new ConfigError(
      `The runner's configuration is invalid:\n- ${problems.join("\n- ")}`
    )

  const home = homedir()
  const state = env.XDG_STATE_HOME?.trim() || join(home, ".local", "state")
  return {
    machine,
    endpoint: sandboxOnly ? sandboxEndpoint! : endpoint,
    sandboxOnly,
    endpoints: [
      ...(!sandboxOnly ? [endpoint] : []),
      ...(sandboxEndpoint ? [sandboxEndpoint] : []),
      ...remotes.map((r) => r.endpoint),
    ],
    remotes,
    graceMs,
    healthPort,
    profile: `runner-${machine}`,
    team,
    appPrincipal,
    // Off by default (D45): the agent user is signed in as the owner, so a process in a run could
    // write a request "as the owner"; the board app's production deployment is the trusted path.
    acceptOwnUser: env.RUNNER_ACCEPT_OWN_USER?.trim() === "on",
    harnesses,
    reposDir: env.RUNNER_REPOS_DIR?.trim() || join(home, "repos"),
    ...(toolsRepo ? { toolsRepo } : {}),
    logDir: env.RUNNER_LOG_DIR?.trim() || join(state, "ab-runner", "runs"),
    idleMinutes,
    failedCallLimits,
    boardCli: boardUrl
      ? localCli(boardUrl)
      : boardCommand(
          sandboxOnly ? { ...env, RUNNER_BOARD_CLI: "vb" } : env,
          team
        ),
    claudeCommand: env.RUNNER_CLAUDE_COMMAND?.trim() || "claude",
    ...(env.RUNNER_CLAUDE_MODEL?.trim()
      ? { claudeModel: env.RUNNER_CLAUDE_MODEL.trim() }
      : {}),
    web: listen && boardOrigin ? { listen, boardOrigin } : null,
    transcripts: blobToken
      ? { kind: "blob", token: blobToken }
      : transcriptDir
        ? { kind: "dir", dir: transcriptDir }
        : null,
    codexCommand: env.RUNNER_CODEX_COMMAND?.trim() || "codex",
    ...(env.RUNNER_CODEX_MODEL?.trim()
      ? { codexModel: env.RUNNER_CODEX_MODEL.trim() }
      : {}),
    antigravityCommand: env.RUNNER_ANTIGRAVITY_COMMAND?.trim() || "agy",
    antigravityModel: env.RUNNER_ANTIGRAVITY_MODEL?.trim() || undefined,
    sandbox,
  }
}

/**
 * A Sandbox endpoint's settings (AB-152). Its runs need the snapshot to start
 * from, a token that can make Sandboxes in the team's project, a GitHub and a
 * Vercel token the firewall adds for git, `gh` and the board CLI, and a way for
 * each harness to sign in: Claude by the owner's `claude setup-token` login or a
 * paid key, Codex by a paid OpenAI key only.
 */
function sandboxSettings(
  env: Env,
  machine: string,
  endpoint: Endpoint,
  blobToken: string,
  problems: string[]
): SandboxSettings | null {
  const value = (name: string) => env[name]?.trim() ?? ""
  const need = (name: string, shape?: RegExp) => {
    const v = value(name)
    if (!v || (shape && !shape.test(v)))
      problems.push(`The sandbox environment needs ${name}`)
    return v
  }
  // The managed universal image by default; a snapshot or a VCR image if named.
  const snapshot = value("RUNNER_SANDBOX_SNAPSHOT")
  const image = value("RUNNER_SANDBOX_IMAGE")
  if (snapshot && !/^snap_[A-Za-z0-9]+$/.test(snapshot))
    problems.push("RUNNER_SANDBOX_SNAPSHOT must be a snapshot ID (snap_…)")
  if (image && !/^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,300}$/.test(image))
    problems.push(
      "RUNNER_SANDBOX_IMAGE must be a Vercel Container Registry image"
    )
  if (snapshot && image)
    problems.push(
      "Set RUNNER_SANDBOX_SNAPSHOT or RUNNER_SANDBOX_IMAGE, not both"
    )
  const teamId = need("RUNNER_SANDBOX_TEAM_ID", /^team_[A-Za-z0-9]+$/)
  const projectId = need("RUNNER_SANDBOX_PROJECT_ID", /^prj_[A-Za-z0-9]+$/)
  // A hosted Daemon has its project's own rotating identity, which can make
  // Sandboxes in that project, so it needs no Sandbox token (ABR-02).
  const ownIdentity =
    env.RUNNER_SANDBOX_ONLY?.trim() === "on" &&
    Boolean(value("VERCEL_OIDC_TOKEN_FILE") || value("VERCEL_OIDC_TOKEN")) &&
    !value("RUNNER_SANDBOX_TOKEN")
  if (
    ownIdentity &&
    value("VERCEL_PROJECT_ID") &&
    value("VERCEL_PROJECT_ID") !== projectId
  )
    problems.push(
      "Without RUNNER_SANDBOX_TOKEN, RUNNER_SANDBOX_PROJECT_ID must be the Daemon's own project"
    )
  const token = ownIdentity ? undefined : need("RUNNER_SANDBOX_TOKEN")
  const github = need("RUNNER_SANDBOX_GITHUB_TOKEN")
  const vercel = need("RUNNER_SANDBOX_BOARD_TOKEN")
  const gitEmail = need("RUNNER_SANDBOX_GIT_EMAIL", /^[^\s@]+@[^\s@]+$/)
  const vcpus = Number(value("RUNNER_SANDBOX_VCPUS") || "2")
  if (!Number.isInteger(vcpus) || vcpus < 1 || vcpus > 8)
    problems.push("RUNNER_SANDBOX_VCPUS must be 1 to 8")
  // Pro allows a Sandbox up to 24 hours.
  const maxMinutes = Number(value("RUNNER_SANDBOX_MAX_MINUTES") || "120")
  if (!Number.isInteger(maxMinutes) || maxMinutes < 5 || maxMinutes > 1440)
    problems.push("RUNNER_SANDBOX_MAX_MINUTES must be 5 to 1440")
  // Claude in a Sandbox runs on the owner's login, which goes into the box (decision AB-152).
  const claudeLogin = need("RUNNER_SANDBOX_CLAUDE_LOGIN")
  // Codex is always paid there: offered only with a budget, its key and the ledger.
  const openai = value("RUNNER_SANDBOX_OPENAI_API_KEY")
  if (Boolean(endpoint.codexCents) !== Boolean(openai))
    problems.push(
      "Codex in a Sandbox needs RUNNER_SANDBOX_CODEX_CENTS and RUNNER_SANDBOX_OPENAI_API_KEY together"
    )
  if (endpoint.codexCents && !blobToken)
    problems.push("Paid Codex in a Sandbox needs RUNNER_BLOB_TOKEN")
  return {
    ...(snapshot ? { snapshot } : {}),
    ...(image ? { image } : {}),
    teamId,
    projectId,
    ...(token ? { token } : {}),
    vcpus,
    maxMinutes,
    gitName:
      value("RUNNER_SANDBOX_GIT_NAME") || `Agent Board runner (${machine})`,
    gitEmail,
    brokered: {
      github,
      vercel,
      ...(openai ? { openai } : {}),
    },
    claudeLogin,
  }
}

/** An endpoint name a request can carry and a label key can hold: lowercase. */
const ENDPOINT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/

/**
 * The runner's other endpoints (AB-158), from `RUNNER_ENDPOINTS`: a list of
 * `name@type`, optionally `*slots`, such as `gpu-box@ssh*2,lab@docker`. Each
 * one's settings are `RUNNER_ENDPOINT_<NAME>_<SETTING>`, the name upper-cased
 * with `-` as `_`:
 *
 * - ssh: `HOST` (the SSH destination on the tailnet, required), `DIR` (the
 *   folder for workspaces there, default `.agent-board-runs`), `IDENTITY`
 *   (a private key file here). It runs on the remote machine's own sign-ins.
 * - docker: `IMAGE` (required), `DOCKER_HOST` (a server's Docker, such as
 *   `ssh://agent@lab`; unset, this machine's), `CPUS`, `MEMORY`,
 *   `GITHUB_TOKEN`, `BOARD_TOKEN`, `GIT_EMAIL` and `CLAUDE_LOGIN`
 *   (`claude setup-token`) (required), `GIT_NAME`, and `CODEX_CENTS` with `OPENAI_API_KEY` for paid Codex.
 */
function remoteEndpoints(
  env: Env,
  machine: string,
  own: Endpoint,
  blobToken: string,
  problems: string[]
): RemoteEndpoint[] {
  const raw = env.RUNNER_ENDPOINTS?.trim()
  if (!raw) {
    if (
      Object.keys(env).some(
        (k) => k.startsWith("RUNNER_ENDPOINT_") && env[k]?.trim()
      )
    )
      problems.push("RUNNER_ENDPOINT_* settings need RUNNER_ENDPOINTS")
    return []
  }
  const remotes: RemoteEndpoint[] = []
  const seen = new Set([own.environment, SANDBOX])
  for (const item of raw.split(",").map((s) => s.trim())) {
    const match = /^([^@*]+)@(ssh|docker)(?:\*(\d{1,2}))?$/.exec(item)
    if (!match) {
      problems.push(
        `RUNNER_ENDPOINTS: "${item}" isn't name@ssh or name@docker, with *slots if it has its own`
      )
      continue
    }
    const [, name, type, slotText] = match
    if (!ENDPOINT_NAME.test(name) || seen.has(name)) {
      problems.push(
        `RUNNER_ENDPOINTS: "${name}" must be a new lowercase name (letters, digits, -), not the machine's own or sandbox`
      )
      continue
    }
    seen.add(name)
    const slots = slotText === undefined ? undefined : Number(slotText)
    if (slots !== undefined && (slots < 1 || slots > MAX_ENDPOINT_SLOTS))
      problems.push(
        `RUNNER_ENDPOINTS: ${name}'s slots must be 1 to ${MAX_ENDPOINT_SLOTS}`
      )
    const prefix = `RUNNER_ENDPOINT_${name.toUpperCase().replace(/-/g, "_")}_`
    const value = (key: string) => env[prefix + key]?.trim() ?? ""
    const need = (key: string, shape?: RegExp) => {
      const v = value(key)
      if (!v || (shape && !shape.test(v)))
        problems.push(`The ${name} endpoint needs ${prefix}${key}`)
      return v
    }
    const base: Endpoint = {
      environment: name,
      type: type as "ssh" | "docker",
      output: own.output,
      claudeCents: 0,
      ...(slots ? { slots } : {}),
    }
    if (type === "ssh") {
      const dir = value("DIR") || ".agent-board-runs"
      if (!REMOTE_DIR.test(dir))
        problems.push(
          `${prefix}DIR must be a folder under the remote home, without ..`
        )
      remotes.push({
        endpoint: base,
        ssh: {
          name,
          host: need("HOST", SSH_HOST),
          dir,
          ...(value("IDENTITY") ? { identity: value("IDENTITY") } : {}),
        },
      })
      continue
    }
    const codexRaw = value("CODEX_CENTS")
    const codexCents = codexRaw ? Number(codexRaw) : 0
    if (codexRaw && (!/^\d+$/.test(codexRaw) || !validCents(codexCents)))
      problems.push(`${prefix}CODEX_CENTS must be whole cents`)
    const openai = value("OPENAI_API_KEY")
    if (Boolean(codexCents) !== Boolean(openai))
      problems.push(
        `Codex in ${name} needs ${prefix}CODEX_CENTS and ${prefix}OPENAI_API_KEY together`
      )
    if (codexCents && !blobToken)
      problems.push(`Paid Codex in ${name} needs RUNNER_BLOB_TOKEN`)
    const host = value("DOCKER_HOST")
    if (host && !DOCKER_HOST.test(host))
      problems.push(
        `${prefix}DOCKER_HOST must be ssh://user@server, tcp://host:port or unix:///path`
      )
    const cpus = value("CPUS")
    if (cpus && !/^\d{1,2}(?:\.\d{1,2})?$/.test(cpus))
      problems.push(`${prefix}CPUS must be a number of CPUs`)
    const memory = value("MEMORY")
    if (memory && !/^\d{1,6}[kmg]?$/i.test(memory))
      problems.push(`${prefix}MEMORY must be a size such as 4g`)
    // Claude in a container runs on the owner's login, as in a Sandbox (decision AB-152).
    const claudeLogin = need("CLAUDE_LOGIN")
    remotes.push({
      endpoint: { ...base, ...(codexCents ? { codexCents } : {}) },
      docker: {
        name,
        image: need("IMAGE", DOCKER_IMAGE),
        ...(host ? { host } : {}),
        ...(cpus ? { cpus } : {}),
        ...(memory ? { memory } : {}),
        gitName: value("GIT_NAME") || `Agent Board runner (${machine})`,
        gitEmail: need("GIT_EMAIL", /^[^\s@]+@[^\s@]+$/),
        keys: {
          github: need("GITHUB_TOKEN"),
          vercel: need("BOARD_TOKEN"),
          claudeLogin,
          ...(openai ? { openai } : {}),
        },
      },
    })
  }
  if (1 + remotes.length + 1 > MAX_ENDPOINTS)
    problems.push(`A runner offers at most ${MAX_ENDPOINTS} endpoints`)
  return remotes
}
