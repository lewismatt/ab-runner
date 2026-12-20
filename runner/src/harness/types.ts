/**
 * A harness adapter (DESIGN §14.5): how to start one coding agent's own,
 * unmodified CLI, send it a message, and turn its stream into session events.
 */
import type { Env } from "../exec"
import type { SessionEventBody } from "@agent-board/protocol/runs/session-events"

export type TurnEnd = {
  /** The turn ended without an error. */
  ok: boolean
  /** The harness's last words for the turn. */
  text: string
  /** The subscription's usage limit stopped it (§14.3: waiting for usage, not a failure). */
  usageLimit: boolean
}

/** What one line of the harness's output said. */
export type AdapterOutput = {
  events: SessionEventBody[]
  /** The harness's own session id, once it says it. */
  session?: string
  /** Set when a turn ended: the harness waits for the next message. */
  turnEnd?: TurnEnd
  /**
   * Reply text as it is written (AB-94, Claude's text deltas): more text for
   * the message under way, shown live and never logged. The final message
   * event replaces it.
   */
  partial?: { text: string; parent?: string }
}

/** Where a run works: what a harness's own sandbox may write (D50). */
export type RunPaths = {
  choice?: import("@agent-board/protocol/runs/models").Choice
  limits?: import("@agent-board/protocol/runs/profiles").ToolLimits
  scratch?: boolean
  instructions?: string
  /** The orchestrator may read local run logs through Claude restricted mode. */
  transcriptDir?: string
  /** The run's git worktree, the CLI's working directory. */
  worktree: string
  /** The clone's git directory, which a worktree's commits write to. */
  gitDir: string
  /** The agent user's home. */
  home: string
  /** The run's own `TMPDIR` (AB-86), removed when it ends. */
  tmp?: string
  /**
   * The runner's own folder, its log directory: run logs and the worktree
   * ledger. A box hides it (AB-101), all but `tmp` when that is inside it.
   */
  runner?: string
}

export interface HarnessAdapter {
  /** The Bubblewrap executable when this adapter runs in a box. */
  readonly bwrap?: string
  models?: () => Promise<import("@agent-board/protocol/runs/models").Models>
  /** The harness's name in AGENTS.md's table, and its board profile (`claude`). */
  readonly name: string
  /**
   * How the CLI takes messages. `stream` (the default, Claude Code): one per
   * write, and after a turn it waits on stdin for the next. `once` (`codex
   * exec`): it reads the prompt until stdin closes and exits after its one
   * turn, so the runner closes stdin after the prompt and can resume by session id.
   */
  readonly input?: "stream" | "once"
  /**
   * The CLI and its arguments: machine-readable and run-without-asking modes.
   * `run` names the run's paths, for a harness whose own sandbox needs them.
   */
  command(run: RunPaths, resume?: string): { command: string; args: string[] }
  /**
   * The environment the CLI runs with. Adapters drop variables that would
   * make the CLI use an API key in place of its own sign-in (§14.11); the
   * runner never reads, copies or sends that sign-in itself (D43).
   */
  env(base: Env): Env
  /** A message (the prompt, a follow-up) as what to write to the CLI's stdin. */
  encodeInput(text: string): string
  /** A parser for one run's output, line by line. `cwd` is the worktree, for relative paths. */
  parser(cwd: string): (line: string) => AdapterOutput
}
