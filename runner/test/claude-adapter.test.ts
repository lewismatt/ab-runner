import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  CLAUDE_KEY_VARS,
  claudeAdapter,
  claudeParser,
  claudeTool,
} from "../src/harness/claude"

/** Output recorded from Claude Code 2.1.347 (`claude -p --input-format stream-json --output-format stream-json --verbose`), paths and ids scrubbed. */
const recorded = readFileSync(
  fileURLToPath(new URL("./fixtures/claude-stream.jsonl", import.meta.url)),
  "utf8"
)
  .split("\n")
  .filter(Boolean)
const CWD = "/home/agent/repos/demo.wt/claude/ab-1-demo"
const RUN = {
  worktree: CWD,
  gitDir: "/home/agent/repos/demo/.git",
  home: "/home/agent",
}

describe("the Claude Code adapter on recorded output (§14.5)", () => {
  const parse = claudeParser(CWD)
  const outputs = recorded.map((line) => parse(line))
  const events = outputs.flatMap((o) => o.events)

  it("turns the stream into session events in order", () => {
    expect(
      events.map((e) => (e.type === "status" ? `status:${e.state}` : e.type))
    ).toEqual([
      "status:session",
      "tool_call",
      "tool_result",
      "file_change",
      "tool_call",
      "tool_result",
      "message",
      "status:turn_end",
    ])
  })

  it("reads the session id from init and from the result", () => {
    const ids = outputs.map((o) => o.session).filter(Boolean)
    expect(ids).toEqual([
      "bca57c77-6a33-4f55-8a2d-738d14fcc119",
      "bca57c77-6a33-4f55-8a2d-738d14fcc119",
    ])
  })

  it("records tool calls with their input and results with their output", () => {
    expect(events[1]).toMatchObject({
      type: "tool_call",
      id: "toolu_01VHosH9DpmmzmynNmsGK7rS",
      name: "Write",
      input: { file_path: `${CWD}/hello.txt`, content: "hi\n" },
      kind: "write",
      subject: "hello.txt",
      edits: [{ path: "hello.txt", old: "", new: "hi\n", oldUnknown: true }],
    })
    expect(events[5]).toMatchObject({
      type: "tool_result",
      id: "toolu_013JFvGcZA9kGvZ59iNZfCce",
      ok: true,
      output: "hi",
    })
  })

  it("confirms a created file's diff in the same result as its output", () => {
    const results = events.filter(
      (e) =>
        e.type === "tool_result" && e.id === "toolu_01VHosH9DpmmzmynNmsGK7rS"
    )
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      type: "tool_result",
      edits: [{ path: "hello.txt", old: "", new: "hi\n" }],
    })
    expect((results[0] as { output: string }).output).not.toBe("")
    expect((results[0] as { edits: object[] }).edits[0]).not.toHaveProperty(
      "oldUnknown"
    )
  })

  it("names the file a write created, relative to the worktree", () => {
    expect(events[3]).toEqual({
      type: "file_change",
      path: "hello.txt",
      change: "create",
      id: "toolu_01VHosH9DpmmzmynNmsGK7rS",
    })
  })

  it("shows an overwrite's removed lines, or says the earlier text is unknown", () => {
    const run = (original: unknown) => {
      const parse = claudeParser(CWD)
      const line = (o: unknown) => JSON.stringify(o)
      parse(
        line({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "w1",
                name: "Write",
                input: { file_path: `${CWD}/a.txt`, content: "new\n" },
              },
            ],
          },
        })
      )
      return parse(
        line({
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "w1", content: "ok" },
            ],
          },
          tool_use_result: {
            type: "update",
            filePath: `${CWD}/a.txt`,
            originalFile: original,
          },
        })
      ).events
    }
    expect(run("old\n")).toContainEqual(
      expect.objectContaining({
        type: "tool_result",
        id: "w1",
        edits: [{ path: "a.txt", old: "old\n", new: "new\n" }],
      })
    )
    expect(run(null)).toContainEqual(
      expect.objectContaining({
        edits: [{ path: "a.txt", old: "", new: "new\n", oldUnknown: true }],
      })
    )
  })

  it("treats a write without result metadata as an unknown prior file", () => {
    const parse = claudeParser(CWD)
    const call = parse(
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "w2",
              name: "Write",
              input: { file_path: `${CWD}/b.txt`, content: "x\n" },
            },
          ],
        },
      })
    ).events
    expect(call[0]).toMatchObject({
      edits: [{ path: "b.txt", old: "", new: "x\n", oldUnknown: true }],
    })
    const done = parse(
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "w2", content: "ok" }],
        },
      })
    ).events
    expect(done.some((e) => "edits" in e && e.edits)).toBe(false)
  })

  it("ends the turn on the result", () => {
    const end = outputs.at(-1)!
    expect(end.turnEnd).toEqual({ ok: true, text: "done", usageLimit: false })
    expect(events.at(-1)).toMatchObject({
      type: "status",
      state: "turn_end",
      ok: true,
      text: "done",
    })
    expect(events[6]).toEqual({
      type: "message",
      role: "assistant",
      text: "done",
    })
  })

  it("skips hooks and rate-limit notices that allow the request", () => {
    expect(parse(recorded[0]).events).toEqual([])
    const allowed = recorded.find((l) => l.includes('"rate_limit_event"'))!
    expect(parse(allowed).events).toEqual([])
  })
})

describe("the Claude Code adapter on other output", () => {
  it("reports a usage limit as one, not as a failure", () => {
    const parse = claudeParser(CWD)
    const out = parse(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        result: "Claude AI usage limit reached|1797364800",
        session_id: "s",
      })
    )
    expect(out.turnEnd).toMatchObject({ ok: false, usageLimit: true })
    expect(out.events[0]).toMatchObject({
      type: "status",
      state: "usage_limit",
    })
    const rejected = parse(
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", resetsAt: 1797364800 },
      })
    )
    expect(rejected.events[0]).toMatchObject({
      type: "status",
      state: "usage_limit",
    })
  })

  it("marks an edit outside the worktree with its full path, and a failed edit as no change", () => {
    const parse = claudeParser(CWD)
    parse(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "Edit",
              input: { file_path: "/etc/hosts" },
            },
          ],
        },
      })
    )
    const ok = parse(
      JSON.stringify({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
        },
      })
    )
    expect(ok.events[1]).toEqual({
      type: "file_change",
      path: "/etc/hosts",
      change: "edit",
      id: "t1",
    })
    parse(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "t2",
              name: "Edit",
              input: { file_path: `${CWD}/a.ts` },
            },
          ],
        },
      })
    )
    const failed = parse(
      JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "t2",
              is_error: true,
              content: [{ type: "text", text: "no match" }],
            },
          ],
        },
      })
    )
    expect(failed.events).toEqual([
      { type: "tool_result", id: "t2", ok: false, output: "no match" },
    ])
  })

  it("keeps a subagent's words with the call that started it", () => {
    const parse = claudeParser(CWD)
    const out = parse(
      JSON.stringify({
        type: "assistant",
        parent_tool_use_id: "task1",
        message: { content: [{ type: "text", text: "looking" }] },
      })
    )
    expect(out.events).toEqual([
      { type: "message", role: "assistant", text: "looking", parent: "task1" },
    ])
  })

  it("keeps a line that isn't JSON as the harness's own words, and skips blank ones", () => {
    const parse = claudeParser(CWD)
    expect(parse("Error: not signed in").events).toEqual([
      { type: "message", role: "system", text: "Error: not signed in" },
    ])
    expect(parse("   ").events).toEqual([])
  })
})

describe("starting Claude Code", () => {
  const adapter = claudeAdapter({ model: "opus" })

  it("runs the unmodified CLI in streaming JSON mode, without asking", () => {
    expect(adapter.command(RUN)).toEqual({
      command: "claude",
      args: [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--dangerously-skip-permissions",
        "--model",
        "opus",
      ],
    })
  })

  it("sends a message as one stream-json line", () => {
    const line = adapter.encodeInput('do "it"\nnow')
    expect(line.endsWith("\n")).toBe(true)
    expect(line.slice(0, -1)).not.toContain("\n")
    expect(JSON.parse(line)).toEqual({
      type: "user",
      message: { role: "user", content: 'do "it"\nnow' },
    })
  })

  it("drops API keys from its environment, so it uses its own sign-in (§14.11)", () => {
    const env = adapter.env({
      PATH: "/usr/bin",
      HOME: "/home/agent",
      ANTHROPIC_API_KEY: "k",
      ANTHROPIC_AUTH_TOKEN: "t",
      CLAUDE_CODE_OAUTH_TOKEN: "o",
    })
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/agent" })
    expect(CLAUDE_KEY_VARS).toHaveLength(3)
  })
})

describe("Claude Code tool kinds, thinking and todos (AB-93)", () => {
  const parse = (block: Record<string, unknown>) =>
    claudeParser(CWD)(
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [block] },
      })
    ).events

  it("gives each tool its kind and what it acts on", () => {
    expect(
      claudeTool("Read", { file_path: `${CWD}/lib/a.ts` }, (p) =>
        p.replace(`${CWD}/`, "")
      )
    ).toEqual({
      kind: "read",
      subject: "lib/a.ts",
    })
    expect(claudeTool("Grep", { pattern: "TODO", path: "lib" })).toEqual({
      kind: "search",
      subject: "TODO in lib",
    })
    expect(claudeTool("Bash", { command: "pnpm test\necho done" })).toEqual({
      kind: "command",
      subject: "pnpm test",
    })
    expect(claudeTool("WebFetch", { url: "https://x.dev" })).toEqual({
      kind: "web",
      subject: "https://x.dev",
    })
    expect(claudeTool("TodoWrite", { todos: [] })).toEqual({ kind: "plan" })
    expect(claudeTool("mcp__vercel__list_projects", {})).toEqual({
      kind: "other",
      subject: undefined,
    })
    expect(
      claudeTool("MultiEdit", {
        file_path: "a.ts",
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "c", new_string: "d" },
        ],
      })
    ).toEqual({
      kind: "edit",
      subject: "a.ts",
      edits: [
        { path: "a.ts", old: "a", new: "b" },
        { path: "a.ts", old: "c", new: "d" },
      ],
    })
  })

  it("keeps thinking blocks, and skips empty (redacted) ones", () => {
    expect(parse({ type: "thinking", thinking: "Let me look." })).toEqual([
      { type: "thinking", text: "Let me look." },
    ])
    expect(parse({ type: "thinking", thinking: "", signature: "x" })).toEqual(
      []
    )
  })

  it("turns TodoWrite into the plan as well as a call", () => {
    const events = parse({
      type: "tool_use",
      id: "toolu_1",
      name: "TodoWrite",
      input: {
        todos: [
          { content: "Read", status: "completed", activeForm: "Reading" },
          { content: "Fix", status: "in_progress", activeForm: "Fixing" },
          { content: "Test", status: "nonsense" },
        ],
      },
    })
    expect(events.map((e) => e.type)).toEqual(["tool_call", "plan"])
    expect(events[1]).toEqual({
      type: "plan",
      steps: [
        { text: "Read", status: "completed" },
        { text: "Fix", status: "in_progress" },
        { text: "Test", status: "pending" },
      ],
    })
  })
})

/**
 * Output recorded from Claude Code 2.1.347 with `--include-partial-messages`
 * (AB-94): a background subagent run with the `Agent` tool, a file written,
 * and a reply typed out word by word; paths scrubbed, hooks trimmed.
 */
const partialRecording = readFileSync(
  fileURLToPath(new URL("./fixtures/claude-partial.jsonl", import.meta.url)),
  "utf8"
)
  .split("\n")
  .filter(Boolean)

describe("Claude Code partial messages and subagents (AB-94)", () => {
  const parse = claudeParser("/tmp/ab94-rec")
  const outputs = partialRecording.map((line) => parse(line))
  const events = outputs.flatMap((o) => o.events)

  it("hands back reply text as it's written, which adds up to the final message", () => {
    const typed: string[] = []
    let current = ""
    for (const out of outputs) {
      if (out.partial) {
        expect(out.partial.parent).toBeUndefined()
        current += out.partial.text
      }
      for (const e of out.events)
        if (e.type === "message" && e.role === "assistant" && !e.parent) {
          typed.push(current)
          current = ""
        }
    }
    const finals = events.flatMap((e) =>
      e.type === "message" && e.role === "assistant" && !e.parent
        ? [e.text]
        : []
    )
    expect(finals).toHaveLength(2)
    expect(typed).toEqual(finals)
  })

  it("never turns a stream event into a session event", () => {
    partialRecording.forEach((line, i) => {
      if (line.startsWith('{"type":"stream_event"'))
        expect(outputs[i].events).toEqual([])
    })
  })

  it("names the Agent tool a subagent, keeping it running until the background task ends", () => {
    const call = events.find(
      (e) => e.type === "tool_call" && e.name === "Agent"
    )
    expect(call).toMatchObject({
      kind: "agent",
      subject: "Run echo sub-hello",
    })
    const id = call!.type === "tool_call" ? call!.id : ""
    const results = events.filter(
      (e) => e.type === "tool_result" && e.id === id
    )
    // Not "Async agent launched": the notification's summary, once it's done.
    expect(results).toEqual([
      { type: "tool_result", id, ok: true, output: "sub-hello" },
    ])
    const sub = events.filter((e) => "parent" in e && e.parent === id)
    expect(sub.map((e) => e.type)).toEqual([
      "tool_call",
      "tool_result",
      "message",
    ])
    // The subagent's work comes before the notification that ends it.
    expect(events.indexOf(results[0])).toBeGreaterThan(
      events.indexOf(sub.at(-1)!)
    )
  })

  it("says how long each turn took", () => {
    const ends = events.filter(
      (e) => e.type === "status" && e.state === "turn_end"
    )
    expect(ends.map((e) => e.type === "status" && e.ms)).toEqual([5675, 3171])
  })

  it("reads Task, the older name, as a subagent too", () => {
    expect(
      claudeTool("Task", { description: "Find usages", prompt: "…" })
    ).toEqual({ kind: "agent", subject: "Find usages" })
  })

  it("marks a background subagent that failed as an error", () => {
    const p = claudeParser("/w")
    p(
      JSON.stringify({
        type: "system",
        subtype: "task_started",
        tool_use_id: "t1",
        is_backgrounded: true,
      })
    )
    expect(
      p(
        JSON.stringify({
          type: "system",
          subtype: "task_notification",
          tool_use_id: "t1",
          status: "failed",
        })
      ).events
    ).toEqual([
      {
        type: "tool_result",
        id: "t1",
        ok: false,
        output: "The subagent failed.",
      },
    ])
    // A notification for a call it never saw start is not a result.
    expect(
      p(
        JSON.stringify({
          type: "system",
          subtype: "task_notification",
          tool_use_id: "t2",
          status: "completed",
        })
      ).events
    ).toEqual([])
  })
})
