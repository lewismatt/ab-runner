import { describe, expect, it, vi } from "vitest"
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  parseAntigravityUsage,
  parseClaudeUsage,
  parseCodexUsage,
  readAntigravityUsage,
  readClaudeUsage,
  readCodexUsage,
  boardUsageSink,
  sameReading,
  storeUsageSink,
  UsagePublisher,
  type UsageStore,
} from "../src/usage"
import { createMemoryRunnerBoard, type Board } from "../src/board/testing"
import { BoardError } from "@vercel/board"
import {
  readUsage,
  USAGE_PREFIX,
  usageFresh,
  usageKey,
  usageSnapshot,
} from "@ab-runner/protocol/runs/usage"

const asOf = "2026-12-16T12:00:00.000Z"
const codex = {
  result: {
    rateLimits: {
      planType: "plus",
      primary: {
        usedPercent: 25,
        windowDurationMins: 300,
        resetsAt: 1797426000,
      },
      secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: null },
      accountId: "secret",
    },
  },
}
const claude = {
  type: "rate_limit_event",
  rate_limit_info: {
    status: "allowed",
    rateLimitType: "five_hour",
    resetsAt: 1797426000,
    unifiedWindows: {
      five_hour: { utilization: 0.25 },
      seven_day: { utilization: 0.38 },
    },
    token: "secret",
  },
}

// The layout `agy usage --json` prints (agy 1.5.25), trimmed to two groups.
const agy = {
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, ...",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.983,
              reset_time: "2026-12-14T11:09:13Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.954,
              reset_time: "2026-12-08T05:01:45Z",
            },
          ],
        },
        {
          name: "Claude and GPT Models",
          account: "secret@example.com",
          buckets: [{ id: "other-5h", window: "5h", remaining_fraction: 0 }],
        },
      ],
    },
  },
}

describe("provider usage", () => {
  it("keeps only Antigravity's groups and windows, as used percent", () => {
    expect(parseAntigravityUsage(agy, asOf)).toEqual({
      asOf,
      groups: [
        {
          name: "Gemini Models",
          fiveHour: { usedPercent: 4.6, resetsAt: "2026-12-08T05:01:45.000Z" },
          weekly: { usedPercent: 1.7, resetsAt: "2026-12-14T11:09:13.000Z" },
        },
        {
          name: "Claude and GPT Models",
          fiveHour: { usedPercent: 100, resetsAt: null },
          weekly: null,
        },
      ],
    })
    // Also without the command wrapper, and with camelCase fields.
    expect(
      parseAntigravityUsage(
        {
          groups: [
            {
              name: "Gemini",
              buckets: [{ window: "Weekly", remainingFraction: 0.5 }],
            },
          ],
        },
        asOf
      )?.groups
    ).toEqual([
      {
        name: "Gemini",
        fiveHour: null,
        weekly: { usedPercent: 50, resetsAt: null },
      },
    ])
  })
  it("refuses Antigravity output with no usable group", () => {
    expect(parseAntigravityUsage(null, asOf)).toBeNull()
    expect(parseAntigravityUsage({ command: { data: {} } }, asOf)).toBeNull()
    expect(
      parseAntigravityUsage(
        {
          groups: [
            {
              name: "x",
              buckets: [{ window: "daily", remaining_fraction: 1 }],
            },
            { buckets: [] },
          ],
        },
        asOf
      )
    ).toBeNull()
  })
  it("reads Antigravity usage with its own CLI, past colour codes, and fails on other output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-usage-"))
    const cli = join(dir, "agy")
    writeFileSync(
      cli,
      `#!/usr/bin/env node
if (process.argv[2] !== "usage" || process.argv[3] !== "--json") process.exit(2)
if (process.env.AGY_SIGNED_OUT) { console.log("Please sign in"); process.exit(0) }
console.log("\u001b[2m" + ${JSON.stringify(JSON.stringify(agy))} + "\u001b[0m")
`
    )
    chmodSync(cli, 0o755)
    const env = { HOME: dir, PATH: process.env.PATH }
    const usage = await readAntigravityUsage(cli, env)
    expect(usage.groups.map((g) => g.name)).toEqual([
      "Gemini Models",
      "Claude and GPT Models",
    ])
    expect(JSON.stringify(usage)).not.toContain("secret")
    await expect(
      readAntigravityUsage(cli, { ...env, AGY_SIGNED_OUT: "1" })
    ).rejects.toThrow("Antigravity usage unavailable")
  })
  it("asks Claude for its limits with one tool-less Haiku turn in an empty folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-usage-"))
    const cli = join(dir, "claude")
    const out = join(dir, "seen.json")
    writeFileSync(
      cli,
      `#!/usr/bin/env node
const fs = require("node:fs")
fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ args: process.argv.slice(2), files: fs.readdirSync(process.cwd()), key: process.env.ANTHROPIC_API_KEY ?? null }))
console.log(JSON.stringify({ type: "system", subtype: "init" }))
if (!process.env.NO_EVENT) console.log(JSON.stringify(${JSON.stringify(claude)}))
console.log(JSON.stringify({ type: "result", subtype: "success" }))
`
    )
    chmodSync(cli, 0o755)
    const env = { HOME: dir, PATH: process.env.PATH }
    const usage = await readClaudeUsage(cli, env)
    expect(usage).toMatchObject({ status: "allowed", utilization: 0.25 })
    expect(JSON.stringify(usage)).not.toContain("secret")
    const seen = JSON.parse(readFileSync(out, "utf8"))
    expect(seen.args).toEqual(expect.arrayContaining(["--model", "haiku"]))
    expect(seen.args).toEqual(
      expect.arrayContaining(["--max-turns", "1", "--tools", ""])
    )
    expect(seen.args).toContain("--strict-mcp-config")
    expect(seen.args).toContain("--no-chrome")
    expect(seen.args[seen.args.indexOf("--setting-sources") + 1]).toBe("")
    expect(seen.files).toEqual([])
    await expect(
      readClaudeUsage(cli, { ...env, NO_EVENT: "1" })
    ).rejects.toThrow("Claude usage unavailable")
  })
  it("reads Claude's documented top-level utilization", () => {
    expect(
      parseClaudeUsage(
        {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed_warning",
            rateLimitType: "seven_day",
            resetsAt: 1797426000,
            utilization: 0.82,
          },
        },
        asOf
      )
    ).toEqual({
      asOf,
      status: "allowed_warning",
      window: "seven_day",
      resetsAt: "2026-12-16T13:00:00.000Z",
      utilization: 0.82,
    })
  })
  it("parses only Codex's windows and plan", () => {
    expect(parseCodexUsage(codex, asOf)).toEqual({
      asOf,
      plan: "plus",
      fiveHour: { usedPercent: 25, resetsAt: "2026-12-16T13:00:00.000Z" },
      weekly: { usedPercent: 60, resetsAt: null },
    })
    expect(parseCodexUsage({ error: {} }, asOf)).toBeNull()
  })
  it("parses Claude events, including absent utilization", () => {
    expect(parseClaudeUsage(claude, asOf)).toEqual({
      asOf,
      status: "allowed",
      window: "five_hour",
      resetsAt: "2026-12-16T13:00:00.000Z",
      utilization: 0.25,
    })
    expect(
      parseClaudeUsage(
        { type: "rate_limit_event", rate_limit_info: { status: "rejected" } },
        asOf
      )
    ).toEqual({
      asOf,
      status: "rejected",
      window: null,
      resetsAt: null,
      utilization: null,
    })
    expect(parseClaudeUsage({ type: "result" }, asOf)).toBeNull()
  })
  it("reads Codex usage unboxed when portable mode has no bubblewrap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-usage-"))
    const cli = join(dir, "codex")
    // A stand-in app server: answers request 2 with rate limits, as `codex app-server` does.
    writeFileSync(
      cli,
      `#!/usr/bin/env node
if (process.argv[2] !== "app-server") process.exit(2)
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).id === 2)
    console.log(JSON.stringify({ id: 2, ...${JSON.stringify(codex)} }))
})
`
    )
    chmodSync(cli, 0o755)
    const usage = await readCodexUsage(
      cli,
      { HOME: dir, PATH: process.env.PATH },
      ""
    )
    expect(usage.plan).toBe("plus")
    expect(usage.fiveHour?.usedPercent).toBe(25)
  })
  it("recognizes missing and stale data", () => {
    expect(readUsage("unrelated")).toBeNull()
    expect(readUsage(USAGE_PREFIX + "not json")).toBeNull()
    expect(usageFresh(null, Date.parse(asOf), 1000)).toBe(false)
    expect(usageFresh(asOf, Date.parse(asOf) + 1001, 1000)).toBe(false)
    expect(usageFresh(asOf, Date.parse(asOf) + 1000, 1000)).toBe(true)
    // A snapshot from before ABR-07 has no antigravity field and still reads.
    const older = readUsage(
      USAGE_PREFIX +
        JSON.stringify({ asOf, codex: null, claude: null, other: null })
    )
    expect(older?.antigravity ?? null).toBeNull()
  })
  it("keeps one usage reply on the machine thread without labels, edits it, and recovers after restart", async () => {
    const memory = createMemoryRunnerBoard()
    try {
      const root = await memory.team.post("agent-board/projects", {
        text: "machine",
        labels: { kind: "machine" },
      })
      const make = () =>
        new UsagePublisher(
          boardUsageSink(memory.board, () => root.id),
          () => new Date(asOf),
          () => {}
        )
      await make().update("claude", parseClaudeUsage(claude, asOf)!)
      await make().update("codex", parseCodexUsage(codex, asOf)!)
      await make().update("antigravity", parseAntigravityUsage(agy, asOf)!)
      const replies = (await memory.board.thread(root.id)).replies
      // One reply, edited by each write after the first (ABR-14).
      expect(replies).toHaveLength(1)
      const latest = replies.at(-1)!
      expect(latest.labels).toEqual({})
      const snapshot = readUsage(latest.text)!
      expect(snapshot.claude?.status).toBe("allowed")
      expect(snapshot.codex?.plan).toBe("plus")
      expect(snapshot.antigravity?.groups).toHaveLength(2)
      expect(snapshot.other).toBeNull()
      expect(latest.text).not.toContain("secret")
    } finally {
      await memory.close()
    }
  })
  it("loads once, skips unchanged observations, and refreshes each provider hourly", async () => {
    const memory = createMemoryRunnerBoard()
    try {
      const root = await memory.team.post("agent-board/projects", {
        text: "machine",
      })
      const readThread = memory.board.thread.bind(memory.board)
      const thread = vi.spyOn(memory.board, "thread")
      const sink = boardUsageSink(memory.board, () => root.id)
      const write = vi.spyOn(sink, "write")
      const publisher = new UsagePublisher(
        sink,
        () => new Date(asOf),
        () => {}
      )
      const value = parseClaudeUsage(claude, asOf)!
      await publisher.initialize()
      await publisher.update("claude", value)
      await publisher.update("claude", {
        ...value,
        asOf: "2026-12-16T12:30:00.000Z",
      })
      await publisher.update("claude", {
        ...value,
        asOf: "2026-12-16T12:15:00.000Z",
        status: "rejected",
      })
      await publisher.initialize()
      expect(thread).toHaveBeenCalledTimes(1)
      expect(write).toHaveBeenCalledTimes(2)
      await publisher.update("claude", {
        ...value,
        asOf: "2026-12-16T13:00:00.000Z",
      })
      expect(write).toHaveBeenCalledTimes(3)
      const replies = (await readThread(root.id)).replies
      expect(replies).toHaveLength(1)
      expect(readUsage(replies[0].text)?.claude?.asOf).toBe(
        "2026-12-16T13:00:00.000Z"
      )
      await publisher.update("claude", {
        ...value,
        asOf: "2026-12-16T13:01:00.000Z",
        status: "rejected",
      })
      expect(write).toHaveBeenCalledTimes(4)
      expect((await readThread(root.id)).replies).toHaveLength(1)
    } finally {
      await memory.close()
    }
  })
  it("writes only when a figure moves by a whole point (ABR-14)", () => {
    const window = (usedPercent: number) => ({ usedPercent, resetsAt: null })
    const agy = (fiveHour: number) => ({
      asOf,
      groups: [{ name: "Gemini", fiveHour: window(fiveHour), weekly: null }],
    })
    // Under a point, even across a rounding boundary.
    expect(sameReading(agy(41.4), { ...agy(41.6), asOf: "later" })).toBe(true)
    expect(sameReading(agy(41.2), agy(42.1))).toBe(true)
    // A whole point, either way.
    expect(sameReading(agy(41), agy(42))).toBe(false)
    expect(sameReading(agy(42), agy(41))).toBe(false)
    const claudeReading = parseClaudeUsage(claude, asOf)!
    const util = (utilization: number) => ({ ...claudeReading, utilization })
    expect(sameReading(util(0.414), util(0.416))).toBe(true)
    expect(sameReading(util(0.41), util(0.42))).toBe(false)
    expect(sameReading(util(0.42), util(0.41))).toBe(false)
    expect(sameReading(util(0.41), util(null as unknown as number))).toBe(false)
    // Anything else that differs counts.
    expect(sameReading(agy(41), { ...agy(41), groups: [] })).toBe(false)
    expect(
      sameReading(claudeReading, { ...claudeReading, status: "rejected" })
    ).toBe(false)
  })
  it("measures moves from the last reading written, so small ones add up", async () => {
    const files = new Map<string, string>()
    const store: UsageStore = {
      get: async (key) => files.get(key) ?? null,
      put: async (key, body) => void files.set(key, body),
    }
    const put = vi.spyOn(store, "put")
    const publisher = new UsagePublisher(
      storeUsageSink(store, "linux1"),
      () => new Date(asOf),
      () => {}
    )
    const at = (minutes: number) =>
      new Date(Date.parse(asOf) + minutes * 60_000).toISOString()
    const reading = (usedPercent: number, minutes: number) => ({
      asOf: at(minutes),
      plan: "plus",
      fiveHour: { usedPercent, resetsAt: null },
      weekly: null,
    })
    await publisher.update("codex", reading(40, 0))
    await publisher.update("codex", reading(40.6, 5))
    await publisher.update("codex", reading(40.9, 10))
    expect(put).toHaveBeenCalledTimes(1)
    await publisher.update("codex", reading(41, 15))
    expect(put).toHaveBeenCalledTimes(2)
    const stored = usageSnapshot(JSON.parse(files.get(usageKey("linux1"))!))
    expect(stored?.codex?.fiveHour?.usedPercent).toBe(41)
  })
  it("edits the newest of a thread's older usage replies, and posts anew when it can't", async () => {
    const memory = createMemoryRunnerBoard()
    try {
      const root = await memory.team.post("agent-board/projects", {
        text: "machine",
      })
      const old = (at: string) =>
        USAGE_PREFIX +
        JSON.stringify({ asOf: at, codex: null, claude: null, other: null })
      await memory.board.reply(root.id, old("2026-12-16T10:00:00.000Z"), {})
      const newest = await memory.board.reply(
        root.id,
        old("2026-12-16T11:00:00.000Z"),
        {}
      )
      const publisher = new UsagePublisher(
        boardUsageSink(memory.board, () => root.id),
        () => new Date(asOf),
        () => {}
      )
      await publisher.update("claude", parseClaudeUsage(claude, asOf)!)
      let replies = (await memory.board.thread(root.id)).replies
      expect(replies).toHaveLength(2)
      expect(replies[1].id).toBe(newest.id)
      expect(readUsage(replies[1].text)?.claude?.status).toBe("allowed")
      // A newer usage reply the runner can't edit (someone else's): the next
      // write posts its own and edits that one from then on.
      await memory.team
        .as("someone")
        .reply(root.id, { text: old("2026-12-16T12:01:00.000Z") })
      const again = new UsagePublisher(
        boardUsageSink(memory.board, () => root.id),
        () => new Date(asOf),
        () => {}
      )
      await again.update("claude", {
        ...parseClaudeUsage(claude, asOf)!,
        asOf: "2026-12-16T12:05:00.000Z",
        status: "rejected",
      })
      await again.update("claude", {
        ...parseClaudeUsage(claude, asOf)!,
        asOf: "2026-12-16T12:06:00.000Z",
        status: "allowed",
      })
      replies = (await memory.board.thread(root.id)).replies
      expect(replies).toHaveLength(4)
      expect(readUsage(replies.at(-1)!.text)?.claude?.status).toBe("allowed")
    } finally {
      await memory.close()
    }
  })
  it("tries the same reply again after a transient edit failure, and posts anew once it's deleted", async () => {
    const memory = createMemoryRunnerBoard()
    try {
      const root = await memory.team.post("agent-board/projects", {
        text: "machine",
      })
      const publisher = new UsagePublisher(
        boardUsageSink(memory.board, () => root.id),
        () => new Date(asOf),
        () => {}
      )
      const value = parseClaudeUsage(claude, asOf)!
      const next = (minutes: number, status: string) => ({
        ...value,
        asOf: new Date(Date.parse(asOf) + minutes * 60_000).toISOString(),
        status,
      })
      await publisher.initialize()
      const self = (memory.board as unknown as { self: Board }).self
      vi.spyOn(self, "edit").mockRejectedValueOnce(
        new BoardError("unavailable", "the board didn't answer", 503)
      )
      await publisher.update("claude", next(1, "rejected"))
      await publisher.update("claude", next(2, "rejected"))
      let replies = (await memory.board.thread(root.id)).replies
      expect(replies).toHaveLength(1)
      expect(readUsage(replies[0].text)?.claude?.asOf).toBe(next(2, "").asOf)
      // Once deleted, the reply can't be edited: the next write posts one.
      await memory.team.as(memory.board.profile).delete(replies[0].id)
      await publisher.update("claude", next(3, "allowed"))
      await publisher.update("claude", next(4, "rejected"))
      replies = (await memory.board.thread(root.id)).replies.filter(
        (r) => !r.deleted
      )
      expect(replies).toHaveLength(1)
      expect(readUsage(replies[0].text)?.claude?.status).toBe("rejected")
    } finally {
      await memory.close()
    }
  })
  it("posts one new reply when the one it edits isn't on the board", async () => {
    const memory = createMemoryRunnerBoard()
    try {
      const root = await memory.team.post("agent-board/projects", {
        text: "machine",
      })
      expect(await memory.board.edit("999999", "gone")).toBe(false)
      const publisher = new UsagePublisher(
        boardUsageSink(memory.board, () => root.id),
        () => new Date(asOf),
        () => {}
      )
      await publisher.initialize()
      // The board loses the reply: the next writes post one and edit it.
      const missing = vi
        .spyOn(memory.board, "edit")
        .mockResolvedValueOnce(false)
      await publisher.update("claude", parseClaudeUsage(claude, asOf)!)
      missing.mockRestore()
      await publisher.update("claude", {
        ...parseClaudeUsage(claude, asOf)!,
        asOf: "2026-12-16T12:05:00.000Z",
        status: "rejected",
      })
      const replies = (await memory.board.thread(root.id)).replies
      expect(replies).toHaveLength(2)
      expect(readUsage(replies[1].text)?.claude?.status).toBe("rejected")
    } finally {
      await memory.close()
    }
  })
  it("keeps the snapshot in the session store and nothing on the board when it has one", async () => {
    const files = new Map<string, string>()
    const store: UsageStore = {
      get: async (key) => files.get(key) ?? null,
      put: async (key, body) => void files.set(key, body),
    }
    const make = () =>
      new UsagePublisher(
        storeUsageSink(store, "linux1"),
        () => new Date(asOf),
        () => {}
      )
    const first = make()
    await first.initialize()
    await first.update("codex", parseCodexUsage(codex, asOf)!)
    expect([...files.keys()]).toEqual([usageKey("linux1")])
    expect(usageKey("linux1")).toBe("usage/linux1.json")
    // A restarted runner reads the stored reading back and skips the same one.
    const get = vi.spyOn(store, "get")
    const put = vi.spyOn(store, "put")
    const second = make()
    expect(await second.observedAt("codex")).toBe(asOf)
    await second.update("codex", {
      ...parseCodexUsage(codex, asOf)!,
      asOf: "2026-12-16T12:05:00.000Z",
    })
    expect(get).toHaveBeenCalledTimes(1)
    expect(put).not.toHaveBeenCalled()
    const stored = usageSnapshot(JSON.parse(files.get(usageKey("linux1"))!))
    expect(stored?.codex?.plan).toBe("plus")
    expect(JSON.stringify(stored)).not.toContain("secret")
  })
})
