import { limitsProblem } from "@agent-board/protocol/runs/profiles"
import { isAbsolute, relative } from "node:path"
import {
  capEdit,
  capOutput,
  type PlanStep,
  type SessionEventBody,
  type ToolKind,
} from "@agent-board/protocol/runs/session-events"
import { writableDirs } from "./box"
import { boxed, BWRAP, str, USAGE_LIMIT } from "./shared"
import type { AdapterOutput, HarnessAdapter } from "./types"

const bwrap = BWRAP

export function antigravityAdapter(
  options: { command?: string; model?: string } = {}
): HarnessAdapter {
  return {
    name: "antigravity",
    input: "stream",
    bwrap,
    command(run, resume) {
      const problem = run.limits && limitsProblem("antigravity", run.limits)
      if (problem) throw new Error(problem)
      const model = run.choice?.model ?? options.model
      const effort = run.choice?.effort
      return boxed(
        run,
        writableDirs([".gemini/antigravity-cli", ".gemini/config"], run),
        [
          options.command ?? "agy",
          "--no-server",
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--dangerously-skip-permissions",
          ...(resume ? ["--resume", resume] : []),
          ...(model ? ["--model", model] : []),
          ...(effort && effort !== "default" ? ["--effort", effort] : []),
        ]
      )
    },
    env(base) {
      const env = { ...base }
      delete env.GEMINI_API_KEY
      delete env.GOOGLE_API_KEY
      delete env.ANTHROPIC_API_KEY
      delete env.OPENAI_API_KEY
      delete env.GOOGLE_GEMINI_BASE_URL
      for (const key of Object.keys(env)) {
        if (key.startsWith("AGY_LLM_GATEWAY_")) delete env[key]
      }
      return env
    },
    encodeInput: (text) =>
      JSON.stringify({ event: "user", message: { content: text } }) + "\n",
    parser: antigravityParser,
  }
}

type Fields = Record<string, unknown>

function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : {}
}

function arg(input: Fields, ...keys: string[]) {
  for (const key of keys) {
    const value = str(input[key])
    if (value !== undefined) return value
  }
}

const KINDS = new Map<string, ToolKind>([
  ["read_file", "read"],
  ["view_file", "read"],
  ["view_file_outline", "read"],
  ["list_dir", "search"],
  ["grep_search", "search"],
  ["find_by_name", "search"],
  ["edit_file", "edit"],
  ["replace_file_content", "edit"],
  ["multi_replace_file_content", "edit"],
  ["write_to_file", "write"],
  ["write_file", "write"],
  ["run_command", "command"],
  ["command_status", "command"],
  ["send_command_input", "command"],
  ["manage_task", "command"],
  ["read_url_content", "web"],
  ["search_web", "web"],
  ["update_steps", "plan"],
  ["invoke_subagent", "agent"],
])

function planSteps(input: Fields): PlanStep[] | undefined {
  const steps = input.Steps ?? input.steps
  if (!Array.isArray(steps)) return
  return steps.flatMap((step): PlanStep[] => {
    const data = fields(step)
    const text =
      str(step) ??
      arg(
        data,
        "title",
        "Description",
        "description",
        "Step",
        "step",
        "text",
        "content"
      )
    if (!text?.trim()) return []
    const state = arg(data, "Status", "status")
      ?.toLowerCase()
      .replaceAll("-", "_")
    const status =
      state === "completed" || state === "done" || state === "skipped"
        ? "completed"
        : state === "in_progress" || state === "active"
          ? "in_progress"
          : "pending"
    return [{ text, status }]
  })
}

function antigravityParser(cwd: string) {
  function shortPath(path: string) {
    if (!isAbsolute(path)) return path
    const rel = relative(cwd, path)
    return rel === ".." || rel.startsWith("../") ? path : rel || "."
  }

  let session: string | undefined
  let duration = 0
  let hasReply = false
  const fragments = new Map<string, string>()
  const calls = new Map<string, Fields>()
  const completed = new Set<string>()
  const parents = new Map<string, string>()

  function step(data: Fields): AdapterOutput {
    const events: SessionEventBody[] = []
    const conversation = str(data.conversation_id) || session
    const parent = conversation ? parents.get(conversation) : undefined
    const index = data.step_index
    if (typeof index !== "number") return { events }
    const id = `${conversation ?? "agy"}:${index}`
    if (completed.has(id)) return { events }

    const done = data.state === "DONE" || data.state === "ERROR"
    if (data.state !== "ACTIVE" && !done) return { events }

    if (data.step_type === "agent_response" || data.step_type === "thinking") {
      const isReply = data.step_type === "agent_response"
      const delta = str(data.text_delta) ?? ""
      const text = (fragments.get(id) ?? "") + delta
      if (!done) {
        fragments.set(id, text)
        return {
          events,
          ...(isReply && delta ? { partial: { text: delta, parent } } : {}),
        }
      }
      fragments.delete(id)
      completed.add(id)
      if (text) {
        if (isReply) {
          if (!parent) hasReply = true
          events.push({ type: "message", role: "assistant", text, parent })
        } else events.push({ type: "thinking", text, parent })
      }
      return { events }
    }

    const tool = fields(data.tool_info)
    const subagents = fields(data.subagent_info).subagents
    const name =
      str(tool.name) ??
      str(data.tool_name) ??
      (Array.isArray(subagents) ? "invoke_subagent" : undefined)
    if (!name || (data.step_type !== "tool" && !Array.isArray(subagents)))
      return { events }

    const kind = KINDS.get(name) ?? "other"
    const input = { ...calls.get(id), ...fields(tool.parameters) }
    const path = arg(
      input,
      "AbsolutePath",
      "TargetFile",
      "FilePath",
      "file_path",
      "path"
    )
    const subject = (
      path
        ? shortPath(path)
        : arg(
            input,
            "CommandLine",
            "CommandId",
            "Query",
            "Pattern",
            "Url",
            "URL",
            "DirectoryPath",
            "command",
            "query",
            "pattern",
            "url"
          )
    )
      ?.trim()
      .split("\n")[0]
      .slice(0, 300)
    const overwrite = input.Overwrite === true || input.overwrite === true
    if (!calls.has(id)) {
      events.push({ type: "tool_call", id, name, kind, subject, input, parent })
    }
    if (Array.isArray(subagents)) {
      for (const child of subagents) {
        const childId = str(fields(child).conversation_id)
        if (childId) parents.set(childId, id)
      }
    }

    if (!done) {
      calls.set(id, input)
      return { events }
    }
    calls.delete(id)
    completed.add(id)
    const ok = data.state === "DONE" && !tool.error
    const result = tool.error
      ? (str(tool.error) ?? fields(tool.error).message ?? tool.error)
      : (tool.output ?? subagents)
    const output =
      str(result) ?? (result === undefined ? "" : JSON.stringify(result))
    const changed = ok && path && (kind === "write" || kind === "edit")
    const create = kind === "write" && !overwrite
    const edits = changed ? fileEdits(shortPath(path), input, create) : []
    events.push({
      type: "tool_result",
      id,
      ok,
      parent,
      ...capOutput(output),
      ...(edits.length ? { edits } : {}),
    })
    if (changed)
      events.push({
        type: "file_change",
        path: shortPath(path),
        change: create ? "create" : "edit",
        id,
      })
    if (ok && kind === "plan") {
      const steps = planSteps(input)
      if (steps) events.push({ type: "plan", steps })
    }
    return { events }
  }

  return (line: string): AdapterOutput => {
    const events: SessionEventBody[] = []
    let message: Fields
    try {
      message = fields(JSON.parse(line))
    } catch {
      const text = line.trim()
      if (text) events.push({ type: "message", role: "system", text })
      return { events }
    }

    if (message.event === "init") {
      const info = fields(message.init)
      session = str(message.conversation_id) || session
      const details = [str(info.model), str(info.permission_mode)].filter(
        Boolean
      )
      const text = ["Antigravity", ...details].join(" · ")
      return {
        session,
        events: [{ type: "status", state: "session", text, session }],
      }
    }
    if (message.event === "step_update")
      return step(fields(message.step_update))
    if (message.event !== "result") return { events }

    const result = fields(message.result)
    const conversation = str(result.conversation_id)
    if (conversation && parents.has(conversation)) return { events }
    session = conversation || session
    const elapsed = result.duration_seconds
    let ms: number | undefined
    if (
      typeof elapsed === "number" &&
      Number.isFinite(elapsed) &&
      elapsed >= duration
    ) {
      ms = Math.round((elapsed - duration) * 1000)
      duration = elapsed
    }

    const ok = result.status === "SUCCESS"
    const reply = str(result.response)
    if (reply && !hasReply)
      events.push({ type: "message", role: "assistant", text: reply })
    const error =
      str(result.error) ||
      "Antigravity ended with " + (str(result.status) ?? "an error")
    const text = ok
      ? (reply ?? "")
      : /authentication (?:failed|required)|not signed in/i.test(error)
        ? "Antigravity needs sign-in. Run agy login --no-browser as the agent user, then retry."
        : error
    const usageLimit = !ok && USAGE_LIMIT.test(error)
    events.push({
      type: "status",
      state: usageLimit ? "usage_limit" : "turn_end",
      ok,
      text,
      ms,
    })
    hasReply = false
    return { events, session, turnEnd: { ok, text, usageLimit } }
  }
}

function fileEdits(path: string, input: Fields, created: boolean) {
  const chunks = input.ReplacementChunks ?? input.replacements
  return (Array.isArray(chunks) ? chunks : [input]).flatMap((chunk) => {
    const data = fields(chunk)
    const old = arg(data, "TargetContent", "OldString", "old_string", "old")
    const next = arg(
      data,
      "ReplacementContent",
      "CodeContent",
      "NewString",
      "new_string",
      "content",
      "new"
    )
    if (next === undefined) return []
    return [
      capEdit({
        path,
        old: old ?? "",
        new: next,
        ...(!created && old === undefined ? { oldUnknown: true } : {}),
      }),
    ]
  })
}
