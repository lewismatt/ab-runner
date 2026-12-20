/**
 * The WIP limit for runs (AB-115, AB-116, DESIGN §14.3): an implement run
 * waits while another task in its area is in flight. A snapshot of a
 * project's open tasks, mapped as the app maps them, with the state of each
 * review PR that matters read from GitHub. Pure apart from `prOpen`.
 */
import { findAreaBlocker } from "@agent-board/protocol/tasks/flow"
import { mapTask } from "@agent-board/protocol/tasks/map"
import type { Task } from "@agent-board/protocol/tasks"
import type { MessageView } from "./board"

/** Whether a PR is still open: null when GitHub can't say, which counts as open. */
export type PrOpen = (url: string) => Promise<boolean | null>

export type AreaSnapshot = {
  tasks: Task[]
  isPrOpen: (pr: string) => boolean
}

/**
 * Maps `roots` (a project's open tasks) and asks `prOpen` about the PRs of
 * tasks in review in `areas` only, once each. A PR it can't answer for, or
 * with no `prOpen` at all, counts as open: the run waits rather than
 * crowding an area that may be busy.
 */
export async function areaSnapshot(
  roots: readonly MessageView[],
  areas: ReadonlySet<string>,
  prOpen: PrOpen | undefined,
  now: Date
): Promise<AreaSnapshot> {
  const tasks = roots.map((message) => mapTask({ message }, { now }))
  const prs = new Set(
    tasks.flatMap((t) =>
      t.area && areas.has(t.area) && t.stage === "review" && t.pr ? [t.pr] : []
    )
  )
  const open = new Map<string, boolean>()
  await Promise.all(
    [...prs].map(async (pr) => {
      const state = prOpen ? await prOpen(pr).catch(() => null) : null
      open.set(pr, state ?? true)
    })
  )
  return { tasks, isPrOpen: (pr) => open.get(pr) ?? true }
}

/**
 * The task `taskId` in the snapshot (null when it isn't open any more) and
 * the other task in flight in its area, if any.
 */
export function blockerFor(
  snapshot: AreaSnapshot,
  taskId: string
): { task: Task | null; blocker: Task | null } {
  const task = snapshot.tasks.find((t) => t.id === taskId) ?? null
  if (!task) return { task, blocker: null }
  return {
    task,
    blocker: findAreaBlocker(task, snapshot.tasks, snapshot.isPrOpen) ?? null,
  }
}

/** The name a blocker goes by in a status reply: its key, or its id. */
export const blockerName = (task: Task) => task.key ?? task.id
