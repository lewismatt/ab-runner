import type {
  ActorView,
  MessageView,
  TaskView,
  ThreadSummaryView,
} from "../board/types.ts"
import type { REVIEW_POLICIES, TASK_PRIORITIES, TASK_TYPES } from "./choices.ts"

export type TaskColumn =
  "inbox" | "backlog" | "ready" | "in_progress" | "review" | "done" | "archive"

export type TaskPriority = (typeof TASK_PRIORITIES)[number]

export type TaskType = (typeof TASK_TYPES)[number] | (string & {})

export type ReviewPolicy = (typeof REVIEW_POLICIES)[number]

/** `question`: the task waits for a person's answer (decision AB-198). */
export type TaskStage = "backlog" | "implement" | "review" | "question"

export type AcceptanceCriterion = {
  index: number
  text: string
  done: boolean
}

export type TaskLease = {
  actor: string
  holder: string
  until: string
  lapsed: boolean
}

export type TaskHeld = {
  by: string | null
  until: string
}

export type TaskReply = {
  id: string
  text: string
  createdAt: string
  author: ActorView | null
  labels: Record<string, string>
  verdict: string | null
}

/** A person's `kind=answer` reply, and the question it answers when that is in sight. */
export type AnsweredQuestion = {
  question: TaskReply | null
  answer: TaskReply
}

export type TaskThreadInput =
  | {
      message: MessageView
      replies?: readonly MessageView[]
    }
  | ThreadSummaryView

/** Values by message ID, as a `Map` or a plain object. */
export type ById<T> = ReadonlyMap<string, T> | Readonly<Record<string, T>>

export type MapTaskOptions = {
  now?: Date | number | string
  /** Keys of other tasks, to name the ones in `waitingOn`. */
  keysById?: ById<string>
  /** Native states of other tasks; completed ones leave `waitingOn`. */
  statesById?: ById<TaskView["state"]>
  defaultReviewPolicy?: ReviewPolicy
}

export type DuplicateKeyGroup = {
  key: string
  taskIds: string[]
}

export type Task = {
  id: string
  threadId: string
  channel: string
  projectSlug: string
  key: string | null
  title: string
  body: string
  column: TaskColumn
  nativeState: TaskView["state"] | null
  priority: TaskPriority
  type: TaskType | null
  area: string | null
  reviewPolicy: ReviewPolicy
  stage: TaskStage | null
  pr: string | null
  branch: string | null
  parent: string | null
  ac: AcceptanceCriterion[]
  lease: TaskLease | null
  held: TaskHeld | null
  /** Every dependency, by message ID. */
  needs: string[]
  /** On a waiting task, the dependencies not known to be completed. */
  waitingOn: string[]
  blocked: TaskView["blocked"]
  result: string | null
  reason: string | null
  latestHandoff: TaskReply | null
  latestReview: TaskReply | null
  /**
   * The newest `kind=question` reply when no answer to it is in sight
   * (decision AB-198). A summary carries only the last reply, so on a board
   * read this can be null while the task is at `stage=question`.
   */
  openQuestion: TaskReply | null
  /** Every answer in sight, oldest first. */
  answers: AnsweredQuestion[]
  /**
   * When the run the `run` label names started, from the runner's `started`
   * status reply (§14.4); null before then. Board summaries carry only the
   * last reply, so the board read fills it for live runs (AB-67).
   */
  runStartedAt: string | null
  /**
   * While the run is `queued`, the key of the task in flight it waits on,
   * from the runner's `queued` status reply (AB-116); null otherwise or
   * when that reply isn't in sight. The board read fills it like
   * `runStartedAt`.
   */
  runQueuedBehind: string | null
  labels: Record<string, string>
  author: ActorView | null
  createdAt: string
  editedAt: string | null
  version: number
}
