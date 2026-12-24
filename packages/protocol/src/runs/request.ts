/**
 * Starting a run from the board (DESIGN §14.4, §14.10, AB-67): what the app
 * writes for a Run request, when a task can take one, and the live run a
 * card and the drawer show. Pure, so the card, the drawer, the Server Action
 * and the tests share one answer.
 */
import {
  AREA_OVERRIDE,
  type CancelRequest,
  formatRunLabel,
  type MergeRequest,
  parseRunLabel,
  type RunLabel,
  type RunMode,
  type RunState,
} from "./records.ts"
import { RUN_HARNESSES, type Machine } from "./settings.ts"
import { implementerName, isLastImplementer } from "../tasks/implementer.ts"

/** The run states that hold a task: a new request waits for them to end. */
export const LIVE_RUN_STATES: readonly RunState[] = [
  "requested",
  "queued",
  "running",
  "waiting",
  "limited",
]

/** The task fields the Run checks read. */
type RunnableTask = {
  reviewPolicy?: string
  latestHandoff?: {
    author: { name?: string | null; handle: string } | null
  } | null
  key: string | null
  nativeState: string | null
  stage: string | null
  labels: Record<string, string>
}

/** The task's latest run, from its `run` label; null when it has none. */
export function runOf(task: {
  labels: Record<string, string>
}): RunLabel | null {
  return parseRunLabel(task.labels.run)
}

export function isLiveRun(label: RunLabel | null): label is RunLabel {
  return label !== null && LIVE_RUN_STATES.includes(label.state)
}

/**
 * Why a task can't take a run request now, or null when it can. The runner
 * claims the task as the harness (§14.3), so only a ready, unclaimed task
 * with a key qualifies, and only one run at a time; a queued run gives way
 * to a new request.
 */
export function runRefusal(task: RunnableTask): string | null {
  if (!task.key) return "Only a task with a key can be run."
  if (task.nativeState !== "ready")
    return "Only a ready task that nobody holds can be run."
  if (task.stage === "question")
    return "This task waits for a person's answer. Answer its question first."
  if (task.stage === "review") {
    if (task.reviewPolicy !== "agent") return "Only agent review can run here."
  }
  const live = runOf(task)
  // A queued run hasn't started (AB-116): a new request, such as Start
  // anyway, replaces it, and the runner drops the one it held.
  if (isLiveRun(live) && live.state !== "queued")
    return `A run on ${live.machine} with ${live.harness} is already ${live.state}.`
  return null
}

/** Why the requested reviewer is ineligible, or null if they can review. */
export function reviewRefusal(
  task: RunnableTask,
  harness: string,
  reviewers: readonly string[]
): string | null {
  // Card summaries may omit the handoff: check authors only on the full thread.
  if (task.stage !== "review")
    return `The task must be at stage=review (current stage: ${task.stage ?? "unset"}).`
  if (task.reviewPolicy !== "agent")
    return `The task must have agent review (current policy: ${task.reviewPolicy ?? "unset"}).`
  if (!task.latestHandoff)
    return "The task has no kind=handoff reply naming its last implementer. Ask the implementer to post a handoff."
  const author = task.latestHandoff.author
  if (implementerName(author) === null)
    return "The latest handoff has no identifiable author."
  if (isLastImplementer(author, harness))
    return `${harness} is the last implementer and cannot review its own work.`
  if (!reviewers.includes(harness))
    return `${harness} is not in the configured reviewers list.`
  return null
}

export function canReview(
  task: RunnableTask,
  harness: string,
  reviewers: readonly string[]
) {
  return reviewRefusal(task, harness, reviewers) === null
}

export function harnessesFor(machine: Pick<Machine, "harnesses">): string[] {
  return machine.harnesses ?? [...RUN_HARNESSES]
}

/** The machine Settings has under this name (names match without case), or null. */
export function findMachine<M extends Pick<Machine, "name">>(
  machines: readonly M[],
  name: string
): M | null {
  const want = name.trim().toLowerCase()
  return machines.find((m) => m.name.toLowerCase() === want) ?? null
}

/** `r_` and 10 hex characters from a hex digest (the app hashes the submit's id). */
export function runIdFromDigest(hex: string): string {
  if (!/^[0-9a-f]{10,}$/.test(hex)) throw new Error("not a hex digest")
  return `r_${hex.slice(0, 10)}`
}

export type RunRequestWrite = {
  choice?: import("./models.ts").Choice
  profile?: string
  run: string
  machine: string
  harness: string
  mode: RunMode
  /** Start anyway: the runner starts it even when the task's area is busy (AB-116). */
  override?: boolean
  /** The endpoint on that machine (AB-152); unset, the machine's own. */
  environment?: string
}

/** The request reply (§14.4): up to 10 labels (D37), and the request in words. */
export function runRequestReply(request: RunRequestWrite): {
  text: string
  labels: Record<string, string>
} {
  return {
    text: `Run requested on ${request.machine}${request.environment ? ` (${request.environment})` : ""} with ${request.harness}${request.choice ? ` (${request.choice.model}, ${request.choice.effort})` : ""}${request.override ? ", started anyway while its area is busy" : ""}`,
    labels: {
      kind: "run",
      ...(request.profile ? { profile: request.profile } : {}),
      ...(request.choice
        ? { model: request.choice.model, effort: request.choice.effort }
        : {}),
      run: request.run,
      machine: request.machine,
      harness: request.harness,
      mode: request.mode,
      ...(request.override ? { override: AREA_OVERRIDE } : {}),
      ...(request.environment ? { environment: request.environment } : {}),
    },
  }
}

/**
 * The reply that asks the runner to cancel a run (ABR-30). The task's `run`
 * label stays as it is: the runner moves it to `cancelled` once the run is
 * over. A runner from before this ignores the reply.
 */
export function cancelRequestReply(request: CancelRequest): {
  text: string
  labels: Record<string, string>
} {
  return {
    text: `Cancel requested for run ${request.run} on ${request.machine}`,
    labels: {
      kind: "run-cancel",
      run: request.run,
      machine: request.machine,
    },
  }
}

/**
 * The reply that asks the runner to merge a task's pull request at the
 * reviewed commit and then complete the task (ABR-31). The task stays as it
 * is until the runner answers with a `kind=merge-status` reply. A runner from
 * before this ignores the reply.
 */
export function mergeRequestReply(request: MergeRequest): {
  text: string
  labels: Record<string, string>
} {
  return {
    text: `Merge requested on ${request.machine}: ${request.pr} at ${request.head}`,
    labels: {
      kind: "merge",
      machine: request.machine,
      pr: request.pr,
      head: request.head,
    },
  }
}

/** The task root's `run` label for a new request. */
export function requestedLabel(request: RunRequestWrite): string {
  return formatRunLabel({
    state: "requested",
    machine: request.machine,
    harness: request.harness,
    run: request.run,
  })
}

/** The label the runner sets on a request it holds behind a busy area (AB-116). */
export function queuedLabel(request: RunRequestWrite): string {
  return formatRunLabel({
    state: "queued",
    machine: request.machine,
    harness: request.harness,
    run: request.run,
  })
}

/** The time the runner said a run started: its `started` status reply, newest. */
export function runStartedAt(
  run: string,
  replies: readonly {
    labels?: Record<string, string>
    createdAt: string
    deleted?: boolean
  }[]
): string | null {
  for (let i = replies.length - 1; i >= 0; i--) {
    const r = replies[i]
    if (r.deleted) continue
    if (
      r.labels?.kind === "run-status" &&
      r.labels.run === run &&
      r.labels.status === "started"
    )
      return r.createdAt
  }
  return null
}

/**
 * What a queued run waits on (AB-116): the `behind` label of the runner's
 * newest `queued` status reply for `run`, or null when none is in sight.
 */
export function runQueuedBehind(
  run: string,
  replies: readonly {
    labels?: Record<string, string>
    deleted?: boolean
  }[]
): string | null {
  for (let i = replies.length - 1; i >= 0; i--) {
    const r = replies[i]
    if (r.deleted) continue
    if (
      r.labels?.kind === "run-status" &&
      r.labels.run === run &&
      r.labels.status === "queued"
    )
      return r.labels.behind?.trim() || null
  }
  return null
}

/** The runner's own pages and streams, by its tailnet address (§14.7, AB-66). */
export function runnerUrls(address: string, run: string) {
  const base = `https://${address}`
  const id = encodeURIComponent(run)
  return {
    health: `${base}/health`,
    events: `${base}/runs/${id}/events`,
    page: `${base}/runs/${id}`,
  }
}
