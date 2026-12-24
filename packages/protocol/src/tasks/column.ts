import type { TaskView } from "../board/types.ts"
import type { TaskColumn } from "./types.ts"

type TaskState = TaskView["state"]

/**
 * Maps a thread's native task state, `stage` label, and lease status to a
 * Kanban column (DESIGN §6.1).
 */
export function resolveColumn(
  task: TaskView | null,
  stageLabel: string | undefined,
  leaseLapsed: boolean
): TaskColumn {
  return columnFor(task?.state ?? null, stageLabel, leaseLapsed)
}

/** `resolveColumn` from the state alone, for a `Task` that already left its message behind. */
export function columnFor(
  state: TaskState | null,
  stageLabel: string | undefined,
  leaseLapsed: boolean
): TaskColumn {
  if (state == null) {
    return stageLabel === "backlog" ? "backlog" : "inbox"
  }

  // A question waits on a person, like a review or a blocked task (AB-198).
  const inReview = stageLabel === "review" || stageLabel === "question"
  switch (state) {
    case "completed":
      return "done"
    case "failed":
    case "canceled":
      return "archive"
    case "blocked":
      return "review"
    case "waiting":
      return "ready"
    case "ready":
      return inReview ? "review" : "ready"
    case "claimed":
      if (inReview) return "review"
      return leaseLapsed ? "ready" : "in_progress"
  }
}
