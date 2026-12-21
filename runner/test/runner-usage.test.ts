import { describe, expect, it, vi } from "vitest"
import { readUsage } from "@ab-runner/protocol/runs/usage"
import { antigravityAdapter } from "../src/harness/antigravity"
import { claudeAdapter } from "../src/harness/claude"
import { registerRunnerCleanup, setup, until } from "./helpers/runner-world"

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

describe("usage probes (D67, ABR-07)", () => {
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
