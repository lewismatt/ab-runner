import { profileMatches } from "@ab-runner/protocol/runs/profiles"
/**
 * The runner service (DESIGN §14.2–§14.3, §14.7, §14.9): follows the board for
 * run requests naming this machine, checks each one, starts it when a slot is
 * free, and keeps the machine's `seen`, `free` and `runner` heartbeat labels
 * current on `agent-board/projects` (AB-66).
 */
import {
  CHAT_CHANNEL,
  parseRunLabel,
  runStatusLabels,
  type RunRequest,
} from "@ab-runner/protocol/runs/records"
import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import {
  canReview,
  isLiveRun,
  queuedLabel,
  requestedLabel,
  runRequestReply,
  runRefusal,
} from "@ab-runner/protocol/runs/request"
import { taskFromThread } from "./prompt"
import pkg from "../package.json"
import { retryAfterMs, type MessageView, type RunnerBoard } from "./board"
import { adoptRunRecords, sweepWorktrees } from "./cleanup"
import {
  encodeModels,
  preferred,
  type Catalog,
  type Models,
} from "@ab-runner/protocol/runs/models"
import type { HarnessAdapter } from "./harness/types"
import { directDispatch } from "@ab-runner/protocol/runs/policy"
import {
  endpointType,
  findEndpoint,
  HOME,
  type Endpoint,
} from "@ab-runner/protocol/runs/endpoints"
import type { SessionLog } from "./log"
import { readRegistry, projectFor, type RunnerRegistry } from "./registry"
import { evaluateRequest, VERCEL_PERSON, type Trust } from "./requests"
import {
  type Control,
  refuseUnmatchedLabel,
  Run,
  type RunDeps,
  type RunOutcome,
} from "./run"
import { Slots } from "./slots"
import {
  boardUsageSink,
  parseClaudeUsage,
  storeUsageSink,
  UsagePublisher,
  type UsageStore,
} from "./usage"
import type {
  AntigravityUsage,
  ClaudeUsage,
  CodexUsage,
} from "@ab-runner/protocol/runs/usage"
import { sweepLeftovers, type LeftoverResult } from "./teardown"
import { maskText } from "./mask"
import { LIVE_RUN_STATES, relabelFromSession, settleStaleRun } from "./stale"
import {
  areaSnapshot,
  blockerFor,
  blockerName,
  type AreaSnapshot,
  type PrOpen,
} from "./area"

/** Waits `ms`, ending early if `signal` aborts. */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    timer.unref?.()
    signal.addEventListener("abort", done, { once: true })
  })
}

export const RUNNER_VERSION = pkg.version
export const DEFAULT_HEARTBEAT_MS = 5 * 60_000
/**
 * Safety backstop TTL for the cached registry and review skip-cache while the
 * live board feed is connected (ABR-16): live events invalidate immediately,
 * policy/profile-sensitive launches always verify fresh state before claiming,
 * and periodic reconciliation recovers any missed activity.
 */
export const DEFAULT_REGISTRY_TTL_MS = 15 * 60_000
/** Maximum backoff between board feed retries (ABR-16). */
const MAX_FEED_RETRY_MS = 5 * 60_000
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
  /** How long a request whose launch failed waits before it's tried again (AB-140). */
  launchRetryMs?: number
}

/** Tries a request gets when its launch fails before the run starts (AB-140). */
export const LAUNCH_TRIES = 3

type Pending = {
  automatic?: boolean
  orchestrated?: boolean
  /** The project channel the task is in, for the area check (AB-116). */
  channel: string
  chat?: { repo: string; prompt: string }
  taskId: string
  request: RunRequest
}
/**
 * An accepted implement request waiting for its area to free up (AB-116), or
 * for a look at its area that failed: then `area` is empty and `behind` null,
 * and its `run` label stays as it was until a later look settles it.
 */
type Held = {
  item: Pending
  channel: string
  area: string
  /** The key (or id) of the task it's queued behind, as its last status reply says. */
  behind: string | null
}
type RunEntry = {
  run: Run | null
  done: Promise<RunOutcome | null>
  /** The task (or chat) the run is for: its worktrees are left alone while it lives. */
  taskId: string
}

export class Runner {
  readonly version: string
  private readonly slots: Slots<Pending>
  private readonly runs = new Map<string, RunEntry>()
  /** Run ids this process has handled (refused, queued, started), so a request is acted on once. */
  private readonly handled = new Set<string>()
  /** Requests whose launch failed before the run started, and how often (AB-140). */
  private readonly launchFailures = new Map<string, number>()
  private readonly launchRetries = new Set<ReturnType<typeof setTimeout>>()
  /** Requests queued behind another task in their area, in the order they came (AB-116). */
  private readonly held = new Map<string, Held>()
  /** Requests whose area was just checked, so the next pump starts them without a second look. */
  private readonly checked = new Set<string>()
  private areaTimer: ReturnType<typeof setInterval> | undefined
  private rechecking: Promise<void> | null = null
  private recheckAgain = false
  // The subscription can deliver a reply before board.reply resolves. Match the
  // board-issued message id, since the run id is already visible on the task.
  private readonly automaticReplies = new Map<string, Promise<MessageView>>()
  private registry: RunnerRegistry | null = null
  private registryAt = 0
  private registryDirty = true
  private registryGeneration = 0
  private registryAppliedGeneration = -1
  private refreshing: {
    generation: number
    promise: Promise<RunnerRegistry | null>
  } | null = null
  private feedLive = false
  /** Review-stage tasks already scanned while the feed is live and found ineligible (ABR-16). */
  private readonly reviewChecked = new Set<string>()
  private reviewsDirty = true
  private reviewsGeneration = 0
  private reviewCheckedAt = 0
  private readonly abort = new AbortController()
  private readonly now: () => Date
  private readonly log: (line: string) => void
  private usageTimer: ReturnType<typeof setInterval> | undefined
  private usageWork: Promise<void> | null = null
  private readonly usage: UsagePublisher
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private heartbeatDirty = false
  private heartbeatRefresh = false
  private heartbeatScanReviews = false
  private heartbeatRunning = false
  private heartbeatWork: Promise<void> = Promise.resolve()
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
    this.slots = new Slots<Pending>(2, (item) => item.request.environment)
    this.slots.setLanes(
      Object.fromEntries(
        (options.endpoints ?? [])
          .filter((e) => e.slots)
          .map((e) => [e.environment, e.slots!])
      )
    )
    this.now = options.now ?? (() => new Date())
    this.log = options.log ?? ((line) => console.log(line))
    this.usage = new UsagePublisher(
      options.usageStore
        ? storeUsageSink(options.usageStore, options.machine)
        : boardUsageSink(options.board, () => this.registry?.machineThread?.id),
      this.now,
      this.log
    )
  }

  /** Free slots and waiting requests, for the heartbeat (AB-66) and tests. */
  state() {
    return {
      slots: this.slots.size,
      free: this.slots.free,
      running: [...this.runs.keys()],
      waiting: this.slots.waiting(),
      held: [...this.held.keys()],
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

  /** Marks cached registry and review scan state stale (ABR-16). */
  private invalidateRegistry(): void {
    this.registryDirty = true
    this.registryGeneration++
    this.reviewChecked.clear()
    this.reviewsDirty = true
    this.reviewsGeneration++
    this.reviewCheckedAt = 0
  }

  /** Whether the cached registry is clean and within its safety TTL while the feed is live. */
  private registryFresh(requireLive = true): boolean {
    if (!this.registry || this.registryDirty) return false
    if (requireLive && !this.feedLive) return false
    const ttl = this.options.registryTtlMs ?? DEFAULT_REGISTRY_TTL_MS
    return this.now().getTime() - this.registryAt < ttl
  }

  /** Uses the cached registry when live and clean; otherwise reads fresh from the board. */
  private async ensureRegistry(): Promise<RunnerRegistry> {
    if (this.registryFresh()) return this.registry!
    return this.refresh()
  }

  /**
   * Re-reads the registry: admins, projects, and this machine's settings
   * (single-flight per generation). Invalidated reads never publish state or
   * get returned to callers.
   */
  async refresh(): Promise<RunnerRegistry> {
    const maxAttempts = 5
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (
        this.refreshing &&
        this.refreshing.generation === this.registryGeneration
      ) {
        const shared = await this.refreshing.promise
        if (shared) return shared
        if (
          this.registry &&
          !this.registryDirty &&
          this.registryAppliedGeneration === this.registryGeneration
        )
          return this.registry
        continue
      }
      const generation = this.registryGeneration
      const startedAt = this.now().getTime()
      const promise = (async () => {
        const roots = await this.options.board.registryRoots()
        const registry = readRegistry(
          roots,
          this.options.machine,
          this.options.appPrincipal,
          this.options.team
        )
        if (this.registryGeneration !== generation) return null
        for (const problem of registry.problems)
          this.log(`registry: ${problem}`)
        this.slots.resize(registry.machine.slots)
        this.registry = registry
        this.registryAt = startedAt
        this.registryDirty = false
        this.registryAppliedGeneration = generation
        return registry
      })()
      const inflight = { generation, promise }
      this.refreshing = inflight
      let result: RunnerRegistry | null
      try {
        result = await promise
      } finally {
        if (this.refreshing === inflight) this.refreshing = null
      }
      if (result) return result
      // A newer generation already published and is still clean.
      if (
        this.registry &&
        !this.registryDirty &&
        this.registryAppliedGeneration === this.registryGeneration
      )
        return this.registry
      if (this.abort.signal.aborted)
        throw new Error("Runner stopped while refreshing registry.")
    }
    throw new Error("Registry kept changing while refreshing.")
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
    const registry = await this.ensureRegistry().catch((error) => {
      this.log(`registry read failed: ${String(error)}`)
      return this.registry
    })
    if (!registry || this.draining || (runId && this.handled.has(runId)))
      return "ignored"

    const posting = runId && this.automaticReplies.get(runId)
    const automaticReplyId = posting ? (await posting).id : undefined
    if (posting && (this.draining || this.handled.has(runId))) return "ignored"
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
        const item: Pending = {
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
        const area = await this.checkArea(item, message.channel)
        if (area === "held") return "held"
        if (area === "dropped") return "ignored"
        this.checked.add(verdict.request.run)
        this.slots.enqueue(verdict.request.run, item)
        this.pump()
        return "queued"
      }
    }
  }

  /**
   * The WIP limit (AB-115, AB-116, DESIGN §14.3): an implement request waits
   * while another task in its area is in flight. Reviews, chats and requests
   * an admin started anyway skip the check. Runs when a request arrives and
   * again when it reaches a free slot, since its area can fill while it waits
   * for one. Answers "held" when the request waits, also when the area can't
   * be read (a later look decides), "dropped" when the task's `run` label no
   * longer names it, and "start" otherwise.
   */
  private async checkArea(
    item: Pending,
    channel: string
  ): Promise<"start" | "held" | "dropped"> {
    if (item.chat || item.request.mode !== "implement" || item.request.override)
      return "start"
    const { board } = this.options
    const { run } = item.request
    let found: ReturnType<typeof blockerFor>
    try {
      const roots = await board.openTasks(channel)
      const area = roots.find((r) => r.id === item.taskId)?.labels.area?.trim()
      const snapshot = await areaSnapshot(
        roots,
        new Set(area ? [area] : []),
        this.options.prOpen,
        this.now()
      )
      found = blockerFor(snapshot, item.taskId)
    } catch (error) {
      // Starting blind could collide with a task in flight: wait for a look that works.
      this.held.set(run, { item, channel, area: "", behind: null })
      this.log(
        `area check for ${run} on ${item.taskId} failed, trying again later: ${String(error)}`
      )
      return "held"
    }
    if (found.task?.area && found.blocker)
      return (await this.hold(
        item,
        channel,
        found.task.area,
        blockerName(found.blocker)
      ))
        ? "held"
        : "dropped"
    // A run queued before a restart (`recover()`) goes back to `requested` to start.
    const queued = queuedLabel(item.request)
    if (
      found.task?.labels.run === queued &&
      !(await board.labelIf(
        item.taskId,
        "run",
        requestedLabel(item.request),
        queued
      ))
    ) {
      this.log(`run ${run} on ${item.taskId} isn't queued any more: dropped`)
      return "dropped"
    }
    return "start"
  }

  /**
   * Holds a request behind `behind` (AB-116): moves its `run` label from
   * `requested` to `queued` and says so. False when the label no longer
   * names the request.
   */
  private async hold(
    item: Pending,
    channel: string,
    area: string,
    behind: string
  ): Promise<boolean> {
    const { board } = this.options
    const { run } = item.request
    const queued = queuedLabel(item.request)
    if (
      !(await board.labelIf(
        item.taskId,
        "run",
        queued,
        requestedLabel(item.request)
      ))
    ) {
      const thread = await board.thread(item.taskId)
      const current = thread.message.labels.run
      if (current === requestedLabel(item.request)) {
        // The requested label arrived between the conditional write and the
        // read. Check the area again before moving it to queued.
        this.held.set(run, { item, channel, area, behind: null })
        return true
      }
      if (current !== queued) {
        await refuseUnmatchedLabel(board, thread, item.request)
        this.held.delete(run)
        this.log(
          `run ${run} on ${item.taskId} isn't requested any more: dropped`
        )
        return false
      }
    }
    this.held.set(run, { item, channel, area, behind })
    this.log(`queued ${run} on ${item.taskId} behind ${behind} (area ${area})`)
    await this.sayQueued(item.taskId, run, area, behind)
    return true
  }

  /**
   * Says a run is queued behind `behind`, unless the run's latest status
   * already says so: the card and Session show the latest one, so a blocker
   * that comes back after another is said again. Never throws.
   */
  private async sayQueued(
    taskId: string,
    run: string,
    area: string,
    behind: string
  ): Promise<void> {
    const { board, machine } = this.options
    try {
      const { replies } = await board.thread(taskId)
      const latest = replies.findLast(
        (r) =>
          !r.deleted && r.labels?.kind === "run-status" && r.labels.run === run
      )
      if (
        latest?.labels?.status === "queued" &&
        latest.labels.behind === behind
      )
        return
      await board.reply(
        taskId,
        `Queued behind ${behind} (area ${area}). ${machine} starts this run once ${behind} is no longer in flight.`,
        runStatusLabels(run, "queued", behind)
      )
    } catch (error) {
      this.log(`saying ${run} is queued failed: ${String(error)}`)
    }
  }

  /**
   * Starts the held requests whose area has freed up (AB-116), in the order
   * they came, from one look at each project's open tasks. Drops those whose
   * `run` label no longer names them: a newer request replaced it, or the
   * task closed. One check at a time; a call during one runs another after
   * it. Never throws.
   */
  recheckHeld(): Promise<void> {
    if (this.abort.signal.aborted || this.held.size === 0)
      return Promise.resolve()
    if (this.rechecking) {
      this.recheckAgain = true
      return this.rechecking
    }
    const once = async () => {
      do {
        this.recheckAgain = false
        await this.releaseHeld().catch((error) =>
          this.log(`checking queued runs failed: ${String(error)}`)
        )
      } while (
        this.recheckAgain &&
        this.held.size > 0 &&
        !this.abort.signal.aborted
      )
    }
    this.rechecking = once().finally(() => (this.rechecking = null))
    return this.rechecking
  }

  private async releaseHeld(): Promise<void> {
    const { board } = this.options
    const byChannel = new Map<string, Held[]>()
    for (const h of this.held.values())
      byChannel.set(h.channel, [...(byChannel.get(h.channel) ?? []), h])
    let released = false
    for (const [channel, waiting] of byChannel) {
      if (this.draining || this.abort.signal.aborted) break
      let snapshot: AreaSnapshot
      try {
        const roots = await board.openTasks(channel)
        const areas = new Set<string>()
        for (const h of waiting) {
          const area = roots
            .find((r) => r.id === h.item.taskId)
            ?.labels.area?.trim()
          if (area) areas.add(area)
        }
        snapshot = await areaSnapshot(
          roots,
          areas,
          this.options.prOpen,
          this.now()
        )
      } catch (error) {
        this.log(`area check of ${channel} failed: ${String(error)}`)
        continue
      }
      for (const h of waiting) {
        if (this.draining || this.abort.signal.aborted) break
        const { run } = h.item.request
        if (this.held.get(run) !== h) continue
        const { taskId } = h.item
        const queued = queuedLabel(h.item.request)
        const requested = requestedLabel(h.item.request)
        const { task, blocker } = blockerFor(snapshot, taskId)
        // A request held after a failed look may still be `requested`.
        const label = task?.labels.run
        if (!task || (label !== queued && label !== requested)) {
          // A request held after a failed area read may never have had its
          // requested label set. Answer it if the mismatch still stands.
          if (task && h.behind === null) {
            const thread = await board.thread(taskId)
            const current = thread.message.labels.run
            if (current === requested || current === queued) continue
            await refuseUnmatchedLabel(board, thread, h.item.request)
          }
          this.held.delete(run)
          // A task closed while its run waited keeps no live-looking label.
          if (!task)
            for (const from of [queued, requested])
              await board
                .labelIf(
                  taskId,
                  "run",
                  from.replace(/^(queued|requested):/, "cancelled:"),
                  from
                )
                .catch(() => false)
          this.log(`run ${run} on ${taskId} isn't queued any more: dropped`)
          continue
        }
        if (blocker && task.area) {
          const behind = blockerName(blocker)
          if (label === requested) {
            this.held.delete(run)
            const kept = await this.hold(
              h.item,
              channel,
              task.area,
              behind
            ).catch((error) => {
              // Still unsettled: keep it as it was for the next look.
              this.held.set(run, h)
              this.log(`queueing ${run} failed: ${String(error)}`)
              return true
            })
            if (!kept) this.log(`run ${run} on ${taskId} dropped`)
          } else if (behind !== h.behind || task.area !== h.area) {
            h.behind = behind
            h.area = task.area
            await this.sayQueued(taskId, run, task.area, behind)
          }
          continue
        }
        if (
          label === queued &&
          !(await board.labelIf(taskId, "run", requested, queued))
        ) {
          this.held.delete(run)
          this.log(`run ${run} on ${taskId} isn't queued any more: dropped`)
          continue
        }
        // Others waiting in this area now see this run as in flight.
        snapshot.tasks = snapshot.tasks.map((t) =>
          t.id === taskId
            ? { ...t, labels: { ...t.labels, run: requested } }
            : t
        )
        this.held.delete(run)
        this.checked.add(run)
        this.slots.enqueue(run, h.item)
        released = true
        this.log(
          `area ${task.area ?? "(none)"} is free: starting ${run} on ${taskId}`
        )
      }
    }
    if (released) this.pump()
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
      const fresh = this.checked.delete(id)
      const entry: RunEntry = {
        run: null,
        done: Promise.resolve(null),
        taskId: item.taskId,
      }
      this.runs.set(id, entry)
      entry.done = (async () => {
        if (!fresh) {
          const area = await this.checkArea(item, channel).catch((error) => {
            this.held.set(id, { item, channel, area: "", behind: null })
            this.log(
              `area check for ${id} failed, trying again later: ${String(error)}`
            )
            return "held" as const
          })
          if (area !== "start") return null
        }
        return this.launch(item, entry)
      })().finally(() => {
        this.slots.finish(id)
        this.runs.delete(id)
        if (!this.abort.signal.aborted) {
          this.reviewsDirty = true
          this.reviewsGeneration++
          this.pump()
          this.beat(false, true)
          void this.recheckHeld()
          void this.tidyWorktrees(item.taskId)
          this.updateUsage()
        }
      })
    }
    // A request that didn't start in this pass waits, so it gets a fresh look.
    this.checked.clear()
    if (filled) this.beat(false, false)
  }

  /**
   * Coalesces and serializes heartbeat writes so simultaneous slot changes
   * send one write with the latest `free` count and never land out of order.
   */
  beat(refresh = false, scanReviews = true): void {
    if (this.abort.signal.aborted) return
    this.heartbeatDirty = true
    if (refresh) this.heartbeatRefresh = true
    if (scanReviews) this.heartbeatScanReviews = true
    if (this.heartbeatRunning) return
    this.heartbeatRunning = true
    this.heartbeatWork = Promise.resolve().then(() => this.flushHeartbeats())
  }

  private claudeProbeWork: Promise<void> | null = null
  private lastClaudeProbe = 0
  /** Claude's limits, when neither a run nor a probe reported them within the interval. */
  private async probeClaude(read: () => Promise<ClaudeUsage>): Promise<void> {
    const every = this.options.claudeUsageIntervalMs ?? 60 * 60_000
    const now = this.now().getTime()
    if (now - this.lastClaudeProbe < every) return
    const seen = await this.usage.observedAt("claude")
    if (seen === undefined || (seen && now - Date.parse(seen) < every)) return
    this.lastClaudeProbe = now
    try {
      await this.usage.update("claude", await read())
    } catch {
      this.log("Claude usage read failed")
    }
  }

  /** Asks each enabled harness's own CLI for its limits (D67, ABR-07). */
  private updateUsage(): void {
    if (!this.registry) return
    const enabled = this.enabledHarnesses(this.registry)
    const { readCodexUsage, readAntigravityUsage, readClaudeUsage } =
      this.options
    if (
      readClaudeUsage &&
      enabled.includes("claude") &&
      !this.claudeProbeWork
    ) {
      this.claudeProbeWork = this.probeClaude(readClaudeUsage).finally(() => {
        this.claudeProbeWork = null
      })
    }
    if (this.usageWork) return
    const reads: Promise<void>[] = []
    if (readCodexUsage && enabled.includes("codex"))
      reads.push(
        readCodexUsage()
          .then((value) => this.usage.update("codex", value))
          .catch(() => this.log("Codex usage read failed"))
      )
    if (readAntigravityUsage && enabled.includes("antigravity"))
      reads.push(
        readAntigravityUsage()
          .then((value) => this.usage.update("antigravity", value))
          .catch(() => this.log("Antigravity usage read failed"))
      )
    if (!reads.length) return
    this.usageWork = Promise.all(reads)
      .then(() => {})
      .finally(() => {
        this.usageWork = null
      })
  }

  private catalog: Catalog = {}
  /** Catalogs of endpoints with CLIs of their own, by endpoint name (AB-158). */
  private endpointCatalogs: Record<string, Catalog> = {}
  private discoveryFailed(target: string, error: unknown): Models {
    const message = error instanceof Error ? error.message : String(error)
    const detail = maskText(stripVTControlCharacters(message))
      .replace(/[\s\p{Cc}]+/gu, " ")
      .trim()
    this.log(
      `Model discovery failed for ${target}: ${detail.slice(0, 500) || "No error details"}`
    )
    return {}
  }

  private async discover(registry: RunnerRegistry) {
    const enabled = this.enabledHarnesses(registry)
    await Promise.all(
      this.options.adapters.map(async (adapter) => {
        if (!adapter.models) return
        const name = adapter.name
        this.catalog[name] = enabled.includes(name)
          ? await adapter
              .models()
              .catch((error) => this.discoveryFailed(name, error))
          : {}
      })
    )
    // Another machine's CLIs and sign-ins are its own, so it reports its own models (AB-158).
    for (const [name, discover] of Object.entries(
      this.options.discoverEndpoint ?? {}
    )) {
      const catalog: Catalog = {}
      for (const harness of enabled) {
        if (!this.options.remoteAdapters?.some((a) => a.name === harness))
          continue
        catalog[harness] = await discover(harness).catch((error) =>
          this.discoveryFailed(`${harness} on ${name}`, error)
        )
      }
      this.endpointCatalogs[name] = catalog
    }
  }
  private async flushHeartbeats(): Promise<void> {
    try {
      while (this.heartbeatDirty && !this.abort.signal.aborted) {
        this.heartbeatDirty = false
        const shouldRefresh = this.heartbeatRefresh
        this.heartbeatRefresh = false
        const shouldScanReviews = this.heartbeatScanReviews
        this.heartbeatScanReviews = false
        if (!this.registry) {
          await this.refresh().catch((error) =>
            this.log(`registry read failed: ${String(error)}`)
          )
        } else if (shouldRefresh) {
          await this.ensureRegistry().catch((error) =>
            this.log(`registry read failed: ${String(error)}`)
          )
        }
        if (this.abort.signal.aborted) break
        if (
          this.registry &&
          (shouldRefresh || !Object.keys(this.catalog).length)
        )
          await this.discover(this.registry)
        const reconcileMs =
          this.options.registryTtlMs ?? DEFAULT_REGISTRY_TTL_MS
        const reviewsStale =
          this.now().getTime() - this.reviewCheckedAt >= reconcileMs
        if (
          shouldScanReviews &&
          this.registry?.reviews.enabled &&
          this.slots.free &&
          (!this.feedLive || this.reviewsDirty || reviewsStale)
        )
          await this.scanReviews(this.registry, {
            force: reviewsStale,
          }).catch((error) => this.log(`review scan failed: ${String(error)}`))
        const thread = this.registry?.machineThread
        if (!thread) continue
        await this.usage.initialize()
        await this.options.board
          .heartbeat(thread.id, thread.name, {
            seen: this.now().toISOString(),
            free: this.draining ? 0 : this.slots.free,
            runner: this.version,
            endpoints: this.options.endpoint ? this.endpoints : undefined,
            // An adapter that is not enabled, or whose discovery found
            // nothing, encodes to "": the board refuses an empty label
            // value, which would fail the whole heartbeat (AB-123).
            models: {
              ...Object.fromEntries(
                Object.entries(this.catalog).flatMap(([h, m]) => {
                  const encoded = encodeModels(m)
                  return encoded ? [["models-" + h, encoded]] : []
                })
              ),
              // An endpoint's own catalog and free slots (AB-158): `models-<harness>.<endpoint>`, `free.<endpoint>`.
              ...Object.fromEntries(
                Object.entries(this.endpointCatalogs).flatMap(([name, c]) =>
                  Object.entries(c).flatMap(([h, m]) => {
                    const encoded = encodeModels(m)
                    return encoded ? [[`models-${h}.${name}`, encoded]] : []
                  })
                )
              ),
              ...Object.fromEntries(
                Object.entries(this.slots.laneFree()).map(([name, n]) => [
                  `free.${name}`,
                  String(this.draining ? 0 : n),
                ])
              ),
            },
          })
          .catch((error) =>
            this.log(`machine heartbeat failed: ${String(error)}`)
          )
      }
    } finally {
      this.heartbeatRunning = false
    }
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
    const { board, machine } = this.options
    if (!registry.reviews.enabled || this.draining) return
    if (!Object.keys(this.catalog).length) await this.discover(registry)
    const enabled = this.enabledHarnesses(registry)
    const force = Boolean(options?.force)
    if (force) {
      this.reviewChecked.clear()
      this.reviewsDirty = true
      this.reviewsGeneration++
    }
    const startedAt = this.now().getTime()
    const fullScan = force || this.reviewCheckedAt === 0
    const generation = this.reviewsGeneration
    const markChecked = (taskId: string) => {
      if (this.reviewsGeneration === generation) this.reviewChecked.add(taskId)
    }
    let complete = true
    for (const project of registry.projects) {
      if (!this.slots.free || this.draining || this.abort.signal.aborted) {
        complete = false
        return
      }
      const roots = await board.openTasks(project.channel).catch((error) => {
        complete = false
        this.log(`review scan of ${project.channel} failed: ${String(error)}`)
        return []
      })
      for (const root of roots) {
        if (
          root.labels.stage !== "review" ||
          isLiveRun(parseRunLabel(root.labels.run))
        )
          continue
        if (!root.labels.key) continue
        if (root.task?.state && root.task.state !== "ready") continue
        if ((root.labels.review ?? project.review) !== "agent") continue
        if (this.feedLive && this.reviewChecked.has(root.id)) continue
        const thread = await board.thread(root.id)
        const task = taskFromThread(thread, project)
        if (runRefusal(task)) {
          markChecked(root.id)
          continue
        }
        const harness = registry.reviews.reviewers.find(
          (h) =>
            enabled.includes(h) &&
            canReview(task, h, registry.reviews.reviewers)
        )
        if (!harness) {
          markChecked(root.id)
          continue
        }
        // One automatic attempt per handoff. A failed review can be retried by hand.
        const last = thread.replies.findLastIndex(
          (r) => r.id === task.latestHandoff?.id
        )
        if (
          last < 0 ||
          thread.replies
            .slice(last + 1)
            .some(
              (r) =>
                !r.deleted &&
                r.labels.kind === "run" &&
                r.labels.mode === "review"
            )
        ) {
          markChecked(root.id)
          continue
        }
        if (!this.slots.free || this.draining || this.abort.signal.aborted) {
          complete = false
          return
        }
        const request: RunRequest = {
          run: `r_${randomBytes(5).toString("hex")}`,
          machine,
          harness,
          mode: "review",
          choice: preferred(
            this.catalog[harness],
            registry.machine.defaults?.[harness]
          ),
        }
        const label = requestedLabel(request)
        if (
          !(await board.labelIf(root.id, "run", label, root.labels.run ?? null))
        )
          continue
        const reply = runRequestReply(request)
        const posting = board
          .reply(root.id, reply.text, reply.labels)
          .catch(async (error) => {
            await this.cancelRequest(root.id, request)
            throw error
          })
        this.automaticReplies.set(request.run, posting)
        try {
          await this.handle(await posting)
        } finally {
          this.automaticReplies.delete(request.run)
        }
      }
    }
    if (complete && this.reviewsGeneration === generation) {
      this.reviewsDirty = false
      if (fullScan) this.reviewCheckedAt = startedAt
    }
  }

  private async launch(
    item: Pending,
    entry: RunEntry
  ): Promise<RunOutcome | null> {
    const { board, adapters } = this.options
    try {
      let registry = this.registry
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
      if (this.abort.signal.aborted) return null
      const run = (entry.run = new Run(
        {
          ...this.options,
          adapter,
          onClaudeUsage: (line) => {
            if (!line.includes("rate_limit_event")) return
            try {
              const value = parseClaudeUsage(
                JSON.parse(line),
                this.now().toISOString()
              )
              if (value) void this.usage.update("claude", value)
            } catch {
              /* Ignore non-JSON harness output. */
            }
          },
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
  private async launchFailed(item: Pending, error: unknown): Promise<void> {
    const { run } = item.request
    const tries = (this.launchFailures.get(run) ?? 0) + 1
    if (this.draining || this.abort.signal.aborted) {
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
        if (this.draining || this.abort.signal.aborted) return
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
   * (AB-77).
   */
  async recover(): Promise<void> {
    const registry = this.registry ?? (await this.refresh())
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
        const label = parseRunLabel(task.labels?.run)
        if (!label || label.machine !== this.options.machine) continue
        if (LIVE_RUN_STATES.includes(label.state)) {
          if (this.runs.has(label.run)) continue // this process's own run
          await settleStaleRun(this.options.board, task.id, label, {
            now: this.options.now,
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
    const registry = this.registryFresh(false)
      ? this.registry
      : await this.refresh().catch(() => this.registry)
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
    let cursor = await board.head(signal)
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
    await this.heartbeatWork
    this.updateUsage()
    this.usageTimer = setInterval(
      () => this.updateUsage(),
      this.options.usageIntervalMs ?? DEFAULT_HEARTBEAT_MS
    )
    this.usageTimer.unref?.()
    this.heartbeatTimer = setInterval(
      () => this.beat(true),
      this.options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
    )
    this.heartbeatTimer.unref?.()
    this.log(`following run requests for ${machine} (slots ${this.slots.size})`)
    const baseRetryMs = this.options.retryMs ?? 30_000
    let feedFailures = 0
    try {
      while (!signal.aborted) {
        try {
          for await (const event of board.follow(machine, cursor, signal, {
            onLive: () => {
              this.feedLive = true
              feedFailures = 0
            },
          })) {
            cursor = event.cursor
            if (event.kind === "registry") {
              this.invalidateRegistry()
            } else if (event.kind === "activity") {
              this.reviewChecked.delete(event.threadId)
              this.reviewsDirty = true
              this.reviewsGeneration++
            } else if (event.kind === "request") {
              this.reviewChecked.delete(event.message.re!)
              this.reviewsDirty = true
              this.reviewsGeneration++
              await this.handle(event.message).catch((error) =>
                this.log(`request ${event.message.id} failed: ${String(error)}`)
              )
            }
          }
        } catch (error) {
          this.feedLive = false
          this.invalidateRegistry()
          if (signal.aborted) break
          const backoff = Math.min(
            MAX_FEED_RETRY_MS,
            baseRetryMs * 2 ** Math.min(feedFailures++, 4)
          )
          const waitMs = Math.max(backoff, retryAfterMs(error))
          this.log(
            `board feed failed, retrying in ${Math.round(waitMs / 1000)}s: ${String(error)}`
          )
          await sleepAbortable(waitMs, signal)
        }
      }
    } finally {
      this.feedLive = false
      clearInterval(this.usageTimer)
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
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
      for (const id of this.held.keys()) {
        this.handled.delete(id)
        this.log(`draining: left ${id} queued for the restarted runner`)
      }
      this.held.clear()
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
    clearInterval(this.usageTimer)
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = undefined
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
    await this.rechecking
    await this.sweeping
    await Promise.all([this.usageWork, this.claudeProbeWork])
    await this.usage.idle()
    await this.options.transcripts?.stop()
    await this.heartbeatWork
  }

  /** Waits for every run going now (tests). */
  async idle(): Promise<void> {
    while (this.runs.size > 0)
      await Promise.all([...this.runs.values()].map((r) => r.done))
    await this.heartbeatWork
  }
}
