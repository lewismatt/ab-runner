import { parseRunLabel } from "../runs/records.ts"
import type { Task } from "./types.ts"

export type FlowTask = Pick<
  Task,
  "id" | "area" | "nativeState" | "stage" | "pr" | "labels"
> & { lease: Pick<NonNullable<Task["lease"]>, "lapsed"> | null }

type IsPrOpen = (pr: string) => boolean

/** Evaluate a queue snapshot. The caller supplies PR status without doing I/O here. */
export function isInFlight(task: FlowTask, isPrOpen: IsPrOpen): boolean {
  switch (task.nativeState) {
    case null:
    case "completed":
    case "failed":
    case "canceled":
      return false
    case "claimed":
      if (!task.lease?.lapsed) return true
  }

  const run = parseRunLabel(task.labels.run)?.state
  return (
    run === "requested" ||
    run === "running" ||
    (task.stage === "review" && task.pr !== null && isPrOpen(task.pr))
  )
}

/** Find the other task occupying this area, within the same project queue. */
export function findAreaBlocker<T extends FlowTask>(
  task: Pick<FlowTask, "id" | "area">,
  queue: readonly T[],
  isPrOpen: IsPrOpen
): T | undefined {
  if (!task.area) return undefined
  return queue.find(
    (peer) =>
      peer.id !== task.id &&
      peer.area === task.area &&
      isInFlight(peer, isPrOpen)
  )
}

/**
 * For a caller that can't ask GitHub (the app, AB-116): the task in flight in
 * this area, `confirmed` when the board alone shows it (a live claim or a
 * live run). Unconfirmed, it's a review whose PR may or may not be open.
 */
export function areaBlocker<T extends FlowTask>(
  task: Pick<FlowTask, "id" | "area">,
  queue: readonly T[]
): { task: T; confirmed: boolean } | null {
  const active = findAreaBlocker(task, queue, () => false)
  if (active) return { task: active, confirmed: true }
  const maybe = findAreaBlocker(task, queue, () => true)
  return maybe ? { task: maybe, confirmed: false } : null
}
