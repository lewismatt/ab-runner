import { REVIEW_POLICIES, TASK_PRIORITIES } from "./choices.ts"
import type { MessageView } from "../board/types.ts"
import { parseAcceptanceCriteria } from "./ac.ts"
import { resolveColumn } from "./column.ts"
import { parseRunLabel } from "../runs/records.ts"
import { readQuestions } from "./question.ts"
import { runQueuedBehind, runStartedAt } from "../runs/request.ts"
import type {
  ById,
  MapTaskOptions,
  ReviewPolicy,
  Task,
  TaskHeld,
  TaskLease,
  TaskPriority,
  TaskReply,
  TaskStage,
  TaskThreadInput,
} from "./types.ts"

const VALID_PRIORITIES = new Set<TaskPriority>(TASK_PRIORITIES)
const VALID_REVIEW_POLICIES = new Set<ReviewPolicy>(REVIEW_POLICIES)
const VALID_STAGES = new Set<TaskStage>([
  "backlog",
  "implement",
  "review",
  "question",
])

/** Extracts the profile/agent handle from a board actor string. */
export function extractProfile(actor: string): string {
  const plusIndex = actor.lastIndexOf("+")
  if (plusIndex !== -1 && plusIndex < actor.length - 1) {
    return actor.slice(plusIndex + 1)
  }
  const clientPrefix = "board:client:"
  if (actor.startsWith(clientPrefix) && actor.length > clientPrefix.length) {
    return actor.slice(clientPrefix.length)
  }
  return actor
}

function resolveNowMs(now: MapTaskOptions["now"]): number {
  if (now === undefined) return Date.now()
  if (now instanceof Date) return now.getTime()
  if (typeof now === "number") return now
  return Date.parse(now)
}

function isReadonlyMap<T>(value: ById<T>): value is ReadonlyMap<string, T> {
  const candidate = value as Partial<ReadonlyMap<string, T>>
  return (
    typeof candidate.get === "function" &&
    typeof candidate.forEach === "function"
  )
}

function lookup<T>(values: ById<T> | undefined, id: string): T | undefined {
  if (!values) return undefined
  if (isReadonlyMap(values)) return values.get(id)
  return values[id]
}

function toMap<T>(values: ById<T> | undefined): Map<string, T> {
  const map = new Map<string, T>()
  if (!values) return map
  if (isReadonlyMap(values)) {
    values.forEach((value, id) => map.set(id, value))
  } else {
    for (const [id, value] of Object.entries(values)) map.set(id, value)
  }
  return map
}

function trimmedOrNull(value: string | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function parsePriority(raw: string | undefined): TaskPriority {
  const upper = raw?.trim().toUpperCase()
  if (upper && VALID_PRIORITIES.has(upper as TaskPriority)) {
    return upper as TaskPriority
  }
  return "P2"
}

function parseReviewPolicy(
  raw: string | undefined,
  fallback: ReviewPolicy
): ReviewPolicy {
  const lower = raw?.trim().toLowerCase()
  if (lower && VALID_REVIEW_POLICIES.has(lower as ReviewPolicy)) {
    return lower as ReviewPolicy
  }
  return fallback
}

function parseStage(
  raw: string | undefined,
  isTask: boolean
): TaskStage | null {
  const lower = raw?.trim().toLowerCase()
  if (lower && VALID_STAGES.has(lower as TaskStage)) {
    return lower as TaskStage
  }
  return isTask ? "implement" : null
}

function collectReplies(input: TaskThreadInput): readonly MessageView[] {
  if (Array.isArray(input.replies)) {
    return input.replies
  }
  if ("last" in input && input.last != null) {
    return [input.last]
  }
  return []
}

export function toTaskReply(reply: MessageView): TaskReply {
  return {
    id: reply.id,
    text: reply.text,
    createdAt: reply.createdAt,
    author: reply.author,
    labels: { ...reply.labels },
    verdict: trimmedOrNull(reply.labels.verdict),
  }
}

/** When the runner said the task's current run started; null before it did, or with no run. */
function runStartedAtFor(
  labels: Record<string, string>,
  replies: readonly MessageView[]
): string | null {
  const label = parseRunLabel(labels.run)
  return label ? runStartedAt(label.run, replies) : null
}

/** What the task's queued run waits on; null unless the run label says `queued`. */
function runQueuedBehindFor(
  labels: Record<string, string>,
  replies: readonly MessageView[]
): string | null {
  const label = parseRunLabel(labels.run)
  return label?.state === "queued" ? runQueuedBehind(label.run, replies) : null
}

function findLatestReplyByKind(
  replies: readonly MessageView[],
  kind: string
): TaskReply | null {
  let latest: MessageView | null = null
  let latestTime = Number.NEGATIVE_INFINITY

  for (const reply of replies) {
    if (reply.deleted) continue
    if (reply.labels.kind?.trim().toLowerCase() !== kind) continue

    const parsed = Date.parse(reply.createdAt)
    const time = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
    if (latest === null || time >= latestTime) {
      latest = reply
      latestTime = time
    }
  }

  return latest ? toTaskReply(latest) : null
}

/**
 * Maps a single board task/thread into the UI's `Task` view-model.
 * Pure and side-effect-free (no I/O).
 */
export function mapTask(
  input: TaskThreadInput,
  options: MapTaskOptions = {}
): Task {
  const { message } = input
  const task = message.task ?? null
  const labels = message.labels
  const nowMs = resolveNowMs(options.now)

  const slash = message.channel.indexOf("/")
  const projectSlug =
    slash === -1 ? message.channel : message.channel.slice(0, slash)

  const title =
    message.text
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0)
      ?.trim() ?? ""

  const stageLabel = labels.stage?.trim().toLowerCase()

  let lease: TaskLease | null = null
  if (task?.state === "claimed" && task.claim) {
    const untilMs = Date.parse(task.claim.until)
    const lapsed = Number.isNaN(untilMs) || untilMs <= nowMs
    lease = {
      actor: task.claim.actor,
      holder: extractProfile(task.claim.actor),
      until: task.claim.until,
      lapsed,
    }
  }

  let held: TaskHeld | null = null
  const isReadyOrLapsed =
    task?.state === "ready" ||
    (task?.state === "claimed" && (lease?.lapsed ?? false))
  const wipUntil = trimmedOrNull(labels["wip-until"])
  if (isReadyOrLapsed && wipUntil !== null) {
    const wipUntilMs = Date.parse(wipUntil)
    if (!Number.isNaN(wipUntilMs) && wipUntilMs > nowMs) {
      held = {
        by: trimmedOrNull(labels.wip) ?? lease?.holder ?? null,
        until: wipUntil,
      }
    }
  }

  const needs = task ? [...task.needs] : []
  const waitingOn =
    task?.state === "waiting"
      ? task.needs
          .filter((id) => lookup(options.statesById, id) !== "completed")
          .map((id) => lookup(options.keysById, id) ?? id)
      : []

  const replies = collectReplies(input)
  const questions = readQuestions(replies)

  return {
    id: message.id,
    threadId: message.thread,
    channel: message.channel,
    projectSlug,
    key: trimmedOrNull(labels.key),
    title,
    body: message.text,
    column: resolveColumn(task, stageLabel, lease?.lapsed ?? false),
    nativeState: task?.state ?? null,
    priority: parsePriority(labels.priority),
    type: trimmedOrNull(labels.type)?.toLowerCase() ?? null,
    area: trimmedOrNull(labels.area),
    reviewPolicy: parseReviewPolicy(
      labels.review,
      options.defaultReviewPolicy ?? "agent"
    ),
    stage: parseStage(labels.stage, task !== null),
    pr: trimmedOrNull(labels.pr),
    branch: trimmedOrNull(labels.branch),
    parent: trimmedOrNull(labels.parent),
    ac: parseAcceptanceCriteria(message.text, labels),
    lease,
    held,
    needs,
    waitingOn,
    blocked: task?.blocked ?? null,
    result: task?.result ?? null,
    reason: task?.reason ?? null,
    latestHandoff: findLatestReplyByKind(replies, "handoff"),
    latestReview: findLatestReplyByKind(replies, "review"),
    openQuestion: questions.open ? toTaskReply(questions.open) : null,
    answers: questions.answered.map(({ question, answer }) => ({
      question: question ? toTaskReply(question) : null,
      answer: toTaskReply(answer),
    })),
    runStartedAt: runStartedAtFor(labels, replies),
    runQueuedBehind: runQueuedBehindFor(labels, replies),
    labels: { ...labels },
    author: message.author,
    createdAt: message.createdAt,
    editedAt: message.editedAt,
    version: message.version,
  }
}

/**
 * Maps a collection of threads/tasks, resolving `waitingOn` keys and completed
 * dependencies across the batch. What the batch says about a task replaces what
 * the options say.
 */
export function mapTasks(
  inputs: readonly TaskThreadInput[],
  options: MapTaskOptions = {}
): Task[] {
  const keysById = toMap(options.keysById)
  const statesById = toMap(options.statesById)

  for (const { message } of inputs) {
    const key = trimmedOrNull(message.labels.key)
    if (key) keysById.set(message.id, key)
    if (message.task) statesById.set(message.id, message.task.state)
  }

  const mergedOptions: MapTaskOptions = { ...options, keysById, statesById }
  return inputs.map((input) => mapTask(input, mergedOptions))
}
