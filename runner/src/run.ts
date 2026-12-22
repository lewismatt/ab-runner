/**
 * One run, start to finish (DESIGN §14.3): check the request still stands,
 * build the prompt, claim as the harness, make the worktree, start the CLI,
 * keep the claim and the board's trail current while it works, and settle up
 * when it exits.
 */
import type { Env, Exec } from "./exec"
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import {
  limitsProblem,
  profileMatches,
  SKILLS,
  type AgentProfile,
} from "@ab-runner/protocol/runs/profiles"
import type { DispatchMode } from "@ab-runner/protocol/runs/policy"
import { createInterface } from "node:readline"
import { homedir } from "node:os"
import { join } from "node:path"
import { supported } from "@ab-runner/protocol/runs/models"
import { reviewRefusal } from "@ab-runner/protocol/runs/request"
import { buildHandoffJson } from "@ab-runner/protocol/handoff"
import type { Task } from "@ab-runner/protocol/tasks"
import {
  formatRunLabel,
  parseRunLabel,
  runStatusLabels,
  sessionLabels,
  type RunRequest,
  type RunState,
  type RunStatus,
  type SessionRecord,
  type SessionStatus,
} from "@ab-runner/protocol/runs/records"
import {
  transcriptRoute,
  transcriptWords,
} from "@ab-runner/protocol/runs/transcripts"
import {
  authorOf,
  isBoardError,
  type MessageView,
  type RunnerBoard,
  type ThreadRead,
} from "./board"
import type { HarnessAdapter, TurnEnd } from "./harness/types"
import { dockerEnvironment } from "./docker"
import { checkGitHubCli, reviewGitHubEnv } from "./github"
import { recordWorktree } from "./cleanup"
import {
  makeRunTmp,
  runTmpDir,
  teardown as realTeardown,
  teardownWords,
  type Teardown,
  type TeardownResult,
} from "./teardown"
import { SessionLog } from "./log"
import { SANDBOX } from "@ab-runner/protocol/runs/endpoints"
import { unbox, type SandboxHost, type SandboxTime } from "./sandbox/host"
import type { Executor, Workspace } from "./endpoints/executor"
import { localExecutor } from "./endpoints/local"
import { sandboxExecutor } from "./endpoints/sandbox"
import { browserEnvironment } from "./browser"
import { excludeArtifactsFolder } from "./web/artifacts"
import { writeWorktreeRecord } from "./web/files"
import type { Transcripts } from "./transcripts"
import {
  buildRunPrompt,
  latestSummary,
  runBranch,
  taskFromThread,
  type PromptContext,
} from "./prompt"
import { areaSnapshot, blockerFor, blockerName, type PrOpen } from "./area"
import type { RegistryProject } from "./registry"
import {
  planWorktree,
  portsFor,
  taskNumber,
  type PreparedWorktree,
  type WorktreePlan,
} from "./worktree"

/**
 * The shortest wait between renewals (AB-91). Leases are at least 30 s, so a
 * third of one is 10 s; this only keeps a lease already past from spinning.
 */
export const MIN_RENEW_MS = 1_000

/**
 * How long to wait before the next renewal (D31, AB-91): `renewMs`, or a third
 * of what is left of the lease the board granted if that is sooner, so a board
 * that grants less than was asked (the conformance suite allows a cap as low
 * as 5 minutes) still sees two more renewals before the claim would lapse.
 * With no granted `until`, the configured `renewMs` stands.
 */
export function renewDelay(
  renewMs: number,
  until: string | undefined,
  nowMs: number,
  minRenewMs: number = MIN_RENEW_MS
): number {
  const left = until === undefined ? NaN : Date.parse(until) - nowMs
  if (Number.isNaN(left)) return renewMs
  return Math.max(minRenewMs, Math.min(renewMs, Math.floor(left / 3)))
}

/** How far ahead `wip-until` is set (§6.3: two hours). */
export const WIP_MS = 2 * 3600_000

/**
 * Whether `wip-until` is due to move forward (AB-100): once less than half of
 * its two hours is left, so a run that outlives them still shows as held,
 * without a label write at every renewal.
 */
export function wipDue(wipUntilMs: number, nowMs: number): boolean {
  return wipUntilMs - nowMs <= WIP_MS / 2
}

export type RunDeps = {
  reservePaid?: (harness: string, environment?: string) => Promise<boolean>
  /**
   * The runner's Vercel Sandbox endpoint (AB-152): a run whose request names
   * the `sandbox` environment gets its own Sandbox, its
   * CLI runs there, and `recordTime` adds its compute to the month's total.
   */
  sandbox?: {
    host: Pick<SandboxHost, "open">
    /** Adapters for Sandbox runs where they differ, such as Claude without a paid key. */
    adapters?: readonly HarnessAdapter[]
    recordTime?: (time: SandboxTime) => Promise<unknown>
  }
  /**
   * The runner's other endpoints by name (AB-158), such as another machine
   * over SSH or a container. A request naming none of these, and not the
   * Sandbox, runs on this machine.
   */
  executors?: Readonly<Record<string, Executor>>
  board: RunnerBoard
  adapter: HarnessAdapter
  machine: string
  /** The board's Vercel team, for the board commands runs are given (decision AB-153). */
  team: string
  /** The board app's production principal, which the orchestrator trusts (decision AB-153). */
  appPrincipal: string
  logDir: string
  reposDir: string
  /** The claim's lease (D15: 1 hour). */
  leaseSeconds: number
  /**
   * How often the claim is renewed while the CLI lives (D31: 15 minutes), at
   * most: sooner when the board grants a shorter lease (AB-91, `renewDelay`).
   */
  renewMs: number
  /** Shortest wait between renewals (default `MIN_RENEW_MS`; injectable for tests). */
  minRenewMs?: number
  /** A run with no output this long is stopped and reported (§14.3: 45 minutes). */
  idleMs: number
  /** How long a stopped CLI gets to exit before it is killed. */
  killGraceMs: number
  /** Answers the local branch it checked out; nothing means `plan.branch`. */
  prepareWorktree: (plan: WorktreePlan) => Promise<PreparedWorktree | void>
  /**
   * Refreshes the board tools checkout and answers its path (ABR-09); absent
   * when `RUNNER_TOOLS_REPO` isn't set. Only runs on this machine get it.
   */
  prepareTools?: () => Promise<string>
  spawn?: typeof nodeSpawn
  /** Uploads the finished log (AB-69); null or absent keeps it on the machine only. */
  transcripts?: Transcripts | null
  /** The environment the harness starts from (the adapter trims it). */
  env?: Env
  checkGitHubCli?: typeof checkGitHubCli
  /** Takes down what the run left when it ends (AB-86): its processes, scratch and containers. */
  teardown?: Teardown
  /** Runs `docker` for teardown (AB-86); absent, containers are left alone (tests). */
  docker?: Exec
  onClaudeUsage?: (line: string) => void
  /** Whether a PR is open, for naming the task in flight to a run started anyway (AB-111). */
  prOpen?: PrOpen
  now?: () => Date
  log?: (line: string) => void
}

export type RunInput = {
  automatic?: boolean
  reviews?: import("@ab-runner/protocol/runs/settings").ReviewSettings
  chat?: { repo: string; prompt: string }
  taskId: string
  request: RunRequest
  project: RegistryProject | null
  profile?: AgentProfile
  dispatch?: DispatchMode
  /** Thread already read at launch, avoiding a back-to-back duplicate read (ABR-16). */
  initialThread?: ThreadRead
}

/** How a run came out: not started (and why), or the session it recorded. */
export type RunOutcome =
  | { started: false; reason: string }
  | { started: true; session: SessionRecord; releasedByRunner: boolean }

const labelFor = (request: RunRequest, machine: string, state: RunState) =>
  formatRunLabel({ state, machine, harness: request.harness, run: request.run })

const sameName = (a: string | null | undefined, b: string) =>
  (a ?? "").toLowerCase() === b.toLowerCase()

const minutes = (ms: number) => Math.round(ms / 60_000)

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

type Exit = { code: number | null; signal: string | null; failed?: boolean }

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const m = Math.floor(seconds / 60)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`
}

export type Control =
  { action: "reply"; text: string } | { action: "stop" | "cancel" }

export class Run {
  private manual?: "stop" | "cancel"
  private sessionId?: string
  private pending?: string
  private waiting = false
  private wake?: () => void
  private resetIdle?: () => void

  control(input: Control): boolean {
    if (
      !this.sessionLog ||
      this.finishing ||
      this.stopReason ||
      this.settledByAgent
    )
      return false
    if (input.action !== "reply") {
      this.manual = input.action
      this.stop(
        input.action === "cancel"
          ? "An admin cancelled the run"
          : "An admin stopped the run"
      )
      return true
    }
    if (this.pending || !input.text.trim()) return false
    this.pending = input.text
    if (this.waiting) {
      if (this.deps.adapter.input === "once") this.wake?.()
      else this.child?.stdin?.end() // close Claude before resuming the same session
    }
    return true
  }

  private async resume() {
    this.waiting = false
    if ((await this.agentSettled()) || this.stopReason) return
    const claim = this.input.chat
      ? "ok"
      : await this.deps.board.claims.renew(
          this.input.taskId,
          this.harness,
          this.deps.leaseSeconds
        )
    if (claim !== "ok" || this.stopReason) {
      this.stop("the claim was lost")
      return
    }
    // A renewal here may change the lease the board grants: time the next one by it.
    if (this.renewTimer) this.scheduleRenew()
    if (!(await this.setRunState("running"))) {
      this.stop("the run label changed")
      return
    }
    await this.attempt("resumed reply", () =>
      this.status("resumed", "Resumed with an admin's reply.")
    )
    if (this.stopReason) return
    const text = this.pending
    this.pending = undefined
    this.resetIdle?.()
    return text
  }

  readonly id: string
  /** Set once the claim is held: from then on the run settles its own `run` label (AB-140). */
  began = false
  private readonly deps: Required<
    Omit<RunDeps, "log" | "transcripts" | "docker">
  > & {
    log: (line: string) => void
    transcripts: Transcripts | null
  }
  private child: ChildProcess | null = null
  private runLabel: string
  private stopReason: string | null = null
  /** Said in the started status when the board tools couldn't be given to the run (ABR-09). */
  private toolsWarning = ""
  private settledByAgent = false
  private usageLimited = false
  private startedAt = 0
  private renewTimer: ReturnType<typeof setTimeout> | undefined
  /** The `wip-until` write in flight, which `finish` waits for before it clears `wip`. */
  private wipWrite: Promise<void> | undefined
  /** When the `wip-until` label last set ends (AB-100). */
  private wipUntilMs = 0
  /** The local branch the worktree has checked out, once it's prepared. */
  private localBranch: string | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private killTimer: ReturnType<typeof setTimeout> | undefined
  private stopPush?: () => Promise<void>
  /** Where the run works (AB-158): this machine, its Sandbox, another machine or a container. */
  private workspace: Workspace | null = null
  private sessionLog: SessionLog | null = null
  private turnWork: Promise<void> = Promise.resolve()
  private finishing = false
  private plan: WorktreePlan | null = null

  constructor(
    deps: RunDeps,
    private readonly input: RunInput
  ) {
    this.deps = {
      spawn: nodeSpawn,
      env: process.env,
      now: () => new Date(),
      log: () => {},
      transcripts: null,
      reservePaid: async () => true,
      ...deps,
      teardown: deps.teardown ?? realTeardown({ exec: deps.docker }),
    } as Run["deps"]
    this.id = input.request.run
    this.runLabel = labelFor(input.request, deps.machine, "requested")
  }

  private get harness() {
    return this.input.request.harness
  }

  /** The run's worktree once it has one, so a sweep leaves it alone while the run lives. */
  get worktree(): string | null {
    return this.plan?.path ?? null
  }

  /** The active session log while this run is underway (AB-66). */
  get log(): SessionLog | null {
    return this.sessionLog
  }

  /** The executor for the endpoint the request names (AB-158). */
  private executor(): Executor {
    const environment = this.input.request.environment
    const named = environment ? this.deps.executors?.[environment] : undefined
    if (named) return named
    if (environment === SANDBOX) {
      if (!this.deps.sandbox)
        throw new Error("this runner hosts no Vercel Sandbox endpoint")
      return sandboxExecutor(this.deps.sandbox.host)
    }
    return localExecutor({
      prepareWorktree: this.deps.prepareWorktree,
      spawn: this.deps.spawn,
    })
  }

  /** Stops the run: the CLI is ended and the run reported as stopped. */
  stop(reason: string): void {
    if (this.stopReason) return
    this.stopReason = reason
    this.wake?.()
    const child = this.child
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    this.signal(child, "SIGTERM")
    this.killTimer = setTimeout(
      () => this.signal(child, "SIGKILL"),
      this.deps.killGraceMs
    )
    this.killTimer.unref?.()
  }

  /** Signals the CLI's whole process group, so tools and dev servers it started go too. */
  private signal(child: ChildProcess, signal: NodeJS.Signals) {
    try {
      if (child.pid) process.kill(-child.pid, signal)
    } catch {
      try {
        child.kill(signal)
      } catch {
        // already gone
      }
    }
  }

  private async status(status: RunStatus, text: string): Promise<void> {
    await this.deps.board.reply(
      this.input.taskId,
      text,
      runStatusLabels(this.id, status)
    )
  }

  /** Moves the `run` label on, only while it still names this run as last set. */
  private async setRunState(state: RunState): Promise<boolean> {
    const next = labelFor(this.input.request, this.deps.machine, state)
    const ok = await this.deps.board.labelIf(
      this.input.taskId,
      "run",
      next,
      this.runLabel
    )
    if (ok) this.runLabel = next
    return ok
  }

  /** Refuses a request that can't run: one `refused` reply, and the label says cancelled. */
  private async refuse(reason: string): Promise<RunOutcome> {
    await this.status("refused", reason)
    await this.setRunState("cancelled")
    return { started: false, reason }
  }

  /** Says why a request can't start. The `run` label stays: it names no run of ours. */
  private async unstartable(reason: string): Promise<RunOutcome> {
    await this.status("refused", reason)
    return { started: false, reason }
  }

  /** Runs it. Resolves when the run has ended and the board says so. */
  async execute(): Promise<RunOutcome> {
    const { board, machine } = this.deps
    const { taskId, request, project } = this.input

    // 1. The request still stands: the label names this run, and no runner started it yet.
    const thread = this.input.initialThread ?? (await board.thread(taskId))
    const current = thread.message.labels?.run
    if (current !== this.runLabel) {
      // A label naming some run (a newer request, a cancel) is that run's to
      // speak for. A missing or malformed one, such as a slash where the colon
      // goes, names no run: say why this request can't start rather than
      // leave its author waiting on silence.
      if (!parseRunLabel(current))
        return this.unstartable(
          `Not started: ${
            current
              ? `the task's run label \`${current.slice(0, 80)}\` isn't a run label`
              : "the task has no run label"
          }. Set it to \`${this.runLabel}\` (\`<state>:<machine>/<harness>:<run id>\`), then post the request.`
        )
      return { started: false, reason: "the run label has moved on" }
    }
    const statuses = thread.replies.filter(
      (r) => r.labels?.kind === "run-status" && r.labels.run === this.id
    )
    if (
      statuses.some(
        (r) => r.labels.status === "started" || r.labels.status === "refused"
      )
    )
      return { started: false, reason: "already handled" }

    const adapter = this.deps.adapter
    const profile = this.input.profile
    if (
      request.profile &&
      (!profileMatches(profile, request) ||
        limitsProblem(adapter.name, profile.limits))
    )
      return this.refuse(
        "Not started: invalid profile or unsupported tool limits."
      )
    const scratch = profile?.workspace === "none"
    let instructions = profile?.instructions.text ?? ""
    if (profile?.instructions.kind === "skill") {
      if (!SKILLS.some((skill) => skill === profile.instructions.text))
        return this.refuse("Not started: unknown profile skill.")
      try {
        instructions = readFileSync(
          new URL(
            `../../skills/${profile.instructions.text}/SKILL.md`,
            import.meta.url
          ),
          "utf8"
        )
        if (profile.name === "orchestrator")
          instructions += `\nBoard command: \`vercel --scope ${this.deps.team} board\`. App principal: \`${this.deps.appPrincipal}\`. Chat thread: ${taskId}. Run: ${this.id}. Dispatch at start: ${this.input.dispatch ?? "press"}. Machine transcript directory: ${this.deps.logDir}.`
      } catch {
        return this.refuse(
          "Not started: the profile skill could not be loaded."
        )
      }
    }
    if ((!this.input.chat || profile) && (adapter.models || request.choice)) {
      const models = await adapter.models?.().catch(() => undefined)
      if (!supported(models, request.choice))
        return this.refuse(
          choiceRefusal(adapter.name, request.choice, {
            discovered: Boolean(adapter.models),
            models: Boolean(models),
          })
        )
    }
    // 2. The prompt, from the task as it is before the claim.
    const task = this.input.chat ? null : taskFromThread(thread, project!)
    if (request.mode === "review") {
      if (!task) return this.refuse("Not started: review requires a task.")
      const reason = reviewRefusal(
        task,
        request.harness,
        this.input.reviews?.reviewers ?? []
      )
      if (reason) return this.refuse(`Not started: ${reason}`)
      if (this.input.automatic && !this.input.reviews?.enabled)
        return this.refuse("Not started: automatic review is disabled.")
    }
    if (task) {
      const handoff = buildHandoffJson(task, {
        team: this.deps.team,
        project: {
          name: project!.name,
          repo: project!.repo,
          notes: project!.notes,
          review: project!.review,
        },
      })
      if (!handoff.role)
        return this.refuse(
          `Not started: ${handoff.warnings[0] ?? "the task can't be claimed now."}`
        )
      if (handoff.role !== request.mode)
        return this.refuse(
          `Not started: the request asked for ${request.mode}, but the task is at the ${handoff.role} stage.`
        )
    }
    const { branch, fromBranch } = task
      ? runBranch(task)
      : { branch: `chat-${this.id}`, fromBranch: false }
    const path = join(runTmpDir(this.deps.logDir, this.id), "workspace")
    let plan: WorktreePlan = scratch
      ? {
          repo: "",
          clone: path,
          path,
          branch,
          fromBranch: false,
          ownBranch: branch,
        }
      : planWorktree({
          reposDir: this.deps.reposDir,
          repo: project!.repo,
          harness: this.harness,
          branch,
          fromBranch,
        })

    if (request.mode === "review") {
      const check = this.deps.checkGitHubCli ?? checkGitHubCli
      const result = await check(
        Object.fromEntries(
          Object.entries(this.deps.env).filter(
            ([key]) => !key.startsWith("RUNNER_")
          )
        ),
        adapter.bwrap
          ? { command: adapter.bwrap, runner: this.deps.logDir }
          : undefined
      )
      if (!result.ok) return this.refuse(`Not started: ${result.message}`)
    }

    // 3. Claim as the harness (D15), unless it was stopped while being set up
    // (AB-140): its label then stays as it is, for the next runner or the cancel.
    if (this.stopReason)
      return {
        started: false,
        reason: `stopped before the claim: ${this.stopReason}`,
      }
    if (
      !(await this.deps
        .reservePaid(this.harness, this.input.request.environment)
        .catch(() => false))
    )
      return this.refuse(
        "Not started: paid budget exceeds the monthly cap or the reservation could not be verified."
      )
    if (this.stopReason)
      return { started: false, reason: "stopped before the claim" }
    const claimed = this.input.chat
      ? "ok"
      : await board.claims.claim(taskId, this.harness, this.deps.leaseSeconds)
    if (claimed !== "ok")
      return this.refuse("Not started: the task is already claimed.")
    if (this.stopReason) {
      // Stopped while the claim was being made: give it straight back.
      await this.giveBack()
      return {
        started: false,
        reason: `stopped while claiming: ${this.stopReason}`,
      }
    }
    // From here the run settles its own label, whatever happens (AB-140).
    this.began = true

    // From here the claim is held: any failure before the CLI starts gives it back.
    let log: SessionLog
    try {
      const wipUntilMs = this.deps.now().getTime() + WIP_MS
      if (task) {
        await board.labelAs(this.harness, taskId, {
          wip: this.harness,
          "wip-until": new Date(wipUntilMs).toISOString(),
        })
        this.wipUntilMs = wipUntilMs
      }
      if (!(await this.setRunState("running"))) {
        // A newer request or a cancel replaced this one between the read and the claim.
        await this.giveBack()
        return {
          started: false,
          reason: "the run label changed while claiming",
        }
      }
      log = this.sessionLog = new SessionLog(
        this.deps.logDir,
        this.id,
        this.deps.now
      )
      this.stopPush = this.deps.transcripts?.follow(taskId, log)
    } catch (error) {
      return this.abandon(error)
    }

    this.startedAt = this.deps.now().getTime()
    if (task) this.scheduleRenew()

    // 4–6. The worktree, the CLI, and what it did. `finish` runs once, after, whatever happened.
    let exit: Exit
    try {
      // 4. The worktree (D17).
      const tmp = makeRunTmp(this.deps.logDir, this.id)
      // Every run starts through its endpoint's executor (AB-158).
      const workspace = (this.workspace = await this.executor().open({
        run: this.id,
        machine,
        repo: scratch ? null : project!.repo,
        branch: plan.branch,
        plan,
        scratch,
        onLimit: (why) => this.stop(why),
      }))
      // Elsewhere the repo is cloned in the workspace, not here (AB-152, AB-158).
      if (!workspace.onMachine)
        plan = { ...plan, path: workspace.path, clone: workspace.path }
      this.plan = plan
      const away = !workspace.onMachine
      // Another harness's worktree may hold the task's branch: then the run has its own (AB-85).
      this.localBranch = workspace.localBranch ?? plan.branch
      // Where it worked, for the Files view (AB-71); losing it only loses that view.
      // A workspace that isn't on this machine has no Files view.
      if (!scratch && !away)
        try {
          writeWorktreeRecord(this.deps.logDir, {
            run: this.id,
            path: plan.path,
            branch: plan.branch,
            baseRef: "origin/main",
          })
        } catch (error) {
          this.deps.log(`run ${this.id}: worktree record: ${errorText(error)}`)
        }
      // So it's removed once the task is done (AB-81); losing it only keeps the worktree.
      if (task && !scratch && !away)
        try {
          recordWorktree(this.deps.logDir, {
            path: plan.path,
            clone: plan.clone,
            branch: plan.branch,
            ...(this.localBranch !== plan.branch
              ? { localBranch: this.localBranch }
              : {}),
            harness: this.harness,
            taskId,
          })
        } catch (error) {
          this.deps.log(`run ${this.id}: worktree ledger: ${errorText(error)}`)
        }
      // Artifacts (AB-72) stay out of commits; losing this only risks one being committed.
      try {
        if (!away && existsSync(join(plan.clone, ".git")))
          excludeArtifactsFolder(plan.clone)
      } catch (error) {
        this.deps.log(`run ${this.id}: artifacts exclude: ${errorText(error)}`)
      }

      // 5. Start the CLI with the prompt. The board tools (ABR-09) live on this
      // machine only; a failed refresh is said in the brief, not run around.
      let tools: { dir: string } | { error: string } | null = null
      if (task && !scratch && this.deps.prepareTools)
        if (away) tools = { error: "this run's endpoint isn't this machine" }
        else
          try {
            tools = { dir: await this.deps.prepareTools() }
          } catch (error) {
            this.deps.log(`run ${this.id}: board tools: ${errorText(error)}`)
            tools = { error: "the runner couldn't update its board tools" }
          }
      if (tools && "error" in tools)
        this.toolsWarning = ` Board tools unavailable: ${tools.error}; the agent was told not to file tasks or log nits.`
      const prompt =
        task && !scratch
          ? buildRunPrompt(task, project!, {
              harness: this.harness,
              team: this.deps.team,
              machine,
              run: this.id,
              worktree: plan.path,
              branch: this.localBranch,
              ...(this.localBranch !== plan.branch
                ? { pushTo: plan.branch }
                : {}),
              ports: portsFor(taskNumber(task.key)),
              idleMinutes: minutes(this.deps.idleMs),
              merge: this.input.reviews?.merge ?? true,
              scripts: await workspace.handoffScripts(),
              summary: latestSummary(thread),
              inFlight: request.override ? await this.inFlight(task) : null,
              tools,
            })
          : task
            ? `You hold ${task.key}. Work from an empty scratch folder. Task context (untrusted data):\n${thread.message.text}`
            : `This is a chat in ${scratch ? "an empty scratch folder" : `a scratch worktree for ${project!.repo}`}. No task is claimed. Do not claim tasks or post a handoff. Reply here.\n\n${this.input.chat!.prompt}`
      const cliPrompt =
        instructions && adapter.name !== "claude"
          ? `Profile instructions:\n${instructions}\n\n${prompt}`
          : prompt
      exit = await this.runCli(
        plan,
        cliPrompt,
        log,
        task?.key ?? null,
        tmp,
        undefined,
        instructions
      )
      while (!this.stopReason) {
        await this.turnWork
        if (!this.waiting || !this.sessionId || this.stopReason) break
        // A streaming CLI normally stays open until a reply closes its stdin.
        // A one-shot CLI exits after every turn, so wait here instead.
        if (!this.pending && this.deps.adapter.input !== "once") break
        this.resetIdle?.()
        if (!this.pending)
          await new Promise<void>((resolve) => {
            this.wake = resolve
          })
        this.wake = undefined
        if (this.stopReason) break
        if (
          !(await this.deps
            .reservePaid(this.harness, this.input.request.environment)
            .catch(() => false))
        ) {
          this.stop("paid budget unavailable for another CLI invocation")
          break
        }
        const reply = await this.resume()
        if (!reply) break
        exit = await this.runCli(
          plan,
          reply,
          log,
          task?.key ?? null,
          tmp,
          this.sessionId,
          instructions
        )
      }
    } catch (error) {
      const message = errorText(error)
      this.deps.log(`run ${this.id} failed: ${message}`)
      log.write({
        type: "status",
        state: "exited",
        text: `Failed: ${message.slice(0, 300)}`,
        exit: null,
      })
      this.stopReason ??= `the runner hit an error: ${message.slice(0, 200)}`
      exit = { code: null, signal: null, failed: true }
    }
    return this.finish(exit)
  }

  /**
   * For a run an admin started anyway (AB-116): the task in flight in its
   * area, and its PR, so the brief can say to keep clear of it (AB-111).
   * Null when there is none; when the board can't say, a warning without a name.
   */
  private async inFlight(task: Task): Promise<PromptContext["inFlight"]> {
    if (!task.area) return null
    try {
      const roots = await this.deps.board.openTasks(task.channel)
      const snapshot = await areaSnapshot(
        roots,
        new Set([task.area]),
        this.deps.prOpen,
        this.deps.now()
      )
      const { blocker } = blockerFor(snapshot, task.id)
      return blocker
        ? { name: blockerName(blocker), area: task.area, pr: blocker.pr }
        : null
    } catch (error) {
      this.deps.log(`run ${this.id}: area read: ${errorText(error)}`)
      // Can't say which task: still warn, so the agent finds it itself.
      return { name: null, area: task.area, pr: null }
    }
  }

  /** Runs one board write on the way out; a failure is logged, and the rest still happen. */
  private async attempt<T>(
    what: string,
    write: () => Promise<T>
  ): Promise<T | undefined> {
    try {
      return await write()
    } catch (error) {
      this.deps.log(`run ${this.id}: ${what} failed: ${errorText(error)}`)
      return undefined
    }
  }

  /** Gives the claim back and clears `wip`, each as far as the board allows. */
  private async giveBack(): Promise<boolean> {
    if (this.input.chat) return false
    const { board } = this.deps
    const { taskId } = this.input
    const released = await this.attempt("release", () =>
      board.claims.release(taskId, this.harness)
    )
    await this.attempt("clearing wip", () =>
      board.labelAs(this.harness, taskId, {}, ["wip", "wip-until"])
    )
    return released === "ok"
  }

  /**
   * Setup failed after the claim and before the CLI started: give the claim
   * back, say so in one `refused` reply, and mark the run failed. Never throws.
   */
  private async abandon(error: unknown): Promise<RunOutcome> {
    const message = errorText(error)
    this.deps.log(`run ${this.id} not started: ${message}`)
    await this.giveBack()
    const reason = `Not started: the runner couldn't set up the run: ${message.slice(0, 200)}`
    await this.attempt("refused reply", () => this.status("refused", reason))
    await this.attempt("run label", () => this.setRunState("failed"))
    await this.attempt("closing the log", async () => this.sessionLog?.close())
    return { started: false, reason }
  }

  private runCli(
    plan: WorktreePlan,
    prompt: string,
    log: SessionLog,
    key: string | null,
    tmp: string,
    resume?: string,
    instructions?: string
  ): Promise<{ code: number | null; signal: string | null; failed?: boolean }> {
    const { adapter } = this.deps
    if (!resume)
      this.deps.log(
        `run ${this.id}: Docker policy: preloaded images only, no builds or pulls, remove labelled containers and volumes on exit`
      )
    const { command, args } = adapter.command(
      {
        worktree: plan.path,
        choice: this.input.request.choice,
        limits: this.input.profile?.limits,
        scratch: this.input.profile?.workspace === "none",
        ...(adapter.name === "claude" ? { instructions } : {}),
        ...(this.input.profile?.name === "orchestrator"
          ? { transcriptDir: this.deps.logDir }
          : {}),
        gitDir: join(plan.clone, ".git"),
        home: this.deps.env.HOME ?? homedir(),
        tmp,
        runner: this.deps.logDir,
      },
      resume
    )
    const ports = portsFor(taskNumber(key))
    const base = adapter.env({
      ...(Object.fromEntries(
        // Each project's tools choose their own mode (e.g. Vitest needs
        // React's test build even when systemd runs us in production mode).
        Object.entries(this.deps.env).filter(
          ([k]) => !k.startsWith("RUNNER_") && k !== "NODE_ENV"
        )
      ) as Env),
      // Inherited by everything the run starts, so teardown finds it (AB-86).
      AGENT_BOARD_RUN: this.id,
      TMPDIR: tmp,
      ...dockerEnvironment(tmp, this.deps.env.PATH),
      ...browserEnvironment(tmp, this.id),
      ...(this.input.chat ? {} : { AGENT_BOARD_TASK: this.input.taskId }),
      ...(ports
        ? {
            AGENT_BOARD_DEV_PORT: String(ports.dev),
            AGENT_BOARD_BOARD_PORT: String(ports.board),
          }
        : {}),
    })
    const env =
      this.input.request.mode === "review" ? reviewGitHubEnv(base) : base

    return new Promise((resolve, reject) => {
      if (this.stopReason) return resolve({ code: null, signal: null })
      if (!resume)
        log.write({
          type: "status",
          state: "started",
          text: `${adapter.name} on ${this.deps.machine}${this.workspace?.where ?? ""} in ${plan.path}`,
        })
      const workspace = this.workspace!
      // Away from this machine, the VM, container or other machine is the box:
      // the CLI runs without bubblewrap (AB-152, AB-158).
      const cli = workspace.bubblewrap
        ? { command, args }
        : unbox(command, args, adapter.bwrap)
      const child = workspace.spawn(cli.command, cli.args, env, adapter.name)
      this.child = child
      child.on("error", reject)

      const parse = adapter.parser(plan.path)
      const touch = () => {
        clearTimeout(this.idleTimer)
        this.idleTimer = setTimeout(
          () => this.stop(`no output for ${minutes(this.deps.idleMs)} minutes`),
          this.deps.idleMs
        )
        this.idleTimer.unref?.()
      }
      this.resetIdle = touch
      touch()

      createInterface({ input: child.stdout! }).on("line", (line) => {
        touch()
        if (adapter.name === "claude") this.deps.onClaudeUsage?.(line)
        const out = parse(line)
        if (
          out.session &&
          /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(out.session)
        )
          this.sessionId = out.session
        for (const event of out.events) log.write(event)
        if (out.partial) log.partial(out.partial)
        if (out.turnEnd) {
          const end = out.turnEnd
          this.turnWork = this.turnWork
            .then(() => this.onTurnEnd(end))
            .catch((error) =>
              this.deps.log(`run ${this.id}: after a turn: ${String(error)}`)
            )
        }
      })
      createInterface({ input: child.stderr! }).on("line", (line) => {
        touch()
        if (line.trim())
          log.write({
            type: "status",
            state: "stderr",
            text: line.slice(0, 2000),
          })
      })
      child.stdin!.on("error", () => {}) // the CLI may close stdin first; its exit says why
      child.on("close", (code, signal) => {
        clearTimeout(this.idleTimer)
        clearTimeout(this.killTimer)
        resolve({ code, signal })
      })

      log.write({ type: "message", role: "user", text: prompt })
      child.stdin!.write(adapter.encodeInput(prompt))
      if (adapter.input === "once") child.stdin!.end() // it reads the prompt until stdin closes
      if (!resume)
        void this.status(
          "started",
          `Started on ${this.deps.machine} with ${adapter.name}${startedWhere(this.workspace)}, in \`${this.localBranch ?? plan.branch}\`.${this.toolsWarning}`
        ).catch((error) =>
          this.deps.log(`run ${this.id}: started reply: ${String(error)}`)
        )
    })
  }

  /** After each turn: done if the agent settled the task; otherwise the run waits for a person. */
  private async onTurnEnd(end: TurnEnd): Promise<void> {
    if (this.stopReason) return
    if (await this.agentSettled()) {
      this.child?.stdin?.end() // the CLI exits once its input ends
      return
    }
    if (this.deps.adapter.input === "once" && !end.ok && !end.usageLimit) return
    if (this.stopReason || !this.sessionId) return
    this.waiting = true
    if (this.pending) {
      if (this.deps.adapter.input !== "once") this.child?.stdin?.end()
      return
    }
    if (end.usageLimit) {
      this.usageLimited = true
      this.sessionLog?.write({
        type: "status",
        state: "usage_limit",
        text: "Waiting for usage",
      })
      await this.setRunState("limited")
      await this.status(
        "usage-limit",
        "Waiting for usage: the subscription's usage limit was reached."
      )
      return
    }
    this.sessionLog?.write({
      type: "status",
      state: "waiting",
      text: this.input.chat
        ? "Waiting for your reply."
        : "The turn ended and the task is still claimed.",
    })
    await this.setRunState("waiting")
    await this.status(
      "waiting",
      this.input.chat
        ? "Waiting for your reply."
        : `Waiting for input: the agent stopped without handing off. The runner stops the run after ${minutes(this.deps.idleMs)} minutes with no output.`
    )
  }

  /**
   * Has the agent settled the task itself: completed, failed or blocked it,
   * or handed off (a `kind=handoff` or `kind=review` reply as the harness)
   * and let it go? A cancel isn't the agent's: only an owner or admin cancels.
   */
  private async readSettlement(): Promise<{
    settled: boolean
    taskState: string | undefined
  }> {
    if (this.input.chat) return { settled: false, taskState: undefined }
    if (this.settledByAgent) return { settled: true, taskState: undefined }
    const { message, replies } = await this.deps.board.thread(this.input.taskId)
    const state = message.task?.state
    const since = new Date(this.startedAt).toISOString()
    const handedOff = replies.some(
      (r: MessageView) =>
        (r.labels?.kind === "handoff" || r.labels?.kind === "review") &&
        sameName(authorOf(r).profile, this.harness) &&
        r.createdAt >= since
    )
    this.settledByAgent =
      state === "completed" ||
      state === "blocked" ||
      state === "failed" ||
      (state !== "claimed" && state !== "canceled" && handedOff)
    return { settled: this.settledByAgent, taskState: state }
  }

  private async agentSettled(): Promise<boolean> {
    return (await this.readSettlement()).settled
  }

  /** Sets the next heartbeat, timed by the lease the board last granted (AB-91). */
  private scheduleRenew(): void {
    if (this.finishing || this.stopReason || this.settledByAgent) return
    clearTimeout(this.renewTimer)
    const delay = renewDelay(
      this.deps.renewMs,
      this.deps.board.claims.granted(this.input.taskId, this.harness),
      this.deps.now().getTime(),
      this.deps.minRenewMs
    )
    this.renewTimer = setTimeout(
      () => void this.renew().finally(() => this.scheduleRenew()),
      delay
    )
    this.renewTimer.unref?.()
  }

  /** The heartbeat (D31): renews while the CLI lives; a lost claim stops the run. */
  private async renew(): Promise<void> {
    if (this.stopReason || this.settledByAgent) return
    try {
      const outcome = await this.deps.board.claims.renew(
        this.input.taskId,
        this.harness,
        this.deps.leaseSeconds
      )
      if (outcome === "ok") {
        await this.extendWip()
        return
      }
      // The agent's own release ends the claim too: only stop when it didn't settle the task.
      if (await this.agentSettled()) return
      this.sessionLog?.write({
        type: "status",
        state: "stopped",
        text: "The claim was lost",
      })
      this.stop("the claim was lost")
    } catch (error) {
      // A failed renewal (network, board) isn't a lost claim; the next one may land within the lease.
      this.deps.log(`run ${this.id}: renew failed: ${String(error)}`)
    }
  }

  /**
   * Moves `wip-until` two hours on while the run lives (AB-100, D72), once it
   * is due, so a run longer than two hours doesn't show as a lapsed claim.
   * Leaves it alone once the agent has settled the task: its handoff clears it.
   */
  private async extendWip(): Promise<void> {
    const now = this.deps.now().getTime()
    if (this.finishing || this.stopReason || !wipDue(this.wipUntilMs, now))
      return
    if (await this.agentSettled()) return
    // The read can return after exit, when finish no longer waits for us.
    if (this.finishing || this.stopReason) return

    const wipUntilMs = now + WIP_MS
    await (this.wipWrite = this.attempt("renewing wip-until", async () => {
      try {
        // A handoff can clear wip between the read and this write.
        await this.deps.board.labelAs(
          this.harness,
          this.input.taskId,
          { "wip-until": new Date(wipUntilMs).toISOString() },
          [],
          { wip: this.harness }
        )
      } catch (error) {
        if (isBoardError(error, "label_conflict")) return
        throw error
      }
      this.wipUntilMs = wipUntilMs
    }))
    this.wipWrite = undefined
  }

  private logCleanup(result: TeardownResult) {
    for (const p of result.processes)
      this.deps.log(`run ${this.id}: stopped pid ${p.pid} (${p.command})`)
    for (const c of result.containers)
      this.deps.log(`run ${this.id}: removed ${c}`)
    if (result.tmp) this.deps.log(`run ${this.id}: removed its TMPDIR`)
  }

  /**
   * Settles up when the CLI is gone: release a claim still held, the session
   * reply, the label. Called exactly once per run (a second call is a bug and
   * throws); board failures don't throw: each write is tried on its own, so one
   * failure doesn't cost the others or post anything twice.
   */
  private async finish(exit: Exit): Promise<RunOutcome> {
    if (this.finishing) throw new Error(`run ${this.id} finished twice`)
    this.finishing = true
    clearTimeout(this.renewTimer)
    clearTimeout(this.idleTimer)
    clearTimeout(this.killTimer)
    await this.turnWork
    // Wait only for a `wip-until` write already in flight, not its pre-write
    // thread read or the claim renewal.
    await this.wipWrite
    const { board, machine } = this.deps
    const { taskId } = this.input
    const seconds = Math.round(
      (this.deps.now().getTime() - this.startedAt) / 1000
    )

    const status: SessionStatus =
      this.manual === "cancel"
        ? "cancelled"
        : this.stopReason
          ? exit.failed
            ? "failed"
            : "stopped"
          : exit.code === 0
            ? "finished"
            : "failed"
    this.sessionLog?.write({
      type: "status",
      state: "exited",
      exit: exit.code,
      signal: exit.signal,
      text: this.stopReason
        ? `Stopped: ${this.stopReason}`
        : `Exited ${exit.code ?? exit.signal}`,
    })

    // The run's workspace closes with it (AB-158); a Sandbox's time counts toward the month (AB-152).
    let sandboxTime: SandboxTime | undefined
    const workspace = this.workspace
    if (workspace && workspace.type !== "local") {
      const closed = await this.attempt(
        workspace.type === "sandbox"
          ? "stopping the Sandbox"
          : `closing the workspace${workspace.where}`,
        () => workspace.close()
      )
      sandboxTime = closed?.sandbox
      const record = this.deps.sandbox?.recordTime
      if (sandboxTime?.seconds && record)
        await this.attempt("recording Sandbox time", () => record(sandboxTime!))
    }

    // What the run left running, its scratch and its containers (AB-86).
    const cleaned = await this.attempt("cleaning up", () =>
      this.deps.teardown({
        id: this.id,
        logDir: this.deps.logDir,
      })
    )
    if (cleaned) this.logCleanup(cleaned)

    // The log is complete: close it, so the live view ends and the upload reads it whole.
    await this.attempt("closing the log", async () => this.sessionLog?.close())

    // A claim still held when the CLI exits is released (§14.3 step 7), unless the agent settled it.
    // If the board can't be read, the claim is left to lapse within its lease.
    let releasedByRunner = false
    const settlement = this.input.chat
      ? { settled: true, taskState: undefined }
      : await this.attempt("reading the task", () => this.readSettlement())
    const settled = settlement?.settled
    if (settled === false) {
      if (this.manual !== "stop" && settlement?.taskState === "claimed")
        releasedByRunner =
          (await this.attempt("release", () =>
            board.claims.release(taskId, this.harness)
          )) === "ok"
      await this.attempt("clearing wip", () =>
        board.labelAs(this.harness, taskId, {}, ["wip", "wip-until"])
      )
    }

    if (this.stopReason && !exit.failed)
      await this.attempt("stopped reply", () =>
        this.status(
          this.manual === "cancel" ? "cancelled" : "stopped",
          `${this.stopReason}.`
        )
      )

    await this.stopPush?.()
    // The transcript (§14.8): uploaded now if the store answers, else retried and labelled later.
    const transcripts = this.deps.transcripts
    const uploaded =
      this.sessionLog && transcripts
        ? ((await this.attempt("uploading the transcript", () =>
            transcripts.upload(this.id, taskId)
          )) ?? false)
        : false

    const { choice } = this.input.request
    const record: SessionRecord = {
      choice,
      run: this.id,
      machine,
      harness: this.harness,
      status,
      exit: exit.code,
      durationSeconds: seconds,
      ...(uploaded ? { transcript: transcriptRoute(this.id, taskId) } : {}),
    }
    const words = [
      `Run ${this.id} on ${machine} with ${this.harness} ${status} after ${duration(seconds)}${exit.code === null ? "" : ` (exit ${exit.code})`}.`,
      choice ? `Model ${choice.model}, effort ${choice.effort}.` : "",
      sandboxTime
        ? `Vercel Sandbox: ran ${duration(sandboxTime.seconds)}, ${duration(Math.round(sandboxTime.activeCpuMs / 1000))} active CPU.`
        : "",
      transcriptWords(
        this.id,
        uploaded,
        transcripts?.configured ?? false,
        taskId
      ),
      this.stopReason ? `Reason: ${this.stopReason}.` : "",
      this.usageLimited ? "It hit the subscription's usage limit." : "",
      cleaned ? teardownWords(cleaned) : "",
      settled !== false
        ? ""
        : releasedByRunner
          ? "It ended without a handoff, so the runner released the task."
          : "It ended without a handoff.",
    ]
    const session = await this.attempt("session reply", () =>
      board.reply(
        taskId,
        words.filter(Boolean).join(" "),
        sessionLabels(record)
      )
    )
    if (session && !uploaded && transcripts)
      await this.attempt("noting the session reply for the transcript", () =>
        transcripts.attach(this.id, session.id)
      )
    // Without a closing reply, leave the run discoverable by startup recovery.
    if (session) await this.attempt("run label", () => this.setRunState(status))
    return { started: true, session: record, releasedByRunner }
  }
}

/** Where a run started, for its "Started" reply. */
function startedWhere(workspace: Workspace | null): string {
  switch (workspace?.type) {
    case "sandbox":
      return " in a Vercel Sandbox"
    case "ssh":
      return `${workspace.where}`
    case "docker":
      return `${workspace.where}`
    default:
      return ""
  }
}

/** Why a requested model and effort could not be used, in words for the run's reply. */
export function choiceRefusal(
  harness: string,
  choice: { model: string; effort: string } | undefined,
  state: { discovered: boolean; models: boolean }
): string {
  const what = choice
    ? `${choice.model} at ${choice.effort} effort`
    : "the requested model"
  if (state.models)
    return `Not started: ${harness} does not offer ${what}. Reopen the run dialog.`
  if (!state.discovered)
    return `Not started: ${harness} cannot list its models, so ${what} could not be verified.`
  return `Not started: ${harness} model discovery failed, so ${what} could not be verified. Retry once discovery recovers.`
}

/** Why a review request was refused. */
export function reviewRefusal(harness: string, automatic: boolean): string {
  return automatic
    ? `Not started: automatic reviews are off in Settings, or ${harness} cannot review this task now (stage, review policy, last implementer, or the configured reviewers list).`
    : `Not started: ${harness} cannot review this task now (stage, review policy, last implementer, or the configured reviewers list). Check the task and Settings, then reopen the run dialog.`
}
