import { limitsProblem } from "@agent-board/protocol/runs/profiles"
/**
 * The Claude Code adapter (DESIGN §14.5, AB-64).
 *
 * Runs the unmodified `claude` CLI, signed in by the owner as the agent user,
 * in print mode with streaming JSON in and out:
 *
 *   claude -p --input-format stream-json --output-format stream-json --verbose
 *          --include-partial-messages --dangerously-skip-permissions
 *
 * With stream-json input the CLI stays up after a turn and waits on stdin for
 * the next user message, so the runner can tell "the turn ended" (a `result`
 * line) from "the process ended" (stdin closed, or it was stopped), and AB-70
 * can close stdin before resuming the session. Flags were checked against
 * `claude --help` 2.1.347 on Dec 15, 2026; the tests run this parser on output
 * recorded from that version (`runner/test/fixtures/claude-stream.jsonl`).
 * `--include-partial-messages` (AB-94) adds `stream_event` lines whose text
 * deltas the live view types out; the parser hands them back as `partial`,
 * which the runner never logs. Checked on 2.1.347 on Dec 17, 2026
 * (`runner/test/fixtures/claude-partial.jsonl`, with a background subagent).
 *
 * Never uses the Agent SDK or an API key with a subscription (§14.11).
 */
import { relative, isAbsolute } from "node:path"
import {
  capEdit,
  capOutput,
  type FileEdit,
  type PlanStep,
  type SessionEventBody,
  type ToolKind,
} from "@agent-board/protocol/runs/session-events"
import { firstLine, str, USAGE_LIMIT } from "./shared"
import type { AdapterOutput, HarnessAdapter } from "./types"

/** Variables that would make the CLI bill an API key instead of its own sign-in. */
export const CLAUDE_KEY_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const

/** Tools whose successful result means a file changed. */
const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"])

/** Claude Code's tools by kind (AB-93); MCP tools and anything newer are `other`. */
const KINDS: Record<string, ToolKind> = {
  Read: "read",
  NotebookRead: "read",
  Grep: "search",
  Glob: "search",
  LS: "search",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Write: "write",
  Bash: "command",
  BashOutput: "command",
  KillShell: "command",
  KillBash: "command",
  WebFetch: "web",
  WebSearch: "web",
  TodoWrite: "plan",
  // The subagent tool: `Task` in older versions, `Agent` from 2.1 on.
  Task: "agent",
  Agent: "agent",
}

const PLAN_STATUS = new Set(["pending", "in_progress", "completed"])

/** TodoWrite's todos as plan steps. */
export function claudePlan(input: Record<string, unknown>): PlanStep[] {
  const todos = Array.isArray(input.todos) ? input.todos : []
  return todos
    .map((t: Record<string, unknown>) => ({
      text: str(t?.content) ?? "",
      status: (PLAN_STATUS.has(str(t?.status) ?? "")
        ? t.status
        : "pending") as PlanStep["status"],
    }))
    .filter((t) => t.text)
}

/** What a Claude Code tool call does and acts on, and the edits it asks for. */
export function claudeTool(
  name: string,
  input: Record<string, unknown>,
  shortPath: (path: string) => string = (p) => p
): { kind: ToolKind; subject?: string; edits?: FileEdit[] } {
  const kind = KINDS[name] ?? "other"
  const path = str(input.file_path) ?? str(input.notebook_path)
  const one = (s: string | undefined) => (s ? firstLine(s, 300) : undefined)
  switch (kind) {
    case "read":
      return { kind, subject: path && shortPath(path) }
    case "search": {
      const pattern = str(input.pattern)
      const where = str(input.path) ?? str(input.glob)
      return {
        kind,
        subject: one(
          [pattern, where && `in ${shortPath(where)}`]
            .filter(Boolean)
            .join(" ") || undefined
        ),
      }
    }
    case "edit":
    case "write": {
      if (!path) return { kind }
      const file = shortPath(path)
      const edits: FileEdit[] = []
      if (name === "Write" && typeof input.content === "string")
        // Prior content is unknown until a `create` result confirms a new file.
        edits.push(
          capEdit({
            path: file,
            old: "",
            new: input.content,
            oldUnknown: true,
          })
        )
      else if (name === "Edit")
        edits.push(
          capEdit({
            path: file,
            old: str(input.old_string) ?? "",
            new: str(input.new_string) ?? "",
          })
        )
      else if (name === "MultiEdit" && Array.isArray(input.edits))
        for (const e of input.edits as Record<string, unknown>[])
          edits.push(
            capEdit({
              path: file,
              old: str(e?.old_string) ?? "",
              new: str(e?.new_string) ?? "",
            })
          )
      return { kind, subject: file, ...(edits.length ? { edits } : {}) }
    }
    case "command":
      return {
        kind,
        subject: one(
          str(input.command) ?? str(input.bash_id) ?? str(input.shell_id)
        ),
      }
    case "web":
      return { kind, subject: one(str(input.url) ?? str(input.query)) }
    case "plan":
      return { kind }
    case "agent":
      return {
        kind,
        subject: one(
          str(input.description) ??
            str(input.prompt) ??
            str(input.subagent_type)
        ),
      }
    default:
      return {
        kind,
        subject: one(
          str(input.description) ??
            str(input.subject) ??
            str(input.prompt) ??
            undefined
        ),
      }
  }
}

type Block = Record<string, unknown> & { type?: string }

/** A tool result's content as text: a string, or text blocks. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((b: Block) =>
        b?.type === "text" ? (str(b.text) ?? "") : `[${b?.type ?? "content"}]`
      )
      .join("\n")
  }
  return content === undefined || content === null
    ? ""
    : JSON.stringify(content)
}

export type ClaudeOptions = {
  paid?: { key: string; cents: number }
  /** The CLI to run; `claude` on PATH by default. */
  command?: string
  /** `--model`, when set. */
  model?: string
}

export function claudeAdapter(options: ClaudeOptions = {}): HarnessAdapter {
  return {
    name: "claude",
    command(run, resume) {
      const problem = run.limits && limitsProblem("claude", run.limits)
      if (problem) throw new Error(problem)
      return {
        command: options.command ?? "claude",
        args: [
          "-p",
          ...(options.paid
            ? ["--max-budget-usd", (options.paid.cents / 100).toFixed(2)]
            : []),
          ...(resume ? ["--resume", resume] : []),
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--verbose",
          "--include-partial-messages",
          ...(run.instructions
            ? ["--append-system-prompt", run.instructions]
            : []),
          ...(run.transcriptDir
            ? ["--restricted", "--add-dir", run.transcriptDir]
            : []),
          ...(run.limits?.kind === "claude"
            ? [
                "--permission-mode",
                "dontAsk",
                "--permission-prompts",
                "none",
                "--strict-mcp-config",
                "--setting-sources",
                "",
                "--no-chrome",
                "--tools",
                [
                  ...new Set(
                    run.limits.allowed.map((rule) => rule.split("(")[0])
                  ),
                ].join(","),
                ...(run.limits.allowed.length
                  ? ["--allowedTools", ...run.limits.allowed]
                  : []),
                ...(run.limits.disallowed.length
                  ? ["--disallowedTools", ...run.limits.disallowed]
                  : []),
              ]
            : ["--dangerously-skip-permissions"]),
          ...(run.choice
            ? ["--model", run.choice.model, "--effort", run.choice.effort]
            : options.model
              ? ["--model", options.model]
              : []),
        ],
      }
    },
    env(base) {
      const env = { ...base }
      for (const name of CLAUDE_KEY_VARS) delete env[name]
      if (options.paid) env.ANTHROPIC_API_KEY = options.paid.key
      return env
    },
    encodeInput(text) {
      return `${JSON.stringify({
        type: "user",
        message: { role: "user", content: text },
      })}\n`
    },
    parser(cwd) {
      return claudeParser(cwd)
    },
  }
}

/** The stateful line parser: it remembers tool calls so their results can name files. */
export function claudeParser(cwd: string): (line: string) => AdapterOutput {
  const calls = new Map<
    string,
    { name: string; input: Record<string, unknown> }
  >()
  /** Subagents started in the background: their calls finish at `task_notification`, not at their first result. */
  const background = new Set<string>()
  const shortPath = (path: string) => {
    if (!isAbsolute(path)) return path
    const rel = relative(cwd, path)
    return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path
  }

  return (line) => {
    const trimmed = line.trim()
    if (!trimmed) return { events: [] }
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(trimmed)
    } catch {
      // Not JSON: the CLI printed something of its own. Keep it, as the harness's words.
      return { events: [{ type: "message", role: "system", text: trimmed }] }
    }
    if (!msg || typeof msg !== "object") return { events: [] }

    const parent = str(msg.parent_tool_use_id)
    const withParent = <T extends object>(e: T) =>
      parent ? { ...e, parent } : e

    switch (msg.type) {
      case "stream_event": {
        // Only reply text is typed out live; the rest arrives whole anyway.
        const event = msg.event as
          | { type?: string; delta?: { type?: string; text?: unknown } }
          | undefined
        const text =
          event?.type === "content_block_delta" &&
          event.delta?.type === "text_delta"
            ? str(event.delta.text)
            : undefined
        return text
          ? { events: [], partial: { text, ...(parent ? { parent } : {}) } }
          : { events: [] }
      }

      case "system": {
        if (msg.subtype === "task_started") {
          const id = str(msg.tool_use_id)
          if (id && msg.is_backgrounded === true) background.add(id)
          return { events: [] }
        }
        if (msg.subtype === "task_notification") {
          // A background subagent finished: its call's real result.
          const id = str(msg.tool_use_id)
          if (!id || !background.delete(id)) return { events: [] }
          const status = str(msg.status)
          return {
            events: [
              {
                type: "tool_result",
                id,
                ok: status === "completed",
                ...capOutput(
                  str(msg.summary) ?? (status ? `The subagent ${status}.` : "")
                ),
              },
            ],
          }
        }
        if (msg.subtype !== "init") return { events: [] } // hooks, command lists: noise
        const session = str(msg.session_id)
        return {
          session,
          events: [
            {
              type: "status",
              state: "session",
              text: `Claude Code ${str(msg.claude_code_version) ?? ""} · ${str(msg.model) ?? "model?"} · ${str(msg.permissionMode) ?? ""}`.trim(),
              ...(session ? { session } : {}),
            },
          ],
        }
      }

      case "assistant": {
        const content = (msg.message as { content?: Block[] } | undefined)
          ?.content
        const events: SessionEventBody[] = []
        for (const block of Array.isArray(content) ? content : []) {
          if (block.type === "thinking" && str(block.thinking)?.trim()) {
            events.push(
              withParent({
                type: "thinking",
                text: block.thinking as string,
              })
            )
          } else if (block.type === "text" && str(block.text)) {
            events.push(
              withParent({
                type: "message",
                role: "assistant",
                text: block.text as string,
              })
            )
          } else if (
            block.type === "tool_use" &&
            str(block.id) &&
            str(block.name)
          ) {
            const input = (block.input ?? {}) as Record<string, unknown>
            const name = block.name as string
            calls.set(block.id as string, { name, input })
            events.push(
              withParent({
                type: "tool_call",
                id: block.id as string,
                name,
                input,
                ...claudeTool(name, input, shortPath),
              })
            )
            if (name === "TodoWrite" && !parent)
              events.push({ type: "plan", steps: claudePlan(input) })
          }
          // redacted thinking and other blocks aren't part of the session record
        }
        return { events }
      }

      case "user": {
        const content = (msg.message as { content?: unknown } | undefined)
          ?.content
        const events: SessionEventBody[] = []
        if (!Array.isArray(content)) {
          // A subagent's prompt; the runner logs its own messages itself.
          if (parent && typeof content === "string")
            events.push({
              type: "message",
              role: "user",
              text: content,
              parent,
            })
          return { events }
        }
        for (const block of content as Block[]) {
          if (block.type === "text" && parent && str(block.text)) {
            events.push({
              type: "message",
              role: "user",
              text: block.text as string,
              parent,
            })
            continue
          }
          if (block.type !== "tool_result" || !str(block.tool_use_id)) continue
          const id = block.tool_use_id as string
          const ok = block.is_error !== true
          // "Agent launched": the subagent's work and result come later.
          if (background.has(id) && ok) continue
          const call = calls.get(id)
          calls.delete(id)
          const path =
            ok && call && FILE_TOOLS.has(call.name)
              ? (str(call.input.file_path) ?? str(call.input.notebook_path))
              : undefined
          const result = msg.tool_use_result as
            { type?: string; originalFile?: unknown } | undefined
          // A Write's result settles what its call left unknown: a new file
          // (nothing removed) or an overwrite (its earlier text, when Claude
          // says it). One result carries both the output and the settled diff.
          const next =
            call?.name === "Write" ? str(call.input.content) : undefined
          let edits: FileEdit[] | undefined
          if (path && typeof next === "string") {
            if (result?.type === "create")
              edits = [capEdit({ path: shortPath(path), old: "", new: next })]
            else if (result?.type === "update") {
              const before = result.originalFile
              edits = [
                capEdit({
                  path: shortPath(path),
                  old: typeof before === "string" ? before : "",
                  new: next,
                  ...(typeof before === "string"
                    ? {}
                    : { oldUnknown: true as const }),
                }),
              ]
            }
          }
          events.push(
            withParent({
              type: "tool_result",
              id,
              ok,
              ...capOutput(contentText(block.content)),
              ...(edits ? { edits } : {}),
            })
          )
          if (!path || !call) continue
          const change =
            call.name === "Write" && result?.type === "create"
              ? "create"
              : "edit"
          events.push({
            type: "file_change",
            path: shortPath(path),
            change,
            id,
          })
        }
        return { events }
      }

      case "rate_limit_event": {
        const info = msg.rate_limit_info as
          { status?: string; resetsAt?: number } | undefined
        if (info?.status !== "rejected") return { events: [] }
        const resets =
          typeof info.resetsAt === "number"
            ? ` until ${new Date(info.resetsAt * 1000).toISOString()}`
            : ""
        return {
          events: [
            {
              type: "status",
              state: "usage_limit",
              text: `Usage limit reached${resets}`,
            },
          ],
        }
      }

      case "result": {
        const isError = msg.is_error === true || msg.subtype !== "success"
        const text = str(msg.result) ?? str(msg.subtype) ?? ""
        const usageLimit = isError && USAGE_LIMIT.test(text)
        const session = str(msg.session_id)
        const ms =
          typeof msg.duration_ms === "number" && msg.duration_ms >= 0
            ? msg.duration_ms
            : undefined
        return {
          ...(session ? { session } : {}),
          turnEnd: { ok: !isError, text, usageLimit },
          events: [
            {
              type: "status",
              state: usageLimit ? "usage_limit" : "turn_end",
              ok: !isError,
              ...(ms !== undefined && !usageLimit ? { ms } : {}),
              text:
                firstLine(text) ||
                (isError ? "The turn ended in an error" : "The turn ended"),
            },
          ],
        }
      }

      default:
        return { events: [] }
    }
  }
}
