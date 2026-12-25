/**
 * Area WIP limit queue (AB-115, AB-116, DESIGN §14.3): holds accepted
 * implement requests while another task in the same area is in flight, and
 * releases them in arrival order once the area clears.
 */
import {
  runStatusLabels,
  type RunRequest,
} from "@ab-runner/protocol/runs/records"
import { queuedLabel, requestedLabel } from "@ab-runner/protocol/runs/request"
import {
  areaSnapshot,
  blockerFor,
  blockerName,
  type AreaSnapshot,
  type PrOpen,
} from "./area"
import type { RunnerBoard } from "./board"
import { refuseUnmatchedLabel } from "./refusals"

export type PendingRun = {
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
  item: PendingRun
  channel: string
  area: string
  /** The key (or id) of the task it's queued behind, as its last status reply says. */
  behind: string | null
}

export type HeldQueueOptions = {
  board: RunnerBoard
  machine: string
  prOpen?: PrOpen
  now: () => Date
  log: (line: string) => void
  signal: AbortSignal
  isDraining: () => boolean
  enqueueReleased: (run: string, item: PendingRun) => void
  onReleased: () => void
}

/**
 * Coordinates requests held behind busy areas and tracks which requests were
 * just checked so the next slot pump starts them without a duplicate look.
 */
export class HeldQueue {
  /** Requests queued behind another task in their area, in the order they came (AB-116). */
  private readonly held = new Map<string, Held>()
  /** Requests whose area was just checked, so the next pump starts them without a second look. */
  private readonly checked = new Set<string>()
  private rechecking: Promise<void> | null = null
  private recheckAgain = false

  constructor(private readonly options: HeldQueueOptions) {}

  keys(): string[] {
    return [...this.held.keys()]
  }

  clear(): void {
    this.held.clear()
  }

  /** Forgets a held request (cancelled, ABR-30). */
  drop(run: string): void {
    this.held.delete(run)
  }

  markChecked(run: string): void {
    this.checked.add(run)
  }

  consumeChecked(run: string): boolean {
    return this.checked.delete(run)
  }

  clearChecked(): void {
    this.checked.clear()
  }

  holdFallback(run: string, item: PendingRun, channel: string): void {
    this.held.set(run, { item, channel, area: "", behind: null })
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
  async checkArea(
    item: PendingRun,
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
        this.options.now()
      )
      found = blockerFor(snapshot, item.taskId)
    } catch (error) {
      // Starting blind could collide with a task in flight: wait for a look that works.
      this.holdFallback(run, item, channel)
      this.options.log(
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
      this.options.log(
        `run ${run} on ${item.taskId} isn't queued any more: dropped`
      )
      return "dropped"
    }
    return "start"
  }

  /**
   * Starts the held requests whose area has freed up (AB-116), in the order
   * they came, from one look at each project's open tasks. Drops those whose
   * `run` label no longer names them: a newer request replaced it, or the
   * task closed. One check at a time; a call during one runs another after
   * it. Never throws.
   */
  recheck(): Promise<void> {
    if (this.options.signal.aborted || this.held.size === 0)
      return Promise.resolve()
    if (this.rechecking) {
      this.recheckAgain = true
      return this.rechecking
    }
    const once = async () => {
      do {
        this.recheckAgain = false
        await this.release().catch((error) =>
          this.options.log(`checking queued runs failed: ${String(error)}`)
        )
      } while (
        this.recheckAgain &&
        this.held.size > 0 &&
        !this.options.signal.aborted
      )
    }
    this.rechecking = once().finally(() => (this.rechecking = null))
    return this.rechecking
  }

  async idle(): Promise<void> {
    await this.rechecking
  }

  /**
   * Holds a request behind `behind` (AB-116): moves its `run` label from
   * `requested` to `queued` and says so. False when the label no longer
   * names the request.
   */
  private async hold(
    item: PendingRun,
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
        this.options.log(
          `run ${run} on ${item.taskId} isn't requested any more: dropped`
        )
        return false
      }
    }
    this.held.set(run, { item, channel, area, behind })
    this.options.log(
      `queued ${run} on ${item.taskId} behind ${behind} (area ${area})`
    )
    await this.sayQueued(item, area, behind)
    return true
  }

  /**
   * Says a run is queued behind `behind`, unless the run's latest status
   * already says so: the card and Session show the latest one, so a blocker
   * that comes back after another is said again. A run cancelled or replaced
   * since it was queued says nothing. Never throws.
   */
  private async sayQueued(
    { taskId, request }: PendingRun,
    area: string,
    behind: string
  ): Promise<void> {
    const { board, machine } = this.options
    const { run } = request
    try {
      const { message, replies } = await board.thread(taskId)
      if (message.labels.run !== queuedLabel(request)) return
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
      this.options.log(`saying ${run} is queued failed: ${String(error)}`)
    }
  }

  private async release(): Promise<void> {
    const { board } = this.options
    const byChannel = new Map<string, Held[]>()
    for (const h of this.held.values())
      byChannel.set(h.channel, [...(byChannel.get(h.channel) ?? []), h])
    let released = false
    for (const [channel, waiting] of byChannel) {
      if (this.options.isDraining() || this.options.signal.aborted) break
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
          this.options.now()
        )
      } catch (error) {
        this.options.log(`area check of ${channel} failed: ${String(error)}`)
        continue
      }
      for (const h of waiting) {
        if (this.options.isDraining() || this.options.signal.aborted) break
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
          this.options.log(
            `run ${run} on ${taskId} isn't queued any more: dropped`
          )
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
              this.options.log(`queueing ${run} failed: ${String(error)}`)
              return true
            })
            if (!kept) this.options.log(`run ${run} on ${taskId} dropped`)
          } else if (behind !== h.behind || task.area !== h.area) {
            h.behind = behind
            h.area = task.area
            await this.sayQueued(h.item, task.area, behind)
          }
          continue
        }
        if (
          label === queued &&
          !(await board.labelIf(taskId, "run", requested, queued))
        ) {
          this.held.delete(run)
          this.options.log(
            `run ${run} on ${taskId} isn't queued any more: dropped`
          )
          continue
        }
        // Dropped (cancelled, ABR-30) while its label moved.
        if (this.held.get(run) !== h) continue
        // Others waiting in this area now see this run as in flight.
        snapshot.tasks = snapshot.tasks.map((t) =>
          t.id === taskId
            ? { ...t, labels: { ...t.labels, run: requested } }
            : t
        )
        this.held.delete(run)
        this.checked.add(run)
        this.options.enqueueReleased(run, h.item)
        released = true
        this.options.log(
          `area ${task.area ?? "(none)"} is free: starting ${run} on ${taskId}`
        )
      }
    }
    if (released) this.options.onReleased()
  }
}
