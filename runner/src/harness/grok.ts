import { limitsProblem } from "@ab-runner/protocol/runs/profiles"
import { isAbsolute, relative } from "node:path"
import {
  capEdit,
  capOutput,
  type FileEdit,
  type SessionEventBody,
  type ToolKind,
} from "@ab-runner/protocol/runs/session-events"
import { writableDirs } from "./box"
import { boxed, BWRAP, USAGE_LIMIT } from "./shared"
import type { AdapterOutput, HarnessAdapter } from "./types"

/** Grok's tool kinds (the Agent Client Protocol's, plus its own `write`) as ours (AB-93). */
const KINDS: Record<string, ToolKind> = {
  read: "read",
  search: "search",
  edit: "edit",
  delete: "edit",
  move: "edit",
  write: "write",
  execute: "command",
  fetch: "web",
}

/** What a Grok tool call acts on, in one line. */
export function grokSubject(
  input: unknown,
  title: unknown
): string | undefined {
  const i = (input ?? {}) as Record<string, unknown>
  for (const key of [
    "file_path",
    "path",
    "command",
    "pattern",
    "query",
    "url",
  ]) {
    const v = i[key]
    if (typeof v === "string" && v.trim())
      return v.trim().split("\n")[0].slice(0, 300)
  }
  return typeof title === "string" && title.trim() ? title.trim() : undefined
}

/** Grok Build 1.0.112 reads a bare -p from stdin until EOF. */
export function grokAdapter(): HarnessAdapter {
  const bwrap = BWRAP
  return {
    bwrap,
    name: "grok",
    input: "once",
    command(run, resume) {
      const problem = run.limits && limitsProblem("grok", run.limits)
      if (problem) throw new Error(problem)
      return boxed(run, writableDirs("grok", run), [
        "grok",
        "--no-auto-update",
        "--always-approve",
        "--output-format",
        "streaming-json",
        ...(resume ? ["--resume", resume] : []),
        "-p",
      ])
    },
    env(base) {
      const env = { ...base }
      delete env.XAI_API_KEY
      return env
    },
    encodeInput: (text) => text,
    parser: grokParser,
  }
}

function grokParser(cwd: string) {
  const shortPath = (path: string) => {
    const rel = isAbsolute(path) ? relative(cwd, path) : path
    return rel.startsWith("../") ? path : rel
  }
  let text = ""
  let ended = false
  return (line: string): AdapterOutput => {
    const events: SessionEventBody[] = []
    if (ended) return { events }
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return { events }
    }
    if (!msg || typeof msg !== "object") return { events }
    const id = msg.toolCallId
    // Join token deltas into one message per stretch of assistant speech.
    function flush() {
      if (text) events.push({ type: "message", role: "assistant", text })
    }
    switch (msg.type) {
      case "text":
        if (typeof msg.data === "string") text += msg.data
        break
      case "tool_call":
        if (typeof id !== "string" || typeof msg.toolName !== "string") break
        flush()
        text = ""
        {
          const subject = grokSubject(msg.rawInput, msg.title)
          events.push({
            type: "tool_call",
            id,
            name: msg.toolName,
            input: msg.rawInput ?? {},
            kind: KINDS[msg.kind] ?? "other",
            ...(subject ? { subject } : {}),
          })
        }
        break
      case "tool_call_update": {
        if (
          typeof id !== "string" ||
          !["completed", "failed"].includes(msg.status)
        )
          break
        const ok = msg.status === "completed"
        const blocks = Array.isArray(msg.content) ? msg.content : []
        const output: string[] = []
        for (const block of blocks) {
          if (typeof block?.content?.text === "string")
            output.push(block.content.text)
        }
        const summary = msg.rawOutput?.EditsApplied?.tool_output_for_prompt
        const edits: FileEdit[] = []
        for (const block of blocks) {
          if (block?.type !== "diff" || typeof block.path !== "string") continue
          edits.push(
            capEdit({
              path: shortPath(block.path),
              old: typeof block.oldText === "string" ? block.oldText : "",
              new: typeof block.newText === "string" ? block.newText : "",
            })
          )
        }
        events.push({
          type: "tool_result",
          id,
          ok,
          ...capOutput(
            output.join("\n") ||
              (typeof summary === "string"
                ? summary
                : msg.rawOutput == null || msg.rawOutput === ""
                  ? ""
                  : JSON.stringify(msg.rawOutput))
          ),
          ...(edits.length ? { edits } : {}),
        })
        if (ok)
          for (const block of blocks) {
            if (block?.type !== "diff" || typeof block.path !== "string")
              continue
            events.push({
              type: "file_change",
              id,
              path: shortPath(block.path),
              change: block.oldText === "" ? "create" : "edit",
            })
          }
        break
      }
      case "error":
      case "end": {
        ended = true
        flush()
        const ok = msg.type === "end" && msg.stopReason === "end_turn"
        const result = ok
          ? text
          : typeof msg.message === "string"
            ? msg.message
            : typeof msg.stopReason === "string"
              ? msg.stopReason
              : "Grok failed"
        const usageLimit = !ok && USAGE_LIMIT.test(result)
        events.push({
          type: "status",
          state: usageLimit ? "usage_limit" : "turn_end",
          ok,
          text: result.split("\n")[0] || "Turn ended",
        })
        return {
          events,
          session:
            typeof msg.sessionId === "string" ? msg.sessionId : undefined,
          turnEnd: { ok, text: result, usageLimit },
        }
      }
    }
    return { events }
  }
}
