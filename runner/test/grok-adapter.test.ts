import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { grokAdapter } from "../src/harness/grok"
import { writableDirs } from "../src/harness/box"

// Official Grok 1.0.112 stdout with stdin and a loopback Responses stub
// requesting a real write in a scratch directory, then replying Hello!.
// Removed available_commands and replaced the scratch path with CWD.
// grok-error is the same command in an unsigned-in home without a stub.
function replay(name: string) {
  const parse = grokAdapter().parser("/scratch")
  return readFileSync(
    new URL(`./fixtures/grok-${name}.jsonl`, import.meta.url),
    "utf8"
  )
    .replaceAll("CWD", "/scratch")
    .trim()
    .split("\n")
    .map(parse)
}
describe("Grok Build", () => {
  it("runs one boxed prompt as the signed-in user and resumes by id", () => {
    const adapter = grokAdapter()
    const run = { worktree: "/work", gitDir: "/git", home: "/home/agent" }
    expect(writableDirs("grok", run, () => true)).toContain("/home/agent/.grok")
    expect(writableDirs("grok", run, () => true)).not.toContain(
      "/home/agent/.codex"
    )
    expect(adapter.input).toBe("once")
    expect(adapter.encodeInput("a\nb")).toBe("a\nb")
    expect(adapter.env({ PATH: "bin", XAI_API_KEY: "unused" })).toEqual({
      PATH: "bin",
    })
    const cmd = adapter.command(run, "session")
    expect(cmd.command).toBe("/usr/bin/bwrap")
    expect(cmd.args.slice(cmd.args.indexOf("--") + 1)).toEqual([
      "grok",
      "--no-auto-update",
      "--always-approve",
      "--output-format",
      "streaming-json",
      "--resume",
      "session",
      "-p",
    ])
  })
  it("records a completed edit once and retains the session", () => {
    const lines = replay("stream")
    expect(lines.flatMap((l) => l.events)).toMatchObject([
      {
        type: "tool_call",
        name: "write",
        id: "call_1",
        kind: "write",
        subject: "note.txt",
      },
      {
        type: "tool_result",
        id: "call_1",
        ok: true,
        output: expect.stringContaining("created"),
        edits: [{ path: "note.txt", old: "", new: "hello" }],
      },
      { type: "file_change", path: "note.txt", change: "create", id: "call_1" },
      { type: "message", role: "assistant", text: "Hello!" },
      { type: "status", state: "turn_end", ok: true },
    ])
    expect(lines.at(-1)).toMatchObject({
      session: "01a27fb5-fa70-7583-997f-273d73c214f2",
      turnEnd: { ok: true, text: "Hello!", usageLimit: false },
    })
  })
  it("records nothing for a call that failed without a word", () => {
    const parse = grokAdapter().parser("/")
    for (const raw of ["", ',"rawOutput":null', ',"rawOutput":""'])
      expect(
        parse(
          `{"type":"tool_call_update","toolCallId":"c1","status":"failed"${raw}}`
        ).events
      ).toMatchObject([{ type: "tool_result", ok: false, output: "" }])
    // A value is still output, even one that reads as false.
    for (const raw of ["0", "false"])
      expect(
        parse(
          `{"type":"tool_call_update","toolCallId":"c1","status":"failed","rawOutput":${raw}}`
        ).events
      ).toMatchObject([{ type: "tool_result", ok: false, output: raw }])
  })
  it("reports login failures without waiting for an end event", () => {
    expect(replay("error").at(-1)?.turnEnd).toMatchObject({
      ok: false,
      usageLimit: false,
      text: expect.stringContaining("Not signed in"),
    })
  })
  it("ignores noise, joins deltas and settles only once on quota failure", () => {
    const parse = grokAdapter().parser("/")
    for (const line of [
      "null",
      "invalid",
      '{"type":"text","data":"one"}',
      '{"type":"text","data":" two"}',
    ])
      expect(parse(line).events).toEqual([])
    expect(
      parse('{"type":"error","message":"Usage limit reached"}')
    ).toMatchObject({
      events: [{ text: "one two" }, { state: "usage_limit" }],
      turnEnd: { ok: false, usageLimit: true },
    })
    expect(parse('{"type":"end","stopReason":"end_turn"}')).toEqual({
      events: [],
    })
  })
})
