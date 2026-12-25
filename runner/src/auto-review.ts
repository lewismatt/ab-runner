/**
 * Automatic review eligibility scanning and skip-cache coordination (ABR-16).
 */
import { randomBytes } from "node:crypto"
import { preferred, type Models } from "@ab-runner/protocol/runs/models"
import {
  parseRunLabel,
  type RunRequest,
} from "@ab-runner/protocol/runs/records"
import {
  canReview,
  isLiveRun,
  requestedLabel,
  runRefusal,
  runRequestReply,
} from "@ab-runner/protocol/runs/request"
import type { MessageView, RunnerBoard } from "./board"
import { taskFromThread } from "./prompt"
import type { RunnerRegistry } from "./registry"

export type AutoReviewerOptions = {
  board: RunnerBoard
  machine: string
  now: () => Date
  log: (line: string) => void
  signal: AbortSignal
  hasSlots: () => boolean
  isDraining: () => boolean
  isFeedLive: () => boolean
  enabledHarnesses: (registry: RunnerRegistry) => string[]
  modelFor: (harness: string) => Models | undefined
  hasCatalog: () => boolean
  discover: (registry: RunnerRegistry) => Promise<void>
  cancelRequest: (taskId: string, request: RunRequest) => Promise<void>
  handle: (message: MessageView) => Promise<unknown>
}

/** Ready, or claimed until a time that has passed: the next claim replaces that one. */
function isFree({ task }: MessageView, now: Date): boolean {
  if (task?.state !== "claimed") return task?.state === "ready"
  const until = Date.parse(task.claim?.until ?? "")
  return until <= now.getTime()
}

/**
 * Tracks review-stage tasks already checked while the live feed is connected
 * and posts automatic review requests for eligible handoffs.
 */
export class AutoReviewer {
  /** Review-stage tasks already scanned while the feed is live and found ineligible (ABR-16). */
  private readonly reviewChecked = new Set<string>()
  private reviewsDirty = true
  private reviewsGeneration = 0
  private reviewCheckedAt = 0
  // The subscription can deliver a reply before board.reply resolves. Match the
  // board-issued message id, since the run id is already visible on the task.
  private readonly automaticReplies = new Map<string, Promise<MessageView>>()

  constructor(private readonly options: AutoReviewerOptions) {}

  /** Clears the skip-cache and resets the reconciliation timestamp. */
  invalidateAll(): void {
    this.reviewChecked.clear()
    this.reviewsDirty = true
    this.reviewsGeneration++
    this.reviewCheckedAt = 0
  }

  /** Marks reviews dirty without discarding already-checked tasks. */
  markDirty(): void {
    this.reviewsDirty = true
    this.reviewsGeneration++
  }

  /** Drops one task from the skip-cache after activity or a request event. */
  invalidateTask(taskId: string): void {
    this.reviewChecked.delete(taskId)
    this.reviewsDirty = true
    this.reviewsGeneration++
  }

  /** Whether the last full scan is older than `reconcileMs`. */
  isStale(reconcileMs: number): boolean {
    return this.options.now().getTime() - this.reviewCheckedAt >= reconcileMs
  }

  /** Whether a heartbeat should run a review scan now. */
  shouldScan(feedLive: boolean, reconcileMs: number): boolean {
    return !feedLive || this.reviewsDirty || this.isStale(reconcileMs)
  }

  /**
   * The automatic reply still being posted for this run, if any. Returned
   * without awaiting, so a caller with none does not yield.
   */
  pendingReply(runId: string | undefined): Promise<MessageView> | undefined {
    return runId ? this.automaticReplies.get(runId) : undefined
  }

  /**
   * Scan at startup, on slot changes and on periodic heartbeats. The conditional
   * label elects one machine, even when an admin requests a review concurrently.
   */
  async scan(
    registry: RunnerRegistry,
    options?: { force?: boolean }
  ): Promise<void> {
    const { board, machine } = this.options
    if (!registry.reviews.enabled || this.options.isDraining()) return
    if (!this.options.hasCatalog()) await this.options.discover(registry)
    const enabled = this.options.enabledHarnesses(registry)
    const force = Boolean(options?.force)
    if (force) {
      this.reviewChecked.clear()
      this.reviewsDirty = true
      this.reviewsGeneration++
    }
    const startedAt = this.options.now().getTime()
    const fullScan = force || this.reviewCheckedAt === 0
    const generation = this.reviewsGeneration
    const markChecked = (taskId: string) => {
      if (this.reviewsGeneration === generation) this.reviewChecked.add(taskId)
    }
    let complete = true
    for (const project of registry.projects) {
      if (
        !this.options.hasSlots() ||
        this.options.isDraining() ||
        this.options.signal.aborted
      ) {
        complete = false
        return
      }
      const roots = await board.openTasks(project.channel).catch((error) => {
        complete = false
        this.options.log(
          `review scan of ${project.channel} failed: ${String(error)}`
        )
        return []
      })
      for (const root of roots) {
        if (
          root.labels.stage !== "review" ||
          isLiveRun(parseRunLabel(root.labels.run))
        )
          continue
        if (!root.labels.key) continue
        if (root.task?.state && !isFree(root, this.options.now())) continue
        if ((root.labels.review ?? project.review) !== "agent") continue
        if (this.options.isFeedLive() && this.reviewChecked.has(root.id))
          continue
        const thread = await board.thread(root.id)
        const task = taskFromThread(thread, project)
        // The state read here can still say `claimed` after the claim's time is up.
        const free = isFree(thread.message, this.options.now())
        if (runRefusal(free ? { ...task, nativeState: "ready" } : task)) {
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
        if (
          !this.options.hasSlots() ||
          this.options.isDraining() ||
          this.options.signal.aborted
        ) {
          complete = false
          return
        }
        const request: RunRequest = {
          run: `r_${randomBytes(5).toString("hex")}`,
          machine,
          harness,
          mode: "review",
          choice: preferred(
            this.options.modelFor(harness),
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
            await this.options.cancelRequest(root.id, request)
            throw error
          })
        this.automaticReplies.set(request.run, posting)
        try {
          await this.options.handle(await posting)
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
}
