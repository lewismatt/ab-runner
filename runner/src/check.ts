/**
 * Verified tool and sign-in inventory for the Agent Board runner (AB-137).
 *
 * Every probe uses `stdio: "ignore"` and reads only the exit status, so no
 * token, account email, OAuth URL or diagnostic output can ever be printed or
 * logged. Keep `RUNNER_*` secrets out of probe subprocess environments.
 */
import { checkEndpoints } from "./endpoints/check"
import { spawn } from "node:child_process"
import { request } from "node:http"
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve, sep } from "node:path"
import pkg from "../package.json" with { type: "json" }
import { boardCommand, parseHarnesses } from "./config"
import { localCli } from "./board/cli"
import type { Env } from "./exec"
import { reviewGitHubEnv } from "./github"
import { parseBoardOrigin } from "./web/auth"
import { PEER_PYTHON } from "./web/unix-peer"

export type CheckStatus = "ok" | "missing" | "optional"

export type CheckResult = {
  name: string
  status: CheckStatus
  required: boolean
  message: string
  fix?: string
}

export type EnvironmentReport = {
  ok: boolean
  results: CheckResult[]
}

export type CheckDeps = {
  /** The harnesses that must work; default `RUNNER_HARNESSES`, else the runner's own default. */
  harnesses?: readonly string[]
  /** Runs a command, resolving true iff exit code is 0. Must never return output. */
  succeeds?: (command: string, args: string[], env: Env) => Promise<boolean>
  exists?: (path: string) => boolean
  hasDirEntries?: (path: string) => boolean
  /** Asks the runner's own socket for `/health`; the status, or null when nothing answers. */
  askSocket?: (path: string) => Promise<number | null>
  /** The runner's own checkout; default the one this file is in. */
  checkout?: string
}

const DEFAULT_TIMEOUT_MS = 15_000
const STANDARD_HARNESSES = ["claude", "codex", "antigravity"] as const
/** The Node major `package.json` requires (`24.x`). */
const NODE_MAJOR = pkg.engines.node.split(".")[0]!
/** Exits 0 only on that major, so the probe still reads nothing but the status. */
const NODE_PROBE = `process.exit(process.versions.node.split(".")[0] === "${NODE_MAJOR}" ? 0 : 1)`
const BOXED_HARNESSES = new Set(["codex", "grok", "antigravity"])
const BYPASS_ENV_KEYS = [
  "VERCEL_AUTOMATION_BYPASS_SECRET",
  "AUTOMATION_BYPASS_SECRET",
  "BYPASS_SECRET",
] as const

/** The repository the runner runs from: the folder above `runner/`. */
export const RUNNER_CHECKOUT = resolve(import.meta.dirname, "../..")

/**
 * Whether the runner's own checkout is inside the folder that runs' clones
 * live in (decision AB-139). A run's box writes its clone's `.git`, so the
 * runner, whose code and `git pull` run unboxed, keeps a checkout of its own.
 */
export function checkoutInsideRepos(checkout: string, reposDir: string) {
  const repos = resolve(reposDir)
  const own = resolve(checkout)
  return own === repos || own.startsWith(repos + sep)
}

/**
 * Portable mode is the container image (ABR-10): every tool ships in the
 * image and sign-ins happen inside the container, so fix text that says
 * `sudo apt install` or "as this user" would send the operator nowhere.
 */
export function portableMode(base: Env): boolean {
  return base.RUNNER_PORTABLE?.trim() === "on"
}

function imageFix(tool: string): string {
  return `${tool} ships in the runner image; pull a newer one (\`docker compose pull\`) or rebuild it — a missing tool means a stale or customised image.`
}

function execFix(command: string): string {
  // `run`, not `exec`: before the first sign-in the runner itself cannot
  // start, so there may be no running container to exec into. The volume
  // is shared, so the sign-in lands where the runner will read it.
  const [bin, ...args] = command.split(" ")
  const tail = args.length ? ` ${args.join(" ")}` : ""
  return `Sign in inside the container: \`docker compose run --rm --entrypoint ${bin} ab-runner${tail}\`.`
}

function checkCheckout(base: Env, home: string, checkout: string): CheckResult {
  const reposDir = base.RUNNER_REPOS_DIR?.trim() || join(home, "repos")
  if (checkoutInsideRepos(checkout, reposDir))
    return {
      name: "checkout",
      status: "missing",
      required: true,
      message: `The runner runs from ${checkout}, inside RUNNER_REPOS_DIR (${reposDir}), where runs' clones live.`,
      fix: portableMode(base)
        ? "Point RUNNER_REPOS_DIR at a folder in the volume (compose.yaml sets /home/agent/repos); the runner itself lives in the image, outside it."
        : "Install the release as the service user (docs/install.md) and point the unit at ~/.local/bin/ab-runner, or clone this repo outside RUNNER_REPOS_DIR (e.g. ~/ab-runner), install there, and point the unit's WorkingDirectory at its runner/ folder.",
    }
  return {
    name: "checkout",
    status: "ok",
    required: true,
    message: `The runner runs from ${checkout}, outside RUNNER_REPOS_DIR.`,
  }
}

/**
 * Sandbox compute time is recorded in the Blob store for Settings (AB-152):
 * with Sandboxes on but no `RUNNER_BLOB_TOKEN`, `recordTime` is unset and the
 * time goes unrecorded. A warning, not an error — that setup still runs.
 */
export function sandboxTimeWarning(base: Env): string | null {
  if (base.RUNNER_SANDBOX?.trim() !== "on") return null
  if (base.RUNNER_BLOB_TOKEN?.trim()) return null
  return "RUNNER_SANDBOX=on but no RUNNER_BLOB_TOKEN: Sandbox time won't be recorded for Settings."
}

function checkSandboxTime(base: Env): CheckResult | null {
  if (base.RUNNER_SANDBOX?.trim() !== "on") return null
  const warning = sandboxTimeWarning(base)
  if (!warning)
    return {
      name: "sandbox-time",
      status: "ok",
      required: false,
      message: "Sandbox time is recorded for Settings (RUNNER_BLOB_TOKEN).",
    }
  return {
    name: "sandbox-time",
    status: "optional",
    required: false,
    message: warning,
    fix: "Set RUNNER_BLOB_TOKEN to a private Vercel Blob store's read-write token (docs/configuration.md).",
  }
}

/** `GET /health` on a Unix socket: only the status is read. */
export function socketHealth(
  path: string,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<number | null> {
  return new Promise((resolve) => {
    const req = request(
      { socketPath: path, path: "/health", timeout: timeoutMs },
      (res) => {
        res.resume()
        resolve(res.statusCode ?? null)
      }
    )
    req.on("timeout", () => req.destroy())
    req.on("error", () => resolve(null))
    req.end()
  })
}

/**
 * Whether the board app can open runs' files, diffs and artifacts here
 * (ABR-28). This process isn't Tailscale, so a runner that serves them
 * answers it 403. The `files` service and the `tailscale serve` mapping to it
 * are the host's, unseen here.
 * Null in a run's own check, whose environment has no runner settings to read.
 */
async function checkFiles(
  base: Env,
  succeeds: NonNullable<CheckDeps["succeeds"]>,
  askSocket: (path: string) => Promise<number | null>,
  exists: (path: string) => boolean
): Promise<CheckResult | null> {
  if (!base.RUNNER_MACHINE?.trim()) return null
  const listen = base.RUNNER_LISTEN?.trim() ?? ""
  const result = (
    status: CheckStatus,
    message: string,
    fix?: string
  ): CheckResult => ({
    name: "files",
    status,
    required: status === "missing",
    message,
    ...(fix ? { fix } : {}),
  })
  if (!listen || listen === "off") {
    if (!listen && exists("/run/ab-runner/runner.sock"))
      return result(
        "ok",
        "Files, diffs and the live view are served on systemd's socket."
      )
    return result(
      "optional",
      "Files and diffs aren't served from here, so the board app can't open them.",
      "To turn them on, follow “Files and diffs from the container” in docs/install.md."
    )
  }
  if (!parseBoardOrigin(base.RUNNER_BOARD_ORIGIN ?? ""))
    return result(
      "missing",
      "RUNNER_LISTEN is set without a valid RUNNER_BOARD_ORIGIN, so the runner can't start.",
      "Set RUNNER_BOARD_ORIGIN to the board app's exact HTTPS origin, such as https://board.example.com."
    )
  if (!listen.startsWith("unix:"))
    return result("ok", `Files and diffs are served on ${listen}.`)
  if (!(await succeeds(PEER_PYTHON, ["--version"], {})))
    return result(
      "missing",
      `${PEER_PYTHON} is missing, so the runner can't tell Tailscale from a run and refuses everyone.`,
      portableMode(base) ? imageFix("Python") : "Install python3."
    )
  const path = listen.slice("unix:".length)
  const status = await askSocket(path)
  if (status === null)
    return result(
      "optional",
      `Files and diffs are set up, but no runner answers on ${path}.`,
      "Start the runner (`docker compose up -d`), then check again."
    )
  if (status !== 403)
    return result(
      "missing",
      `The socket at ${path} answered this check with ${status}; it must refuse everyone but Tailscale.`,
      "Run the check as the runner's own user, not root. If it is, stop the container and check what made the socket."
    )
  return result(
    "ok",
    "Files and diffs are served, and refused to this check as they are to runs. On the host, `docker compose ps files` is healthy once the files service reaches them, and `tailscale serve status` must name that service's socket, never this one (docs/install.md)."
  )
}

/** Probe environment: strips `RUNNER_*` so runner secrets never reach tool CLIs. */
export function probeEnv(base: Env): Env {
  return Object.fromEntries(
    Object.entries(base).filter(([key]) => !key.startsWith("RUNNER_"))
  )
}

/** Only the exit status is used; CLI output can contain account or token data. */
export function commandSucceeds(
  command: string,
  args: string[],
  env: Env,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env: env as NodeJS.ProcessEnv,
      stdio: "ignore",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    })
    child.on("error", () => resolve(false))
    child.on("close", (code) => resolve(code === 0))
  })
}

function defaultHasDirEntries(dir: string): boolean {
  try {
    return readdirSync(dir).length > 0
  } catch {
    return false
  }
}

/** `--harnesses a,b` (or `--harnesses=a,b`) in `argv`; undefined when absent. */
export function harnessesArg(argv: readonly string[]): string[] | undefined {
  const at = argv.findIndex(
    (a) => a === "--harnesses" || a.startsWith("--harnesses=")
  )
  if (at < 0) return undefined
  const flag = argv[at]!
  const value = flag.includes("=")
    ? flag.slice(flag.indexOf("=") + 1)
    : argv[at + 1]
  const names = value && !value.startsWith("--") ? parseHarnesses(value) : []
  if (names.length === 0)
    throw new Error("--harnesses needs names, e.g. --harnesses claude,codex")
  return names
}

/** Stands in for an unset `RUNNER_TEAM` in commands shown to a person. */
const NO_TEAM = "<team>"

function boardCli(env: Env): string[] {
  const boardUrl = env.BOARD_URL?.trim()
  if (boardUrl) {
    return localCli(boardUrl)
  }
  return boardCommand(env, env.RUNNER_TEAM?.trim() || NO_TEAM)
}

function hasChrome(
  home: string,
  env: Env,
  exists: (path: string) => boolean,
  hasDirEntries: (path: string) => boolean
): boolean {
  const explicit = env.AGENT_BROWSER_EXECUTABLE_PATH?.trim()
  if (explicit) return exists(explicit)
  const paths = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    join(home, ".config/google-chrome-for-testing"),
  ]
  if (paths.some((p) => exists(p))) return true
  const dirs = [
    join(home, ".agent-browser/browsers"),
    join(home, ".cache/ms-playwright"),
  ]
  return dirs.some((d) => hasDirEntries(d))
}

async function checkNode(
  succeeds: NonNullable<CheckDeps["succeeds"]>,
  env: Env,
  portable: boolean
): Promise<CheckResult> {
  const fix = portable
    ? imageFix("Node")
    : `Install Node ${NODE_MAJOR} LTS and make it the first \`node\` on PATH (~/.local/bin or /usr/local/bin).`
  if (!(await succeeds("node", ["--version"], env))) {
    return {
      name: "node",
      status: "missing",
      required: true,
      message: "node is missing or cannot run on PATH.",
      fix,
    }
  }
  if (!(await succeeds("node", ["-e", NODE_PROBE], env))) {
    return {
      name: "node",
      status: "missing",
      required: true,
      message: `node on PATH is not Node ${NODE_MAJOR}, which this repo requires.`,
      fix,
    }
  }
  return {
    name: "node",
    status: "ok",
    required: true,
    message: `Node ${NODE_MAJOR} is on PATH.`,
  }
}

async function checkPnpm(
  succeeds: NonNullable<CheckDeps["succeeds"]>,
  env: Env,
  portable: boolean
): Promise<CheckResult> {
  const ok = await succeeds("pnpm", ["--version"], env)
  if (!ok) {
    return {
      name: "pnpm",
      status: "missing",
      required: true,
      message: "pnpm is missing or cannot run on PATH.",
      fix: portable
        ? imageFix("pnpm")
        : "Install pnpm (`corepack enable` or `npm i -g --prefix ~/.local pnpm`) and ensure it is on PATH.",
    }
  }
  return {
    name: "pnpm",
    status: "ok",
    required: true,
    message: "pnpm is on PATH.",
  }
}

async function checkGit(
  succeeds: NonNullable<CheckDeps["succeeds"]>,
  env: Env,
  portable: boolean
): Promise<CheckResult> {
  if (!(await succeeds("git", ["--version"], env))) {
    return {
      name: "git",
      status: "missing",
      required: true,
      message: "git is missing or cannot run on PATH.",
      fix: portable ? imageFix("git") : "Install Git (`sudo apt install git`).",
    }
  }
  if (
    [
      "GIT_AUTHOR_NAME",
      "GIT_AUTHOR_EMAIL",
      "GIT_COMMITTER_NAME",
      "GIT_COMMITTER_EMAIL",
    ].every((key) => env[key]?.trim())
  )
    return {
      name: "git",
      status: "ok",
      required: true,
      message: "git is installed with identity configured in the environment.",
    }
  const hasName = await succeeds(
    "git",
    ["config", "--global", "--get", "user.name"],
    env
  )
  const hasEmail = await succeeds(
    "git",
    ["config", "--global", "--get", "user.email"],
    env
  )
  if (!hasName || !hasEmail) {
    return {
      name: "git",
      status: "missing",
      required: true,
      message: "git is installed but global user.name/user.email is not set.",
      fix: portable
        ? "Set GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME and GIT_COMMITTER_EMAIL in .env (see .env.example), then recreate the container."
        : 'Set `git config --global user.name "<name>"` and `git config --global user.email "<email>"`.',
    }
  }
  return {
    name: "git",
    status: "ok",
    required: true,
    message: "git is installed with global identity configured.",
  }
}

export async function checkBoardCli(
  succeeds: NonNullable<CheckDeps["succeeds"]>,
  base: Env,
  env: Env
): Promise<CheckResult> {
  const cli = boardCli(base)
  const bin = cli[0] ?? "vercel"
  const team = base.RUNNER_TEAM?.trim() || NO_TEAM
  const local = Boolean(base.BOARD_URL?.trim())
  const portable = portableMode(base)
  const fix = local
    ? "Start the local board (`pnpm board:local`) and ensure `BOARD_URL` matches it."
    : portable
      ? `${imageFix("The Vercel CLI")} ${execFix("vercel login")}`
      : `Install Vercel CLI (\`npm i -g --prefix ~/.local vercel\`) and sign in with \`vercel login\`, then verify \`vercel --scope ${team} board whoami\`.`

  if (!(await succeeds(bin, ["--version"], env))) {
    return {
      name: "board",
      status: "missing",
      required: true,
      message: `${bin} is missing or cannot run on PATH.`,
      fix,
    }
  }
  // A run's environment has no RUNNER_* variables: with no team there is no
  // sign-in to test, and `--scope <team>` would fail as if signed out (ABR-29).
  if (cli.includes(NO_TEAM)) {
    return {
      name: "board",
      status: "missing",
      required: true,
      message:
        "RUNNER_TEAM is not set, so the board sign-in could not be checked.",
      fix: "Set RUNNER_TEAM to the board's Vercel team slug and run the check again.",
    }
  }
  if (!(await succeeds(bin, [...cli.slice(1), "whoami"], env))) {
    return {
      name: "board",
      status: "missing",
      required: true,
      message: local
        ? "board CLI cannot reach the local BOARD_URL."
        : `board CLI is installed but not signed in for team ${team}.`,
      fix: local
        ? fix
        : portable
          ? execFix("vercel login")
          : `Run \`vercel login\` as this user, then verify \`vercel --scope ${team} board whoami\`.`,
    }
  }
  return {
    name: "board",
    status: "ok",
    required: true,
    message: local
      ? "board CLI reached the local BOARD_URL."
      : `board CLI is installed and signed in for team ${team}.`,
  }
}

export async function checkGh(
  succeeds: NonNullable<CheckDeps["succeeds"]>,
  env: Env,
  portable: boolean
): Promise<CheckResult> {
  const ghEnv = reviewGitHubEnv(env)
  if (!(await succeeds("gh", ["--version"], ghEnv))) {
    return {
      name: "gh",
      status: "missing",
      required: true,
      message: "gh is missing or cannot run on PATH.",
      fix: portable
        ? imageFix("gh")
        : "Install GitHub CLI (`sudo apt install gh`) and sign in with `gh auth login --hostname github.com --with-token`.",
    }
  }
  const ok = await succeeds(
    "gh",
    ["api", "--hostname", "github.com", "user", "--silent"],
    ghEnv
  )
  if (!ok) {
    return {
      name: "gh",
      status: "missing",
      required: true,
      message: "gh is installed but could not authenticate to github.com.",
      fix: portable
        ? execFix("gh auth login --hostname github.com")
        : "Sign in with a fine-grained token (Contents/Pull requests RW, Metadata/Checks/Actions R): `gh auth login --hostname github.com --with-token`.",
    }
  }
  return {
    name: "gh",
    status: "ok",
    required: true,
    message: "gh is installed and authenticated to github.com.",
  }
}

async function checkBrowser(
  succeeds: NonNullable<CheckDeps["succeeds"]>,
  env: Env,
  portable: boolean,
  home: string,
  exists: (path: string) => boolean,
  hasDirEntries: (path: string) => boolean
): Promise<CheckResult> {
  if (!(await succeeds("agent-browser", ["--version"], env))) {
    return {
      name: "agent-browser",
      status: "missing",
      required: true,
      message: "agent-browser is missing or cannot run on PATH.",
      fix: portable
        ? imageFix("agent-browser")
        : "Install agent-browser: `npm i -g --prefix ~/.local agent-browser && agent-browser install`.",
    }
  }
  if (!hasChrome(home, env, exists, hasDirEntries)) {
    return {
      name: "agent-browser",
      status: "missing",
      required: true,
      message: "agent-browser is installed but Chrome was not found.",
      fix: portable
        ? imageFix("Chromium")
        : "Download Chrome for agent-browser: `agent-browser install`.",
    }
  }
  return {
    name: "agent-browser",
    status: "ok",
    required: true,
    message: "agent-browser and Chrome are available.",
  }
}

async function checkBwrap(
  succeeds: NonNullable<CheckDeps["succeeds"]>,
  env: Env,
  required: boolean,
  portable: boolean
): Promise<CheckResult> {
  const ok = await succeeds("/usr/bin/bwrap", ["--version"], env)
  if (!ok) {
    return {
      name: "bwrap",
      status: required ? "missing" : "optional",
      required,
      message: required
        ? "/usr/bin/bwrap is missing or cannot run (required for codex, grok, antigravity)."
        : "/usr/bin/bwrap is not installed (needed only for boxed harnesses).",
      fix: portable
        ? "Bubblewrap ships in the image; per-run boxes also need the unconfined seccomp/AppArmor override in compose.yaml and RUNNER_PORTABLE=off, where the host allows them."
        : "Install Bubblewrap: `sudo apt install bubblewrap`.",
    }
  }
  return {
    name: "bwrap",
    status: "ok",
    required,
    message: "/usr/bin/bwrap is available.",
  }
}

export async function checkHarness(
  name: string,
  succeeds: NonNullable<CheckDeps["succeeds"]>,
  base: Env,
  env: Env
): Promise<CheckResult> {
  const portable = portableMode(base)
  if (name === "claude") {
    const cmd = base.RUNNER_CLAUDE_COMMAND?.trim() || "claude"
    if (!(await succeeds(cmd, ["--version"], env))) {
      return {
        name: "claude",
        status: "missing",
        required: true,
        message: `${cmd} is missing or cannot run on PATH.`,
        fix: portable
          ? imageFix("Claude Code")
          : "Install Claude Code: `curl -fsSL https://claude.ai/install.sh | bash`.",
      }
    }
    if (
      !(await succeeds(
        cmd,
        ["auth", "status"],
        base.RUNNER_CLAUDE_API_KEY
          ? { ...env, ANTHROPIC_API_KEY: base.RUNNER_CLAUDE_API_KEY }
          : env
      ))
    ) {
      return {
        name: "claude",
        status: "missing",
        required: true,
        message: "claude is installed but not signed in.",
        fix: portable
          ? execFix("claude")
          : "Sign in as this user: run `claude` and complete login.",
      }
    }
    return {
      name: "claude",
      status: "ok",
      required: true,
      message: "claude is installed and signed in.",
    }
  }

  if (name === "codex") {
    const cmd = base.RUNNER_CODEX_COMMAND?.trim() || "codex"
    if (!(await succeeds(cmd, ["--version"], env))) {
      return {
        name: "codex",
        status: "missing",
        required: true,
        message: `${cmd} is missing or cannot run on PATH.`,
        fix: portable
          ? imageFix("Codex")
          : "Install Codex: `npm i -g --prefix ~/.local @openai/codex`.",
      }
    }
    if (!(await succeeds(cmd, ["login", "status"], env))) {
      return {
        name: "codex",
        status: "missing",
        required: true,
        message: "codex is installed but not signed in.",
        fix: portable
          ? execFix("codex login --device-auth")
          : "Sign in as this user: `codex login --device-auth`.",
      }
    }
    return {
      name: "codex",
      status: "ok",
      required: true,
      message: "codex is installed and signed in.",
    }
  }

  if (name === "antigravity") {
    const cmd = base.RUNNER_ANTIGRAVITY_COMMAND?.trim() || "agy"
    if (!(await succeeds(cmd, ["--version"], env))) {
      return {
        name: "antigravity",
        status: "missing",
        required: true,
        message: `${cmd} is missing or cannot run on PATH.`,
        fix: portable
          ? imageFix("The Antigravity CLI")
          : "Install Antigravity CLI: `curl -fsSL https://antigravity.google/cli/install.sh | bash`.",
      }
    }
    if (!(await succeeds(cmd, ["login", "--status"], env))) {
      return {
        name: "antigravity",
        status: "missing",
        required: true,
        message: "agy is installed but not signed in.",
        fix: portable
          ? execFix("agy login --no-browser")
          : "Sign in as this user: `agy login --no-browser`.",
      }
    }
    return {
      name: "antigravity",
      status: "ok",
      required: true,
      message: "agy is installed and signed in.",
    }
  }

  if (name === "grok") {
    if (!(await succeeds("grok", ["--version"], env))) {
      return {
        name: "grok",
        status: "missing",
        required: true,
        message: "grok is missing or cannot run on PATH.",
        fix: portable
          ? `${imageFix("Grok Build")} ${execFix("grok login --device-code")}`
          : "Install Grok Build: `npm i -g --prefix ~/.local @xai-official/grok && grok login --device-code`.",
      }
    }
    return {
      name: "grok",
      status: "ok",
      required: true,
      message: "grok is installed (run a scratch prompt to verify sign-in).",
    }
  }

  return {
    name,
    status: "missing",
    required: true,
    message: `unknown harness "${name}".`,
    fix: "Use claude, codex, antigravity, or grok in RUNNER_HARNESSES.",
  }
}

/** A harness this machine or run doesn't enable never fails the check. */
function notEnabled(result: CheckResult): CheckResult {
  return {
    ...result,
    required: false,
    status: result.status === "ok" ? "ok" : "optional",
    message: `${result.message} Not enabled here.`,
  }
}

async function checkDocker(
  succeeds: NonNullable<CheckDeps["succeeds"]>,
  env: Env
): Promise<CheckResult> {
  if (!(await succeeds("docker", ["--version"], env))) {
    return {
      name: "docker",
      status: "optional",
      required: false,
      message:
        "docker is not installed (optional; runner wrapper uses preloaded images only).",
    }
  }
  const ok = await succeeds("docker", ["info"], env)
  return {
    name: "docker",
    status: ok ? "ok" : "optional",
    required: false,
    message: ok
      ? "docker is available (runner wraps calls for preloaded images only)."
      : "docker is installed but daemon is unavailable for this user (optional; expected on linux1, D43).",
  }
}

function checkBypassPolicy(base: Env): CheckResult {
  const stored = BYPASS_ENV_KEYS.filter((key) => Boolean(base[key]?.trim()))
  if (stored.length > 0) {
    return {
      name: "d20-bypass",
      status: "missing",
      required: true,
      message: `deployment bypass secret must not be stored in env (${stored.join(", ")}).`,
      fix: "Unset the env var; read the D20 bypass secret only at use via `vercel curl`.",
    }
  }
  return {
    name: "d20-bypass",
    status: "ok",
    required: true,
    message:
      "no stored bypass secret in env; read at use via `vercel curl` (D20).",
  }
}

/** Checks every tool and sign-in a runner host needs, without printing secrets. */
export async function checkEnvironment(
  base: Env,
  deps: CheckDeps = {}
): Promise<EnvironmentReport> {
  const succeeds = deps.succeeds ?? commandSucceeds
  const exists = deps.exists ?? existsSync
  const hasDirEntries = deps.hasDirEntries ?? defaultHasDirEntries
  const env = probeEnv(base)
  const home = env.HOME?.trim() || homedir()
  const enabled = [
    ...new Set(deps.harnesses ?? parseHarnesses(base.RUNNER_HARNESSES)),
  ]
  // The other standard harnesses are reported, but nobody enabled them here.
  const others = STANDARD_HARNESSES.filter((h) => !enabled.includes(h))
  const portable = portableMode(base)
  const needsBwrap = !portable && enabled.some((h) => BOXED_HARNESSES.has(h))

  const results: (CheckResult | CheckResult[] | null)[] = await Promise.all([
    checkNode(succeeds, env, portable),
    checkPnpm(succeeds, env, portable),
    checkGit(succeeds, env, portable),
    checkBoardCli(succeeds, base, env),
    checkGh(succeeds, env, portable),
    checkBrowser(succeeds, env, portable, home, exists, hasDirEntries),
    checkBwrap(succeeds, env, needsBwrap, portable),
    ...enabled.map((h) => checkHarness(h, succeeds, base, env)),
    ...others.map(async (h) =>
      notEnabled(await checkHarness(h, succeeds, base, env))
    ),
    checkDocker(succeeds, env),
    // Other machines and containers (AB-158): reachable, and how keys reach them.
    checkEndpoints(base, env, succeeds),
    Promise.resolve(checkBypassPolicy(base)),
    Promise.resolve(
      checkCheckout(base, home, deps.checkout ?? RUNNER_CHECKOUT)
    ),
    Promise.resolve(checkSandboxTime(base)),
    checkFiles(base, succeeds, deps.askSocket ?? socketHealth, exists),
  ])

  const flat = results.flat().filter((r): r is CheckResult => r !== null)
  const ok = flat.every((r) => !r.required || r.status === "ok")
  return { ok, results: flat }
}

/** Formats the report as one line per tool, with exact fixes for missing items. */
export function formatEnvironmentReport(report: EnvironmentReport): string {
  const width = Math.max(...report.results.map((r) => r.name.length), 8)
  const lines = report.results.map((r) => {
    const tag = r.status.padEnd(8)
    const name = r.name.padEnd(width)
    const line = `${tag} ${name}  ${r.message}`
    return r.fix ? `${line}\n${" ".repeat(width + 11)}fix: ${r.fix}` : line
  })
  const missing = report.results.filter(
    (r) => r.required && r.status !== "ok"
  ).length
  lines.push(
    report.ok
      ? "All required tools and sign-ins are ready."
      : `${missing} required check(s) failed.`
  )
  return lines.join("\n")
}
