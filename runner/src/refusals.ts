/**
 * Run request refusal, eligibility validation, label formatting, and
 * human-readable reply helpers extracted from `run.ts`.
 */
import { readFileSync } from "node:fs"
import { buildHandoffJson } from "@ab-runner/protocol/handoff"
import { supported } from "@ab-runner/protocol/runs/models"
import {
  limitsProblem,
  profileMatches,
  SKILLS,
  type AgentProfile,
} from "@ab-runner/protocol/runs/profiles"
import type { DispatchMode } from "@ab-runner/protocol/runs/policy"
import {
  formatRunLabel,
  parseRunLabel,
  runStatusLabels,
  type RunRequest,
  type RunState,
  type SessionRecord,
  type SessionStatus,
} from "@ab-runner/protocol/runs/records"
import { requestedLabel, reviewRefusal } from "@ab-runner/protocol/runs/request"
import type { ReviewSettings } from "@ab-runner/protocol/runs/settings"
import { transcriptWords } from "@ab-runner/protocol/runs/transcripts"
import type { Task } from "@ab-runner/protocol/tasks"
import type { RunnerBoard, ThreadRead } from "./board"
import type { Workspace } from "./endpoints/executor"
import type { HarnessAdapter } from "./harness/types"
import { taskFromThread } from "./prompt"
import type { RegistryProject } from "./registry"
import type { SandboxTime } from "./sandbox/host"
import { teardownWords, type TeardownResult } from "./teardown"

/** How a run came out: not started (and why), or the session it recorded. */
export type RunOutcome =
  | { started: false; reason: string }
  | { started: true; session: SessionRecord; releasedByRunner: boolean }

export const labelFor = (
  request: RunRequest,
  machine: string,
  state: RunState
) =>
  formatRunLabel({ state, machine, harness: request.harness, run: request.run })

export const sameName = (a: string | null | undefined, b: string) =>
  (a ?? "").toLowerCase() === b.toLowerCase()

export const minutes = (ms: number) => Math.round(ms / 60_000)

export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

export function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const m = Math.floor(seconds / 60)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`
}

export function handledRequest(thread: ThreadRead, run: string): boolean {
  return thread.replies.some(
    (r) =>
      !r.deleted &&
      r.labels?.run === run &&
      (r.labels.kind === "session" ||
        (r.labels.kind === "run-status" &&
          (r.labels.status === "started" || r.labels.status === "refused")))
  )
}

/** An unhandled request with a mismatched label must get a visible answer (ABR-22). */
export async function refuseUnmatchedLabel(
  board: RunnerBoard,
  thread: ThreadRead,
  request: RunRequest
): Promise<RunOutcome> {
  const current = thread.message.labels?.run
  const label = parseRunLabel(current)
  // A replay or a request which was cancelled/started already needs no new status.
  if (
    handledRequest(thread, request.run) ||
    (label?.run === request.run && label.state !== "requested")
  )
    return { started: false, reason: "already handled" }

  const problem = !label
    ? current
      ? `the task's run label \`${current.slice(0, 80)}\` isn't a run label`
      : "the task has no run label"
    : "the task's run label does not match this request (the reply may have arrived before the label was set, or the label has moved on)"
  const reason = `Not started: ${problem}. The requested run label must be set before posting the request reply (this request expected \`${requestedLabel(request)}\`). If this label was written late, cancel it before retrying with a fresh run id.`
  await board.reply(
    thread.message.id,
    reason,
    runStatusLabels(request.run, "refused")
  )
  return { started: false, reason }
}

/** Where a run started, for its "Started" reply. */
export function startedWhere(workspace: Workspace | null): string {
  switch (workspace?.type) {
    case "sandbox":
      return " in a Vercel Sandbox"
    case "ssh":
      return `${workspace.where}`
    case "docker":
      return `${workspace.where}`
    default:
      return ""
  }
}

/** Why a requested model and effort could not be used, in words for the run's reply. */
export function choiceRefusal(
  harness: string,
  choice: { model: string; effort: string } | undefined,
  state: { discovered: boolean; models: boolean }
): string {
  const what = choice
    ? `${choice.model} at ${choice.effort} effort`
    : "the requested model"
  if (state.models)
    return `Not started: ${harness} does not offer ${what}. Reopen the run dialog.`
  if (!state.discovered)
    return `Not started: ${harness} cannot list its models, so ${what} could not be verified.`
  return `Not started: ${harness} model discovery failed, so ${what} could not be verified. Retry once discovery recovers.`
}

/**
 * Validates profile, skill instructions, model choice, review eligibility, and
 * handoff stage before claiming a task.
 */
export async function validateRunPreflight(params: {
  runId: string
  taskId: string
  thread: ThreadRead
  request: RunRequest
  project: RegistryProject | null
  profile?: AgentProfile
  dispatch?: DispatchMode
  reviews?: ReviewSettings
  automatic?: boolean
  chat?: { repo: string; prompt: string }
  adapter: HarnessAdapter
  team: string
  appPrincipal: string
  logDir: string
}): Promise<
  | {
      ok: true
      task: Task | null
      instructions: string
      scratch: boolean
    }
  | { ok: false; reason: string }
> {
  const {
    runId,
    taskId,
    thread,
    request,
    project,
    profile,
    dispatch,
    reviews,
    automatic,
    chat,
    adapter,
    team,
    appPrincipal,
    logDir,
  } = params

  if (
    request.profile &&
    (!profileMatches(profile, request) ||
      limitsProblem(adapter.name, profile.limits))
  )
    return {
      ok: false,
      reason: "Not started: invalid profile or unsupported tool limits.",
    }
  const scratch = profile?.workspace === "none"
  let instructions = profile?.instructions.text ?? ""
  if (profile?.instructions.kind === "skill") {
    if (!SKILLS.some((skill) => skill === profile.instructions.text))
      return { ok: false, reason: "Not started: unknown profile skill." }
    try {
      instructions = readFileSync(
        new URL(
          `../../skills/${profile.instructions.text}/SKILL.md`,
          import.meta.url
        ),
        "utf8"
      )
      if (profile.name === "orchestrator")
        instructions += `\nBoard command: \`vercel --scope ${team} board\`. App principal: \`${appPrincipal}\`. Chat thread: ${taskId}. Run: ${runId}. Dispatch at start: ${dispatch ?? "press"}. Machine transcript directory: ${logDir}.`
    } catch {
      return {
        ok: false,
        reason: "Not started: the profile skill could not be loaded.",
      }
    }
  }
  if ((!chat || profile) && (adapter.models || request.choice)) {
    const models = await adapter.models?.().catch(() => undefined)
    if (!supported(models, request.choice))
      return {
        ok: false,
        reason: choiceRefusal(adapter.name, request.choice, {
          discovered: Boolean(adapter.models),
          models: Boolean(models),
        }),
      }
  }
  // 2. The prompt, from the task as it is before the claim.
  const task = chat ? null : taskFromThread(thread, project!)
  if (request.mode === "review") {
    if (!task)
      return { ok: false, reason: "Not started: review requires a task." }
    const reason = reviewRefusal(
      task,
      request.harness,
      reviews?.reviewers ?? []
    )
    if (reason) return { ok: false, reason: `Not started: ${reason}` }
    if (automatic && !reviews?.enabled)
      return {
        ok: false,
        reason: "Not started: automatic review is disabled.",
      }
  }
  if (task) {
    const handoff = buildHandoffJson(task, {
      team,
      project: {
        name: project!.name,
        repo: project!.repo,
        notes: project!.notes,
        review: project!.review,
      },
    })
    if (!handoff.role)
      return {
        ok: false,
        reason: `Not started: ${handoff.warnings[0] ?? "the task can't be claimed now."}`,
      }
    if (handoff.role !== request.mode)
      return {
        ok: false,
        reason: `Not started: the request asked for ${request.mode}, but the task is at the ${handoff.role} stage.`,
      }
  }
  return { ok: true, task, instructions, scratch }
}

/**
 * What the runner tells an agent whose turn ended with the task unsettled
 * (ABR-34), in the same session, so it still has its brief.
 */
export function carryOnText(last: boolean): string {
  return [
    "Your turn ended, but this task isn't finished: you still hold it, and there is no handoff, review verdict or question from you on its thread. Nobody is here to reply to you.",
    "Carry on from where you stopped, and finish the way your first message says: hand off, publish your verdict, or ask a person on the thread, then settle the claim.",
    "Wait in the foreground for anything still running, such as checks or CI. If a tool or a sign-in fails and you can't finish without it, say on the thread what failed and release the task.",
    last
      ? "This is the last reminder: if your turn ends again with the task unfinished, the run stops and the task goes back to the queue."
      : "",
  ]
    .filter(Boolean)
    .join("\n\n")
}

/** Builds the closing `kind=session` reply text. */
export function formatSessionWords(params: {
  runId: string
  machine: string
  harness: string
  status: SessionStatus
  seconds: number
  exitCode: number | null
  choice?: { model: string; effort: string }
  sandboxTime?: SandboxTime
  uploaded: boolean
  transcriptsConfigured: boolean
  taskId: string
  stopReason: string | null
  usageLimited: boolean
  cleaned?: TeardownResult
  settled: boolean | undefined
  releasedByRunner: boolean
}): string {
  const {
    runId,
    machine,
    harness,
    status,
    seconds,
    exitCode,
    choice,
    sandboxTime,
    uploaded,
    transcriptsConfigured,
    taskId,
    stopReason,
    usageLimited,
    cleaned,
    settled,
    releasedByRunner,
  } = params
  return [
    `Run ${runId} on ${machine} with ${harness} ${status} after ${duration(seconds)}${exitCode === null ? "" : ` (exit ${exitCode})`}.`,
    choice ? `Model ${choice.model}, effort ${choice.effort}.` : "",
    sandboxTime
      ? `Vercel Sandbox: ran ${duration(sandboxTime.seconds)}, ${duration(Math.round(sandboxTime.activeCpuMs / 1000))} active CPU.`
      : "",
    transcriptWords(runId, uploaded, transcriptsConfigured, taskId),
    stopReason ? `Reason: ${stopReason}.` : "",
    usageLimited ? "It hit the subscription's usage limit." : "",
    cleaned ? teardownWords(cleaned) : "",
    settled !== false
      ? ""
      : releasedByRunner
        ? "It ended without a handoff, so the runner released the task."
        : "It ended without a handoff.",
  ]
    .filter(Boolean)
    .join(" ")
}
