/**
 * The runner's board adapter (DESIGN §14.2, D40): with `lib/board/`, the only
 * place that imports `@vercel/board` (ground rule 3). Everything the runner
 * reads from or writes to the board goes through `RunnerBoard`.
 *
 * Where the handle points:
 * - Installed on a home machine: the team board, with the agent user's
 *   own `vercel login`.
 * - With `BOARD_URL` set: that board, which must be on loopback (a
 *   `pnpm board:local` board for runner development). Never the team board
 *   from development (ground rule 4).
 * - Tests: `createMemoryRunnerBoard()` from `./testing.ts`.
 *
 * On a Vercel Daemon, Sandbox-only mode uses the same board token as its
 * brokered Sandbox CLI.
 */
import type { Env } from "../exec"
import { isLoopbackHttpUrl } from "../loopback"
import { declarationsText } from "@ab-runner/protocol/runs/endpoints"
import {
  board,
  BoardError,
  type Board,
  type BoardEventView,
  type MessageView,
} from "@vercel/board"
import { TAKEN, type Claims } from "./claims"

export type { MessageView, TaskView } from "@vercel/board"
export { cliClaims, sdkClaims, type Claims, type ClaimOutcome } from "./claims"

export const REGISTRY_CHANNEL = "agent-board/projects"

export class RunnerConfigError extends Error {
  override name = "RunnerConfigError"
}

/**
 * The SDK handle for this machine. Refuses to run on Vercel outside the
 * explicitly configured Sandbox-only trial, and refuses a
 * `BOARD_URL` that isn't on loopback, so development never reaches the team
 * board by accident.
 */
export function createTeamHandle(
  env: Env,
  team: string,
  sandboxOnly = false
): Board {
  if (env.VERCEL && !sandboxOnly) {
    throw new RunnerConfigError(
      "Vercel hosting requires explicit Sandbox-only mode."
    )
  }
  const url = env.BOARD_URL?.trim()
  if (url) {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new RunnerConfigError(`BOARD_URL="${url}" isn't a URL.`)
    }
    if (!isLoopbackHttpUrl(parsed)) {
      throw new RunnerConfigError(
        `BOARD_URL must point to a local board over HTTP or HTTPS (127.0.0.1, localhost, or [::1]). Unset it to use the ${team} team board.`
      )
    }
    return board()
  }
  if (sandboxOnly) {
    const token = env.RUNNER_SANDBOX_BOARD_TOKEN?.trim()
    if (!token)
      throw new RunnerConfigError(
        "Sandbox-only mode needs RUNNER_SANDBOX_BOARD_TOKEN"
      )
    return board({
      team,
      fetch: (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input)
        )
        if (url.origin !== "https://api.vercel.com")
          throw new RunnerConfigError(
            "The Sandbox board token may only be sent to api.vercel.com"
          )
        const headers = new Headers(
          init?.headers ??
            (input instanceof Request ? input.headers : undefined)
        )
        headers.set("authorization", `Bearer ${token}`)
        return fetch(input, { ...init, headers, redirect: "error" })
      },
    })
  }
  return board({ team })
}

/** Is this error the board's `code`? */
export function isBoardError(error: unknown, code: string): boolean {
  return error instanceof BoardError && error.code === code
}

/** Milliseconds the board asked to wait (`Retry-After` on a 429), or 0 when absent. */
export function retryAfterMs(error: unknown): number {
  return error instanceof BoardError &&
    typeof error.retryAfter === "number" &&
    Number.isFinite(error.retryAfter) &&
    error.retryAfter > 0
    ? error.retryAfter * 1000
    : 0
}

export type ThreadRead = { message: MessageView; replies: MessageView[] }

/** Who wrote a message: the principal and the profile it wrote as. */
export type Author = { principal: string; profile: string | null }

/**
 * Who wrote `message`, the same way on every backend. Vercel's board records
 * a profile beside its principal (`vercel:user:u_1` + `claude`); a local board
 * makes the profile part of the principal (`board:client:claude`), which this
 * reads as `board:client` + `claude`. Only local boards, served or in memory,
 * write `board:` principals.
 */
export function authorOf(message: Pick<MessageView, "by">): Author {
  const { principal, profile } = message.by
  const local = /^(board:client):([A-Za-z][A-Za-z0-9_-]*)$/.exec(principal)
  if (local && !profile) return { principal: local[1], profile: local[2] }
  return { principal, profile: profile ?? null }
}

/**
 * Does a claim's actor name `profile`? Vercel's board writes
 * `vercel:user:u_1+claude`; a local board, `board:client:claude`.
 */
export function claimedAs(actor: string | undefined, profile: string): boolean {
  if (!actor) return false
  const p = profile.toLowerCase()
  const a = actor.toLowerCase()
  return a.endsWith(`+${p}`) || a.endsWith(`:${p}`)
}

export type RunnerBoardOptions = {
  /** The runner's own profile (`runner-linux1`): status and session replies, the `run` label. */
  profile: string
  /** Claims as the harness, shared with the harness's own CLI (see `./claims.ts`). */
  claims: Claims
}

/** Board refusals that mean a reply can never be edited again. */
const UNEDITABLE = new Set([
  "forbidden",
  "message_deleted",
  "message_not_found",
  "not_found",
])

/**
 * Long-poll wait per feed call, in seconds (ABR-16). `@vercel/board` allows up
 * to 300s (each HTTP wait is capped at 25s internally), avoiding an extra
 * unwaited read between 25s windows (~5/min idle instead of ~7.2/min).
 */
export const FEED_WAIT_S = 300

const HEARTBEAT_KEYS = new Set(["seen", "free", "runner", "endpoint", "files"])
const isHeartbeatKey = (key: string) =>
  HEARTBEAT_KEYS.has(key) ||
  key.startsWith("free.") ||
  key.startsWith("models-")

/** True when a registry-channel event is purely a runner's machine heartbeat label write. */
function isHeartbeatChange(event: BoardEventView, ownProfile: string): boolean {
  if (event.type !== "labels.changed") return false
  if (event.message?.labels?.kind !== "machine") return false
  // The one label a heartbeat takes off (ABR-28).
  if (event.payload.unset.some((key) => key !== "files")) return false
  const keys = Object.keys(event.payload.set)
  if (keys.length === 0) return true
  const profile = authorOf({ by: event.payload.by }).profile
  if (profile === ownProfile) return keys.every(isHeartbeatKey)
  return (
    Boolean(profile?.startsWith("runner-")) &&
    keys.every((k) => HEARTBEAT_KEYS.has(k) || k.startsWith("free."))
  )
}

/** Reply kinds that ask this machine for something, and the feed event each makes. */
const REQUEST_KINDS = new Map<string, "request" | "cancel" | "merge">([
  ["run", "request"],
  ["run-cancel", "cancel"],
  ["merge", "merge"],
])

/** A task the runner itself holds (ABR-31). Its calls throw once the claim is lost. */
export type RunnerClaim = {
  renew(): Promise<void>
  release(): Promise<void>
  complete(result: string): Promise<void>
}

export type BoardFeedEvent =
  | { kind: "request"; cursor: string; message: MessageView }
  /** An admin's `kind=run-cancel` reply for this machine (ABR-30), still to be checked. */
  | { kind: "cancel"; cursor: string; message: MessageView }
  /** A `kind=merge` reply for this machine (ABR-31), still to be checked. */
  | { kind: "merge"; cursor: string; message: MessageView }
  | { kind: "registry"; cursor: string }
  | { kind: "activity"; cursor: string; channel: string; threadId: string }
  | { kind: "cursor"; cursor: string }

/** The handful of board calls the runner makes. */
export class RunnerBoard {
  readonly claims: Claims
  readonly profile: string
  private readonly team: Board
  private readonly self: Board

  constructor(team: Board, options: RunnerBoardOptions) {
    this.team = team
    this.self = team.as(options.profile)
    this.profile = options.profile
    this.claims = options.claims
  }

  /** Every live root in the registry channel (projects, config, machines), all pages. */
  async registryRoots(): Promise<MessageView[]> {
    return this.channelRoots(REGISTRY_CHANNEL)
  }
  async channelRoots(channel: string): Promise<MessageView[]> {
    const roots: MessageView[] = []
    let before: string | undefined
    for (;;) {
      const page = await this.team.threads({
        channel,
        limit: 100,
        ...(before ? { before } : {}),
      })
      roots.push(...page.threads.map((t) => t.message))
      if (!page.older || page.threads.length === 0)
        return roots.filter((r) => !r.deleted)
      before = page.older
    }
  }

  /**
   * Just a thread's root message: one page however many replies the thread has
   * (ABR-16), for callers that only read task state or root labels.
   */
  async threadRoot(id: string): Promise<MessageView> {
    return (await this.team.thread(id, { limit: 1 })).message
  }

  /**
   * A whole thread: its root and every reply, oldest first. A bare read
   * answers only the newest 200 replies, and `after` takes a message id of
   * this thread (the page cursor is opaque and refused there, AB-133), so
   * walk forward from the root by last reply id.
   */
  async thread(id: string): Promise<ThreadRead> {
    const replies: MessageView[] = []
    let after = id
    let root: MessageView | undefined
    for (;;) {
      const page = await this.team.thread(id, { limit: 200, after })
      root = page.message
      replies.push(...page.replies)
      if (page.replies.length < 200) break
      after = page.replies.at(-1)!.id
    }
    return { message: root, replies }
  }

  /** Open tasks in a channel (`agent-board/work`), every page. */
  async openTasks(channel: string): Promise<MessageView[]> {
    const roots: MessageView[] = []
    let after: string | undefined
    for (;;) {
      const page = await this.team.tasks.list({
        channel,
        state: "open",
        limit: 100,
        ...(after ? { after } : {}),
      })
      roots.push(...page.tasks.map((t) => t.message))
      if (page.tasks.length < 100 || !page.cursor) return roots
      after = page.cursor
    }
  }

  /** The feed's head, to follow from without a gap after a startup scan. */
  async head(signal?: AbortSignal): Promise<string> {
    return (await this.team.poll({ all: false, last: 1 }, signal)).cursor
  }

  /**
   * Follows the board from `after` without a server-side `label` filter
   * (ABR-16): passing `label` to `@vercel/board` makes the SDK fetch every
   * active thread's root on non-matching events and triggers a 1s busy-poll
   * loop during bursts. Filtering in JS avoids both and lets the same feed
   * notice registry-channel changes and work-channel activity with no extra
   * requests. Throws on poll errors so the caller controls backoff and
   * invalidates caches.
   */
  async *follow(
    machine: string,
    after: string,
    signal: AbortSignal,
    hooks?: { onLive?: () => void }
  ): AsyncGenerator<BoardFeedEvent> {
    let cursor = after
    let answered = false
    while (!signal.aborted) {
      const page = await this.team.poll(
        { after: cursor, wait: answered ? FEED_WAIT_S : 0 },
        signal
      )
      if (!answered) {
        answered = true
        hooks?.onLive?.()
      }
      let emitted = false
      for (const event of page.events) {
        cursor = event.cursor
        const msg = event.message
        const asks = REQUEST_KINDS.get(msg?.labels?.kind ?? "")
        if (
          event.type === "message.posted" &&
          msg &&
          msg.re !== null &&
          asks &&
          msg.labels.machine === machine
        ) {
          emitted = true
          yield { kind: asks, cursor: event.cursor, message: msg }
          continue
        }
        if (msg?.channel === REGISTRY_CHANNEL) {
          if (msg.re === null && !isHeartbeatChange(event, this.profile)) {
            emitted = true
            yield { kind: "registry", cursor: event.cursor }
          }
          continue
        }
        if (msg?.channel) {
          emitted = true
          yield {
            kind: "activity",
            cursor: event.cursor,
            channel: msg.channel,
            threadId: msg.re ?? msg.id,
          }
        }
      }
      if (page.cursor !== cursor || (!emitted && page.events.length > 0)) {
        cursor = page.cursor
        yield { kind: "cursor", cursor }
      }
    }
  }

  /**
   * Run request replies for `machine` as they're posted, from `after`.
   */
  async *runRequests(
    machine: string,
    after: string,
    signal: AbortSignal
  ): AsyncGenerator<{ cursor: string; message: MessageView }> {
    for await (const event of this.follow(machine, after, signal)) {
      if (event.kind === "request")
        yield { cursor: event.cursor, message: event.message }
    }
  }

  /** A reply as the runner's own profile. */
  async reply(
    id: string,
    text: string,
    labels: Record<string, string>
  ): Promise<MessageView> {
    return this.self.reply(id, { text, labels })
  }

  /**
   * Claims a task as the runner's own profile (ABR-31), or null when it can't
   * be claimed now. The claim is this process's alone: a harness never holds it.
   */
  async claimAsRunner(
    id: string,
    leaseSeconds: number
  ): Promise<RunnerClaim | null> {
    try {
      const claim = await this.self.tasks.claim(id, { lease: leaseSeconds })
      return {
        renew: async () => void (await claim.renew(leaseSeconds)),
        release: async () => void (await claim.release()),
        complete: async (result) => void (await claim.complete(result)),
      }
    } catch (error) {
      if (error instanceof BoardError && TAKEN.includes(error.code)) return null
      throw error
    }
  }

  /**
   * Rewrites a reply as the runner's own profile: the machine's usage reply
   * (ABR-14). False only when that reply can't be edited any more (deleted,
   * missing, or someone else's), so the caller posts a new one. Anything else,
   * such as a 429 or a board that didn't answer, throws, and the caller tries
   * the same reply again next time.
   */
  async edit(id: string, text: string): Promise<boolean> {
    try {
      await this.self.edit(id, text)
      return true
    } catch (error) {
      if (error instanceof BoardError && UNEDITABLE.has(error.code))
        return false
      throw error
    }
  }

  /** Adds labels to a message as the runner's own profile: `transcript` on its session reply (AB-69). */
  async labelMessage(id: string, set: Record<string, string>): Promise<void> {
    await this.self.label(id, { set })
  }

  /**
   * Sets one label as the runner's own profile, only while it still says
   * `expected` (null: unset). Answers false when someone changed it first,
   * such as a newer run request replacing the `run` label.
   */
  async labelIf(
    id: string,
    key: string,
    value: string,
    expected: string | null
  ): Promise<boolean> {
    try {
      await this.self.label(id, {
        set: { [key]: value },
        if: { [key]: expected },
      })
      return true
    } catch (error) {
      if (isBoardError(error, "label_conflict")) return false
      throw error
    }
  }

  /** Sets and clears labels as `harness`: `wip` and `wip-until` are the harness's (skill §4). */
  async labelAs(
    harness: string,
    id: string,
    set: Record<string, string>,
    unset: string[] = [],
    expected?: Record<string, string | null>
  ): Promise<void> {
    await this.team.as(harness).label(id, {
      ...(Object.keys(set).length > 0 ? { set } : {}),
      ...(unset.length > 0 ? { unset } : {}),
      ...(expected ? { if: expected } : {}),
    })
  }

  /**
   * Updates this machine's heartbeat labels (`seen`, `free`, `runner`, and
   * `models-<harness>` when given) on its
   * `kind=machine` thread in `agent-board/projects` (DESIGN §14.9, AB-66).
   */
  async heartbeat(
    threadId: string,
    machine: string,
    beat: {
      seen: string
      free: number
      runner: string
      endpoints?: import("@ab-runner/protocol/runs/endpoints").Endpoint[]
      models?: Record<string, string>
      /** Whether files are served beside push output (ABR-28); unset leaves the label alone. */
      files?: boolean
    }
  ): Promise<boolean> {
    try {
      await this.self.label(threadId, {
        set: {
          seen: beat.seen,
          free: String(beat.free),
          runner: beat.runner,
          ...beat.models,
          ...(beat.endpoints?.length
            ? { endpoint: declarationsText(beat.endpoints) }
            : {}),
          ...(beat.files ? { files: "on" } : {}),
        },
        ...(beat.files === false ? { unset: ["files"] } : {}),
        if: { kind: "machine", machine },
      })
      return true
    } catch (error) {
      if (isBoardError(error, "label_conflict")) return false
      throw error
    }
  }
}
