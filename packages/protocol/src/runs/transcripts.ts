/**
 * Saved session transcripts (DESIGN §14.8, D41, AB-69): where a run's log is
 * kept in the private Blob store, the app's own route for it, and the runs a
 * task's thread records. Plain shapes with no board or Blob import, shared by
 * the app and the runner.
 */
import {
  parseRunLabel,
  RUN_ID,
  SESSION_STATUSES,
  type RunState,
  type SessionStatus,
} from "./records.ts"
import { parseSessionEvent, type SessionEvent } from "./session-events.ts"

/** Every transcript lives under this prefix in the store. */
export const TRANSCRIPT_PREFIX = "sessions/"

/** A board message id as it may appear in a Blob path: no slashes, no dots at the start. */
const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/

/** Whether `id` can be a task's or chat's thread id in a path or a link. */
export function isThreadId(id: string): boolean {
  return THREAD_ID.test(id)
}

/** `sessions/<task-or-chat id>/<run id>.jsonl.gz` (§14.8). */
export function transcriptPath(threadId: string, run: string): string {
  if (!THREAD_ID.test(threadId))
    throw new Error(`"${threadId}" can't name a transcript's folder`)
  if (!RUN_ID.test(run)) throw new Error(`"${run}" isn't a run id`)
  return `${TRANSCRIPT_PREFIX}${threadId}/${run}.jsonl.gz`
}

/** The run id a transcript path names, or null when it isn't one. */
export function runOfTranscriptPath(pathname: string): string | null {
  const match =
    /^sessions\/[A-Za-z0-9][A-Za-z0-9_-]*\/(r_[0-9a-f]{10})\.jsonl\.gz$/.exec(
      pathname
    )
  return match ? match[1] : null
}

/**
 * A transcript's address: the run, and the task or chat thread it belongs
 * to. Links made from AB-92 on carry the thread (`/sessions/<task id>/<run>`),
 * so the app reads that one thread; older ones have the run id alone.
 */
export type TranscriptRef = { run: string; task?: string | null }

/** The ref a `/sessions/...` or `/api/sessions/...` path's segments name. Anything odd keeps its words and fails the checks. */
export function transcriptRefOf(segments: readonly string[]): TranscriptRef {
  if (segments.length === 1) return { run: segments[0] }
  if (segments.length === 2) return { task: segments[0], run: segments[1] }
  return { run: segments.join("/") }
}

/** Throws unless the ref is a run id, and a thread id when it has one. */
function checkRef({ run, task }: TranscriptRef): string {
  if (!RUN_ID.test(run)) throw new Error(`"${run}" isn't a run id`)
  if (task && !THREAD_ID.test(task))
    throw new Error(`"${task}" isn't a task or chat id`)
  return task ? `${encodeURIComponent(task)}/${run}` : run
}

/** The app's own page for a run's transcript (§14.4): never a raw Blob URL. */
export function transcriptRoute(run: string, task?: string | null): string {
  return `/sessions/${checkRef({ run, task })}`
}

/** Whether a session reply's `transcript` label is the route for this run, with or without its thread. */
export function isTranscriptRoute(label: string | undefined, run: string) {
  if (!label || !RUN_ID.test(run)) return false
  return (
    label === `/sessions/${run}` ||
    new RegExp(`^/sessions/[A-Za-z0-9][A-Za-z0-9_-]{0,199}/${run}$`).test(label)
  )
}

/**
 * What a session reply says about its transcript: a link to the app's route
 * once it's saved, or that it's still uploading (the link works as soon as
 * the upload lands). Nothing when the runner has no store to upload to.
 */
export function transcriptWords(
  run: string,
  uploaded: boolean,
  configured: boolean,
  task?: string | null
): string {
  if (!uploaded && !configured) return ""
  const route = transcriptRoute(run, task)
  return uploaded
    ? `Transcript: [${route}](${route}).`
    : `Transcript: [${route}](${route}), once it finishes uploading.`
}

/** The JSON Lines the transcript page and the Session tab read. */
export function transcriptDataRoute(run: string, task?: string | null): string {
  return `/api/sessions/${checkRef({ run, task })}`
}

/** A saved transcript's events, in order; lines that don't parse are skipped and counted. */
export function parseTranscript(
  text: string,
  run: string
): { events: SessionEvent[]; skipped: number } {
  const events: SessionEvent[] = []
  let skipped = 0
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    const event = parseSessionEvent(line)
    if (event && event.run === run) events.push(event)
    else skipped++
  }
  return { events, skipped }
}

/** One run of a task, as its thread records it. */
export type RunRecord = {
  run: string
  machine: string
  harness: string
  /** The session reply's status once it ended, else what the task's `run` label says. */
  state: RunState
  /** When it was requested (the request reply), or first seen. */
  requestedAt: string
  /** When the runner said it started, if it did. */
  startedAt: string | null
  /** When its session reply was posted, if it ended. */
  endedAt: string | null
  durationSeconds: number | null
  exit: number | null
  /** `/sessions/<task id>/<run id>` once the transcript is uploaded; null before (or never). */
  transcript: string | null
  /** The task or chat thread the runs were read from, when the caller said. */
  thread: string | null
}

type ReplyLike = {
  createdAt: string
  labels: Record<string, string>
  deleted?: boolean
}

/**
 * Every run a thread records, newest first: one per run id from its request,
 * status and session replies. The task root's `run` label names the latest
 * run's state while it has no session reply yet.
 */
export function runHistory(
  replies: readonly ReplyLike[],
  rootLabels: Record<string, string> = {},
  thread: string | null = null
): RunRecord[] {
  const runs = new Map<string, RunRecord>()
  const get = (reply: ReplyLike): RunRecord | null => {
    const run = reply.labels.run
    if (!RUN_ID.test(run ?? "")) return null
    let record = runs.get(run)
    if (!record) {
      record = {
        run,
        machine: reply.labels.machine ?? "",
        harness: reply.labels.harness ?? "",
        state: "requested",
        requestedAt: reply.createdAt,
        startedAt: null,
        endedAt: null,
        durationSeconds: null,
        exit: null,
        transcript: null,
        thread,
      }
      runs.set(run, record)
    }
    if (!record.machine && reply.labels.machine)
      record.machine = reply.labels.machine
    if (!record.harness && reply.labels.harness)
      record.harness = reply.labels.harness
    return record
  }

  for (const reply of replies) {
    if (reply.deleted) continue
    const kind = reply.labels.kind
    if (kind !== "run" && kind !== "run-status" && kind !== "session") continue
    const record = get(reply)
    if (!record) continue
    if (kind === "run") record.requestedAt = reply.createdAt
    if (kind === "run-status") {
      const status = reply.labels.status
      if (status === "started" && !record.startedAt) {
        record.startedAt = reply.createdAt
        if (record.state === "requested") record.state = "running"
      }
      if (status === "refused" && !record.endedAt) record.state = "cancelled"
      if (status === "cancelled" && !record.endedAt) record.state = "cancelled"
    }
    if (kind === "session") {
      const status = reply.labels.status
      if ((SESSION_STATUSES as readonly string[]).includes(status))
        record.state = status as SessionStatus
      record.endedAt = reply.createdAt
      const duration = Number(reply.labels.duration)
      record.durationSeconds = Number.isFinite(duration) ? duration : null
      const exit = Number(reply.labels.exit)
      record.exit =
        reply.labels.exit === "none" || !Number.isInteger(exit) ? null : exit
      record.transcript = isTranscriptRoute(reply.labels.transcript, record.run)
        ? reply.labels.transcript
        : null
    }
  }

  // The latest run's live state is on the task root until its session reply lands.
  const label = parseRunLabel(rootLabels.run)
  if (label) {
    const record = runs.get(label.run)
    if (!record)
      runs.set(label.run, {
        run: label.run,
        machine: label.machine,
        harness: label.harness,
        state: label.state,
        requestedAt: "",
        startedAt: null,
        endedAt: null,
        durationSeconds: null,
        exit: null,
        transcript: null,
        thread,
      })
    else if (!record.endedAt) record.state = label.state
  }

  // A run known only from the label has no time yet: it's the newest.
  const when = (r: RunRecord) => r.startedAt ?? (r.requestedAt || "\uffff")
  return [...runs.values()].sort((a, b) => when(b).localeCompare(when(a)))
}

/** Why a transcript can't be shown, for the page and the Session tab to word. */
export type TranscriptProblem =
  | "bad-run"
  | "sign-in"
  | "not-configured"
  | "no-run"
  | "not-uploaded"
  | "gone"
  | "too-large"
  | "unavailable"

export const PROBLEM_WORDS: Record<TranscriptProblem, string> = {
  "bad-run": "That isn't a run id.",
  "sign-in": "Sign in to read transcripts.",
  "not-configured":
    "Transcripts aren't set up on this deployment: no transcript store is connected.",
  "no-run": "The board has no finished run with this id.",
  "not-uploaded":
    "This run's transcript hasn't been saved yet. The runner keeps trying until it uploads; if the machine is off, it goes up when the machine is back.",
  gone: "This transcript was deleted, as the retention setting asks.",
  "too-large": "This transcript is too large to show here.",
  unavailable: "The transcript couldn't be read just now. Try again.",
}

/** "just now", "5m ago", "3h ago", "2d ago": how long ago a run started. */
export function formatAgo(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}
