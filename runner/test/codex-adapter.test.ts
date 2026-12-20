import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { MAX_OUTPUT } from "@agent-board/protocol/runs/session-events"
import {
  CODEX_KEY_VARS,
  codexAdapter,
  codexParser,
  codexWritable,
  unwrapShell,
} from "../src/harness/codex"

/**
 * Output recorded from Codex 0.177.4 (`codex exec --json`), its scratch repo's
 * path replaced with `CWD`. The recording ran in Codex's workspace-write
 * sandbox; the runner runs it in its own box with that sandbox off (D50),
 * which changes what Codex may do, not the events it prints.
 */
const lines = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)),
    "utf8"
  )
    .split("\n")
    .filter(Boolean)
const CWD = "/home/agent/repos/demo.wt/codex/ab-1-demo"

describe("the Codex adapter on recorded output (§14.5)", () => {
  const parse = codexParser(CWD)
  const outputs = lines("codex-exec.jsonl").map((line) => parse(line))
  const events = outputs.flatMap((o) => o.events)
  const kinds = events.map((e) =>
    e.type === "status" ? `status:${e.state}` : e.type
  )

  it("turns the stream into session events in order", () => {
    expect(kinds).toEqual([
      "status:session",
      "message",
      // cat math.js
      "tool_call",
      "tool_result",
      // git status and ls, started together
      "tool_call",
      "tool_call",
      "tool_result",
      "tool_result",
      // rg, which found nothing
      "tool_call",
      "tool_result",
      // the patch: one call, three files
      "tool_call",
      "tool_result",
      "file_change",
      "file_change",
      "file_change",
      // four checks
      ...Array(8)
        .fill(0)
        .map((_, i) => (i % 2 ? "tool_result" : "tool_call")),
      "message",
      "status:turn_end",
    ])
  })

  it("reads the thread id as the session, for resuming it (AB-70)", () => {
    expect(outputs.map((o) => o.session).filter(Boolean)).toEqual([
      "01a27b2d-edb8-7771-936d-024bfbd8c7a9",
    ])
    expect(events[0]).toEqual({
      type: "status",
      state: "session",
      text: "Codex thread 01a27b2d-edb8-7771-936d-024bfbd8c7a9",
      session: "01a27b2d-edb8-7771-936d-024bfbd8c7a9",
    })
  })

  it("records a command as a call with its command line and a result with its output", () => {
    expect(events[2]).toEqual({
      type: "tool_call",
      id: "item_1",
      name: "command_execution",
      input: { command: "/bin/bash -lc 'cat math.js'" },
      kind: "command",
      subject: "cat math.js",
    })
    expect(events[3]).toEqual({
      type: "tool_result",
      id: "item_1",
      ok: true,
      output: "export function add(a, b) {\n  return a - b\n}\n",
    })
  })

  it("marks a command that exited non-zero as failed", () => {
    const rg = events.filter(
      (e) => e.type === "tool_result" && e.id === "item_4"
    )
    expect(rg).toEqual([
      { type: "tool_result", id: "item_4", ok: false, output: "" },
    ])
  })

  it("announces each call once, though it starts and completes", () => {
    const calls = events.filter((e) => e.type === "tool_call")
    expect(new Set(calls.map((c) => c.type === "tool_call" && c.id)).size).toBe(
      calls.length
    )
    expect(calls).toHaveLength(9)
  })

  it("names every file a patch created, edited or deleted, relative to the worktree", () => {
    expect(events.filter((e) => e.type === "file_change")).toEqual([
      { type: "file_change", path: "NOTES.md", change: "create", id: "item_5" },
      {
        type: "file_change",
        path: "README.md",
        change: "delete",
        id: "item_5",
      },
      { type: "file_change", path: "math.js", change: "edit", id: "item_5" },
    ])
    expect(events[10]).toEqual({
      type: "tool_call",
      id: "item_5",
      name: "file_change",
      input: {
        changes: [
          { path: "NOTES.md", kind: "add" },
          { path: "README.md", kind: "delete" },
          { path: "math.js", kind: "update" },
        ],
      },
      kind: "edit",
      subject: "NOTES.md and 2 more",
    })
  })

  it("keeps what the agent said, commentary and final answer", () => {
    expect(
      events
        .filter((e) => e.type === "message")
        .map((e) => e.type === "message" && e.text)
    ).toEqual([
      "I’ll inspect `math.js`, make the fix, and verify the requested file changes.",
      "Fixed `add` in `math.js`, documented the fix in `NOTES.md`, and deleted `README.md`.",
    ])
  })

  it("ends the turn with the agent's last words", () => {
    const end = outputs.at(-1)!
    const text =
      "Fixed `add` in `math.js`, documented the fix in `NOTES.md`, and deleted `README.md`."
    expect(end.turnEnd).toEqual({ ok: true, text, usageLimit: false })
    expect(events.at(-1)).toEqual({
      type: "status",
      state: "turn_end",
      ok: true,
      text,
    })
  })
})

describe("the Codex adapter on a failed turn", () => {
  const parse = codexParser(CWD)
  const outputs = lines("codex-error.jsonl").map((line) => parse(line))
  const events = outputs.flatMap((o) => o.events)
  const refusal =
    "The 'no-such-model-xyz' model is not supported when using Codex with a ChatGPT account."

  it("keeps Codex's warnings and errors as its own words", () => {
    expect(
      events
        .filter((e) => e.type === "message")
        .map((e) => e.type === "message" && [e.role, e.text])
    ).toEqual([
      [
        "system",
        "Model metadata for `no-such-model-xyz` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.",
      ],
      ["system", refusal],
    ])
  })

  it("ends the turn in an error that isn't a usage limit", () => {
    expect(outputs.at(-1)!.turnEnd).toEqual({
      ok: false,
      text: refusal,
      usageLimit: false,
    })
    expect(events.at(-1)).toEqual({
      type: "status",
      state: "turn_end",
      ok: false,
      text: refusal,
    })
  })

  it("tells a usage limit from other failures", () => {
    // Codex 0.177.4's own message (from the binary's strings); not recorded, since a
    // recording needs a plan out of usage.
    const limit =
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again later."
    const out = codexParser(CWD)(
      JSON.stringify({ type: "turn.failed", error: { message: limit } })
    )
    expect(out.turnEnd).toEqual({ ok: false, text: limit, usageLimit: true })
    expect(out.events[0]).toMatchObject({ state: "usage_limit", ok: false })
  })
})

describe("the Codex adapter on items the recording didn't have", () => {
  it("records an MCP call by server and tool, and its error", () => {
    const parse = codexParser(CWD)
    const item = {
      id: "item_3",
      type: "mcp_tool_call",
      server: "vercel",
      tool: "list_projects",
      arguments: { teamId: "team_x" },
      status: "in_progress",
    }
    expect(
      parse(JSON.stringify({ type: "item.started", item })).events
    ).toEqual([
      {
        type: "tool_call",
        id: "item_3",
        name: "mcp__vercel__list_projects",
        input: { teamId: "team_x" },
        kind: "other",
        subject: "vercel.list_projects",
      },
    ])
    expect(
      parse(
        JSON.stringify({
          type: "item.completed",
          item: {
            ...item,
            status: "failed",
            error: { message: "403 forbidden" },
          },
        })
      ).events
    ).toEqual([
      { type: "tool_result", id: "item_3", ok: false, output: "403 forbidden" },
    ])
  })

  it("gives an item that only completes its call before its result", () => {
    const parse = codexParser(CWD)
    const out = parse(
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_9", type: "web_search", query: "codex exec json" },
      })
    )
    expect(out.events).toEqual([
      {
        type: "tool_call",
        id: "item_9",
        name: "web_search",
        input: { query: "codex exec json" },
        kind: "web",
        subject: "codex exec json",
      },
      { type: "tool_result", id: "item_9", ok: true, output: "" },
    ])
  })

  it("cuts long command output", () => {
    const parse = codexParser(CWD)
    const [, result] = parse(
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_1",
          type: "command_execution",
          command: "yes",
          aggregated_output: "y\n".repeat(MAX_OUTPUT),
          exit_code: 0,
          status: "completed",
        },
      })
    ).events
    expect(result).toMatchObject({ type: "tool_result", truncated: true })
    expect(result.type === "tool_result" && result.output).toHaveLength(
      MAX_OUTPUT
    )
  })

  it("keeps reasoning as thinking and the todo list as the plan (AB-93), and lines that aren't JSON", () => {
    const parse = codexParser(CWD)
    expect(
      parse(
        JSON.stringify({
          type: "item.completed",
          item: { id: "item_0", type: "reasoning", text: "thinking" },
        })
      ).events
    ).toEqual([{ type: "thinking", text: "thinking" }])
    const todo = (completed: boolean[]) => ({
      id: "item_2",
      type: "todo_list",
      items: completed.map((done, i) => ({
        text: `step ${i}`,
        completed: done,
      })),
    })
    for (const type of ["item.started", "item.updated", "item.completed"])
      expect(
        parse(JSON.stringify({ type, item: todo([true, false, false]) })).events
      ).toEqual([
        {
          type: "plan",
          steps: [
            { text: "step 0", status: "completed" },
            { text: "step 1", status: "in_progress" },
            { text: "step 2", status: "pending" },
          ],
        },
      ])
    expect(
      parse(
        JSON.stringify({
          type: "item.updated",
          item: { id: "item_3", type: "agent_message", text: "half" },
        })
      ).events
    ).toEqual([])
    expect(parse("Reading prompt from stdin...").events).toEqual([
      { type: "message", role: "system", text: "Reading prompt from stdin..." },
    ])
  })
})

describe("unwrapShell", () => {
  it("shows the command the agent wrote, not the login shell around it", () => {
    expect(unwrapShell("/bin/bash -lc 'git status --short'")).toBe(
      "git status --short"
    )
    expect(unwrapShell(`bash -lc "pnpm test"`)).toBe("pnpm test")
    expect(unwrapShell(String.raw`/bin/zsh -lc 'echo '\''hi'\'''`)).toBe(
      "echo 'hi'"
    )
    expect(unwrapShell("ls -la")).toBe("ls -la")
    expect(unwrapShell("/bin/bash -lc ls")).toBe("ls")
    expect(
      unwrapShell(`/bin/bash -lc "rg --files -g AGENTS.md -g '"'!.git'"'"`)
    ).toBe("rg --files -g AGENTS.md -g '!.git'")
    expect(unwrapShell(String.raw`bash -lc "node -e \"x\" \$HOME"`)).toBe(
      'node -e "x" $HOME'
    )
    expect(unwrapShell("bash -lc 'unclosed")).toBe("bash -lc 'unclosed")
  })
})

describe("how the runner starts Codex", () => {
  const RUN = {
    worktree: "/home/agent/repos/demo.wt/codex/ab-1-demo",
    gitDir: "/home/agent/repos/demo/.git",
    home: "/home/agent",
  }
  const box = (writable: string[], locked: string[] = []) => [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--unshare-pid",
    "--unshare-ipc",
    "--die-with-parent",
    ...writable.flatMap((dir) => ["--bind", dir, dir]),
    ...locked,
    "--chdir",
    RUN.worktree,
    "--",
  ]
  const exec = [
    "exec",
    "--json",
    "--color",
    "never",
    "--dangerously-bypass-approvals-and-sandbox",
  ]

  it("runs codex exec with JSON out inside a bubblewrap box of its own, checked against 0.177.4's help (D50)", () => {
    expect(codexAdapter({ exists: () => true }).command(RUN)).toEqual({
      command: "/usr/bin/bwrap",
      args: [
        ...box(
          [
            RUN.worktree,
            "/home/agent/repos/demo/.git",
            "/home/agent/.codex",
            "/home/agent/.config/board",
            "/home/agent/.local/share/com.vercel.cli",
            "/home/agent/.local/share/pnpm",
            "/home/agent/.local/state/pnpm",
            "/home/agent/.cache",
          ],
          [
            // The clone's hooks, config and info stay read-only, and the
            // runner's own configuration is hidden (AB-139).
            ...["hooks", "config", "info"].flatMap((p) => [
              "--ro-bind",
              `/home/agent/repos/demo/.git/${p}`,
              `/home/agent/repos/demo/.git/${p}`,
            ]),
            "--tmpfs",
            "/home/agent/.config/ab-runner",
            "--remount-ro",
            "/home/agent/.config/ab-runner",
          ]
        ),
        "codex",
        ...exec,
        "-",
      ],
    })
  })

  it("never lets a run write a sibling worktree, the home, or another login", () => {
    const writable = codexWritable(RUN, () => true)
    expect(
      writable.filter((d) => d.startsWith("/home/agent/repos/demo.wt"))
    ).toEqual([RUN.worktree])
    for (const dir of writable)
      expect(dir).not.toMatch(
        /\.claude|\.ssh|\.config\/gh|ab-runner|\.local\/bin/
      )
    expect(writable).not.toContain(RUN.home)
    // everything else is read-only: the box binds / read-only first
    expect(codexAdapter().command(RUN).args.slice(0, 3)).toEqual([
      "--ro-bind",
      "/",
      "/",
    ])
  })

  it("leaves out folders that don't exist, and passes --model when set", () => {
    const only = (p: string) => p === RUN.worktree || p === RUN.gitDir
    expect(
      codexAdapter({
        command: "/x/codex",
        model: "gpt-5.5-codex",
        bwrap: "/opt/bwrap",
        exists: only,
      }).command(RUN)
    ).toEqual({
      command: "/opt/bwrap",
      args: [
        ...box([RUN.worktree, RUN.gitDir]),
        "/x/codex",
        ...exec,
        "--model",
        "gpt-5.5-codex",
        "-",
      ],
    })
  })

  it("claims as codex and reads its one message until stdin closes", () => {
    const adapter = codexAdapter()
    expect(adapter.name).toBe("codex")
    expect(adapter.input).toBe("once")
    expect(adapter.encodeInput("Do the task.")).toBe("Do the task.")
  })

  it("drops keys and tokens so Codex uses its own login (§14.11)", () => {
    const env = codexAdapter().env({
      PATH: "/usr/bin",
      HOME: "/home/agent",
      CODEX_HOME: "/home/agent/.codex",
      OPENAI_API_KEY: "sk-x",
      CODEX_API_KEY: "sk-y",
      CODEX_ACCESS_TOKEN: "tok",
    })
    for (const name of CODEX_KEY_VARS) expect(env[name]).toBeUndefined()
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/agent",
      CODEX_HOME: "/home/agent/.codex",
    })
  })
})
