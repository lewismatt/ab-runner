/**
 * Runs a runner left open when it stopped without settling them: a crash, a
 * power cut, or a SIGKILL (AB-77). The CLI went with the runner's process
 * group, so nothing is working on the task. On start, the runner settles each
 * one as a stop would have (DESIGN §14.3 step 7): give a claim the harness
 * still holds back, say it stopped, close it with a `kind=session` reply, and
 * move the `run` label on. A run already closed is left alone.
 *
 * A run whose label someone else moved to an ended state meanwhile, with no
 * closing reply from the runner, still has its claim: that one is settled the
 * same way and keeps the label it has (ABR-34).
 */
import {
  formatRunLabel,
  RUN_STATES,
  runStatusLabels,
  sessionLabels,
  type RunLabel,
  type RunState,
} from "@ab-runner/protocol/runs/records"
import {
  transcriptRoute,
  transcriptWords,
} from "@ab-runner/protocol/runs/transcripts"
import {
  claimedAs,
  isBoardError,
  type MessageView,
  type RunnerBoard,
} from "./board"
import type { Transcripts } from "./transcripts"

/** The states a run is live in: a `run` label left in one names a run nobody is settling. */
export const LIVE_RUN_STATES: readonly RunState[] = [
  "running",
  "waiting",
  "limited",
]

/** The states a run has ended in. */
const ENDED_RUN_STATES: readonly RunState[] = [
  "finished",
  "failed",
  "stopped",
  "cancelled",
]

/**
 * Whether a task is still claimed as the harness of a run its label says has
 * ended (ABR-34). `settleStaleRun` then checks that the runner never closed
 * it: a run an admin stopped keeps its claim, and has its session reply.
 */
export function endedButHeld(root: MessageView, label: RunLabel): boolean {
  return (
    ENDED_RUN_STATES.includes(label.state) &&
    root.task?.state === "claimed" &&
    claimedAs(root.task.claim?.actor, label.harness)
  )
}

type StaleOutcome = "settled" | "relabelled" | "skipped"

/**
 * A run whose `kind=session` reply is posted while its `run` label still reads
 * live or `requested`: the runner stopped between the two writes, or the label
 * write was lost (AB-140). The label gets the state the session reply records,
 * if it still names the run. True when there was a session reply to go by.
 */
export async function relabelFromSession(
  board: RunnerBoard,
  taskId: string,
  label: RunLabel,
  replies: readonly MessageView[]
): Promise<boolean> {
  const session = replies.findLast(
    (r) =>
      !r.deleted && r.labels?.kind === "session" && r.labels.run === label.run
  )
  if (!session) return false
  const state = session.labels.status
  if (
    (RUN_STATES as readonly string[]).includes(state) &&
    state !== label.state
  )
    await board.labelIf(
      taskId,
      "run",
      formatRunLabel({ ...label, state: state as RunState }),
      formatRunLabel(label)
    )
  return true
}

export async function settleStaleRun(
  board: RunnerBoard,
  taskId: string,
  label: RunLabel,
  options: {
    now?: () => Date
    reason?: string
    /** Whether a reply is an admin's cancel of this run (ABR-30): it then ends as `cancelled`. */
    cancels?: (reply: MessageView) => boolean
    /** Uploads what the run logged before it stopped (AB-69). */
    transcripts?: Transcripts | null
  } = {}
): Promise<StaleOutcome> {
  const now = options.now ?? (() => new Date())
  const { message, replies } = await board.thread(taskId)
  const current = formatRunLabel(label)
  if (message.labels?.run !== current) return "skipped" // moved on since the scan

  const runReplies = replies.filter(
    (r) => r.labels?.run === label.run && !r.deleted
  )
  const cancelled = replies.some(
    (r) => !r.deleted && options.cancels?.(r) === true
  )
  // Someone else's hand moved the label: it stays as they left it.
  const over = ENDED_RUN_STATES.includes(label.state)
  if (
    over &&
    (!endedButHeld(message, label) ||
      !runReplies.some((r) => r.labels.status === "started") ||
      runReplies.some((r) => r.labels.kind === "session"))
  )
    return "skipped"
  const ended =
    cancelled || label.state === "cancelled" ? "cancelled" : "stopped"
  const reason =
    options.reason ??
    (over
      ? `its label was set to ${label.state}, but the runner on ${label.machine} had not closed the run`
      : cancelled
        ? `an admin cancelled the run while the runner on ${label.machine} was off`
        : `the runner on ${label.machine} restarted while this run was going`)
  // Closed already, with only the label left behind.
  if (await relabelFromSession(board, taskId, label, runReplies))
    return "relabelled"

  // The claim, if the harness still holds it, and its `wip`. Clear `wip`
  // before releasing: once the claim is back, the next claimant can publish
  // its own `wip` at once, and no label condition can tell identical values
  // from the old run's. The condition still guards a `wip` changed since the
  // snapshot (a lapsed claim someone else picked up).
  const task = message.task
  const heldByHarness =
    task?.state === "claimed" && claimedAs(task.claim?.actor, label.harness)
  const heldByOther = task?.state === "claimed" && !heldByHarness
  if (message.labels.wip === label.harness && !heldByOther) {
    await board
      .labelAs(label.harness, taskId, {}, ["wip", "wip-until"], {
        run: current,
        wip: label.harness,
        "wip-until": message.labels["wip-until"] ?? null,
      })
      .catch((error) => {
        if (!isBoardError(error, "label_conflict")) throw error
      })
  }
  const released = heldByHarness
    ? (await board.claims.release(taskId, label.harness)) === "ok"
    : false

  const statuses = runReplies.filter((r) => r.labels.kind === "run-status")
  if (!statuses.some((r) => r.labels.status === ended))
    await board.reply(
      taskId,
      `${ended === "cancelled" ? "Cancelled" : "Stopped"}: ${reason}.`,
      runStatusLabels(label.run, ended)
    )

  const started = statuses.find((r) => r.labels.status === "started")
  const seconds = started
    ? Math.round(
        (now().getTime() - new Date(started.createdAt).getTime()) / 1000
      )
    : 0
  const transcripts = options.transcripts ?? null
  const uploaded = transcripts
    ? await transcripts.upload(label.run, taskId).catch(() => false)
    : false
  const words = [
    `Run ${label.run} on ${label.machine} with ${label.harness} ${ended}.`,
    `Reason: ${reason}.`,
    released
      ? "The runner released the task when it started again."
      : heldByHarness
        ? "The runner could not release the task (claim token unavailable); it stays claimed until its lease expires."
        : "",
    transcripts
      ? transcriptWords(label.run, uploaded, transcripts.configured, taskId)
      : "",
  ]
  const session = await board.reply(
    taskId,
    words.filter(Boolean).join(" "),
    sessionLabels({
      run: label.run,
      machine: label.machine,
      harness: label.harness,
      status: ended,
      exit: null,
      durationSeconds: seconds,
      ...(uploaded ? { transcript: transcriptRoute(label.run, taskId) } : {}),
    })
  )
  if (transcripts && !uploaded)
    await transcripts.attach(label.run, session.id).catch(() => {})
  if (!over)
    await board.labelIf(
      taskId,
      "run",
      formatRunLabel({ ...label, state: ended }),
      current
    )
  return "settled"
}
