/**
 * Event-feed retry loop and single-flight registry cache coordination (ABR-16).
 */
import type { BoardFeedEvent, RunnerBoard } from "./board"
import { retryAfterMs } from "./board"
import { readRegistry, type RunnerRegistry } from "./registry"

/**
 * Safety backstop TTL for the cached registry and review skip-cache while the
 * live board feed is connected (ABR-16): live events invalidate immediately,
 * policy/profile-sensitive launches always verify fresh state before claiming,
 * and periodic reconciliation recovers any missed activity.
 */
export const DEFAULT_REGISTRY_TTL_MS = 15 * 60_000
/** Maximum backoff between board feed retries (ABR-16). */
export const MAX_FEED_RETRY_MS = 5 * 60_000

/** Waits `ms`, ending early if `signal` aborts. */
export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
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

export type RegistryCacheOptions = {
  board: RunnerBoard
  machine: string
  appPrincipal: string
  team: string
  registryTtlMs?: number
  now: () => Date
  log: (line: string) => void
  signal: AbortSignal
  onRegistry?: (registry: RunnerRegistry) => void
  onInvalidate?: () => void
}

/**
 * Caches the board registry with single-flight per generation. Invalidated
 * reads never publish state or get returned to callers.
 */
export class RegistryCache {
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

  constructor(private readonly options: RegistryCacheOptions) {}

  get current(): RunnerRegistry | null {
    return this.registry
  }

  get isLive(): boolean {
    return this.feedLive
  }

  setLive(live: boolean): void {
    this.feedLive = live
  }

  /** Marks cached registry and dependent caches stale (ABR-16). */
  invalidate(): void {
    this.registryDirty = true
    this.registryGeneration++
    this.options.onInvalidate?.()
  }

  /** Whether the cached registry is clean and within its safety TTL while the feed is live. */
  isFresh(requireLive = true): boolean {
    if (!this.registry || this.registryDirty) return false
    if (requireLive && !this.feedLive) return false
    const ttl = this.options.registryTtlMs ?? DEFAULT_REGISTRY_TTL_MS
    return this.options.now().getTime() - this.registryAt < ttl
  }

  /** Uses the cached registry when live and clean; otherwise reads fresh from the board. */
  async ensure(): Promise<RunnerRegistry> {
    if (this.isFresh()) return this.registry!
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
      const startedAt = this.options.now().getTime()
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
          this.options.log(`registry: ${problem}`)
        this.options.onRegistry?.(registry)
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
      if (this.options.signal.aborted)
        throw new Error("Runner stopped while refreshing registry.")
    }
    throw new Error("Registry kept changing while refreshing.")
  }
}

export type FollowLoopOptions = {
  board: RunnerBoard
  machine: string
  cursor: string
  signal: AbortSignal
  retryMs?: number
  cache: RegistryCache
  onEvent: (event: BoardFeedEvent) => Promise<void>
  log: (line: string) => void
}

/**
 * Follows the board event feed with exponential backoff and `Retry-After`
 * support until `signal` aborts.
 */
export async function followBoard(options: FollowLoopOptions): Promise<void> {
  const { board, machine, signal, cache, onEvent, log } = options
  const baseRetryMs = options.retryMs ?? 30_000
  let cursor = options.cursor
  let feedFailures = 0
  try {
    while (!signal.aborted) {
      try {
        for await (const event of board.follow(machine, cursor, signal, {
          onLive: () => {
            cache.setLive(true)
            feedFailures = 0
          },
        })) {
          cursor = event.cursor
          await onEvent(event)
        }
      } catch (error) {
        cache.setLive(false)
        cache.invalidate()
        if (signal.aborted) break
        const backoff = Math.min(
          MAX_FEED_RETRY_MS,
          baseRetryMs * 2 ** Math.min(feedFailures++, 4)
        )
        const waitMs = Math.max(backoff, retryAfterMs(error))
        log(
          `board feed failed, retrying in ${Math.round(waitMs / 1000)}s: ${String(error)}`
        )
        await sleepAbortable(waitMs, signal)
      }
    }
  } finally {
    cache.setLive(false)
  }
}
