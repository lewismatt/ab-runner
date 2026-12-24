/**
 * Board records for runs (DESIGN §14.4): the task root's `run` label, and the
 * labels of the run request, run status and session replies. Plain shapes with
 * no board import, shared by the board app (AB-67) and the runner
 * (lewismatt/ab-runner, AB-64).
 */

/** `r_` and 10 lowercase hex characters, minted by the app (`r_3fa9c1d2e4`). */
export const RUN_ID = /^r_[0-9a-f]{10}$/

/** A machine name from Settings: letters, digits, hyphens. */
export const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/

/** A harness name from the board app's AGENTS.md table (`claude`, `codex`, …). */
export const HARNESS_NAME = /^[a-z][a-z0-9-]{0,31}$/

export const RUN_STATES = [
  "requested",
  /** Held by the runner behind a task in flight in the same area (AB-116). */
  "queued",
  "running",
  "waiting",
  "limited",
  "finished",
  "failed",
  "stopped",
  "cancelled",
] as const
export type RunState = (typeof RUN_STATES)[number]

/** What the task root's `run` label says: the latest run only. */
export type RunLabel = {
  state: RunState
  machine: string
  harness: string
  run: string
}

/** `running:linux1/claude:r_3fa9c1d2e4`, or null when it isn't one. */
export function parseRunLabel(value: string | undefined): RunLabel | null {
  const match = /^([a-z]+):([^/:]+)\/([^/:]+):([^:]+)$/.exec(value ?? "")
  if (!match) return null
  const [, state, machine, harness, run] = match
  if (!(RUN_STATES as readonly string[]).includes(state)) return null
  if (!MACHINE_NAME.test(machine) || !HARNESS_NAME.test(harness)) return null
  if (!RUN_ID.test(run)) return null
  return { state: state as RunState, machine, harness, run }
}

export function formatRunLabel(label: RunLabel): string {
  return `${label.state}:${label.machine}/${label.harness}:${label.run}`
}

const RUN_MODES = ["implement", "review"] as const
export type RunMode = (typeof RUN_MODES)[number]

/** A `kind=run` request reply's labels, checked. Who wrote it is checked apart. */
export type RunRequest = {
  choice?: import("./models.ts").Choice
  profile?: string
  run: string
  machine: string
  harness: string
  mode: RunMode
  /** An admin's Start anyway (`override=area`, AB-116): start even when the area is busy. */
  override?: boolean
  /** Which of the machine's endpoints runs it (AB-152); unset, the machine's own. */
  environment?: string
}

/** An endpoint's environment name, as `declaration` takes it. */
export const ENVIRONMENT_NAME = /^[a-zA-Z0-9_-]{1,40}$/

/** The label value an admin's Start anyway writes on a request (AB-116). */
export const AREA_OVERRIDE = "area"

/** The request a reply's labels make, or why they make none. */
export function parseRunRequest(
  labels: Record<string, string> | undefined
): { ok: true; request: RunRequest } | { ok: false; problem: string } {
  const l = labels ?? {}
  if (l.kind !== "run") return { ok: false, problem: "not a run request" }
  if (!RUN_ID.test(l.run ?? ""))
    return { ok: false, problem: `run="${l.run ?? ""}" isn't a run id` }
  if (!MACHINE_NAME.test(l.machine ?? ""))
    return { ok: false, problem: `machine="${l.machine ?? ""}" is malformed` }
  if (!HARNESS_NAME.test(l.harness ?? ""))
    return { ok: false, problem: `harness="${l.harness ?? ""}" is malformed` }
  if (l.profile !== undefined && !HARNESS_NAME.test(l.profile))
    return { ok: false, problem: "Invalid profile name" }
  if (l.environment !== undefined && !ENVIRONMENT_NAME.test(l.environment))
    return { ok: false, problem: `environment="${l.environment}" is malformed` }
  const mode = l.mode ?? "implement"
  if (!(RUN_MODES as readonly string[]).includes(mode))
    return { ok: false, problem: `mode="${mode}" isn't implement or review` }
  return {
    ok: true,
    request: {
      run: l.run,
      ...(l.profile ? { profile: l.profile } : {}),
      machine: l.machine,
      harness: l.harness,
      ...(l.model !== undefined || l.effort !== undefined
        ? { choice: { model: l.model ?? "", effort: l.effort ?? "" } }
        : {}),
      mode: mode as RunMode,
      ...(l.override === AREA_OVERRIDE ? { override: true } : {}),
      ...(l.environment ? { environment: l.environment } : {}),
    },
  }
}

/**
 * An admin's request to cancel a run (ABR-30): a `kind=run-cancel` reply on the
 * task (or chat) whose `run` label names the run. Who wrote it is checked apart.
 */
export type CancelRequest = { run: string; machine: string }

/** The cancel request a reply's labels make, or why they make none. */
export function parseCancelRequest(
  labels: Record<string, string> | undefined
): { ok: true; request: CancelRequest } | { ok: false; problem: string } {
  const l = labels ?? {}
  if (l.kind !== "run-cancel")
    return { ok: false, problem: "not a cancel request" }
  if (!RUN_ID.test(l.run ?? ""))
    return { ok: false, problem: `run="${l.run ?? ""}" isn't a run id` }
  if (!MACHINE_NAME.test(l.machine ?? ""))
    return { ok: false, problem: `machine="${l.machine ?? ""}" is malformed` }
  return { ok: true, request: { run: l.run, machine: l.machine } }
}

/** A full commit SHA, as GitHub writes it. */
export const COMMIT_SHA = /^[0-9a-f]{40}$/

/** A pull request's own URL, as handoffs write the `pr` label. */
export const PULL_URL =
  /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/[1-9]\d*$/

/**
 * An admin's request to merge a task's pull request (ABR-31): a `kind=merge`
 * reply on the task. `head` is the reviewed commit, and nothing else is merged.
 * Who wrote it is checked apart.
 */
export type MergeRequest = { machine: string; pr: string; head: string }

/** The merge request a reply's labels make, or why they make none. */
export function parseMergeRequest(
  labels: Record<string, string> | undefined
): { ok: true; request: MergeRequest } | { ok: false; problem: string } {
  const l = labels ?? {}
  if (l.kind !== "merge") return { ok: false, problem: "not a merge request" }
  if (!MACHINE_NAME.test(l.machine ?? ""))
    return { ok: false, problem: `machine="${l.machine ?? ""}" is malformed` }
  if (!PULL_URL.test(l.pr ?? ""))
    return { ok: false, problem: `pr="${l.pr ?? ""}" isn't a pull request` }
  if (!COMMIT_SHA.test(l.head ?? ""))
    return { ok: false, problem: `head="${l.head ?? ""}" isn't a full SHA` }
  return { ok: true, request: { machine: l.machine, pr: l.pr, head: l.head } }
}

export const MERGE_STATUSES = [
  /** The PR was behind main: the runner asked GitHub to update it and waits for CI. */
  "updating",
  /** GitHub shows the merge, and the task is completed. */
  "merged",
  /** Not merged; the reply's text says why, and the task stays in review. */
  "refused",
] as const
export type MergeStatus = (typeof MERGE_STATUSES)[number]

/**
 * A `kind=merge-status` reply's labels (ABR-31). `request` is the message id
 * of the merge request it answers, and `head` the commit that request named.
 */
export function mergeStatusLabels(
  request: string,
  head: string,
  status: MergeStatus
): Record<string, string> {
  return { kind: "merge-status", request, head, status }
}

export const RUN_STATUSES = [
  "queued",
  "started",
  "waiting",
  "usage-limit",
  "resumed",
  "stopped",
  "cancelled",
  "refused",
] as const
export type RunStatus = (typeof RUN_STATUSES)[number]

/**
 * A `kind=run-status` reply's labels: 3 (D37), and for `queued` a fourth,
 * `behind`, the key (or id) of the task in flight it waits on (AB-116).
 */
export function runStatusLabels(
  run: string,
  status: RunStatus,
  behind?: string
): Record<string, string> {
  return {
    kind: "run-status",
    run,
    status,
    ...(status === "queued" && behind ? { behind } : {}),
  }
}

export const SESSION_STATUSES = [
  "finished",
  "failed",
  "stopped",
  "cancelled",
] as const
export type SessionStatus = (typeof SESSION_STATUSES)[number]

export type SessionRecord = {
  choice?: import("./models.ts").Choice
  run: string
  machine: string
  harness: string
  status: SessionStatus
  /** The CLI's exit code; null when it never started or a signal ended it (`exit=none`). */
  exit: number | null
  /** Whole seconds. */
  durationSeconds: number
  /** `/sessions/<task or chat id>/<run id>`, once the transcript is uploaded (AB-69, D63). */
  transcript?: string
}

/** A `kind=session` reply's labels: 10 at most (D37). */
export function sessionLabels(record: SessionRecord): Record<string, string> {
  return {
    kind: "session",
    ...(record.choice
      ? { model: record.choice.model, effort: record.choice.effort }
      : {}),
    run: record.run,
    machine: record.machine,
    harness: record.harness,
    status: record.status,
    exit: record.exit === null ? "none" : String(record.exit),
    duration: String(Math.max(0, Math.round(record.durationSeconds))),
    ...(record.transcript ? { transcript: record.transcript } : {}),
  }
}

export const CHAT_CHANNEL = "agent-board/sessions"
