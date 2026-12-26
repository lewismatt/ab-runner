import { profileMatches } from "@ab-runner/protocol/runs/profiles"
/**
 * The runner service (DESIGN §14.2–§14.3, §14.7, §14.9): follows the board for
 * run requests naming this machine, checks each one, starts it when a slot is
 * free, and keeps the machine's `seen`, `free` and `runner` heartbeat labels
 * current on `agent-board/projects` (AB-66).
 */
import {
  CHAT_CHANNEL,
  formatRunLabel,
  parseRunLabel,
  runStatusLabels,
  type RunLabel,
  type RunRequest,
} from "@ab-runner/protocol/runs/records"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { requestedLabel } from "@ab-runner/protocol/runs/request"
import pkg from "../package.json"
import type { MessageView, RunnerBoard } from "./board"
import { adoptRunRecords, sweepWorktrees } from "./cleanup"
import type { Models } from "@ab-runner/protocol/runs/models"
import type { HarnessAdapter } from "./harness/types"
import { directDispatch } from "@ab-runner/protocol/runs/policy"
import {
  endpointType,
  findEndpoint,
  HOME,
  type Endpoint,
} from "@ab-runner/protocol/runs/endpoints"
import type { SessionLog } from "./log"
import type { MergeIO } from "./merge"
import { MergeDesk, type MergeOutcome } from "./merge-requests"
import { projectFor, type RunnerRegistry } from "./registry"
import {
  cancelRequested,
  evaluateRequest,
  VERCEL_PERSON,
  type Trust,
} from "./requests"
import { type Control, Run, type RunDeps, type RunOutcome } from "./run"
import { Slots } from "./slots"
import type { UsageStore } from "./usage"
import type {
  AntigravityUsage,
  ClaudeUsage,
  CodexUsage,
} from "@ab-runner/protocol/runs/usage"
import { sweepLeftovers, type LeftoverResult } from "./teardown"
import { maskText } from "./mask"
import { LIVE_RUN_STATES, relabelFromSession, settleStaleRun } from "./stale"
import type { PrOpen } from "./area"
import { DEFAULT_REGISTRY_TTL_MS, followBoard, RegistryCache } from "./feed"
import { AutoReviewer } from "./auto-review"
import { endedButClaimed, freeLeftClaim, leftUnclosed } from "./left-claim"
import { DEFAULT_HEARTBEAT_MS, HeartbeatScheduler } from "./heartbeat"
import { HeldQueue, type PendingRun } from "./held"

export { DEFAULT_HEARTBEAT_MS, DEFAULT_REGISTRY_TTL_MS }

export const RUNNER_VERSION = pkg.version
/** How often local logs and the store's transcripts are tidied (§14.8, §14.9). */
export const DEFAULT_MAINTENANCE_MS = 24 * 3600_000
/** How often worktrees of done tasks are looked for, besides at start and after each run (AB-81). */
export const DEFAULT_WORKTREE_SWEEP_MS = 3600_000
/** How long `pnpm store prune` may hold new runs before the runner gives up on it (AB-86). */
export const DEFAULT_PRUNE_TIMEOUT_MS = 10 * 60_000
/** The store is pruned at most this often, restarts included (AB-86). */
const PRUNE_EVERY_MS = 24 * 3600_000
/** How often requests queued behind a busy area are checked again, besides after each run (AB-116). */
export const DEFAULT_AREA_CHECK_MS = 60_000

export type RunnerOptions = Omit<RunDeps, "board" | "adapter" | "machine"> & {
  board: RunnerBoard
  machine: string
  endpoint?: import("@ab-runner/protocol/runs/endpoints").Endpoint
  /** Every endpoint this runner offers, its own first (AB-152); unset, `endpoint` alone. */
  endpoints?: import("@ab-runner/protocol/runs/endpoints").Endpoint[]
  /** Its web server answers beside push output, so the heartbeat says so (`files=on`, ABR-28). */
  servesFiles?: boolean
  adapters: readonly HarnessAdapter[]
  /**
   * Adapters for endpoints away from this machine (AB-158): the CLIs by their
   * plain names on the other machine's or container's PATH, never this
   * machine's paid key. Unset, `adapters`.
   */
  remoteAdapters?: readonly HarnessAdapter[]
  /**
   * Model discovery for an endpoint with CLIs of its own (AB-158), by
   * endpoint name: another machine's catalog is its own.
   */
  discoverEndpoint?: Readonly<
    Record<string, (harness: string) => Promise<Models>>
  >
  /** Harnesses enabled here when Settings names none. */
  harnesses: readonly string[]
  acceptOwnUser: boolean
  /** Runner version written to the machine heartbeat (`runner=<version>`, §14.9). */
  version?: string
  readCodexUsage?: () => Promise<CodexUsage>
  /** `agy usage --json`, when Antigravity is enabled on this machine (ABR-07). */
  readAntigravityUsage?: () => Promise<AntigravityUsage>
  /**
   * A one-turn Haiku call whose rate-limit event reports Claude's plan limits,
   * when Claude is enabled on a subscription; at most once per
   * `claudeUsageIntervalMs` (default an hour), and not while a run has
   * reported within it (ABR-07).
   */
  readClaudeUsage?: () => Promise<ClaudeUsage>
  claudeUsageIntervalMs?: number
  usageIntervalMs?: number
  /**
   * The session store, when the runner has one: usage readings go to one file
   * per machine there instead of a reply on the machine thread (ABR-14).
   */
  usageStore?: UsageStore
  /** Interval between periodic machine heartbeats (§14.9: 5 minutes). */
  heartbeatMs?: number
  /** Safety backstop TTL for the cached registry while the live feed is up (ABR-16). */
  registryTtlMs?: number
  /** How long to wait before following the board again after the feed fails. */
  retryMs?: number
  /** Interval between transcript tidy-ups: local logs past 7 days, store past retention. */
  maintenanceMs?: number
  /** Interval between sweeps for worktrees of completed or cancelled tasks (AB-81). */
  worktreeSweepMs?: number
  /** Reaps what untracked runs left (AB-86); tests pass a fake. */
  sweepLeftovers?: typeof sweepLeftovers
  /** Prunes the package store daily (AB-86); absent, the store is left alone (tests). */
  pruneStore?: () => Promise<{ code: number | null; output: string }>
  /** How long a prune may hold new runs; past it the runner starts runs again. */
  pruneTimeoutMs?: number
  /**
   * Whether a review's PR is still open, for the WIP limit (AB-116). Absent,
   * or null for a PR, it counts as open.
   */
  prOpen?: PrOpen
  /** Interval between checks of requests queued behind a busy area (AB-116). */
  areaCheckMs?: number
  /** GitHub, for merging approved pull requests (ABR-31); absent, merge requests are left alone. */
  mergeIO?: MergeIO
  /** How long a merge request that failed on the way waits before it's tried again. */
  mergeRetryMs?: number
  /** How long a request whose launch failed waits before it's tried again (AB-140). */
  launchRetryMs?: number
}

/** Tries a request gets when its launch fails before the run starts (AB-140). */
export const LAUNCH_TRIES = 3

type RunEntry = {
  run: Run | null
  done: Promise<RunOutcome | null>
  /** The task (or chat) the run is for: its worktrees are left alone while it lives. */
  taskId: string
}

/** Whether a reply is a runner's answer of this kind to a cancel of `run`. */
const isAnswer = (
  reply: MessageView,
  run: string,
  status: "cancelled" | "refused"
): boolean =>
  !reply.deleted &&
  reply.labels?.kind === "run-status" &&
  reply.labels.run === run &&
  reply.labels.status === status

export class Runner {
  readonly version: string
  private readonly slots: Slots<PendingRun>
  private readonly runs = new Map<string, RunEntry>()
  /** Run ids this process has handled (refused, queued, started), so a request is acted on once. */
  private readonly handled = new Set<string>()
  /** Run ids an admin cancelled (ABR-30), so one still on its way to starting doesn't. */
  private readonly cancelled = new Set<string>()
  /** Requests whose launch failed before the run started, and how often (AB-140). */
  private readonly launchFailures = new Map<string, number>()
  private readonly launchRetries = new Set<ReturnType<typeof setTimeout>>()
  private readonly abort = new AbortController()
  private readonly now: () => Date
  private readonly log: (line: string) => void
  private readonly cache: RegistryCache
  private readonly autoReview: AutoReviewer
  private readonly heartbeat: HeartbeatScheduler
  private readonly heldQueue: HeldQueue
  private readonly merges: MergeDesk | null
  private areaTimer: ReturnType<typeof setInterval> | undefined
  private maintenanceTimer: ReturnType<typeof setInterval> | undefined
  private sweepTimer: ReturnType<typeof setInterval> | undefined
  private sweeping: Promise<void> | null = null
  private sweepTasks: Set<string> | "all" | null = null
  /** Set by `drain()`: start no new run, and leave requests for the next runner (AB-78). */
  private draining = false
  /** Set while the package store is pruned: no run starts meanwhile (AB-86). */
  private pruning = false
  /** Hand-made worktrees already reported, so each is logged once per start. */
  private readonly reportedWorktrees = new Set<string>()
  private stopping: Promise<void> | null = null

  constructor(private readonly options: RunnerOptions) {
    this.version = options.version ?? RUNNER_VERSION
    // Requests for an endpoint with slots of its own wait in its lane (AB-158).
    this.slots = new Slots<PendingRun>(2, (item) => item.request.environment)
    this.slots.setLanes(
      Object.fromEntries(
        (options.endpoints ?? [])
          .filter((e) => e.slots)
          .map((e) => [e.environment, e.slots!])
      )
    )
    this.now = options.now ?? (() => new Date())
    this.log = options.log ?? ((line) => console.log(line))

    this.autoReview = new AutoReviewer({
      board: options.board,
      machine: options.machine,
      now: this.now,
      log: this.log,
      signal: this.abort.signal,
      hasSlots: () => this.slots.free > 0,
      isDraining: () => this.draining,
      isFeedLive: () => this.cache.isLive,
      enabledHarnesses: (registry) => this.enabledHarnesses(registry),
      modelFor: (harness) => this.heartbeat.modelFor(harness),
      hasCatalog: () => this.heartbeat.hasCatalog,
      discover: (registry) => this.heartbeat.discover(registry),
      cancelRequest: (taskId, request) => this.cancelRequest(taskId, request),
      handle: (message) => this.handle(message),
    })

    this.cache = new RegistryCache({
      board: options.board,
      machine: options.machine,
      appPrincipal: options.appPrincipal,
      team: options.team,
      registryTtlMs: options.registryTtlMs,
      now: this.now,
      log: this.log,
      signal: this.abort.signal,
      onRegistry: (registry) => this.slots.resize(registry.machine.slots),
      onInvalidate: () => this.autoReview.invalidateAll(),
    })

    this.heartbeat = new HeartbeatScheduler({
      board: options.board,
      machine: options.machine,
      version: this.version,
      adapters: options.adapters,
      remoteAdapters: options.remoteAdapters,
      discoverEndpoint: options.discoverEndpoint,
      readCodexUsage: options.readCodexUsage,
      readAntigravityUsage: options.readAntigravityUsage,
      readClaudeUsage: options.readClaudeUsage,
      claudeUsageIntervalMs: options.claudeUsageIntervalMs,
      usageIntervalMs: options.usageIntervalMs,
      heartbeatMs: options.heartbeatMs,
      usageStore: options.usageStore,
      reconcileMs: options.registryTtlMs ?? DEFAULT_REGISTRY_TTL_MS,
      now: this.now,
      log: this.log,
      signal: this.abort.signal,
      getRegistry: () => this.cache.current,
      refreshRegistry: () => this.refresh(),
      ensureRegistry: () => this.cache.ensure(),
      enabledHarnesses: (registry) => this.enabledHarnesses(registry),
      isFeedLive: () => this.cache.isLive,
      isDraining: () => this.draining,
      freeSlots: () => this.slots.free,
      laneFree: () => this.slots.laneFree(),
      endpointsForHeartbeat: () =>
        options.endpoint ? this.endpoints : undefined,
      servesFiles: options.servesFiles ?? false,
      shouldScanReviews: (feedLive, reconcileMs) =>
        this.autoReview.shouldScan(feedLive, reconcileMs),
      isReviewStale: (reconcileMs) => this.autoReview.isStale(reconcileMs),
      scanReviews: (registry, opts) => this.scanReviews(registry, opts),
    })

    this.heldQueue = new HeldQueue({
      board: options.board,
      machine: options.machine,
      prOpen: options.prOpen,
      now: this.now,
      log: this.log,
      signal: this.abort.signal,
      isDraining: () => this.draining,
      enqueueReleased: (run, item) => this.slots.enqueue(run, item),
      onReleased: () => this.pump(),
    })

    this.merges = options.mergeIO
      ? new MergeDesk({
          board: options.board,
          machine: options.machine,
          io: options.mergeIO,
          registry: () => this.refresh(),
          trust: (registry) => this.trust(registry),
          signal: this.abort.signal,
          now: this.now,
          log: this.log,
          retryMs: options.mergeRetryMs,
          onMerged: (taskId) => void this.tidyWorktrees(taskId),
        })
      : null
  }

  /** Free slots and waiting requests, for the heartbeat (AB-66) and tests. */
  state() {
    return {
      slots: this.slots.size,
      free: this.slots.free,
      running: [...this.runs.keys()],
      waiting: this.slots.waiting(),
      held: this.heldQueue.keys(),
      draining: this.draining,
    }
  }

  control(id: string, input: Control) {
    return this.runs.get(id)?.run?.control(input) ?? false
  }

  /** The active in-memory session log for a running session, or null (AB-66). */
  activeLog(runId: string): SessionLog | null {
    return this.runs.get(runId)?.run?.log ?? null
  }

  /** Re-reads the registry (single-flight per generation). */
  refresh(): Promise<RunnerRegistry> {
    return this.cache.refresh()
  }

  /** Every endpoint this runner offers, its own first (AB-152). */
  private get endpoints(): Endpoint[] {
    return this.options.endpoints?.length
      ? this.options.endpoints
      : [this.options.endpoint ?? HOME]
  }

  private enabledHarnesses(registry: RunnerRegistry): string[] {
    const wanted = registry.machine.harnesses ?? this.options.harnesses
    return wanted.filter((h) => this.options.adapters.some((a) => a.name === h))
  }

  private trust(registry: RunnerRegistry): Trust {
    return {
      admins: registry.admins,
      appPrincipal: this.options.appPrincipal,
      acceptOwnUser: this.options.acceptOwnUser,
      personPrincipal: VERCEL_PERSON,
    }
  }

  /**
   * Acts on one request reply: ignores, refuses once, holds it behind a busy
   * area (AB-116), or queues it for a slot.
   */
  async handle(
    message: MessageView
  ): Promise<"ignored" | "refused" | "held" | "queued"> {
    const runId = message.labels?.run
    if (runId && this.handled.has(runId)) return "ignored"
    // Draining (AB-78): the task's label stays `requested`, so the next runner
    // picks the request up on start (`recover()`). Nothing is refused or lost.
    if (this.draining) {
      if (runId) this.log(`draining: left ${runId} for the restarted runner`)
      return "ignored"
    }
    const registry = await this.cache.ensure().catch((error) => {
      this.log(`registry read failed: ${String(error)}`)
      return this.cache.current
    })
    if (!registry || this.draining || (runId && this.handled.has(runId)))
      return "ignored"

    const posting = this.autoReview.pendingReply(runId)
    const automaticReplyId = posting ? (await posting).id : undefined
    if (posting && (this.draining || this.handled.has(runId!))) return "ignored"
    const verdict = evaluateRequest(message, {
      automaticReplyId,
      machine: this.options.machine,
      harnesses: this.enabledHarnesses(registry),
      reviews: registry.reviews,
      dispatch: registry.dispatch,
      endpoints: this.endpoints,
      trust: this.trust(registry),
    })
    const taskId = message.re!
    switch (verdict.kind) {
      case "ignore":
        return "ignored"
      case "refuse": {
        this.handled.add(verdict.request.run)
        this.log(
          `refused ${verdict.request.run} on ${taskId}: ${verdict.reason}`
        )
        const { replies } = await this.options.board.thread(taskId)
        const already = replies.some(
          (r) =>
            r.labels?.kind === "run-status" &&
            r.labels.run === verdict.request.run &&
            r.labels.status === "refused"
        )
        if (!already)
          await this.options.board.reply(
            taskId,
            verdict.reason,
            runStatusLabels(verdict.request.run, "refused")
          )
        await this.cancelRequest(taskId, verdict.request)
        return "refused"
      }
      case "accept": {
        this.handled.add(verdict.request.run)
        this.log(
          `accepted ${verdict.request.run} on ${taskId} from ${verdict.admin}`
        )
        const item: PendingRun = {
          channel: message.channel,
          taskId,
          automatic: verdict.admin === this.options.board.profile,
          orchestrated: verdict.admin === "orchestrator",
          request: verdict.request,
          ...(message.channel === CHAT_CHANNEL
            ? {
                chat: { repo: message.labels.repo ?? "", prompt: message.text },
              }
            : {}),
        }
        const area = await this.heldQueue.checkArea(item, message.channel)
        // Cancelled during the check (ABR-30): `cancel` has settled it.
        if (this.cancelled.has(verdict.request.run)) {
          this.heldQueue.drop(verdict.request.run)
          return "ignored"
        }
        if (area === "held") return "held"
        if (area === "dropped") return "ignored"
        this.heldQueue.markChecked(verdict.request.run)
        this.slots.enqueue(verdict.request.run, item)
        this.pump()
        return "queued"
      }
    }
  }

  /**
   * Acts on one cancel reply (ABR-30). Only an admin's counts, and only for
   * the run the task's `run` label names on this machine; anything else is
   * ignored. A run going here is stopped and settles itself: the claim goes
   * back and the task is Ready again at its stage. One that hasn't started
   * is dropped. A run that already ended gives back a claim it left (ABR-37),
   * and otherwise each request gets one reply saying so. Also works while
   * draining. A failed board call throws, and asking again tries again.
   */
  async cancel(
    message: MessageView
  ): Promise<"ignored" | "ended" | "cancelled" | "freed"> {
    const registry = await this.cache.ensure().catch((error) => {
      this.log(`registry read failed: ${String(error)}`)
      return this.cache.current
    })
    const request =
      registry &&
      cancelRequested(message, {
        machine: this.options.machine,
        trust: this.trust(registry),
      })
    if (!request) {
      this.log(`ignored cancel request ${message.id}: not an admin's for here`)
      return "ignored"
    }
    const { board, machine } = this.options
    const { run } = request
    const taskId = message.re!
    const { message: root, replies } = await board.thread(taskId)
    const label = parseRunLabel(root.labels?.run)
    if (!label || label.run !== run || label.machine !== machine) {
      this.log(`ignored cancel of ${run}: not the current run on ${taskId}`)
      return "ignored"
    }
    const entry = this.runs.get(run)
    if (entry && entry.taskId !== taskId) {
      this.log(`ignored cancel of ${run}: it runs on another task`)
      return "ignored"
    }
    if (entry) {
      this.log(`cancelling ${run} on ${taskId}`)
      this.cancelled.add(run)
      // Not launched yet: `launch` and the slot's own cleanup see it cancelled.
      return !entry.run || entry.run.cancel() ? "cancelled" : "ignored"
    }
    if (label.state === "requested" || label.state === "queued") {
      this.log(`cancelling ${run} on ${taskId} before it started`)
      this.cancelled.add(run)
      this.handled.add(run)
      this.slots.drop(run)
      this.heldQueue.drop(run)
      await this.cancelPending(taskId, label)
      this.beat(false, false)
      return "cancelled"
    }
    if (
      LIVE_RUN_STATES.includes(label.state) ||
      leftUnclosed(root, label, replies)
    ) {
      // Nothing here runs it: an earlier runner left it, and startup couldn't settle it.
      const outcome = await settleStaleRun(board, taskId, label, {
        now: this.options.now,
        cancelReason: `an admin cancelled the run, which ${machine} was no longer running`,
        cancels: (reply) => reply.id === message.id,
        transcripts: this.options.transcripts,
      })
      if (outcome !== "kept") return "cancelled"
    }
    // Each request is answered once: one refusal covers those made before it.
    // A read that misses this request can't show its answer, so it gets one.
    const asked = replies.findIndex((r) => r.id === message.id)
    const refused =
      asked >= 0 &&
      replies.slice(asked + 1).some((r) => isAnswer(r, run, "refused"))
    const left = await this.freeLeft(root, label, refused)
    if (left) return left === "freed" ? "freed" : "ended"
    // Nothing to say after a cancel that worked, whenever it was asked for.
    if (refused || replies.some((r) => isAnswer(r, run, "cancelled")))
      return "ignored"
    await board.reply(
      taskId,
      `Not cancelled: run ${run} had already ended (${label.state}).`,
      runStatusLabels(run, "refused")
    )
    return "ended"
  }

  /**
   * An admin's cancel of a run that has ended frees its task if the run left
   * its claim behind (ABR-37), and says so. When this machine can't release
   * the claim, the reply says when it ends instead, unless the request was
   * already `refused`. `null` when the run's harness doesn't hold the task, so
   * nothing was left to free.
   */
  private async freeLeft(
    root: MessageView,
    label: RunLabel,
    refused: boolean
  ): Promise<"freed" | "kept" | null> {
    const { board, machine } = this.options
    const left = await freeLeftClaim(board, root, label, (line) =>
      this.log(line)
    )
    if (!left) return null
    const { run, harness } = label
    if (left.outcome === "freed") {
      this.log(`freed ${root.id}, still held for ended run ${run}`)
      await board.reply(
        root.id,
        `Freed: run ${run} had ended (${label.state}) but still held the task. An admin asked for it back.`,
        runStatusLabels(run, "cancelled")
      )
      return "freed"
    }
    this.log(`can't free ${root.id}: its claim wasn't made here`)
    if (!refused)
      await board.reply(
        root.id,
        `Not freed: run ${run} has ended, and ${harness} holds this task with a claim that ${machine} didn't make, so only its holder can release it. It ends at ${left.until}.`,
        runStatusLabels(run, "refused")
      )
    return "kept"
  }

  /**
   * On start: acts on an admin's cancel made while the runner was off for a
   * run that had already ended and still holds its task (ABR-37). One that a
   * runner answered isn't acted on again. False when there was none. Never
   * throws.
   */
  private async freeAsked(
    task: MessageView,
    label: RunLabel,
    registry: RunnerRegistry
  ): Promise<boolean> {
    if (!endedButClaimed(task, label) || this.runs.has(label.run)) return false
    const trust = this.trust(registry)
    const { machine } = this.options
    try {
      const { replies } = await this.options.board.thread(task.id)
      const last = replies.findLast(
        (r) =>
          !r.deleted &&
          (cancelRequested(r, { machine, trust })?.run === label.run ||
            isAnswer(r, label.run, "cancelled") ||
            isAnswer(r, label.run, "refused"))
      )
      if (last?.labels.kind !== "run-cancel") return false
      await this.cancel(last)
      return true
    } catch (error) {
      this.log(`freeing ${task.id} failed: ${String(error)}`)
      return false
    }
  }

  /**
   * Acts on one merge reply (ABR-31). It takes no slot, and works while
   * draining: what isn't merged when the runner stops is left for the next one.
   */
  async merge(message: MessageView): Promise<MergeOutcome> {
    return this.merges ? this.merges.handle(message) : "ignored"
  }

  /**
   * Moves a cancelled request that never started (ABR-30) from `requested` or
   * `queued` to `cancelled`, and says so if that was still to do. The area
   * check can swap the two meanwhile, so the first is tried twice.
   */
  private async cancelPending(
    taskId: string,
    label: Omit<RunLabel, "state">
  ): Promise<void> {
    const { board } = this.options
    for (const state of ["requested", "queued", "requested"] as const)
      if (
        await board.labelIf(
          taskId,
          "run",
          formatRunLabel({ ...label, state: "cancelled" }),
          formatRunLabel({ ...label, state })
        )
      ) {
        await board.reply(
          taskId,
          "An admin cancelled the run before it started.",
          runStatusLabels(label.run, "cancelled")
        )
        return
      }
  }

  /**
   * Starts the held requests whose area has freed up (AB-116), in the order
   * they came, from one look at each project's open tasks. Never throws.
   */
  recheckHeld(): Promise<void> {
    return this.heldQueue.recheck()
  }

  /**
   * Starts waiting requests while slots are free. An implement request that
   * waited for its slot gets its area checked again first (AB-116): one that
   * now has a blocker goes back to waiting for its area and frees the slot.
   */
  private pump(): void {
    if (this.draining || this.pruning) return
    let filled = false
    for (let next = this.slots.next(); next; next = this.slots.next()) {
      filled = true
      const { id, item } = next
      const { channel } = item
      const fresh = this.heldQueue.consumeChecked(id)
      const entry: RunEntry = {
        run: null,
        done: Promise.resolve(null),
        taskId: item.taskId,
      }
      this.runs.set(id, entry)
      entry.done = (async () => {
        if (!fresh) {
          const area = await this.heldQueue
            .checkArea(item, channel)
            .catch((error) => {
              this.heldQueue.holdFallback(id, item, channel)
              this.log(
                `area check for ${id} failed, trying again later: ${String(error)}`
              )
              return "held" as const
            })
          if (area !== "start") return null
        }
        return this.launch(item, entry)
      })()
        .then(async (outcome) => {
          // Cancelled on its way to starting (ABR-30): the label still says it's coming.
          if (this.cancelled.has(id) && !outcome?.started) {
            this.heldQueue.drop(id)
            await this.cancelPending(item.taskId, {
              machine: this.options.machine,
              harness: item.request.harness,
              run: id,
            }).catch((error) =>
              this.log(`cancelling ${id} failed: ${String(error)}`)
            )
          }
          return outcome
        })
        .finally(() => {
          this.slots.finish(id)
          this.runs.delete(id)
          if (!this.abort.signal.aborted) {
            this.autoReview.markDirty()
            this.pump()
            this.beat(false, true)
            void this.recheckHeld()
            void this.tidyWorktrees(item.taskId)
            this.heartbeat.updateUsage()
          }
        })
    }
    // A request that didn't start in this pass waits, so it gets a fresh look.
    this.heldQueue.clearChecked()
    if (filled) this.beat(false, false)
  }

  /**
   * Coalesces and serializes heartbeat writes so simultaneous slot changes
   * send one write with the latest `free` count and never land out of order.
   */
  beat(refresh = false, scanReviews = true): void {
    this.heartbeat.beat(refresh, scanReviews)
  }

  /** Moves the `run` label from this request's `requested` to `cancelled`, only if it still names it. */
  private async cancelRequest(taskId: string, request: RunRequest) {
    const expected = requestedLabel(request)
    await this.options.board.labelIf(
      taskId,
      "run",
      expected.replace(/^requested:/, "cancelled:"),
      expected
    )
  }

  /** Scan at startup, on slot changes and on periodic heartbeats. The conditional
   * label elects one machine, even when an admin requests a review concurrently. */
  async scanReviews(
    prefetched?: RunnerRegistry,
    options?: { force?: boolean }
  ) {
    const registry = prefetched ?? (await this.refresh())
    await this.autoReview.scan(registry, options)
  }

  private async launch(
    item: PendingRun,
    entry: RunEntry
  ): Promise<RunOutcome | null> {
    const { board, adapters } = this.options
    if (this.cancelled.has(item.request.run)) return null
    try {
      let registry = this.cache.current
      if (
        item.request.mode === "review" ||
        item.orchestrated ||
        item.request.profile
      )
        registry = await this.refresh().catch(async (error) => {
          await this.cancelRequest(item.taskId, item.request)
          throw error
        })
      if (
        item.orchestrated &&
        !directDispatch(
          registry?.dispatch ?? "press",
          findEndpoint({ endpoints: this.endpoints }, item.request.environment)
            ?.environment === "home"
            ? "home"
            : "other"
        )
      ) {
        await board.reply(
          item.taskId,
          "Not started: direct dispatch is disabled.",
          runStatusLabels(item.request.run, "refused")
        )
        await this.cancelRequest(item.taskId, item.request)
        return null
      }
      const profile = item.request.profile
        ? registry?.profiles.find((p) => p.name === item.request.profile)
        : undefined
      if (
        item.request.profile &&
        (!profileMatches(profile, item.request) ||
          (profile.name === "orchestrator" && !item.chat))
      ) {
        await board.reply(
          item.taskId,
          "Not started: the agent profile is unavailable or changed.",
          runStatusLabels(item.request.run, "refused")
        )
        await this.cancelRequest(item.taskId, item.request)
        return null
      }
      const thread = await board.thread(item.taskId)
      const { message } = thread
      const project = item.chat
        ? registry?.machineThread &&
          message.labels.kind === "chat" &&
          (message.labels.repo ?? "") === item.chat.repo &&
          message.labels.profile === item.request.profile &&
          message.text === item.chat.prompt
          ? registry.projects.find((p) => p.repo === item.chat?.repo)
          : null
        : registry && projectFor(registry, message.channel)
      const scratchChat =
        !!item.chat &&
        profile?.workspace === "none" &&
        message.labels.kind === "chat" &&
        message.labels.profile === profile.name &&
        message.text === item.chat.prompt &&
        registry?.machineThread
      if (!project && !scratchChat) {
        await board.reply(
          item.taskId,
          item.chat
            ? "Not started: check the chat, machine and repository settings."
            : `Not started: ${message.channel} isn't a registered project's work channel.`,
          runStatusLabels(item.request.run, "refused")
        )
        // So the label doesn't hold the area as if a run were coming (AB-140).
        await this.cancelRequest(item.taskId, item.request)
        return null
      }
      // A Sandbox run may use its own adapter, such as Claude without a paid key (AB-152),
      // and a run on another machine or in a container the CLIs there (AB-158).
      const type = endpointType(
        findEndpoint({ endpoints: this.endpoints }, item.request.environment) ??
          HOME
      )
      const adapter =
        (type === "sandbox" &&
          this.options.sandbox?.adapters?.find(
            (a) => a.name === item.request.harness
          )) ||
        (type !== "local" &&
          type !== "sandbox" &&
          this.options.remoteAdapters?.find(
            (a) => a.name === item.request.harness
          )) ||
        adapters.find((a) => a.name === item.request.harness)!
      if (this.abort.signal.aborted || this.cancelled.has(item.request.run))
        return null
      const run = (entry.run = new Run(
        {
          ...this.options,
          adapter,
          onClaudeUsage: (line) => this.heartbeat.recordClaudeUsageLine(line),
        },
        {
          ...item,
          project: project ?? null,
          profile,
          reviews: registry?.reviews,
          dispatch: registry?.dispatch,
          initialThread: thread,
        }
      ))
      const outcome = await run.execute()
      this.log(
        outcome.started
          ? `run ${run.id} ${outcome.session.status} (exit ${outcome.session.exit ?? "none"})`
          : `run ${run.id} not started: ${outcome.reason}`
      )
      this.launchFailures.delete(item.request.run)
      return outcome
    } catch (error) {
      this.log(`run ${item.request.run} failed: ${String(error)}`)
      // Failed before it started: the label still says `requested` (AB-140).
      if (!entry.run?.began) await this.launchFailed(item, error)
      return null
    }
  }

  /**
   * A request whose launch failed before the run started, say on a board
   * read: tried again after `launchRetryMs`, up to `LAUNCH_TRIES` in all, then
   * refused with the reason and its label moved to `cancelled`, so it never
   * sits as `requested` holding its area until a restart (AB-140). A drain
   * leaves it `requested` for the next runner.
   */
  private async launchFailed(item: PendingRun, error: unknown): Promise<void> {
    const { run } = item.request
    const tries = (this.launchFailures.get(run) ?? 0) + 1
    if (this.draining || this.abort.signal.aborted || this.cancelled.has(run)) {
      this.launchFailures.delete(run)
      return
    }
    if (tries < LAUNCH_TRIES) {
      this.launchFailures.set(run, tries)
      this.log(
        `run ${run} on ${item.taskId}: trying again (${tries} of ${LAUNCH_TRIES - 1})`
      )
      const timer = setTimeout(() => {
        this.launchRetries.delete(timer)
        if (
          this.draining ||
          this.abort.signal.aborted ||
          this.cancelled.has(run)
        ) {
          this.launchFailures.delete(run)
          return
        }
        this.slots.enqueue(run, item)
        this.pump()
      }, this.options.launchRetryMs ?? 30_000)
      this.launchRetries.add(timer)
      return
    }
    this.launchFailures.delete(run)
    const reason = maskText(
      String(error instanceof Error ? error.message : error).split("\n")[0]
    ).slice(0, 200)
    try {
      await this.options.board.reply(
        item.taskId,
        `Not started: the runner couldn't start it after ${LAUNCH_TRIES} tries (${reason}). Start it again from the task.`,
        runStatusLabels(run, "refused")
      )
      await this.cancelRequest(item.taskId, item.request)
    } catch (failure) {
      this.log(`cancelling ${run} failed: ${String(failure)}`)
    }
  }

  /**
   * What the runner finds on start, in open tasks whose `run` label names
   * this machine: requests made while it was off (`requested`), which are
   * checked and queued like any other (the label only points at the request;
   * the request reply is what's checked), and runs it left `running` or
   * `waiting` when it stopped without settling them, which are settled now
   * (AB-77), as are those whose label someone moved to an ended state while
   * the claim stayed held (ABR-34). A run or request an admin cancelled
   * meanwhile ends as `cancelled` instead (ABR-30). Merges asked for meanwhile
   * are done too (ABR-31), without holding up the start.
   */
  async recover(): Promise<void> {
    const registry = this.cache.current ?? (await this.refresh())
    for (const project of [...registry.projects, { channel: CHAT_CHANNEL }]) {
      const tasks = await (
        project.channel === CHAT_CHANNEL
          ? this.options.board.channelRoots(CHAT_CHANNEL)
          : this.options.board.openTasks(project.channel)
      ).catch((error) => {
        this.log(`startup scan of ${project.channel} failed: ${String(error)}`)
        return []
      })
      for (const task of tasks) {
        if (this.merges && task.labels?.stage === "review" && task.labels.pr)
          await this.options.board.thread(task.id).then(
            (thread) => this.merges!.recover(thread, registry),
            (error) =>
              this.log(
                `looking for a merge request on ${task.id} failed: ${String(error)}`
              )
          )
        const label = parseRunLabel(task.labels?.run)
        if (!label || label.machine !== this.options.machine) continue
        if (await this.freeAsked(task, label, registry)) continue
        const cancels = (reply: MessageView) =>
          cancelRequested(reply, {
            machine: this.options.machine,
            trust: this.trust(registry),
          })?.run === label.run
        if (
          LIVE_RUN_STATES.includes(label.state) ||
          endedButClaimed(task, label)
        ) {
          if (this.runs.has(label.run)) continue // this process's own run
          await settleStaleRun(this.options.board, task.id, label, {
            now: this.options.now,
            cancels,
            transcripts: this.options.transcripts,
          }).then(
            (outcome) =>
              outcome !== "skipped" &&
              this.log(`run ${label.run} left ${label.state}: ${outcome}`),
            (error) =>
              this.log(
                `run ${label.run} left ${label.state}, settling failed: ${String(error)}`
              )
          )
          continue
        }
        // Requested, or queued behind a busy area (AB-116): checked again as new.
        if (label.state !== "requested" && label.state !== "queued") continue
        const { replies } = await this.options.board.thread(task.id)
        // Ran and closed already, with the label left behind (AB-140).
        if (
          await relabelFromSession(this.options.board, task.id, label, replies)
            .then((closed) => {
              if (closed)
                this.log(`run ${label.run} left ${label.state}: relabelled`)
              return closed
            })
            .catch((error) => {
              this.log(`relabelling ${label.run} failed: ${String(error)}`)
              return true
            })
        )
          continue
        // A dispatch refused before its label was set can leave a late
        // requested label. Do not requeue an already refused request.
        if (
          replies.some(
            (r) =>
              !r.deleted &&
              r.labels?.kind === "run-status" &&
              r.labels.run === label.run &&
              r.labels.status === "refused"
          )
        ) {
          await this.options.board
            .labelIf(
              task.id,
              "run",
              task.labels.run.replace(/^(requested|queued):/, "cancelled:"),
              task.labels.run
            )
            .catch((error) =>
              this.log(
                `cancelling refused run ${label.run} failed: ${String(error)}`
              )
            )
          continue
        }
        if (replies.some(cancels)) {
          this.handled.add(label.run)
          await this.cancelPending(task.id, label).then(
            () => this.log(`run ${label.run} left ${label.state}: cancelled`),
            (error) =>
              this.log(`cancelling ${label.run} failed: ${String(error)}`)
          )
          continue
        }
        const request = replies.findLast(
          (r) =>
            r.labels?.kind === "run" && r.labels.run === label.run && !r.deleted
        )
        if (request) await this.handle(request)
        else
          this.log(
            `task ${task.id} says run ${label.run} was requested, but has no request reply`
          )
      }
    }
    await this.sweepSandboxes()
  }

  /** Stops leftover Sandboxes tagged with this machine whose run is no longer live (ABR-26). Never throws. */
  private async sweepSandboxes(): Promise<void> {
    const sweep = this.options.sandbox?.host.sweepLeftovers
    if (!sweep) return
    try {
      const stopped = await sweep.call(this.options.sandbox!.host, {
        machine: this.options.machine,
        liveRuns: new Set(this.runs.keys()),
      })
      for (const name of stopped)
        this.log(`stopped leftover Sandbox ${name} from an inactive run`)
    } catch (error) {
      this.log(`sweeping leftover Sandboxes failed: ${String(error)}`)
    }
  }

  /**
   * Tidies transcripts (§14.8, §14.9): removes local logs uploaded more than 7
   * days ago, and deletes transcripts in the store past the retention setting.
   * Never throws.
   */
  async maintain(): Promise<void> {
    await this.pruneStore()
    const transcripts = this.options.transcripts
    if (!transcripts) return
    try {
      const removed = transcripts.sweepLocal()
      if (removed > 0)
        this.log(
          `removed ${removed} local log${removed === 1 ? "" : "s"} uploaded over 7 days ago`
        )
    } catch (error) {
      this.log(`tidying local logs failed: ${String(error)}`)
    }
    const registry = this.cache.isFresh(false)
      ? this.cache.current
      : await this.refresh().catch(() => this.cache.current)
    if (!registry) return
    await transcripts
      .applyRetention(registry.retention)
      .catch((error) =>
        this.log(`deleting old transcripts failed: ${String(error)}`)
      )
  }

  /**
   * Prunes pnpm's store of packages no project uses any more (AB-86), so it
   * doesn't grow with every run's dependencies. Only when no run is going,
   * and no run starts until it's done. Never throws.
   */
  private async pruneStore(): Promise<void> {
    if (
      !this.options.pruneStore ||
      this.runs.size > 0 ||
      this.draining ||
      this.abort.signal.aborted
    )
      return
    // Once a day, not on every restart: the stamp says when it last ran.
    const stamp = join(this.options.logDir, "store-pruned")
    let last = NaN
    try {
      last = Date.parse(readFileSync(stamp, "utf8"))
    } catch {
      // never pruned here
    }
    if (this.now().getTime() - last < PRUNE_EVERY_MS) return
    this.pruning = true
    const timeoutMs = this.options.pruneTimeoutMs ?? DEFAULT_PRUNE_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const out = await Promise.race([
        this.options.pruneStore(),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeoutMs)
        }),
      ])
      if (out === "timeout")
        this.log(
          `pruning the pnpm store took over ${Math.round(timeoutMs / 1000)}s; starting runs again`
        )
      else if (out.code === 0) this.log("pruned the pnpm store")
      else
        this.log(
          `pruning the pnpm store failed: ${out.output.trim().slice(0, 300)}`
        )
      try {
        mkdirSync(this.options.logDir, { recursive: true })
        writeFileSync(stamp, this.now().toISOString())
      } catch (error) {
        this.log(`recording the store prune failed: ${String(error)}`)
      }
    } catch (error) {
      this.log(`pruning the pnpm store failed: ${String(error)}`)
    } finally {
      clearTimeout(timer)
      this.pruning = false
      if (!this.abort.signal.aborted) this.pump()
    }
  }

  /** Reaps what runs this process doesn't track left behind (AB-86). Never throws. */
  private async reapLeftovers(): Promise<void> {
    const sweep = this.options.sweepLeftovers ?? sweepLeftovers
    let result: LeftoverResult
    try {
      result = await sweep({
        logDir: this.options.logDir,
        reposDir: this.options.reposDir,
        exec: this.options.docker,
        liveRuns: () => new Set(this.runs.keys()),
        liveWorktrees: () =>
          [...this.runs.values()].flatMap((r) =>
            r.run?.worktree ? [r.run.worktree] : []
          ),
      })
    } catch (error) {
      this.log(`reaping leftovers failed: ${String(error)}`)
      return
    }
    for (const p of result.processes)
      this.log(
        `stopped pid ${p.pid} left by run ${p.run}, which isn't live (${p.command})`
      )
    for (const run of result.pending ?? [])
      this.log(`kept TMPDIR of run ${run} for cleanup retry`)
    for (const run of result.tmp) this.log(`removed TMPDIR of run ${run}`)
    for (const c of result.containers)
      this.log(`removed ${c} from an inactive run`)
    for (const path of result.untracked ?? [])
      if (!this.reportedWorktrees.has(path)) {
        this.reportedWorktrees.add(path)
        this.log(`worktree ${path} isn't the runner's: left alone`)
      }
  }

  /**
   * Removes the worktrees of completed and cancelled tasks that are safe to
   * remove (AB-81): never one a run here is live on, nor one with uncommitted
   * or unpushed work. One sweep at a time; a call during one runs another
   * after it. Passing `taskId` checks only that task's ledger entry (ABR-16);
   * omitting it checks the whole ledger. Never throws.
   */
  tidyWorktrees(taskId?: string): Promise<void> {
    if (this.abort.signal.aborted) return Promise.resolve()
    if (taskId === undefined) this.sweepTasks = "all"
    else if (this.sweepTasks !== "all") {
      this.sweepTasks ??= new Set()
      this.sweepTasks.add(taskId)
    }
    if (this.sweeping) return this.sweeping
    const once = async () => {
      while (this.sweepTasks !== null && !this.abort.signal.aborted) {
        const scope = this.sweepTasks
        this.sweepTasks = null
        await sweepWorktrees({
          board: this.options.board,
          machine: this.options.machine,
          logDir: this.options.logDir,
          reposDir: this.options.reposDir,
          liveTasks: () =>
            new Set([...this.runs.values()].map((r) => r.taskId)),
          ...(scope === "all" ? {} : { taskIds: scope }),
          signal: this.abort.signal,
          log: this.log,
        }).catch((error) =>
          this.log(`tidying worktrees failed: ${String(error)}`)
        )
        await this.reapLeftovers()
      }
    }
    this.sweeping = once().finally(() => (this.sweeping = null))
    return this.sweeping
  }

  /** Follows the board until `stop()`: the startup scan, then the feed of new requests. */
  async start(): Promise<void> {
    const { board, machine } = this.options
    const signal = this.abort.signal
    const cursor = await board.head(signal)
    await this.refresh()
    await this.options.transcripts
      ?.resume()
      .catch((error) =>
        this.log(`resuming transcript uploads failed: ${String(error)}`)
      )
    await this.recover()
    // Worktrees runs from before AB-81 made, then any whose task was done while the runner was off.
    try {
      const adopted = adoptRunRecords(
        this.options.logDir,
        this.options.reposDir
      )
      if (adopted > 0)
        this.log(
          `found ${adopted} worktree${adopted === 1 ? "" : "s"} earlier runs made`
        )
    } catch (error) {
      this.log(`reading earlier runs' worktrees failed: ${String(error)}`)
    }
    void this.tidyWorktrees()
    this.sweepTimer = setInterval(
      () => void this.tidyWorktrees(),
      this.options.worktreeSweepMs ?? DEFAULT_WORKTREE_SWEEP_MS
    )
    this.sweepTimer.unref?.()
    void this.maintain()
    this.maintenanceTimer = setInterval(
      () => void this.maintain(),
      this.options.maintenanceMs ?? DEFAULT_MAINTENANCE_MS
    )
    this.maintenanceTimer.unref?.()
    this.areaTimer = setInterval(
      () => void this.recheckHeld(),
      this.options.areaCheckMs ?? DEFAULT_AREA_CHECK_MS
    )
    this.areaTimer.unref?.()
    this.beat()
    await this.heartbeat.idle()
    this.heartbeat.updateUsage()
    this.heartbeat.startTimers()
    this.log(`following run requests for ${machine} (slots ${this.slots.size})`)
    try {
      await followBoard({
        board,
        machine,
        cursor,
        signal,
        retryMs: this.options.retryMs,
        cache: this.cache,
        log: this.log,
        onEvent: async (event) => {
          if (event.kind === "registry") {
            this.cache.invalidate()
          } else if (event.kind === "activity") {
            this.autoReview.invalidateTask(event.threadId)
          } else if (event.kind === "request") {
            this.autoReview.invalidateTask(event.message.re!)
            await this.handle(event.message).catch((error) =>
              this.log(`request ${event.message.id} failed: ${String(error)}`)
            )
          } else if (event.kind === "cancel") {
            this.autoReview.invalidateTask(event.message.re!)
            await this.cancel(event.message).catch((error) =>
              this.log(`cancel ${event.message.id} failed: ${String(error)}`)
            )
          } else if (event.kind === "merge") {
            this.autoReview.invalidateTask(event.message.re!)
            // Not awaited: it can wait minutes for CI, and the feed goes on.
            void this.merge(event.message)
          }
        },
      })
    } finally {
      this.heartbeat.stopTimers()
      clearInterval(this.maintenanceTimer)
      this.maintenanceTimer = undefined
      clearInterval(this.sweepTimer)
      this.sweepTimer = undefined
      clearInterval(this.areaTimer)
      this.areaTimer = undefined
      this.clearLaunchRetries()
    }
  }

  private clearLaunchRetries(): void {
    for (const timer of this.launchRetries) clearTimeout(timer)
    this.launchRetries.clear()
  }

  /**
   * What a restart does by default (AB-78): starts no new run, leaves queued and
   * new requests `requested` for the next runner, and waits for every run going
   * to end its own way (handoff, idle limit, Stop or Cancel). Keeps following
   * the board and beating meanwhile, with no free slots. Resolves once no run
   * is left; then call `stop()`. `stop()` during a drain stops the runs at once.
   */
  async drain(): Promise<void> {
    if (!this.draining) {
      this.draining = true
      for (const id of this.slots.waiting()) {
        this.slots.drop(id)
        this.handled.delete(id)
        this.log(`draining: left ${id} for the restarted runner`)
      }
      // Queued behind a busy area (AB-116): the label stays `queued`, and the
      // next runner checks it again on start.
      for (const id of this.heldQueue.keys()) {
        this.handled.delete(id)
        this.log(`draining: left ${id} queued for the restarted runner`)
      }
      this.heldQueue.clear()
      this.beat(false, false)
    }
    const ids = [...this.runs.keys()]
    this.log(
      ids.length === 0
        ? "draining: no runs going"
        : `draining: waiting for ${ids.length} run${ids.length === 1 ? "" : "s"} to end (${ids.join(", ")}); \`runner/scripts/restart --now\` or SIGUSR2 stops them now`
    )
    while (this.runs.size > 0)
      await Promise.all([...this.runs.values()].map((r) => r.done))
  }

  /** Stops following, stops every run, and waits for them to settle up on the board. */
  stop(reason = "the runner stopped"): Promise<void> {
    this.stopping ??= this.stopOnce(reason)
    return this.stopping
  }

  private async stopOnce(reason: string): Promise<void> {
    this.heartbeat.stopTimers()
    this.abort.abort()
    for (const { run } of this.runs.values()) run?.stop(reason)
    await Promise.all([...this.runs.values()].map((r) => r.done))
    clearInterval(this.maintenanceTimer)
    this.maintenanceTimer = undefined
    clearInterval(this.sweepTimer)
    this.sweepTimer = undefined
    clearInterval(this.areaTimer)
    this.areaTimer = undefined
    this.clearLaunchRetries()
    await this.heldQueue.idle()
    await this.merges?.idle()
    await this.sweeping
    await this.heartbeat.idleUsage()
    await this.options.transcripts?.stop()
    await this.heartbeat.idle()
  }

  /** Waits for every run going now (tests). */
  async idle(): Promise<void> {
    while (this.runs.size > 0)
      await Promise.all([...this.runs.values()].map((r) => r.done))
    await this.merges?.idle()
    await this.heartbeat.idle()
  }
}
