import { columnFor } from "./column.ts"
import type { Task, TaskHeld, TaskLease } from "./types.ts"

/**
 * Re-derives what depends on the clock: whether a claim has lapsed (and so the
 * column it sits in) and whether a `wip-until` hold still stands. The live
 * board calls it as time passes, so a claim that lapses moves its card without
 * a new event. It returns the same `Task` when nothing changed. Pure.
 */
export function retimeTask(task: Task, now: number): Task {
  let lease: TaskLease | null = task.lease
  if (lease && !lease.lapsed) {
    const untilMs = Date.parse(lease.until)
    if (Number.isNaN(untilMs) || untilMs <= now)
      lease = { ...lease, lapsed: true }
  }

  const lapsed = lease?.lapsed ?? false
  let held: TaskHeld | null = task.held
  const readyOrLapsed =
    task.nativeState === "ready" || (task.nativeState === "claimed" && lapsed)
  const wipUntil = task.labels["wip-until"]?.trim()
  if (readyOrLapsed && wipUntil) {
    const wipMs = Date.parse(wipUntil)
    held =
      !Number.isNaN(wipMs) && wipMs > now
        ? (held ?? {
            by: task.labels.wip?.trim() || lease?.holder || null,
            until: wipUntil,
          })
        : null
  }

  const column = columnFor(
    task.nativeState,
    task.labels.stage?.trim().toLowerCase(),
    lapsed
  )
  if (lease === task.lease && held === task.held && column === task.column)
    return task
  return { ...task, lease, held, column }
}
