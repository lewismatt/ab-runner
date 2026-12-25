/**
 * A task an ended run still holds (ABR-37). The board lets only the holder of
 * a claim's token release it, so nobody else can free the task before the
 * lease ends: the machine that made the claim does it when an admin asks.
 */
import {
  formatRunLabel,
  SESSION_STATUSES,
  type RunLabel,
} from "@ab-runner/protocol/runs/records"
import {
  claimedAs,
  isBoardError,
  type MessageView,
  type RunnerBoard,
} from "./board"

export const runHasEnded = (label: RunLabel): boolean =>
  (SESSION_STATUSES as readonly string[]).includes(label.state)

/** Whether a task is still claimed as the harness of a run its label says has ended. */
export function endedButClaimed(root: MessageView, label: RunLabel): boolean {
  return (
    runHasEnded(label) &&
    root.task?.state === "claimed" &&
    claimedAs(root.task.claim?.actor, label.harness)
  )
}

/**
 * Whether such a run started and was never closed: its label was
 * moved by hand while no runner was there to settle it.
 */
export function leftUnclosed(
  root: MessageView,
  label: RunLabel,
  replies: readonly MessageView[]
): boolean {
  const own = replies.filter((r) => !r.deleted && r.labels?.run === label.run)
  return (
    endedButClaimed(root, label) &&
    own.some(
      (r) => r.labels.kind === "run-status" && r.labels.status === "started"
    ) &&
    !own.some((r) => r.labels.kind === "session")
  )
}

/**
 * Gives back the claim an ended run left on its task. A
 * run whose session was recorded can still have left one behind: an admin's
 * Stop keeps it, and a release can fail. `null` when the run's harness doesn't
 * hold the task, `kept` (with the lease's end) when it was claimed elsewhere,
 * so its token isn't here. Once it is released the task is free, so labels that
 * can't be cleared don't undo that: `wip-until` runs out by itself.
 */
export async function freeLeftClaim(
  board: RunnerBoard,
  root: MessageView,
  label: RunLabel,
  log: (line: string) => void = () => {}
): Promise<{ outcome: "freed" } | { outcome: "kept"; until: string } | null> {
  const claim = root.task?.claim
  if (!claim || !endedButClaimed(root, label)) return null
  if ((await board.claims.release(root.id, label.harness)) !== "ok")
    return { outcome: "kept", until: claim.until }
  // Only while the labels still read as the ended run left them: another
  // agent can claim the task, and mark it, as soon as it is free.
  if (root.labels?.wip === label.harness)
    await board
      .labelAs(label.harness, root.id, {}, ["wip", "wip-until"], {
        run: formatRunLabel(label),
        wip: label.harness,
        "wip-until": root.labels["wip-until"] ?? null,
      })
      .catch((error) => {
        if (!isBoardError(error, "label_conflict"))
          log(`clearing wip on ${root.id} failed: ${String(error)}`)
      })
  return { outcome: "freed" }
}
