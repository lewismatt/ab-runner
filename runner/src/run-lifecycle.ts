/**
 * Focused lifecycle helpers extracted from `run.ts`: claim renewal timing,
 * `wip-until` cadence, process signaling, task settlement, workspace metadata
 * recording, and CLI environment construction.
 */
import type { ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { Task } from "@ab-runner/protocol/tasks"
import { areaSnapshot, blockerFor, blockerName, type PrOpen } from "./area"
import { authorOf, type MessageView, type RunnerBoard } from "./board"
import { browserEnvironment } from "./browser"
import { recordWorktree } from "./cleanup"
import { dockerEnvironment } from "./docker"
import type { Env } from "./exec"
import { reviewGitHubEnv } from "./github"
import type { PromptContext } from "./prompt"
import { errorText, sameName } from "./refusals"
import { excludeArtifactsFolder } from "./web/artifacts"
import { writeWorktreeRecord } from "./web/files"
import { portsFor, taskNumber, type WorktreePlan } from "./worktree"

/**
 * The shortest wait between renewals (AB-91). Leases are at least 30 s, so a
 * third of one is 10 s; this only keeps a lease already past from spinning.
 */
export const MIN_RENEW_MS = 1_000

/**
 * How long to wait before the next renewal (D31, AB-91): `renewMs`, or a third
 * of what is left of the lease the board granted if that is sooner, so a board
 * that grants less than was asked (the conformance suite allows a cap as low
 * as 5 minutes) still sees two more renewals before the claim would lapse.
 * With no granted `until`, the configured `renewMs` stands.
 */
export function renewDelay(
  renewMs: number,
  until: string | undefined,
  nowMs: number,
  minRenewMs: number = MIN_RENEW_MS
): number {
  const left = until === undefined ? NaN : Date.parse(until) - nowMs
  if (Number.isNaN(left)) return renewMs
  return Math.max(minRenewMs, Math.min(renewMs, Math.floor(left / 3)))
}

/** How far ahead `wip-until` is set (§6.3: two hours). */
export const WIP_MS = 2 * 3600_000

/**
 * Whether `wip-until` is due to move forward (AB-100): once less than half of
 * its two hours is left, so a run that outlives them still shows as held,
 * without a label write at every renewal.
 */
export function wipDue(wipUntilMs: number, nowMs: number): boolean {
  return wipUntilMs - nowMs <= WIP_MS / 2
}

/** Signals the CLI's whole process group, so tools and dev servers it started go too. */
export function signalProcessGroup(
  child: ChildProcess,
  signal: NodeJS.Signals
): void {
  try {
    if (child.pid) process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // already gone
    }
  }
}

/**
 * For a run an admin started anyway (AB-116): the task in flight in its
 * area, and its PR, so the brief can say to keep clear of it (AB-111).
 * Null when there is none; when the board can't say, a warning without a name.
 */
export async function findInFlightBlocker(params: {
  board: RunnerBoard
  runId: string
  task: Task
  prOpen?: PrOpen
  now: () => Date
  log: (line: string) => void
}): Promise<PromptContext["inFlight"]> {
  const { board, runId, task, prOpen, now, log } = params
  if (!task.area) return null
  try {
    const roots = await board.openTasks(task.channel)
    const snapshot = await areaSnapshot(
      roots,
      new Set([task.area]),
      prOpen,
      now()
    )
    const { blocker } = blockerFor(snapshot, task.id)
    return blocker
      ? { name: blockerName(blocker), area: task.area, pr: blocker.pr }
      : null
  } catch (error) {
    log(`run ${runId}: area read: ${errorText(error)}`)
    // Can't say which task: still warn, so the agent finds it itself.
    return { name: null, area: task.area, pr: null }
  }
}

/**
 * Has the agent settled the task itself: completed, failed or blocked it,
 * or handed off or asked a person (a `kind=handoff`, `kind=review` or
 * `kind=question` reply as the harness) and let it go? A cancel isn't the
 * agent's: only an owner or admin cancels.
 */
export async function readTaskSettlement(params: {
  board: RunnerBoard
  taskId: string
  harness: string
  startedAt: number
}): Promise<{ settled: boolean; taskState: string | undefined }> {
  const { board, taskId, harness, startedAt } = params
  const { message, replies } = await board.thread(taskId)
  const state = message.task?.state
  const since = new Date(startedAt).toISOString()
  const handedOff = replies.some(
    (r: MessageView) =>
      ["handoff", "review", "question"].includes(r.labels?.kind ?? "") &&
      sameName(authorOf(r).profile, harness) &&
      r.createdAt >= since
  )
  const settled =
    state === "completed" ||
    state === "blocked" ||
    state === "failed" ||
    (state !== "claimed" && state !== "canceled" && handedOff)
  return { settled, taskState: state }
}

/**
 * Records local workspace metadata for Files view (AB-71), cleanup ledger
 * (AB-81), and artifacts git exclusion (AB-72). Errors are logged and never
 * fail the run.
 */
export function recordWorkspaceMetadata(params: {
  logDir: string
  runId: string
  plan: WorktreePlan
  localBranch: string
  harness: string
  taskId: string
  hasTask: boolean
  scratch: boolean
  away: boolean
  log: (line: string) => void
}): void {
  const {
    logDir,
    runId,
    plan,
    localBranch,
    harness,
    taskId,
    hasTask,
    scratch,
    away,
    log,
  } = params
  // Where it worked, for the Files view (AB-71); losing it only loses that view.
  // A workspace that isn't on this machine has no Files view.
  if (!scratch && !away)
    try {
      writeWorktreeRecord(logDir, {
        run: runId,
        path: plan.path,
        branch: plan.branch,
        baseRef: "origin/main",
      })
    } catch (error) {
      log(`run ${runId}: worktree record: ${errorText(error)}`)
    }
  // So it's removed once the task is done (AB-81); losing it only keeps the worktree.
  if (hasTask && !scratch && !away)
    try {
      recordWorktree(logDir, {
        path: plan.path,
        clone: plan.clone,
        branch: plan.branch,
        ...(localBranch !== plan.branch ? { localBranch } : {}),
        harness,
        taskId,
      })
    } catch (error) {
      log(`run ${runId}: worktree ledger: ${errorText(error)}`)
    }
  // Artifacts (AB-72) stay out of commits; losing this only risks one being committed.
  try {
    if (!away && existsSync(join(plan.clone, ".git")))
      excludeArtifactsFolder(plan.clone)
  } catch (error) {
    log(`run ${runId}: artifacts exclude: ${errorText(error)}`)
  }
}

/** Builds the trimmed environment for a harness CLI process. */
export function buildCliEnv(params: {
  baseEnv: Env
  adapterEnv: (env: Env) => Env
  runId: string
  taskId: string
  isChat: boolean
  key: string | null
  tmp: string
  mode: "implement" | "review"
}): Env {
  const { baseEnv, adapterEnv, runId, taskId, isChat, key, tmp, mode } = params
  const ports = portsFor(taskNumber(key))
  const env = adapterEnv({
    ...(Object.fromEntries(
      // Each project's tools choose their own mode (e.g. Vitest needs
      // React's test build even when systemd runs us in production mode).
      Object.entries(baseEnv).filter(
        ([k]) => !k.startsWith("RUNNER_") && k !== "NODE_ENV"
      )
    ) as Env),
    // Inherited by everything the run starts, so teardown finds it (AB-86).
    AGENT_BOARD_RUN: runId,
    TMPDIR: tmp,
    ...dockerEnvironment(tmp, baseEnv.PATH),
    ...browserEnvironment(tmp, runId),
    ...(isChat ? {} : { AGENT_BOARD_TASK: taskId }),
    ...(ports
      ? {
          AGENT_BOARD_DEV_PORT: String(ports.dev),
          AGENT_BOARD_BOARD_PORT: String(ports.board),
        }
      : {}),
  })
  return mode === "review" ? reviewGitHubEnv(env) : env
}
