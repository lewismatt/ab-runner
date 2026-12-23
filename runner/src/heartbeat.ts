/**
 * Heartbeat coalescing, model discovery, and subscription usage scheduling
 * (AB-66, AB-123, AB-158, ABR-07, ABR-14).
 */
import { stripVTControlCharacters } from "node:util"
import type { Endpoint } from "@ab-runner/protocol/runs/endpoints"
import {
  encodeModels,
  type Catalog,
  type Models,
} from "@ab-runner/protocol/runs/models"
import type {
  AntigravityUsage,
  ClaudeUsage,
  CodexUsage,
} from "@ab-runner/protocol/runs/usage"
import { isBoardError, type RunnerBoard } from "./board"
import type { HarnessAdapter } from "./harness/types"
import { maskText } from "./mask"
import type { RunnerRegistry } from "./registry"
import {
  boardUsageSink,
  parseClaudeUsage,
  storeUsageSink,
  UsagePublisher,
  type UsageStore,
} from "./usage"

export const DEFAULT_HEARTBEAT_MS = 5 * 60_000

export type HeartbeatOptions = {
  board: RunnerBoard
  machine: string
  version: string
  adapters: readonly HarnessAdapter[]
  remoteAdapters?: readonly HarnessAdapter[]
  discoverEndpoint?: Readonly<
    Record<string, (harness: string) => Promise<Models>>
  >
  readCodexUsage?: () => Promise<CodexUsage>
  readAntigravityUsage?: () => Promise<AntigravityUsage>
  readClaudeUsage?: () => Promise<ClaudeUsage>
  claudeUsageIntervalMs?: number
  usageIntervalMs?: number
  heartbeatMs?: number
  usageStore?: UsageStore
  reconcileMs: number
  now: () => Date
  log: (line: string) => void
  signal: AbortSignal
  getRegistry: () => RunnerRegistry | null
  refreshRegistry: () => Promise<RunnerRegistry>
  ensureRegistry: () => Promise<RunnerRegistry>
  enabledHarnesses: (registry: RunnerRegistry) => string[]
  isFeedLive: () => boolean
  isDraining: () => boolean
  freeSlots: () => number
  laneFree: () => Record<string, number>
  endpointsForHeartbeat: () => Endpoint[] | undefined
  servesFiles?: boolean
  shouldScanReviews: (feedLive: boolean, reconcileMs: number) => boolean
  isReviewStale: (reconcileMs: number) => boolean
  scanReviews: (
    registry: RunnerRegistry,
    options: { force: boolean }
  ) => Promise<void>
}

/**
 * Coordinates coalesced machine heartbeats, model catalog discovery, and
 * periodic harness usage reads.
 */
export class HeartbeatScheduler {
  private readonly usage: UsagePublisher
  private usageTimer: ReturnType<typeof setInterval> | undefined
  private usageWork: Promise<void> | null = null
  private claudeProbeWork: Promise<void> | null = null
  private lastClaudeProbe = 0
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private heartbeatDirty = false
  private heartbeatRefresh = false
  private heartbeatScanReviews = false
  private heartbeatRunning = false
  /** A `files=on` from an earlier setting was taken off; once is enough (ABR-28). */
  private filesCleared = false
  private heartbeatWork: Promise<void> = Promise.resolve()
  private catalog: Catalog = {}
  /** Catalogs of endpoints with CLIs of their own, by endpoint name (AB-158). */
  private endpointCatalogs: Record<string, Catalog> = {}

  constructor(private readonly options: HeartbeatOptions) {
    this.usage = new UsagePublisher(
      options.usageStore
        ? storeUsageSink(options.usageStore, options.machine)
        : boardUsageSink(
            options.board,
            () => options.getRegistry()?.machineThread?.id
          ),
      options.now,
      options.log
    )
  }

  get hasCatalog(): boolean {
    return Object.keys(this.catalog).length > 0
  }

  modelFor(harness: string): Models | undefined {
    return this.catalog[harness]
  }

  /**
   * Coalesces and serializes heartbeat writes so simultaneous slot changes
   * send one write with the latest `free` count and never land out of order.
   */
  beat(refresh = false, scanReviews = true): void {
    if (this.options.signal.aborted) return
    this.heartbeatDirty = true
    if (refresh) this.heartbeatRefresh = true
    if (scanReviews) this.heartbeatScanReviews = true
    if (this.heartbeatRunning) return
    this.heartbeatRunning = true
    this.heartbeatWork = Promise.resolve().then(() => this.flush())
  }

  /** Starts the periodic usage and heartbeat intervals. */
  startTimers(): void {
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
  }

  /** Stops the periodic usage and heartbeat intervals. */
  stopTimers(): void {
    clearInterval(this.usageTimer)
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = undefined
  }

  /** Waits for any in-flight heartbeat work. */
  async idle(): Promise<void> {
    await this.heartbeatWork
  }

  /** Waits for in-flight usage reads and the usage publisher queue. */
  async idleUsage(): Promise<void> {
    await Promise.all([this.usageWork, this.claudeProbeWork])
    await this.usage.idle()
  }

  /** Parses and records a Claude `rate_limit_event` line from a live run. */
  recordClaudeUsageLine(line: string): void {
    if (!line.includes("rate_limit_event")) return
    try {
      const value = parseClaudeUsage(
        JSON.parse(line),
        this.options.now().toISOString()
      )
      if (value) void this.usage.update("claude", value)
    } catch {
      /* Ignore non-JSON harness output. */
    }
  }

  /** Claude's limits, when neither a run nor a probe reported them within the interval. */
  private async probeClaude(read: () => Promise<ClaudeUsage>): Promise<void> {
    const every = this.options.claudeUsageIntervalMs ?? 60 * 60_000
    const now = this.options.now().getTime()
    if (now - this.lastClaudeProbe < every) return
    const seen = await this.usage.observedAt("claude")
    if (seen === undefined || (seen && now - Date.parse(seen) < every)) return
    this.lastClaudeProbe = now
    try {
      await this.usage.update("claude", await read())
    } catch {
      this.options.log("Claude usage read failed")
    }
  }

  /** Asks each enabled harness's own CLI for its limits (D67, ABR-07). */
  updateUsage(): void {
    const registry = this.options.getRegistry()
    if (!registry) return
    const enabled = this.options.enabledHarnesses(registry)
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
          .catch(() => this.options.log("Codex usage read failed"))
      )
    if (readAntigravityUsage && enabled.includes("antigravity"))
      reads.push(
        readAntigravityUsage()
          .then((value) => this.usage.update("antigravity", value))
          .catch(() => this.options.log("Antigravity usage read failed"))
      )
    if (!reads.length) return
    this.usageWork = Promise.all(reads)
      .then(() => {})
      .finally(() => {
        this.usageWork = null
      })
  }

  private discoveryFailed(target: string, error: unknown): Models {
    const message = error instanceof Error ? error.message : String(error)
    const detail = maskText(stripVTControlCharacters(message))
      .replace(/[\s\p{Cc}]+/gu, " ")
      .trim()
    this.options.log(
      `Model discovery failed for ${target}: ${detail.slice(0, 500) || "No error details"}`
    )
    return {}
  }

  async discover(registry: RunnerRegistry): Promise<void> {
    const enabled = this.options.enabledHarnesses(registry)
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

  private async flush(): Promise<void> {
    try {
      while (this.heartbeatDirty && !this.options.signal.aborted) {
        this.heartbeatDirty = false
        const shouldRefresh = this.heartbeatRefresh
        this.heartbeatRefresh = false
        const shouldScanReviews = this.heartbeatScanReviews
        this.heartbeatScanReviews = false
        if (!this.options.getRegistry()) {
          await this.options
            .refreshRegistry()
            .catch((error) =>
              this.options.log(`registry read failed: ${String(error)}`)
            )
        } else if (shouldRefresh) {
          await this.options
            .ensureRegistry()
            .catch((error) =>
              this.options.log(`registry read failed: ${String(error)}`)
            )
        }
        if (this.options.signal.aborted) break
        const discovering = this.options.getRegistry()
        if (discovering && (shouldRefresh || !this.hasCatalog))
          await this.discover(discovering)
        // Read again: the settings can change while the harness CLIs answer.
        const registry = this.options.getRegistry()
        const reconcileMs = this.options.reconcileMs
        const reviewsStale = this.options.isReviewStale(reconcileMs)
        if (
          shouldScanReviews &&
          registry?.reviews.enabled &&
          this.options.freeSlots() &&
          this.options.shouldScanReviews(this.options.isFeedLive(), reconcileMs)
        )
          await this.options
            .scanReviews(registry, {
              force: reviewsStale,
            })
            .catch((error) =>
              this.options.log(`review scan failed: ${String(error)}`)
            )
        const thread = this.options.getRegistry()?.machineThread
        if (!thread) continue
        await this.usage.initialize()
        const beat: Parameters<RunnerBoard["heartbeat"]>[2] = {
          seen: this.options.now().toISOString(),
          free: this.options.isDraining() ? 0 : this.options.freeSlots(),
          runner: this.options.version,
          endpoints: this.options.endpointsForHeartbeat(),
          files:
            this.options.servesFiles || (this.filesCleared ? undefined : false),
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
              Object.entries(this.options.laneFree()).map(([name, n]) => [
                `free.${name}`,
                String(this.options.isDraining() ? 0 : n),
              ])
            ),
          },
        }
        await this.options.board
          .heartbeat(thread.id, thread.name, beat)
          .catch((error) => {
            // `files` is the one label the machine can do without (ABR-28).
            if (!beat.files || !isBoardError(error, "too_many_labels"))
              throw error
            this.options.log(
              "the machine's thread has no room for files=on, so the board app won't offer its files; clear a default model in Settings"
            )
            return this.options.board.heartbeat(thread.id, thread.name, {
              ...beat,
              files: undefined,
            })
          })
          .then((written) => {
            if (written) this.filesCleared = true
          })
          .catch((error) =>
            this.options.log(`machine heartbeat failed: ${String(error)}`)
          )
      }
    } finally {
      this.heartbeatRunning = false
    }
  }
}
