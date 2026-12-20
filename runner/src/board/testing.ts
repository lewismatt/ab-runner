/**
 * A runner board on a fresh in-memory board, for tests (ground rule 4): never
 * the team board. Test code only; it imports nothing from the app, so the
 * runner's tests run on their own (decision AB-153).
 *
 * Its handle refuses a `threads()` read that names no channel, as the team
 * board does (D63), so a read that works here but fails in production fails
 * here too.
 */
import { board, BoardError, type Board } from "@vercel/board"
import { local } from "@vercel/board/backend-local"
import { RunnerBoard } from "./index"
import { sdkClaims } from "./claims"

export type { Board }

export type MemoryRunnerBoard = {
  /** The raw handle, writing as `board:client`: `team.as("x")` is `board:client:x`. */
  team: Board
  board: RunnerBoard
  close: () => Promise<void>
}

/**
 * A handle that reads threads the way the team board does: with no channel
 * (or a prefix such as `agent-board/`) and no `re`, Vercel's answers 501
 * `not_supported` (AB-92). `local()` answers such a read from every channel.
 * `as()` handles are checked too.
 */
function refusingChannelLessReads(team: Board): Board {
  return new Proxy(team, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (typeof value !== "function") return value
      if (prop === "as")
        return (...args: unknown[]) =>
          refusingChannelLessReads(value.apply(target, args) as Board)
      if (prop !== "threads") return value.bind(target)
      return (
        query: { channel?: string; re?: unknown } = {},
        ...rest: unknown[]
      ) => {
        if (
          query.re === undefined &&
          (!query.channel || query.channel.endsWith("/"))
        )
          return Promise.reject(
            new BoardError(
              "not_supported",
              "Vercel's boards don't support reading every channel at once yet: name one channel",
              501
            )
          )
        return value.call(target, query, ...rest)
      }
    },
  })
}

/** An in-memory board and the function that closes it (stops its lease timers). */
export function createMemoryBoard(): {
  team: Board
  close: () => Promise<void>
} {
  const backend = local({ memory: true })
  return {
    team: refusingChannelLessReads(board({ backend })),
    close: () => backend.close(),
  }
}

export function createMemoryRunnerBoard(
  profile = "runner-testpc"
): MemoryRunnerBoard {
  const { team, close } = createMemoryBoard()
  return {
    team,
    board: new RunnerBoard(team, { profile, claims: sdkClaims(team) }),
    close,
  }
}
