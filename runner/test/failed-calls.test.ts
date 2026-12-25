/** Stopping a run that keeps failing its tool calls (ABR-36). */
import type { SessionEventBody } from "@ab-runner/protocol/runs/session-events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { loadConfig } from "../src/config"
import { FAILED_CALL_LIMITS, FailedCalls } from "../src/failed-calls"
import { antigravityAdapter } from "../src/harness/antigravity"
import { claudeAdapter } from "../src/harness/claude"
import { codexAdapter } from "../src/harness/codex"
import { grokAdapter } from "../src/harness/grok"
import type { HarnessAdapter } from "../src/harness/types"
import {
  registerRunnerCleanup,
  replies,
  requestRun,
  setup,
  thread,
} from "./helpers/runner-world"

registerRunnerCleanup()

let n = 0
/** One command and its result, as every harness's adapter reports them. */
function command(
  run: string,
  ok: boolean,
  output = ok ? "done" : "Error: not signed in"
): SessionEventBody[] {
  const id = `call-${n++}`
  return [
    {
      type: "tool_call",
      id,
      name: "Bash",
      input: { command: run },
      subject: run,
    },
    { type: "tool_result", id, ok, output },
  ]
}

/** The first reason to stop, and the index of the event that gave it. */
function feed(events: SessionEventBody[], limits = FAILED_CALL_LIMITS) {
  const calls = new FailedCalls(limits)
  for (const [i, event] of events.entries()) {
    const reason = calls.record(event)
    if (reason) return { reason, calls: (i + 1) / 2 }
  }
  return null
}

const times = <T>(count: number, make: (i: number) => T[]): T[] =>
  Array.from({ length: count }, (_, i) => make(i)).flat()

describe("counting failed calls", () => {
  it("stops when the same call keeps failing, and names it", () => {
    const stop = feed(times(10, () => command("gh pr edit 7", false)))
    expect(stop?.calls).toBe(FAILED_CALL_LIMITS.same)
    expect(stop?.reason).toContain("failed 6 times")
    expect(stop?.reason).toContain("Bash `gh pr edit 7`")
  })

  it("stops after a long row of different failures, most frequent first", () => {
    const stop = feed([
      ...times(3, () => command("vercel board read", false)),
      ...times(30, (i) => command(`gh api ${i}`, false)),
    ])
    expect(stop?.calls).toBe(FAILED_CALL_LIMITS.inARow)
    expect(stop?.reason).toBe(
      "20 tool calls failed in a row: Bash `vercel board read` (3 times), Bash `gh api 0` (once), Bash `gh api 1` (once), and 15 others"
    )
  })

  it("starts over at any success, as with failing tests between edits", () => {
    const loop = times(40, (i) => [
      ...command("pnpm test", false, "1 failed"),
      ...command("pnpm test", false, "1 failed"),
      ...command(`edit ${i}`, true),
    ])
    expect(feed(loop)).toBeNull()
  })

  it.each([
    "",
    "\n",
    "Exit code 1",
    "Exit code 1.",
    "exit code: 1",
    "Command exited with code 1.",
    "Command exited with code 1.\n\nCommand output:\n",
    // What Antigravity prints for `false`.
    "Command exited with code 1.\n\nNo output from the command.",
  ])("doesn't count a search with no match (%j)", (output) => {
    expect(
      feed(times(50, () => command("rg nothing", false, output)))
    ).toBeNull()
    // Nor does one end a row.
    expect(
      feed(
        times(6, () => [
          ...command("gh pr view", false),
          ...command("rg nothing", false, output),
        ])
      )
    ).not.toBeNull()
  })

  it.each([
    "Exit code 2",
    "Exit code 127.",
    "Command exited with code 2.\n\nNo output from the command.",
    "Command exited with code 1.\n\nCommand output:\nnot signed in",
  ])("counts a failure that says something (%j)", (output) => {
    expect(
      feed(times(10, () => command("gh pr view", false, output)))
    ).not.toBeNull()
  })

  it("tells calls apart by their whole input, not the line shown", () => {
    const edit = (text: string): SessionEventBody[] => {
      const id = `call-${n++}`
      return [
        {
          type: "tool_call",
          id,
          name: "Edit",
          input: { path: "a.ts", text },
          subject: "a.ts",
        },
        { type: "tool_result", id, ok: false, output: "no match" },
      ]
    }
    expect(feed(times(10, (i) => edit(`try ${i}`)))).toBeNull()
  })

  it("masks secrets and cuts long commands", () => {
    const token = `ghp_${"a1B2".repeat(9)}`
    const stop = feed(
      times(6, () =>
        command(`GH_TOKEN=${token} gh \`api\`\n${"x".repeat(200)}`, false)
      )
    )
    expect(stop?.reason).not.toContain(token)
    expect(stop?.reason).toContain("[masked]")
    expect(stop?.reason.length).toBeLessThan(200)
    expect(stop?.reason.match(/`/g)).toHaveLength(2)
  })

  it("counts a call once when its result comes again, as Codex's failed edits do", () => {
    const twice = (i: number) => {
      const [call, result] = command(`patch ${i}`, false)
      return [call, result, { ...result }]
    }
    const failing = times(FAILED_CALL_LIMITS.inARow - 1, twice)
    expect(feed(failing)).toBeNull()
    const stop = feed([...failing, ...command("patch last", false)])
    expect(stop?.reason).toMatch(/^20 tool calls failed in a row/)
    expect(stop?.reason).not.toContain("unnamed")
  })

  it("says so plainly when the limit is one", () => {
    const failing = command("gh pr edit 7", false)
    for (const limits of [
      { inARow: 0, same: 1 },
      { inARow: 1, same: 0 },
    ])
      expect(feed(failing, limits)?.reason).toBe(
        "a tool call failed: Bash `gh pr edit 7`"
      )
  })

  it("can be turned off", () => {
    const failing = times(100, () => command("gh pr edit 7", false))
    expect(feed(failing, { inARow: 0, same: 0 })).toBeNull()
    expect(feed(failing, { inARow: 30, same: 0 })?.calls).toBe(30)
  })
})

describe("recorded output", () => {
  /** The first reason to stop in a recorded session played `rounds` times over. */
  const play = (name: string, adapter: HarnessAdapter, rounds: number) => {
    const lines = readFileSync(
      new URL(`./fixtures/${name}.jsonl`, import.meta.url),
      "utf8"
    )
      .split("\n")
      .filter(Boolean)
    const calls = new FailedCalls()
    for (let i = 0; i < rounds; i++) {
      const parse = adapter.parser("/home/agent/repos/demo.wt/claude/ab-1-demo")
      for (const line of lines)
        for (const event of parse(line).events) {
          const reason = calls.record(event)
          if (reason) return reason
        }
    }
    return null
  }

  it.each([
    ["claude-stream", claudeAdapter()],
    ["codex-exec", codexAdapter()], // with a search that finds nothing
    ["antigravity-stream", antigravityAdapter()],
    ["grok-stream", grokAdapter()],
  ])("doesn't stop %s, even at twenty times its length", (name, adapter) => {
    expect(play(name, adapter, 20)).toBeNull()
  })

  it("stops a session that only repeats its failing call", () => {
    const adapter = antigravityAdapter()
    expect(play("antigravity-tool-error", adapter, 1)).toBeNull()
    expect(play("antigravity-tool-error", adapter, 20)).toContain(
      "run_command `printf antigravity-fixture`"
    )
  })
})

describe("the limits in the configuration", () => {
  const base = {
    RUNNER_MACHINE: "linux1",
    RUNNER_APP_PROJECT_ID: "prj_abc123",
    RUNNER_TEAM: "example-team",
  }
  it("has defaults, and takes others", () => {
    expect(loadConfig(base).failedCallLimits).toEqual(FAILED_CALL_LIMITS)
    expect(
      loadConfig({
        ...base,
        RUNNER_MAX_FAILED_CALLS: "0",
        RUNNER_MAX_SAME_FAILED_CALLS: " 12 ",
      }).failedCallLimits
    ).toEqual({ inARow: 0, same: 12 })
  })
  it.each(["-1", "many", "2.5"])("refuses %s", (value) => {
    expect(() =>
      loadConfig({ ...base, RUNNER_MAX_FAILED_CALLS: value })
    ).toThrow(/RUNNER_MAX_FAILED_CALLS/)
  })
})

describe("a run whose calls keep failing", () => {
  const dir = mkdtempSync(join(tmpdir(), "failed-calls-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  /** The harness's own output for a command that fails over and over. */
  const stream = (harness: "claude" | "codex") => {
    const lines =
      harness === "claude"
        ? [
            { type: "system", subtype: "init", session_id: "s1" },
            ...times(8, (i) => [
              {
                type: "assistant",
                message: {
                  id: `m${i}`,
                  role: "assistant",
                  content: [
                    {
                      type: "tool_use",
                      id: `t${i}`,
                      name: "Bash",
                      input: { command: "vercel board whoami" },
                    },
                  ],
                },
              },
              {
                type: "user",
                message: {
                  role: "user",
                  content: [
                    {
                      type: "tool_result",
                      tool_use_id: `t${i}`,
                      is_error: true,
                      content: "Exit code 1\nError: not signed in",
                    },
                  ],
                },
              },
            ]),
          ]
        : [
            { type: "thread.started", thread_id: "s1" },
            ...times(8, (i) => [
              {
                type: "item.completed",
                item: {
                  id: `item_${i}`,
                  type: "command_execution",
                  command: "vercel board whoami",
                  aggregated_output: "Error: not signed in",
                  exit_code: 1,
                  status: "failed",
                },
              },
            ]),
          ]
    const path = join(dir, `${harness}.jsonl`)
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n"))
    return path
  }

  it.each(["claude", "codex"] as const)(
    "is stopped and frees its task (%s)",
    async (harness) => {
      const w = await setup({
        mode: "gate", // it would hang after its failures
        harness,
        env: { FAKE_STREAM: stream(harness) },
      })
      await w.runner.handle(await requestRun(w))
      await w.runner.idle()
      const t = await thread(w)
      expect(t.message.task?.state).toBe("ready")
      expect(t.message.labels.run).toMatch(/^stopped:/)
      const stopped = replies(t, "run-status").at(-1)!
      expect(stopped.labels.status).toBe("stopped")
      const [session] = replies(t, "session")
      for (const text of [stopped.text, session.text]) {
        expect(text).toContain("failed 6 times")
        expect(text).toContain("vercel board whoami")
      }
      expect(session.text).toContain("the runner released the task")
    }
  )
})
