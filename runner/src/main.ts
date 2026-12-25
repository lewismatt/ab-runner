/**
 * `pnpm --filter @ab-runner/runner start`: the runner service. systemd runs
 * it as the agent user (`runner/systemd/ab-runner.service`). The hosted
 * Daemon trial runs in Sandbox-only mode.
 */
import { createServer } from "node:http"
import { userInfo } from "node:os"
import { existsSync } from "node:fs"
import { reserve, spendStore } from "./spend"
import { sandboxAdapters } from "./sandbox/adapters"
import { SandboxHost } from "./sandbox/host"
import { dockerExecutor } from "./endpoints/docker"
import type { Executor } from "./endpoints/executor"
import { sshExecutor, sshVia } from "./endpoints/ssh"
import { addSandboxTime, monthStore } from "./sandbox/usage"
import { billing, findEndpoint } from "@ab-runner/protocol/runs/endpoints"
import {
  blobUsageStore,
  readAntigravityUsage,
  readClaudeUsage,
  readCodexUsage,
} from "./usage"
import { antigravityModels, claudeModels, codexModels } from "./harness/models"
import { antigravityAdapter } from "./harness/antigravity"
import { claudeAdapter } from "./harness/claude"
import { codexAdapter } from "./harness/codex"
import { grokAdapter } from "./harness/grok"
import { cliClaims, createTeamHandle, RunnerBoard, sdkClaims } from "./board"
import { blobClaimStore } from "./board/claim-store"
import { CLAIM_TIMEOUT_MS } from "./board/claims"
import { loadConfig } from "./config"
import { drainDeadlineMs, machineShuttingDown } from "./shutdown"
import { prepareTools } from "./tools"
import { prepareWorktree } from "./worktree"
import { execFile, execWithTimeout } from "./exec"
import {
  checkEnvironment,
  checkoutInsideRepos,
  formatEnvironmentReport,
  harnessesArg,
  RUNNER_CHECKOUT,
  sandboxTimeWarning,
} from "./check"
import { ghPrOpen } from "./github"
import { signInCheck } from "./sign-ins"
import { mergeIO } from "./merge"
import { DEFAULT_PRUNE_TIMEOUT_MS, Runner, RUNNER_VERSION } from "./runner"
import { blobSink, dirSink, Transcripts } from "./transcripts"
import { startRunnerServer, type RunningWebServer } from "./web/server"

if (process.argv.includes("--version")) {
  console.log(RUNNER_VERSION)
  process.exit(0)
}

if (process.argv.includes("--check")) {
  const report = await checkEnvironment(process.env, {
    harnesses: harnessesArg(process.argv),
  })
  console.log(formatEnvironmentReport(report))
  process.exit(report.ok ? 0 : 1)
}

const config = loadConfig(process.env)
if (checkoutInsideRepos(RUNNER_CHECKOUT, config.reposDir))
  console.log(
    `warning: the runner runs from ${RUNNER_CHECKOUT}, inside ${config.reposDir}, where boxed runs write their clones' .git; move it to a checkout of its own (docs/install.md)`
  )
if (config.web?.listen.kind !== "systemd")
  console.log("systemd socket not supplied, skipping activation")
const serviceUser = (() => {
  try {
    return userInfo().username
  } catch {
    return undefined // a uid absent from /etc/passwd, as in a container run with --user
  }
})()
if (serviceUser !== "agent")
  console.log("agent account not selected, using current service user")
if (process.env.RUNNER_PORTABLE === "on")
  console.log(
    "portable mode: per-run bubblewrap boxes off, the container is the isolation boundary"
  )
else if (!existsSync("/usr/bin/bwrap"))
  console.log("bwrap unavailable, boxed harnesses will not start")
delete process.env.LISTEN_PID
delete process.env.LISTEN_FDS
delete process.env.LISTEN_FDNAMES
// The config holds it now; no probe or CLI needs the store's token (ABR-02).
delete process.env.BLOB_READ_WRITE_TOKEN

const team = createTeamHandle(process.env, config.team, config.sandboxOnly)
const useBlobClaims =
  config.sandboxOnly &&
  !process.env.BOARD_URL &&
  config.transcripts?.kind === "blob"
const board = new RunnerBoard(team, {
  profile: config.profile,
  claims: useBlobClaims
    ? sdkClaims(team, {
        store: blobClaimStore(
          (config.transcripts as { kind: "blob"; token: string }).token,
          config.machine
        ),
        log: (line) => console.log(line),
      })
    : cliClaims(
        config.boardCli,
        config.sandboxOnly && !process.env.BOARD_URL
          ? (command, args) =>
              execFile(command, args, {
                timeoutMs: CLAIM_TIMEOUT_MS,
                env: {
                  // vb must use the same user token as the SDK and the Sandbox CLI.
                  VERCEL: "",
                  VERCEL_OIDC_TOKEN: "",
                  VERCEL_OIDC_TOKEN_FILE: "",
                  BOARD_TOKEN: config.sandbox!.brokered.vercel!,
                },
              })
          : undefined
      ),
})

const transcripts = new Transcripts({
  push: config.endpoint.output === "push",
  dir: config.logDir,
  sink:
    config.transcripts?.kind === "blob"
      ? blobSink(config.transcripts.token)
      : config.transcripts?.kind === "dir"
        ? dirSink(config.transcripts.dir)
        : null,
  labelReply: (id, labels) => board.labelMessage(id, labels),
  log: (line) => console.log(line),
})
if (!transcripts.configured)
  console.log(
    "transcripts: no store configured (RUNNER_BLOB_TOKEN); finished logs stay on this machine"
  )
const sandboxWarning =
  config.transcripts?.kind === "blob" ? null : sandboxTimeWarning(process.env)
if (sandboxWarning) console.log(`warning: ${sandboxWarning}`)

// Match the launch boundary, keeping runner credentials out of metadata probes.
const probeEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("RUNNER_"))
)
const claude = claudeAdapter({
  paid: config.endpoint.claudeCents
    ? {
        key: process.env.RUNNER_CLAUDE_API_KEY!.trim(),
        cents: config.endpoint.claudeCents,
      }
    : undefined,
  command: config.claudeCommand,
  model: config.claudeModel,
})
const codex = codexAdapter({
  command: config.codexCommand,
  model: config.codexModel,
})
const antigravity = antigravityAdapter({
  command: config.antigravityCommand,
  model: config.antigravityModel,
})
claude.models = () =>
  claudeModels(
    config.claudeCommand,
    {
      ...claude.env(probeEnv),
      ...(config.sandboxOnly
        ? { CLAUDE_CODE_OAUTH_TOKEN: config.sandbox!.claudeLogin }
        : {}),
    },
    config.claudeModel
  )
codex.models = () =>
  codexModels(config.codexCommand, codex.env(probeEnv), config.codexModel)
antigravity.models = () =>
  antigravityModels(
    config.antigravityCommand,
    antigravity.env(probeEnv),
    config.antigravityModel
  )
// Other machines over SSH and containers (AB-158): one executor each, the CLIs there by plain name.
const executors: Record<string, Executor> = Object.fromEntries(
  config.remotes.map((remote) => [
    remote.endpoint.environment,
    "ssh" in remote
      ? sshExecutor(remote.ssh, { env: process.env })
      : dockerExecutor(remote.docker, { env: process.env }),
  ])
)
const remoteAdapters = [
  claudeAdapter({ command: "claude", model: config.claudeModel }),
  codexAdapter({ command: "codex", model: config.codexModel }),
  grokAdapter(),
  antigravityAdapter({ command: "agy", model: config.antigravityModel }),
]
// Another machine reports its own models, asked over SSH; a container's are its image's,
// which the machine's own catalog stands in for, as the Sandbox's does.
const discoverEndpoint = Object.fromEntries(
  config.remotes.flatMap((remote) => {
    if (!("ssh" in remote)) return []
    const via = sshVia(remote.ssh)
    const discover = (harness: string) =>
      harness === "claude"
        ? claudeModels("claude", probeEnv, config.claudeModel, via)
        : harness === "codex"
          ? codexModels("codex", probeEnv, config.codexModel, via)
          : harness === "antigravity"
            ? antigravityModels("agy", probeEnv, config.antigravityModel, via)
            : Promise.resolve({})
    return [[remote.endpoint.environment, discover]]
  })
)
const gitHubEnv = config.sandboxOnly
  ? { ...process.env, GH_TOKEN: config.sandbox!.brokered.github }
  : process.env
const runner: Runner = new Runner({
  executors,
  remoteAdapters,
  discoverEndpoint,
  endpoint: config.endpoint,
  endpoints: config.endpoints,
  servesFiles: Boolean(config.web) && config.endpoint.output === "push",
  reservePaid: async (harness, environment) => {
    const endpoint = findEndpoint({ endpoints: config.endpoints }, environment)
    if (!endpoint) return false
    const price = billing(endpoint, harness)
    if (price.billing === "subscription") return true
    // Paid with no budget declared: refused, never run free (AB-152).
    const { cents } = price
    if (!cents) return false
    if (config.transcripts?.kind !== "blob") return false
    const { capCents } = await runner.refresh()
    return reserve(spendStore(config.transcripts.token), capCents, cents)
  },
  board,
  readCodexUsage: config.sandboxOnly
    ? undefined
    : () => readCodexUsage(config.codexCommand, probeEnv),
  // A paid Claude endpoint has no plan limits, and the probe would bill it.
  readClaudeUsage:
    config.sandboxOnly || config.endpoint.claudeCents
      ? undefined
      : () => readClaudeUsage(config.claudeCommand, claude.env(probeEnv)),
  readAntigravityUsage: config.sandboxOnly
    ? undefined
    : () =>
        readAntigravityUsage(
          config.antigravityCommand,
          antigravity.env(probeEnv)
        ),
  usageStore:
    config.transcripts?.kind === "blob"
      ? blobUsageStore(config.transcripts.token)
      : undefined,
  machine: config.machine,
  adapters: config.sandboxOnly
    ? [claude, codex]
    : [claude, codex, grokAdapter(), antigravity],
  sandbox: config.sandbox
    ? {
        host: new SandboxHost(config.sandbox),
        adapters: sandboxAdapters(
          { claude, codex },
          { claude: config.claudeModel, codex: config.codexModel }
        ),
        recordTime:
          config.transcripts?.kind === "blob"
            ? (time) =>
                addSandboxTime(
                  monthStore((config.transcripts as { token: string }).token),
                  time
                )
            : undefined,
      }
    : undefined,
  harnesses: config.harnesses,
  appPrincipal: config.appPrincipal,
  team: config.team,
  acceptOwnUser: config.acceptOwnUser,
  logDir: config.logDir,
  reposDir: config.reposDir,
  leaseSeconds: 3600,
  renewMs: 15 * 60_000,
  idleMs: config.idleMinutes * 60_000,
  failedCallLimits: config.failedCallLimits,
  killGraceMs: 10_000,
  prepareWorktree: (plan) => prepareWorktree(plan),
  checkSignIns: signInCheck({ env: process.env, logDir: config.logDir }),
  ...(config.toolsRepo
    ? {
        prepareTools: () =>
          prepareTools({ reposDir: config.reposDir, repo: config.toolsRepo! }),
      }
    : {}),
  // AB-86: containers a run started, and the package store, are tidied too.
  // Bounded, so a hung daemon or store can't hold up a run's finish or new runs (AB-86).
  docker: execWithTimeout(2 * 60_000),
  pruneStore: () =>
    execFile("pnpm", ["store", "prune"], {
      timeoutMs: DEFAULT_PRUNE_TIMEOUT_MS,
    }),
  transcripts,
  // AB-116: whether a review's PR is still open, for the WIP limit.
  prOpen: ghPrOpen(gitHubEnv),
  // ABR-31: merging the PRs admins approve in the app.
  mergeIO: mergeIO(gitHubEnv),
  log: (line) => console.log(line),
})

let web: RunningWebServer | null = null
if (config.web) {
  web = await startRunnerServer(config.web.listen, {
    machine: config.machine,
    version: RUNNER_VERSION,
    logDir: config.logDir,
    reposDir: config.reposDir,
    boardOrigin: config.web.boardOrigin,
    // Files, diffs and artifacts only: a push machine takes no controls (ABR-28).
    readOnly: config.web.listen.kind === "unix",
    state: () => runner.state(),
    controlLogin: process.env.RUNNER_CONTROL_LOGIN?.trim().toLowerCase(),
    control: (id, input) => runner.control(id, input),
    activeLog: (runId) => runner.activeLog(runId),
    log: (line) => console.log(line),
  })
  const where =
    config.web.listen.kind === "systemd"
      ? `systemd socket (fd ${config.web.listen.fd})`
      : config.web.listen.kind === "unix"
        ? `${config.web.listen.path} (read-only)`
        : `127.0.0.1:${web.port}`
  console.log(`web server listening on ${where} for ${config.web.boardOrigin}`)
}

// Shutting down (AB-78). SIGTERM (`systemctl stop`/`restart`) and SIGINT drain:
// no new run starts, and the runs going end their own way before the runner
// exits. SIGUSR2 (`runner/scripts/restart --now`), a second SIGINT, or a
// machine shutdown stop the runs at once instead, settling them on the board.
let exiting: Promise<void> | null = null
function exit(work: Promise<void>) {
  exiting ??= work.then(
    () => process.exit(0),
    (error) => {
      console.error(error)
      process.exit(1)
    }
  )
}
function stopNow(why: string, reason = "the runner was stopped at once") {
  console.log(`${why}: stopping runs now and settling them on the board`)
  // During a drain this ends its runs, the drain resolves, and its own exit follows.
  exit(runner.stop(reason).then(() => web?.close()))
}
let draining = false
async function drainThenExit(signal: string) {
  if (config.graceMs) {
    const grace = config.graceMs
    setTimeout(() => stopNow("drain deadline"), drainDeadlineMs(grace)).unref()
    setTimeout(() => process.exit(1), grace).unref()
  }
  const drain = runner.drain()
  if (await machineShuttingDown())
    return stopNow(`${signal} (machine shutting down)`, "the machine shut down")
  console.log(`${signal}: draining, the runner exits once its runs end`)
  exit(drain.then(() => runner.stop()).then(() => web?.close()))
}
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (!draining) {
      draining = true
      void drainThenExit(signal)
    } else if (signal === "SIGINT") stopNow("second SIGINT")
  })
}
process.on("SIGUSR2", () => stopNow("SIGUSR2"))

console.log(`agent-board runner on ${config.machine} as ${config.profile}`)
if (config.healthPort)
  createServer((request, response) => {
    response.writeHead(request.url === "/health" ? 200 : 404).end()
  }).listen(config.healthPort, "127.0.0.1")
await runner.start()
