/**
 * One run, start to finish (DESIGN §14.3): check the request still stands,
 * build the prompt, claim as the harness, make the worktree, start the CLI,
 * keep the claim and the board's trail current while it works, and settle up
 * when it exits.
 */
import type { Env, Exec } from "./exec"
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process"
import type { AgentProfile } from "@ab-runner/protocol/runs/profiles"
import type { DispatchMode } from "@ab-runner/protocol/runs/policy"
import { createInterface } from "node:readline"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  runStatusLabels,
  sessionLabels,
  type RunRequest,
  type RunState,
  type RunStatus,
  type SessionRecord,
  type SessionStatus,
} from "@ab-runner/protocol/runs/records"
import { transcriptRoute } from "@ab-runner/protocol/runs/transcripts"
import { isBoardError, type RunnerBoard, type ThreadRead } from "./board"
import type { HarnessAdapter, TurnEnd } from "./harness/types"
import { portableMode } from "./check"
import type { SignInCheck } from "./sign-ins"
import {
  makeRunTmp,
  runTmpDir,
  teardown as realTeardown,
  type Teardown,
  type TeardownResult,
} from "./teardown"
import { SessionLog } from "./log"
import { SANDBOX } from "@ab-runner/protocol/runs/endpoints"
import { unbox, type SandboxHost, type SandboxTime } from "./sandbox/host"
import type { Executor, Workspace } from "./endpoints/executor"
import { localExecutor } from "./endpoints/local"
import { sandboxExecutor } from "./endpoints/sandbox"
import type { Transcripts } from "./transcripts"
import { buildRunPrompt, latestSummary, runBranch } from "./prompt"
import type { PrOpen } from "./area"
import {
  FAILED_CALL_LIMITS,
  FailedCalls,
  type FailedCallLimits,
} from "./failed-calls"
import type { SessionEventBody } from "@ab-runner/protocol/runs/session-events"
import type { RegistryProject } from "./registry"
import {
  planWorktree,
  portsFor,
  taskNumber,
  type PreparedWorktree,
  type WorktreePlan,
} from "./worktree"
import {
  carryOnText,
  choiceRefusal,
  errorText,
  formatSessionWords,
  handledRequest,
  labelFor,
  minutes,
  refuseUnmatchedLabel,
  startedWhere,
  validateRunPreflight,
  type RunOutcome,
} from "./refusals"
import {
  buildCliEnv,
  findInFlightBlocker,
  MIN_RENEW_MS,
  readTaskSettlement,
  recordWorkspaceMetadata,
  renewDelay,
  signalProcessGroup,
  WIP_MS,
  wipDue,
} from "./run-lifecycle"

export {
  choiceRefusal,
  MIN_RENEW_MS,
  refuseUnmatchedLabel,
  renewDelay,
  WIP_MS,
  wipDue,
  type RunOutcome,
}

export type RunDeps = {
  reservePaid?: (harness: string, environment?: string) => Promise<boolean>
  /**
   * The runner's Vercel Sandbox endpoint (AB-152): a run whose request names
   * the `sandbox` environment gets its own Sandbox, its
   * CLI runs there, and `recordTime` adds its compute to the month's total.
   */
  sandbox?: {
    host: Pick<SandboxHost, "open"> &
      Partial<Pick<SandboxHost, "sweepLeftovers">>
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
  /** When a task's run stops because its tool calls keep failing (ABR-36). */
  failedCallLimits?: FailedCallLimits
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
  /** Checks the sign-ins a run on this machine needs before it claims (ABR-35); absent, nothing is checked. */
  checkSignIns?: SignInCheck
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

type Exit = { code: number | null; signal: string | null; failed?: boolean }

/**
 * How often a run whose agent ended its turn with the task unsettled is told to
 * carry on before the runner gives up and frees the task (ABR-34).
 */
export const MAX_CARRY_ONS = 2

export type Control =
  { action: "reply"; text: string } | { action: "stop" | "cancel" }

export class Run {
  private manual?: "stop" | "cancel"
  private sessionId?: string
  /** A person's reply, for the next turn. */
  private pending?: string
  /** The runner's own word to an agent that stopped early, for the next turn (ABR-34). */
  private carryOn?: string
  /** How often it was said since the run started or a person last replied. */
  private carryOns = 0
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

  /**
   * An admin's cancel from the board (ABR-30), at any point of the run: also
   * while it is being set up, or after the agent settled the task and the CLI
   * is still up. False when the run is already ending some other way.
   */
  cancel(): boolean {
    if (this.manual === "cancel") return true
    if (this.finishing || this.stopReason) return false
    this.manual = "cancel"
    this.stop("An admin cancelled the run")
    return true
  }

  private async resume() {
    this.waiting = false
    if ((await this.agentSettled()) || this.stopReason) return
    // A board that can't be reached isn't a lost claim (the heartbeat's rule).
    const claim = this.input.chat
      ? "ok"
      : await this.attempt("renewing before the next turn", () =>
          this.deps.board.claims.renew(
            this.input.taskId,
            this.harness,
            this.deps.leaseSeconds
          )
        )
    if ((claim ?? "ok") !== "ok" || this.stopReason) {
      this.stop("the claim was lost")
      return
    }
    // A renewal here may change the lease the board grants: time the next one by it.
    if (this.renewTimer) this.scheduleRenew()
    if (!(await this.setRunState("running"))) {
      this.stop("the run label changed")
      return
    }
    // A person's reply goes first, and starts the count over (ABR-34).
    const text = this.pending ?? this.carryOn
    const words =
      this.pending === undefined
        ? `The agent stopped without finishing the task. The runner told it to carry on (${this.carryOns} of ${MAX_CARRY_ONS}).`
        : "Resumed with an admin's reply."
    if (this.pending !== undefined) this.carryOns = 0
    this.pending = this.carryOn = undefined
    await this.attempt("resumed reply", () => this.status("resumed", words))
    if (this.stopReason) return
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
  private readonly failedCalls: FailedCalls
  /** Said in the started status when the board tools couldn't be given to the run (ABR-09). */
  private toolsWarning = ""
  /** Said in the started status when the run's endpoint couldn't be checked (ABR-35). */
  private signInsWarning = ""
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
      failedCallLimits: FAILED_CALL_LIMITS,
      ...deps,
      teardown: deps.teardown ?? realTeardown({ exec: deps.docker }),
    } as Run["deps"]
    this.failedCalls = new FailedCalls(this.deps.failedCallLimits)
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
    signalProcessGroup(child, "SIGTERM")
    this.killTimer = setTimeout(
      () => signalProcessGroup(child, "SIGKILL"),
      this.deps.killGraceMs
    )
    this.killTimer.unref?.()
  }

  /** Stops a task's run that is stuck on failing tool calls (ABR-36). In a chat, a person is there to see it. */
  private countFailures(event: SessionEventBody): void {
    if (this.input.chat || this.stopReason) return
    const reason = this.failedCalls.record(event)
    if (!reason) return
    this.sessionLog?.write({
      type: "status",
      state: "stopped",
      text: "Its tool calls kept failing",
    })
    this.stop(reason)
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

  /** Runs it. Resolves when the run has ended and the board says so. */
  async execute(): Promise<RunOutcome> {
    const { board, machine } = this.deps
    const { taskId, request, project } = this.input

    // 1. The request still stands: the label names this run, and no runner started it yet.
    const thread = this.input.initialThread ?? (await board.thread(taskId))
    const current = thread.message.labels?.run
    if (current !== this.runLabel)
      return refuseUnmatchedLabel(board, thread, request)
    if (handledRequest(thread, this.id))
      return { started: false, reason: "already handled" }

    const adapter = this.deps.adapter
    const preflight = await validateRunPreflight({
      runId: this.id,
      taskId,
      thread,
      request,
      project,
      profile: this.input.profile,
      dispatch: this.input.dispatch,
      reviews: this.input.reviews,
      automatic: this.input.automatic,
      chat: this.input.chat,
      adapter,
      team: this.deps.team,
      appPrincipal: this.deps.appPrincipal,
      logDir: this.deps.logDir,
    })
    if (!preflight.ok) return this.refuse(preflight.reason)
    const { task, instructions, scratch } = preflight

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

    // A run that couldn't work never claims (ABR-35). Other endpoints have
    // sign-ins of their own, which this machine can't see.
    if (task && this.deps.checkSignIns) {
      const { environment } = request
      if (
        environment &&
        (environment === SANDBOX || this.deps.executors?.[environment])
      )
        this.signInsWarning = ` Sign-ins on ${environment} weren't checked first.`
      else {
        const result = await this.deps.checkSignIns(adapter)
        if (!result.ok)
          return this.refuse(`Not started: on ${machine}, ${result.message}`)
      }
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
      recordWorkspaceMetadata({
        logDir: this.deps.logDir,
        runId: this.id,
        plan,
        localBranch: this.localBranch,
        harness: this.harness,
        taskId,
        hasTask: Boolean(task),
        scratch,
        away,
        log: this.deps.log,
      })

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
              portable: portableMode(this.deps.env),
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
              inFlight: request.override
                ? await findInFlightBlocker({
                    board: this.deps.board,
                    runId: this.id,
                    task,
                    prOpen: this.deps.prOpen,
                    now: this.deps.now,
                    log: this.deps.log,
                  })
                : null,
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
        const next = () => this.pending ?? this.carryOn
        if (!next() && this.deps.adapter.input !== "once") break
        this.resetIdle?.()
        if (!next())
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
    const env = buildCliEnv({
      baseEnv: this.deps.env,
      adapterEnv: (e) => adapter.env(e),
      runId: this.id,
      taskId: this.input.taskId,
      isChat: Boolean(this.input.chat),
      key,
      tmp,
      mode: this.input.request.mode,
    })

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
        for (const event of out.events) {
          log.write(event)
          this.countFailures(event)
        }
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
          `Started on ${this.deps.machine} with ${adapter.name}${startedWhere(this.workspace)}, in \`${this.localBranch ?? plan.branch}\`.${this.toolsWarning}${this.signInsWarning}`
        ).catch((error) =>
          this.deps.log(`run ${this.id}: started reply: ${String(error)}`)
        )
    })
  }

  /**
   * After each turn: done if the agent settled the task. A chat then waits for
   * a person's reply. A task's agent is told to carry on, and once that has
   * been said `MAX_CARRY_ONS` times, or its usage has run out, the run stops
   * and frees the task (ABR-34): nobody may be there to reply.
   */
  private async onTurnEnd(end: TurnEnd): Promise<void> {
    if (this.stopReason) return
    const { settled, taskState } = await this.readSettlement()
    if (settled) {
      this.child?.stdin?.end() // the CLI exits once its input ends
      return
    }
    if (this.deps.adapter.input === "once" && !end.ok && !end.usageLimit) return
    if (this.stopReason) return
    const chat = Boolean(this.input.chat)
    if (end.usageLimit) this.usageLimited = true
    if (end.usageLimit && !chat) {
      this.sessionLog?.write({
        type: "status",
        state: "usage_limit",
        text: "The usage limit was reached",
      })
      await this.attempt("usage limit reply", () =>
        this.status(
          "usage-limit",
          `The subscription's usage limit was reached, so the runner stops this run${taskState === "claimed" ? " and frees the task" : ""}.`
        )
      )
      this.stop("the subscription's usage limit was reached")
      return
    }
    if (!chat && taskState !== "claimed") {
      // Let go of without a handoff, or called off: nothing left to carry on.
      this.stop("the run no longer holds the task")
      return
    }
    if (!this.sessionId) {
      // Nothing to resume: a one-shot CLI ends by itself, a streaming one won't.
      if (!chat && this.deps.adapter.input !== "once")
        this.stop("the agent stopped without finishing the task")
      return
    }
    if (!chat && !this.pending) {
      if (this.carryOns >= MAX_CARRY_ONS) {
        this.stop(
          `the agent stopped without finishing the task, also after the runner told it ${MAX_CARRY_ONS} times to carry on`
        )
        return
      }
      this.carryOns++
      this.carryOn = carryOnText(this.carryOns === MAX_CARRY_ONS)
    }
    this.waiting = true
    if (this.pending || this.carryOn) {
      if (this.deps.adapter.input !== "once") this.child?.stdin?.end()
      return
    }
    if (end.usageLimit) {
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
      text: "Waiting for your reply.",
    })
    await this.setRunState("waiting")
    await this.status("waiting", "Waiting for your reply.")
  }

  private async readSettlement(): Promise<{
    settled: boolean
    taskState: string | undefined
  }> {
    if (this.input.chat) return { settled: false, taskState: undefined }
    if (this.settledByAgent) return { settled: true, taskState: undefined }
    const result = await readTaskSettlement({
      board: this.deps.board,
      taskId: this.input.taskId,
      harness: this.harness,
      startedAt: this.startedAt,
    })
    this.settledByAgent = result.settled
    return result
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
    const words = formatSessionWords({
      runId: this.id,
      machine,
      harness: this.harness,
      status,
      seconds,
      exitCode: exit.code,
      choice,
      sandboxTime,
      uploaded,
      transcriptsConfigured: transcripts?.configured ?? false,
      taskId,
      stopReason: this.stopReason,
      usageLimited: this.usageLimited,
      cleaned,
      settled,
      releasedByRunner,
    })
    const session = await this.attempt("session reply", () =>
      board.reply(taskId, words, sessionLabels(record))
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
