/**
 * Claims as the harness (DESIGN §14.3 step 3, D15, D31).
 *
 * The runner claims the task as the harness (`--as <harness>`, such as
 * `--as claude`), and the agent in the run then
 * hands off and releases or completes it with its own `vercel board` CLI. The
 * CLI keeps a claim's token in a file only its user reads
 * (`~/.config/board/claims/`), so the runner claims, renews and releases
 * through that same CLI, as the same Linux user (the agent user): the claim is
 * then one the agent's CLI holds too. A claim made with the SDK would live in
 * the runner's memory only, and the agent's `tasks release` would fail with
 * `claim_not_held`.
 *
 * `vercel board tasks run` was evaluated for this and not used (D45): it
 * completes the task when the command exits 0 and fails it otherwise, where a
 * run that ends without a handoff should be released, and it gives the runner
 * no point at which to post status replies.
 *
 * `sdkClaims` holds claims in memory through the SDK, for tests
 * (`./testing.ts`). Development against a local board claims through the CLI
 * too, with the workspace's `vb` pointed at `BOARD_URL` (README, "Develop").
 */
import { BoardError, type Board, type ClaimedTask } from "@vercel/board"
import { execFile, type Exec } from "../exec"

export type ClaimOutcome =
  /** Done. */
  | "ok"
  /** `claim`: someone else holds it (`task_claimed`), or it isn't claimable now. */
  | "taken"
  /** `renew`/`release`: the claim is over or isn't held (`claim_lost`, `claim_not_held`). */
  | "lost"

export interface Claims {
  claim(
    task: string,
    harness: string,
    leaseSeconds: number
  ): Promise<ClaimOutcome>
  renew(
    task: string,
    harness: string,
    leaseSeconds: number
  ): Promise<ClaimOutcome>
  release(task: string, harness: string): Promise<ClaimOutcome>
  /**
   * When the claim last claimed or renewed here ends, as the board answered
   * (`claim.until`), or undefined if it didn't say. The board may grant less
   * than was asked (AB-91), so the runner times its renewals by this.
   */
  granted(task: string, harness: string): string | undefined
}

/** Codes that mean a claim can't be had now. */
export const TAKEN = [
  "task_claimed",
  "task_waiting",
  "task_blocked",
  "task_finished",
  "task_assigned",
]
/** Codes that mean a claim is over or isn't ours. */
const LOST = ["claim_lost", "claim_not_held"]

/**
 * The board's error code in the CLI's `--json` answer
 * (`{"status":"error","reason":"claim_not_held",…}`), if the output holds one.
 * The CLI may print other lines around it, so each line that looks like an
 * object is tried, last first.
 */
export function reasonFromJson(output: string): string | undefined {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
  for (const line of [output.trim(), ...lines.reverse()]) {
    try {
      const answer: unknown = JSON.parse(line)
      if (answer && typeof answer === "object" && "reason" in answer) {
        const { reason } = answer as { reason: unknown }
        if (typeof reason === "string") return reason
      }
    } catch {
      // not JSON; try the next line
    }
  }
  return undefined
}

/**
 * When the claim ends (`claim.until`, or `task.task.claim.until`) in the CLI's
 * `--json` answer to `claim` or `renew`, if the output holds one.
 */
export function untilFromJson(output: string): string | undefined {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
  for (const line of [output.trim(), ...lines.reverse()]) {
    try {
      const answer = JSON.parse(line) as {
        claim?: { until?: unknown }
        task?: { task?: { claim?: { until?: unknown } } }
      }
      const until = answer?.claim?.until ?? answer?.task?.task?.claim?.until
      if (typeof until === "string" && !Number.isNaN(Date.parse(until)))
        return until
    } catch {
      // not JSON; try the next line
    }
  }
  return undefined
}

/**
 * What a CLI run printed, read for the board's codes. The runner passes
 * `--json`, so the code is the answer's `reason`. The CLI's text output names
 * no code (69.x prints "✗ You hold no claim on task …"), so the substring match
 * is only for older CLIs that printed `error: <code>`.
 */
export function outcomeFromOutput(
  exitCode: number | null,
  output: string
): ClaimOutcome | null {
  if (exitCode === 0) return "ok"
  const reason = reasonFromJson(output)
  if (reason !== undefined) {
    if (TAKEN.includes(reason)) return "taken"
    if (LOST.includes(reason)) return "lost"
    return null
  }
  if (TAKEN.some((code) => output.includes(code))) return "taken"
  if (LOST.some((code) => output.includes(code))) return "lost"
  return null
}

export class ClaimCommandError extends Error {
  override name = "ClaimCommandError"
}

/** About a minute: a claim, renewal or release that takes longer has hung. */
export const CLAIM_TIMEOUT_MS = 60_000

const leaseFlag = (seconds: number) =>
  seconds % 3600 === 0 ? `${seconds / 3600}h` : `${Math.round(seconds / 60)}m`

/**
 * Claims through the `vercel board` CLI. `cli` is the command and its leading
 * arguments, `["vercel", "--scope", "example-team", "board"]` on a home machine.
 * Arguments go to the process as an array, never through a shell. Each call
 * passes `--json`, because the CLI's text output names no error code when the
 * runner runs outside an agent (under systemd).
 */
export function cliClaims(
  cli: readonly string[],
  exec?: Exec,
  /** How long one CLI call may take (AB-140): a hung one is killed, and is an error the run handles. */
  timeoutMs = CLAIM_TIMEOUT_MS
): Claims {
  const call: Exec =
    exec ?? ((command, args) => execFile(command, args, { timeoutMs }))
  const [command, ...prefix] = cli
  const grants = new Map<string, string>()
  const key = (task: string, harness: string) => `${task}\u0000${harness}`
  const run = async (
    args: string[],
    grant?: { task: string; harness: string }
  ): Promise<ClaimOutcome> => {
    const { code, output } = await call(command, [...prefix, ...args])
    const outcome = outcomeFromOutput(code, output)
    // A failure it can't read (network, sign-in) leaves the last grant standing: the claim may too.
    if (grant && outcome) {
      // A release ends the claim whatever it printed; claim and renew say when theirs ends.
      const until =
        outcome === "ok" && args[1] !== "release"
          ? untilFromJson(output)
          : undefined
      if (until) grants.set(key(grant.task, grant.harness), until)
      else grants.delete(key(grant.task, grant.harness))
    }
    if (outcome) return outcome
    throw new ClaimCommandError(
      `${cli.join(" ")} ${args.join(" ")} exited ${code}: ${output.trim().slice(0, 500)}`
    )
  }
  return {
    claim: (task, harness, lease) =>
      run(
        [
          "tasks",
          "claim",
          task,
          "--lease",
          leaseFlag(lease),
          "--as",
          harness,
          "--json",
        ],
        { task, harness }
      ),
    renew: (task, harness, lease) =>
      run(
        [
          "tasks",
          "renew",
          task,
          "--lease",
          leaseFlag(lease),
          "--as",
          harness,
          "--json",
        ],
        { task, harness }
      ),
    release: (task, harness) =>
      run(["tasks", "release", task, "--as", harness, "--json"], {
        task,
        harness,
      }),
    granted: (task, harness) => grants.get(key(task, harness)),
  }
}

const codeOf = (error: unknown) =>
  error instanceof BoardError ? error.code : undefined

/** The epoch, secret token and lease expiry of a claim held via the SDK. */
export type SavedClaim = {
  epoch: number
  token: string
  until: string
}

/** Persistent backing for SDK claims across restarts on ephemeral hosts. */
export interface ClaimStore {
  get(task: string, harness: string): Promise<SavedClaim | null>
  put(task: string, harness: string, claim: SavedClaim): Promise<void>
  delete(task: string, harness: string): Promise<void>
}

export type SdkClaimsOptions = {
  store?: ClaimStore
  log?: (line: string) => void
}

/** Claims held in this process through the SDK: tests, local dev, and Sandbox-only Daemons. */
export function sdkClaims(team: Board, options: SdkClaimsOptions = {}): Claims {
  const { store, log = () => {} } = options
  const held = new Map<string, ClaimedTask>()
  const key = (task: string, harness: string) => `${task}\u0000${harness}`
  const save = async (task: string, harness: string, claim: ClaimedTask) => {
    if (!store) return
    await store
      .put(task, harness, {
        epoch: claim.epoch,
        token: claim.token,
        until: claim.until,
      })
      .catch((error) =>
        log(`claim store: saving ${task} (${harness}) failed: ${String(error)}`)
      )
  }
  const remove = async (task: string, harness: string) => {
    if (!store) return
    await store
      .delete(task, harness)
      .catch((error) =>
        log(
          `claim store: deleting ${task} (${harness}) failed: ${String(error)}`
        )
      )
  }
  const settle = async (
    task: string,
    harness: string,
    act: (claim: ClaimedTask) => Promise<ClaimedTask | void>
  ): Promise<ClaimOutcome> => {
    const claim = held.get(key(task, harness))
    if (!claim) return "lost"
    try {
      const next = await act(claim)
      if (next) {
        held.set(key(task, harness), next)
        await save(task, harness, next)
      }
      return "ok"
    } catch (error) {
      if (LOST.includes(codeOf(error) ?? "")) {
        held.delete(key(task, harness))
        await remove(task, harness)
        return "lost"
      }
      throw error
    }
  }
  return {
    async claim(task, harness, lease) {
      try {
        const claim = await team.as(harness).tasks.claim(task, { lease })
        held.set(key(task, harness), claim)
        await save(task, harness, claim)
        return "ok"
      } catch (error) {
        if (TAKEN.includes(codeOf(error) ?? "")) return "taken"
        throw error
      }
    },
    renew: (task, harness, lease) =>
      settle(task, harness, (claim) => claim.renew(lease)),
    async release(task, harness) {
      const inMemory = held.get(key(task, harness))
      if (inMemory) {
        const outcome = await settle(task, harness, async (claim) => {
          await claim.release()
        })
        held.delete(key(task, harness))
        await remove(task, harness)
        return outcome
      }
      if (!store) return "lost"
      const saved = await store.get(task, harness).catch((error) => {
        log(
          `claim store: reading ${task} (${harness}) failed: ${String(error)}`
        )
        return null
      })
      if (!saved) return "lost"
      try {
        await team
          .as(harness)
          .tasks.held(task, { epoch: saved.epoch, token: saved.token })
          .release()
        await remove(task, harness)
        return "ok"
      } catch (error) {
        if (LOST.includes(codeOf(error) ?? "")) {
          await remove(task, harness)
          return "lost"
        }
        throw error
      }
    },
    granted: (task, harness) => held.get(key(task, harness))?.until,
  }
}
