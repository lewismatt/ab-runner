/**
 * Merging a task's pull request when an admin approves it in the app (ABR-31).
 * The app holds no GitHub login, so it posts a `kind=merge` reply, and the
 * runner merges, completes the task and answers with a `kind=merge-status`
 * reply. This is the board half; `merge.ts` has GitHub's rules.
 *
 * A request is settled once: by a `merged` or `refused` status naming it, or by
 * the task being completed. Until then it is tried again, in this process after
 * a failure and by the next one on start, which is safe because a PR that is
 * already merged at the approved commit just completes the task.
 */
import {
  mergeStatusLabels,
  type MergeRequest,
  type MergeStatus,
} from "@ab-runner/protocol/runs/records"
import {
  authorOf,
  claimedAs,
  type MessageView,
  type RunnerBoard,
  type RunnerClaim,
  type ThreadRead,
} from "./board"
import { parsePrUrl } from "./github"
import {
  MergeRefused,
  mergePullRequest,
  MergeStopped,
  type MergeIO,
} from "./merge"
import { projectFor, type RunnerRegistry } from "./registry"
import { mergeRequested, type Trust } from "./requests"

/** The runner's claim while it merges, renewed while CI is waited on. */
const LEASE_SECONDS = 600
const RENEW_MS = 200_000
export const DEFAULT_MERGE_RETRY_MS = 30_000
const MAX_RETRY_MS = 10 * 60_000

export type MergeOutcome =
  "ignored" | "refused" | "merged" | "stopped" | "retry"

export type MergeDeskOptions = {
  board: RunnerBoard
  machine: string
  io: MergeIO
  /** The registry, read fresh: an admin or a project can have been removed. */
  registry: () => Promise<RunnerRegistry>
  trust: (registry: RunnerRegistry) => Trust
  signal: AbortSignal
  now: () => Date
  log: (line: string) => void
  retryMs?: number
  onMerged?: (taskId: string) => void
}

const samePr = (a: string, b: string | undefined) => {
  const [x, y] = [parsePrUrl(a), parsePrUrl(b ?? "")]
  return (
    x !== null &&
    y !== null &&
    x.number === y.number &&
    `${x.owner}/${x.repo}`.toLowerCase() ===
      `${y.owner}/${y.repo}`.toLowerCase()
  )
}

export class MergeDesk {
  /** The work on each task, one request at a time. */
  private readonly going = new Map<string, Promise<unknown>>()
  private readonly retries = new Set<ReturnType<typeof setTimeout>>()
  /** Requests that asked GitHub to merge without learning the result. */
  private readonly attempted = new Set<string>()

  constructor(private readonly options: MergeDeskOptions) {
    options.signal.addEventListener("abort", () => {
      for (const timer of this.retries) clearTimeout(timer)
      this.retries.clear()
    })
  }

  /** Acts on one merge reply, after any other on the same task. Never throws. */
  handle(message: MessageView, tries = 0): Promise<MergeOutcome> {
    const taskId = message.re ?? message.id
    const before = this.going.get(taskId) ?? Promise.resolve()
    const work = before.then(() => this.settle(message, tries))
    this.going.set(taskId, work)
    void work.then(() => {
      if (this.going.get(taskId) === work) this.going.delete(taskId)
    })
    return work
  }

  /** Picks up what was asked while the runner was off, from an open task's thread. */
  recover(thread: ThreadRead, registry: RunnerRegistry): void {
    const latest = this.latest(thread, registry)
    if (latest && !this.answered(thread, latest.id)) void this.handle(latest)
  }

  /** Waits for the merges going now. */
  async idle(): Promise<void> {
    while (this.going.size > 0) await Promise.all(this.going.values())
  }

  private async settle(
    message: MessageView,
    tries: number
  ): Promise<MergeOutcome> {
    const { signal, log } = this.options
    if (signal.aborted) return "stopped"
    try {
      return await this.act(message)
    } catch (error) {
      if (error instanceof MergeStopped || signal.aborted) {
        log(`merge request ${message.id}: left for the restarted runner`)
        return "stopped"
      }
      const wait = Math.min(
        (this.options.retryMs ?? DEFAULT_MERGE_RETRY_MS) * 2 ** tries,
        MAX_RETRY_MS
      )
      log(
        `merge request ${message.id} failed, trying again in ${Math.round(wait / 1000)}s: ${String(error)}`
      )
      const timer = setTimeout(() => {
        this.retries.delete(timer)
        void this.handle(message, tries + 1)
      }, wait)
      timer.unref?.()
      this.retries.add(timer)
      return "retry"
    }
  }

  private async act(message: MessageView): Promise<MergeOutcome> {
    const { board, log } = this.options
    const registry = await this.options.registry()
    const asked = mergeRequested(message, this.options.trust(registry))
    if (!asked || asked.request.machine !== this.options.machine) {
      log(`ignored merge request ${message.id}: not an admin's for here`)
      return "ignored"
    }
    const { request, admin } = asked
    const taskId = message.re!
    const thread = await board.thread(taskId)
    if (
      this.latest(thread, registry)?.id !== message.id ||
      this.answered(thread, message.id) ||
      ["completed", "failed", "canceled"].includes(
        thread.message.task?.state ?? ""
      )
    ) {
      log(`ignored merge request ${message.id}: settled or replaced`)
      return "ignored"
    }
    const refuse = async (reason: string): Promise<MergeOutcome> => {
      log(`didn't merge ${request.pr} for ${taskId}: ${reason}`)
      await this.say(message, request, "refused", `Not merged: ${reason}`)
      return "refused"
    }
    const problem = this.problem(thread, message, request, registry)
    if (problem) return refuse(problem)

    // Held while it merges, so that no run starts on the task meanwhile.
    const claim = await board.claimAsRunner(taskId, LEASE_SECONDS)
    if (!claim) {
      const { task } = await board.threadRoot(taskId)
      const holder = task?.claim?.actor
      // This runner's own claim, from a try that was cut off, runs out by itself.
      if (this.attempted.has(message.id) || claimedAs(holder, board.profile))
        throw new Error(`${taskId} can't be claimed yet`)
      return refuse(
        holder
          ? "someone is working on the task. Approve it again once they are done."
          : `the task can't be completed now (it is ${task?.state ?? "not a task"}).`
      )
    }
    let completed = false
    try {
      const { sha } = await this.merge(message, request, thread, claim)
      await claim.complete(`approved by ${admin}: ${request.pr}`)
      completed = true
      this.attempted.delete(message.id)
      log(`merged ${request.pr} for ${taskId} as ${sha}`)
      // The task is done whether or not this reply gets through.
      await this.say(
        message,
        request,
        "merged",
        `Merged ${request.pr} as ${sha}, approved by ${admin}. Task completed.`
      ).catch((error) => log(`merge status on ${taskId}: ${String(error)}`))
      this.options.onMerged?.(taskId)
      return "merged"
    } catch (error) {
      if (!(error instanceof MergeRefused)) throw error
      this.attempted.delete(message.id)
      return await refuse(error.message)
    } finally {
      if (!completed)
        await claim
          .release()
          .catch((error) => log(`releasing ${taskId}: ${String(error)}`))
    }
  }

  private merge(
    message: MessageView,
    request: MergeRequest,
    thread: ThreadRead,
    claim: RunnerClaim
  ): Promise<{ sha: string }> {
    const { board, now, signal } = this.options
    const pr = parsePrUrl(request.pr)!
    let renewedAt = now().getTime()
    return mergePullRequest(
      {
        repo: `${pr.owner}/${pr.repo}`,
        number: pr.number,
        head: request.head,
        updated: this.statuses(thread).some(
          (r) =>
            r.labels.status === "updating" && r.labels.head === request.head
        ),
        attempted: this.attempted.has(message.id),
      },
      {
        signal,
        beforeUpdate: () =>
          this.say(
            message,
            request,
            "updating",
            `${request.pr} is behind main. Updating it, then waiting for CI before merging.`
          ),
        keepAlive: async () => {
          if (now().getTime() - renewedAt < RENEW_MS) return
          await claim.renew()
          renewedAt = now().getTime()
        },
        // Waiting for CI takes minutes: honour what changed on the board meanwhile.
        objection: async () => {
          await claim.renew()
          const registry = await this.options.registry()
          const fresh = await board.thread(message.re!)
          return this.latest(fresh, registry)?.id === message.id
            ? this.problem(fresh, message, request, registry)
            : "the request was withdrawn or replaced."
        },
        beforeMerge: () => void this.attempted.add(message.id),
      },
      this.options.io
    )
  }

  /** The newest merge request an admin made on a task, for any machine. */
  private latest(
    { replies }: ThreadRead,
    registry: RunnerRegistry
  ): MessageView | undefined {
    const trust = this.options.trust(registry)
    return replies.findLast((r) => mergeRequested(r, trust) !== null)
  }

  /** The runner's own merge statuses. */
  private statuses({ replies }: ThreadRead): MessageView[] {
    return replies.filter(
      (r) =>
        !r.deleted &&
        r.labels?.kind === "merge-status" &&
        authorOf(r).profile === this.options.board.profile
    )
  }

  private answered(thread: ThreadRead, request: string): boolean {
    return this.statuses(thread).some(
      (r) =>
        r.labels.request === request &&
        (r.labels.status === "merged" || r.labels.status === "refused")
    )
  }

  /** What the board says against merging, or null. */
  private problem(
    { message: root, replies }: ThreadRead,
    message: MessageView,
    request: MergeRequest,
    registry: RunnerRegistry
  ): string | null {
    const project = projectFor(registry, root.channel)
    const pr = parsePrUrl(request.pr)!
    if (project?.repo.toLowerCase() !== `${pr.owner}/${pr.repo}`.toLowerCase())
      return "the PR isn't in the task's repository."
    if (!samePr(request.pr, root.labels.pr))
      return "the PR isn't the one the task names."
    if (root.labels.stage !== "review")
      return "the task is no longer in review."
    const since = replies.slice(
      replies.findIndex((r) => r.id === message.id) + 1
    )
    if (
      since.some(
        (r) =>
          !r.deleted &&
          (r.labels?.kind === "handoff" ||
            (r.labels?.kind === "review" && r.labels.verdict === "changes"))
      )
    )
      return "the task was handed off again or sent back after this approval."
    return null
  }

  private async say(
    message: MessageView,
    request: MergeRequest,
    status: MergeStatus,
    text: string
  ): Promise<void> {
    await this.options.board.reply(
      message.re!,
      text,
      mergeStatusLabels(message.id, request.head, status)
    )
  }
}
