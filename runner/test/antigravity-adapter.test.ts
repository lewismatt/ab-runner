import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { MAX_OUTPUT } from "@agent-board/protocol/runs/session-events"
import { antigravityAdapter } from "../src/harness/antigravity"

// agy 1.6.0 with a loopback Gemini provider, recorded with --no-server and
// stream-json stdin/stdout. The init tool lists are abbreviated and cwd replaced.
// The authentication fixture was recorded with a fresh, unsigned-in CLI home.
function replay(name: string) {
  const parse = antigravityAdapter().parser("/scratch")
  return readFileSync(
    new URL(`./fixtures/antigravity-${name}.jsonl`, import.meta.url),
    "utf8"
  )
    .replaceAll("CWD", "/scratch")
    .trim()
    .split("\n")
    .map(parse)
}

const paths = { home: "/home/agent", worktree: "/work", gitDir: "/git" }
const conversation = "55f1e1b7-6653-4e61-9471-837fca65a603"

describe("Antigravity", () => {
  it("boxes the CLI and forwards a run choice on resume", () => {
    const adapter = antigravityAdapter({
      command: "/opt/bin/agy",
      model: "fallback",
    })
    expect(adapter.input).toBe("stream")
    expect(adapter.encodeInput("a\nb")).toBe(
      '{"event":"user","message":{"content":"a\\nb"}}\n'
    )
    const cmd = adapter.command(
      { ...paths, choice: { model: "gemini-4-neon", effort: "xhigh" } },
      conversation
    )
    expect(cmd.command).toBe("/usr/bin/bwrap")
    expect(cmd.args).toContain("--unshare-pid")
    expect(cmd.args).toContain("--unshare-ipc")
    expect(cmd.args.slice(cmd.args.indexOf("--") + 1)).toEqual([
      "/opt/bin/agy",
      "--no-server",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--resume",
      conversation,
      "--model",
      "gemini-4-neon",
      "--effort",
      "xhigh",
    ])
    const fixed = adapter.command({
      ...paths,
      choice: { model: "gemini-pro-orchestrator-neon", effort: "default" },
    })
    expect(fixed.args.slice(-2)).toEqual([
      "--model",
      "gemini-pro-orchestrator-neon",
    ])
    expect(fixed.args).not.toContain("--effort")
    expect(adapter.command(paths).args.slice(-2)).toEqual([
      "--model",
      "fallback",
    ])
  })

  it("keeps the host sign-in path and strips API-key and gateway overrides", () => {
    const base = {
      PATH: "bin",
      GEMINI_API_KEY: "unused",
      GOOGLE_API_KEY: "unused",
      ANTHROPIC_API_KEY: "unused",
      OPENAI_API_KEY: "unused",
      GOOGLE_GEMINI_BASE_URL: "unused",
      AGY_LLM_GATEWAY_API_KEY: "unused",
      AGY_LLM_GATEWAY_PROXY_URL: "unused",
    }
    expect(antigravityAdapter().env(base)).toEqual({ PATH: "bin" })
    expect(base.GEMINI_API_KEY).toBe("unused")
  })

  it("normalizes a real two-turn stream and sends only deltas as partials", () => {
    const lines = replay("stream")
    const events = lines.flatMap((line) => line.events)
    expect(events).toMatchObject([
      {
        type: "status",
        state: "session",
        session: conversation,
        text: expect.stringContaining("gemini-4-neon"),
      },
      {
        type: "tool_call",
        name: "run_command",
        kind: "command",
        id: `${conversation}:2`,
        subject: "printf antigravity-fixture",
      },
      {
        type: "tool_result",
        id: `${conversation}:2`,
        ok: true,
        output: expect.stringContaining("antigravity-fixture"),
      },
      { type: "message", role: "assistant", text: "Hello from a fixture.\n" },
      { type: "status", state: "turn_end", ms: 699, ok: true },
      { type: "message", role: "assistant", text: "Hello from a fixture.\n" },
      { type: "status", state: "turn_end", ms: 482, ok: true },
    ])
    const partials = lines.flatMap((line) => line.partial?.text ?? [])
    expect(partials.length).toBeGreaterThan(2)
    expect(partials.join("")).toBe("Hello from a fixture.Hello from a fixture.")
    expect(lines.at(-1)).toMatchObject({
      session: conversation,
      turnEnd: { ok: true, usageLimit: false },
    })
  })

  it("maps the plan and completes a failed tool in the real ERROR state", () => {
    expect(replay("plan").flatMap((line) => line.events)).toContainEqual({
      type: "plan",
      steps: [
        { text: "Check fixture", status: "completed" },
        { text: "Reply to user", status: "in_progress" },
      ],
    })
    expect(replay("tool-error").flatMap((line) => line.events)).toMatchObject([
      { type: "tool_call", kind: "command" },
      {
        type: "tool_result",
        ok: false,
        output: expect.stringContaining("invalid arguments"),
      },
    ])
  })

  it("shows sign-in, invalid-model and quota errors without emitting a reply", () => {
    const [auth] = replay("error")
    expect(auth).toMatchObject({
      events: [
        {
          state: "turn_end",
          ok: false,
          text: expect.stringContaining("agy login --no-browser"),
        },
      ],
      turnEnd: { ok: false, usageLimit: false },
    })

    const parse = antigravityAdapter().parser("/scratch")
    const failure = (error: string) =>
      parse(
        JSON.stringify({
          event: "result",
          result: { conversation_id: conversation, status: "ERROR", error },
        })
      )
    expect(failure("invalid model selection")).toMatchObject({
      events: [
        { state: "turn_end", ok: false, text: "invalid model selection" },
      ],
      turnEnd: { ok: false, usageLimit: false },
    })
    expect(failure("RESOURCE_EXHAUSTED: out of AI credits")).toMatchObject({
      events: [{ state: "usage_limit", ok: false }],
      turnEnd: { ok: false, usageLimit: true },
    })
    expect(parse("  diagnostic  ").events).toEqual([
      { type: "message", role: "system", text: "diagnostic" },
    ])
  })

  it("records edits only when the tool succeeds and caps long output", () => {
    const parse = antigravityAdapter().parser("/scratch")
    const tool = (step_index: number, state: string, tool_info: object) =>
      parse(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_type: "tool",
            conversation_id: conversation,
            step_index,
            state,
            tool_info,
          },
        })
      )
    const write = {
      name: "write_to_file",
      parameters: {
        TargetFile: "/scratch/note.txt",
        CodeContent: "note\n",
        Overwrite: false,
      },
    }
    expect(
      tool(1, "DONE", { ...write, output: "x".repeat(MAX_OUTPUT + 1) }).events
    ).toMatchObject([
      { type: "tool_call", kind: "write", subject: "note.txt" },
      {
        type: "tool_result",
        ok: true,
        truncated: true,
        edits: [{ path: "note.txt", old: "", new: "note\n" }],
      },
      { type: "file_change", path: "note.txt", change: "create" },
    ])
    expect(tool(1, "DONE", write).events).toEqual([])
    const edit = {
      name: "replace_file_content",
      parameters: {
        TargetFile: "/scratch/note.txt",
        TargetContent: "note",
        ReplacementContent: "updated",
      },
    }
    expect(tool(2, "ACTIVE", edit).events).toMatchObject([
      { type: "tool_call", kind: "edit" },
    ])
    expect(tool(2, "DONE", { name: edit.name }).events).toMatchObject([
      {
        type: "tool_result",
        edits: [{ path: "note.txt", old: "note", new: "updated" }],
      },
      { type: "file_change", path: "note.txt", change: "edit" },
    ])
    expect(
      tool(3, "ERROR", { ...write, error: { message: "cannot write" } }).events
    ).toMatchObject([
      { type: "tool_call" },
      { type: "tool_result", ok: false, output: "cannot write" },
    ])
  })
})
