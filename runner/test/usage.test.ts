import { describe, expect, it, vi } from "vitest"
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  parseClaudeUsage,
  parseCodexUsage,
  readCodexUsage,
  UsagePublisher,
} from "../src/usage"
import { createMemoryRunnerBoard } from "../src/board/testing"
import {
  readUsage,
  USAGE_PREFIX,
  usageFresh,
} from "@agent-board/protocol/runs/usage"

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

describe("provider usage", () => {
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
  })
  it("persists both sources on the machine thread without labels and recovers after restart", async () => {
    const memory = createMemoryRunnerBoard()
    try {
      const root = await memory.team.post("agent-board/projects", {
        text: "machine",
        labels: { kind: "machine" },
      })
      const make = () =>
        new UsagePublisher(
          memory.board,
          () => root.id,
          () => new Date(asOf),
          () => {}
        )
      await make().update("claude", parseClaudeUsage(claude, asOf)!)
      await make().update("codex", parseCodexUsage(codex, asOf)!)
      const replies = (await memory.board.thread(root.id)).replies
      const latest = replies.at(-1)!
      expect(latest.labels).toEqual({})
      const snapshot = readUsage(latest.text)!
      expect(snapshot.claude?.status).toBe("allowed")
      expect(snapshot.codex?.plan).toBe("plus")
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
      const publisher = new UsagePublisher(
        memory.board,
        () => root.id,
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
      expect((await readThread(root.id)).replies).toHaveLength(2)
      await publisher.update("claude", {
        ...value,
        asOf: "2026-12-16T13:00:00.000Z",
      })
      const replies = (await readThread(root.id)).replies
      expect(replies).toHaveLength(3)
      expect(readUsage(replies.at(-1)!.text)?.claude?.asOf).toBe(
        "2026-12-16T13:00:00.000Z"
      )
      await publisher.update("claude", {
        ...value,
        asOf: "2026-12-16T13:01:00.000Z",
        status: "rejected",
      })
      expect((await readThread(root.id)).replies).toHaveLength(4)
    } finally {
      await memory.close()
    }
  })
})
