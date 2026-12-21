import { describe, expect, it, vi } from "vitest"
import {
  readUsage,
  USAGE_PREFIX,
  usageKey,
  usageSnapshot,
} from "@ab-runner/protocol/runs/usage"
import { antigravityAdapter } from "../src/harness/antigravity"
import { claudeAdapter } from "../src/harness/claude"
import {
  registerRunnerCleanup,
  setup,
  until,
  type World,
  MACHINE,
} from "./helpers/runner-world"

registerRunnerCleanup()

const antigravity = {
  asOf: "2026-12-21T18:00:00.000Z",
  groups: [
    {
      name: "Gemini Models",
      fiveHour: { usedPercent: 12, resetsAt: null },
      weekly: { usedPercent: 40, resetsAt: null },
    },
  ],
}

const claude = (asOf: string) => ({
  asOf,
  status: "allowed",
  window: "five_hour",
  resetsAt: null,
  utilization: 0.3,
})

async function machineReplies(w: World) {
  const { threads } = await w.memory.team.threads({
    channel: "agent-board/projects",
  })
  const machine = threads.find((t) => t.message.labels.kind === "machine")
  return machine ? (await w.memory.team.thread(machine.message.id)).replies : []
}

describe("usage probes (D67, ABR-07)", () => {
  it("asks Claude at most once an hour, on top of what runs report", async () => {
    const readClaudeUsage = vi.fn(async () => claude(new Date().toISOString()))
    const w = await setup({
      mode: "silent",
      slots: 2,
      runner: { readClaudeUsage, usageIntervalMs: 20 },
    })
    void w.runner.start()
    const snapshot = await until(async () =>
      (await machineReplies(w))
        .map((r) => readUsage(r.text))
        .find((s) => s?.claude)
    )
    expect(snapshot?.claude?.utilization).toBe(0.3)
    await new Promise((r) => setTimeout(r, 150))
    expect(readClaudeUsage).toHaveBeenCalledTimes(1)
  })

  it("skips the Claude call while a run's reading is under an hour old", async () => {
    const readClaudeUsage = vi.fn(async () => claude(new Date().toISOString()))
    const w = await setup({
      mode: "silent",
      slots: 2,
      runner: { readClaudeUsage, usageIntervalMs: 20 },
    })
    const { threads } = await w.memory.team.threads({
      channel: "agent-board/projects",
    })
    const machine = threads.find((t) => t.message.labels.kind === "machine")!
    const recent = new Date(Date.now() - 10 * 60_000).toISOString()
    await w.memory.team.reply(
      machine.message.id,
      USAGE_PREFIX +
        JSON.stringify({
          asOf: recent,
          codex: null,
          claude: claude(recent),
          other: null,
        })
    )
    void w.runner.start()
    await new Promise((r) => setTimeout(r, 150))
    expect(readClaudeUsage).not.toHaveBeenCalled()
  })

  it("skips Claude when usage history is unavailable and retries on refresh", async () => {
    const readClaudeUsage = vi.fn(async () => claude(new Date().toISOString()))
    const log = vi.fn()
    const w = await setup({
      mode: "silent",
      slots: 2,
      runner: { readClaudeUsage, log, usageIntervalMs: 20 },
    })
    const { threads } = await w.memory.team.threads({
      channel: "agent-board/projects",
    })
    const machine = threads.find((t) => t.message.labels.kind === "machine")!
    const thread = w.memory.board.thread.bind(w.memory.board)
    const reads = vi
      .spyOn(w.memory.board, "thread")
      .mockImplementation(async (id) => {
        if (id === machine.message.id) throw new Error("offline")
        return thread(id)
      })
    void w.runner.start()
    await until(async () =>
      log.mock.calls.some(([line]) =>
        line.includes("usage snapshot read failed")
      )
    )
    expect(readClaudeUsage).not.toHaveBeenCalled()
    reads.mockRestore()
    await until(async () => readClaudeUsage.mock.calls.length > 0)
  })

  it("refreshes Antigravity while a Claude call is still pending", async () => {
    const pending = Promise.withResolvers<ReturnType<typeof claude>>()
    const readClaudeUsage = vi.fn(() => pending.promise)
    const readAntigravityUsage = vi.fn(async () => antigravity)
    const w = await setup({
      mode: "silent",
      slots: 2,
      runner: {
        adapters: [claudeAdapter(), antigravityAdapter()],
        harnesses: ["claude", "antigravity"],
        readClaudeUsage,
        readAntigravityUsage,
        usageIntervalMs: 20,
        claudeUsageIntervalMs: 1,
      },
    })
    void w.runner.start()
    try {
      await until(async () => readAntigravityUsage.mock.calls.length >= 2)
      expect(readClaudeUsage).toHaveBeenCalledTimes(1)
    } finally {
      pending.resolve(claude(new Date().toISOString()))
    }
  })

  it("asks Antigravity's CLI for its limits when the machine enables it, and only then", async () => {
    const readAntigravityUsage = vi.fn(async () => antigravity)
    const w = await setup({
      mode: "silent",
      slots: 2,
      runner: {
        adapters: [claudeAdapter(), antigravityAdapter()],
        harnesses: ["claude", "antigravity"],
        readAntigravityUsage,
      },
    })
    void w.runner.start()
    const snapshot = await until(async () => {
      const { threads } = await w.memory.team.threads({
        channel: "agent-board/projects",
      })
      const machine = threads.find((t) => t.message.labels.kind === "machine")
      if (!machine) return undefined
      const { replies } = await w.memory.team.thread(machine.message.id)
      return replies.map((r) => readUsage(r.text)).find((s) => s?.antigravity)
    })
    expect(snapshot?.antigravity?.groups[0].name).toBe("Gemini Models")
    expect(readAntigravityUsage).toHaveBeenCalled()
  })

  it("writes readings to the session store, not the machine thread, when it has one (ABR-14)", async () => {
    const files = new Map<string, string>()
    const readAntigravityUsage = vi.fn(async () => antigravity)
    const w = await setup({
      mode: "silent",
      slots: 2,
      runner: {
        adapters: [claudeAdapter(), antigravityAdapter()],
        harnesses: ["claude", "antigravity"],
        readAntigravityUsage,
        usageIntervalMs: 20,
        usageStore: {
          get: async (key) => files.get(key) ?? null,
          put: async (key, body) => void files.set(key, body),
        },
      },
    })
    void w.runner.start()
    const stored = await until(async () => {
      const text = [...files.values()][0]
      const snapshot = text ? usageSnapshot(JSON.parse(text)) : null
      return snapshot?.antigravity ? snapshot : undefined
    })
    expect([...files.keys()]).toEqual([usageKey(MACHINE)])
    expect(stored.antigravity?.groups[0].name).toBe("Gemini Models")
    expect(
      (await machineReplies(w)).filter((r) => readUsage(r.text))
    ).toHaveLength(0)
  })

  it("leaves Antigravity alone when the machine doesn't enable it", async () => {
    const readAntigravityUsage = vi.fn(async () => antigravity)
    const readCodexUsage = vi.fn(async () => {
      throw new Error("not signed in")
    })
    const w = await setup({
      mode: "silent",
      slots: 2,
      runner: { readAntigravityUsage, readCodexUsage },
    })
    void w.runner.start()
    await new Promise((r) => setTimeout(r, 100))
    expect(readAntigravityUsage).not.toHaveBeenCalled()
    expect(readCodexUsage).not.toHaveBeenCalled()
  })
})
