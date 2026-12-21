/**
 * Session events (DESIGN §14.5): one format for every harness, one JSON
 * object per line in a run's log. The runner's harness adapters
 * (`runner/src/harness/`) turn each CLI's own stream into these; the board
 * app's Session tab (AB-67) renders them the same way live and from a saved
 * transcript (AB-69). Plain shapes with no board import, shared by the app and
 * the runner.
 */

export const SESSION_EVENT_VERSION = 1

/** What every event carries. */
type SessionEventBase = {
  v: typeof SESSION_EVENT_VERSION
  /** ISO time the runner wrote it. */
  at: string
  /** The run id (`r_…`). */
  run: string
}

/** Text from the agent, from the person (the prompt and follow-ups), or from the harness itself. */
export type MessageEvent = {
  type: "message"
  role: "assistant" | "user" | "system"
  text: string
  /** Set when a subagent said it: the tool call that started the subagent. */
  parent?: string
}

/**
 * What a tool call does, as the harness adapter says (AB-93), so the app
 * words and draws it without guessing from tool names: `read` a file,
 * `search` files, `edit` or `write` (create or overwrite) one, run a
 * `command`, reach the `web`, update the `plan`, start a subagent (`agent`,
 * AB-94: the subagent's own events name the call as their `parent`), or
 * anything `other`.
 */
export const TOOL_KINDS = [
  "read",
  "search",
  "edit",
  "write",
  "command",
  "web",
  "plan",
  "agent",
  "other",
] as const
export type ToolKind = (typeof TOOL_KINDS)[number]

/** One change to one file: the text before and after (`old` is empty for a new file). */
export type FileEdit = {
  path: string
  old: string
  new: string
  /** Set when `old` or `new` was cut to `MAX_OUTPUT` characters. */
  truncated?: true
  /** Set when the file existed but its earlier text wasn't reported, so `old` is empty and the diff is partial. */
  oldUnknown?: true
}

/** The agent called a tool. */
type ToolCallEvent = {
  type: "tool_call"
  /** The harness's id for the call, which its result names. */
  id: string
  name: string
  input: unknown
  /** What the call does; logs written before AB-93 have none (read as `other`). */
  kind?: ToolKind
  /** What it acts on, in one line: a path, a command, a pattern, a URL or query. */
  subject?: string
  /** For `edit` and `write`: the changes it asks for, when the harness says them up front. */
  edits?: FileEdit[]
  parent?: string
}

/** What a tool call answered. */
type ToolResultEvent = {
  type: "tool_result"
  id: string
  ok: boolean
  output: string
  /** Set when `output` was cut to `MAX_OUTPUT` characters. */
  truncated?: true
  /** For `edit` and `write`: the changes made, when the harness says them only afterwards. */
  edits?: FileEdit[]
  parent?: string
}

/** The agent's reasoning, when the harness shows it (Claude thinking blocks, Codex reasoning items). */
type ThinkingEvent = {
  type: "thinking"
  text: string
  parent?: string
}

export type PlanStep = {
  text: string
  status: "pending" | "in_progress" | "completed"
}

/** The agent's plan as it stands now (Codex's todo list, Claude's todos): each event replaces the last. */
type PlanEvent = {
  type: "plan"
  steps: PlanStep[]
}

/** A file the agent created, edited or deleted, as far as the harness says. */
type FileChangeEvent = {
  type: "file_change"
  /** Relative to the run's worktree when it's inside it; absolute otherwise. */
  path: string
  change: "create" | "edit" | "delete"
  /** The tool call that made the change. */
  id?: string
}

export const SESSION_STATES = [
  /** The runner started the harness. */
  "started",
  /** The harness said who it is: its session id, model, working directory. */
  "session",
  /** One turn ended; `ok` says whether it ended in an error. */
  "turn_end",
  /** The turn ended and the task is still held: the run waits for a person. */
  "waiting",
  /** The subscription's usage limit was reached. */
  "usage_limit",
  /** A line the harness wrote to stderr. */
  "stderr",
  /** The runner stopped the harness (no output for too long, claim lost, runner stopping). */
  "stopped",
  /** The harness process exited. */
  "exited",
] as const
export type SessionState = (typeof SESSION_STATES)[number]

type StatusEvent = {
  type: "status"
  state: SessionState
  /** One short line, for people. */
  text?: string
  /** The harness's own session id, for resuming it (AB-70). */
  session?: string
  /** `turn_end`: whether the turn ended without an error. */
  ok?: boolean
  /** `turn_end`: how long the turn took, when the harness says (AB-94). */
  ms?: number
  /** `exited`: the exit code, or null when a signal ended it. */
  exit?: number | null
  signal?: string | null
}

export type SessionEventBody =
  | MessageEvent
  | ToolCallEvent
  | ToolResultEvent
  | FileChangeEvent
  | StatusEvent
  | ThinkingEvent
  | PlanEvent

export type SessionEvent = SessionEventBase & SessionEventBody

/**
 * Whether an event ends a turn (AB-94): a `turn_end`, or the `usage_limit` an
 * adapter sends in its place when the turn stopped at the limit (it carries
 * `ok`; the runner's own "waiting for usage" line and a rate-limit notice
 * mid-turn don't).
 */
export function endsTurn(event: {
  type: string
  state?: string
  ok?: boolean
}): boolean {
  return (
    event.type === "status" &&
    (event.state === "turn_end" ||
      (event.state === "usage_limit" && typeof event.ok === "boolean"))
  )
}

const SESSION_EVENT_TYPES = [
  "message",
  "tool_call",
  "tool_result",
  "file_change",
  "status",
  "thinking",
  "plan",
] as const satisfies readonly SessionEventBody["type"][]

/**
 * Reply text as the agent writes it (AB-94): Claude's text deltas, with
 * `--include-partial-messages`. Live only: the runner sends these to the
 * live view as SSE `partial` events and never writes them to the log, so a
 * saved transcript keeps only the final message, which replaces them.
 */
export type PartialMessage = {
  run: string
  /** The subagent's tool call, for a subagent's text; absent for the agent's own. */
  parent?: string
  /** The text so far (`replace`), or more text to add to it (`append`). */
  replace?: string
  append?: string
}

/** A `partial` SSE event's data, or null when it isn't one. */
export function parsePartialMessage(data: string): PartialMessage | null {
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    return null
  }
  if (!value || typeof value !== "object") return null
  const p = value as Partial<PartialMessage>
  if (typeof p.run !== "string") return null
  if (p.parent !== undefined && typeof p.parent !== "string") return null
  if (p.replace !== undefined && typeof p.replace !== "string") return null
  if (p.append !== undefined && typeof p.append !== "string") return null
  if (p.replace === undefined && p.append === undefined) return null
  return p as PartialMessage
}

/** Tool output past this many characters is cut, so one event can't swamp a log or a page. */
export const MAX_OUTPUT = 64_000

/** `output` cut to `MAX_OUTPUT`, with `truncated` when it was. */
export function capOutput(output: string): {
  output: string
  truncated?: true
} {
  return output.length > MAX_OUTPUT
    ? { output: output.slice(0, MAX_OUTPUT), truncated: true }
    : { output }
}

/** An edit with each side cut to `MAX_OUTPUT`, marked when either was. */
export function capEdit(edit: {
  path: string
  old: string
  new: string
  oldUnknown?: true
}): FileEdit {
  const old = capOutput(edit.old)
  const next = capOutput(edit.new)
  return {
    path: edit.path,
    old: old.output,
    new: next.output,
    ...(old.truncated || next.truncated ? { truncated: true as const } : {}),
    ...(edit.oldUnknown ? { oldUnknown: true as const } : {}),
  }
}

/** One log line's event, or null when the line isn't one (a torn last line, say). */
export function parseSessionEvent(line: string): SessionEvent | null {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  if (!value || typeof value !== "object") return null
  const e = value as Partial<SessionEvent>
  if (e.v !== SESSION_EVENT_VERSION) return null
  if (typeof e.at !== "string" || typeof e.run !== "string") return null
  if (!(SESSION_EVENT_TYPES as readonly unknown[]).includes(e.type)) return null
  return e as SessionEvent
}
