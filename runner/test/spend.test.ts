import { expect, it, vi } from "vitest"
import { reserve } from "../src/spend"
import { loadConfig } from "../src/config"
import { claudeAdapter } from "../src/harness/claude"

it("reserves whole budgets in UTC, refuses over-cap and rejects stale writes", async () => {
  const read = vi.fn(async () => ({ spent: 50, etag: "v1" }))
  const write = vi.fn(async () => {})
  const store = { read, write }
  expect(await reserve(store, 0, 1)).toBe(false)
  expect(read).not.toHaveBeenCalled()
  expect(await reserve(store, 100, 51)).toBe(false)
  expect(write).not.toHaveBeenCalled()
  expect(
    await reserve(store, 100, 50, new Date("2026-12-31T23:00:00-07:00"))
  ).toBe(true)
  expect(write).toHaveBeenCalledWith("spend/2027-01.json", 100, "v1")
  write.mockRejectedValueOnce(new Error("conflict"))
  await expect(reserve(store, 100, 50)).rejects.toThrow("conflict")
})
it("rejects incomplete paid or push configurations and bounds paid CLI calls", () => {
  const base = {
    RUNNER_MACHINE: "linux",
    RUNNER_TEAM: "example-team",
    RUNNER_APP_PRINCIPAL: "board:client",
  }
  expect(() => loadConfig({ ...base, RUNNER_OUTPUT: "push" })).toThrow(
    "transcript store"
  )
  expect(() => loadConfig({ ...base, RUNNER_CLAUDE_CENTS: "250" })).toThrow(
    "Paid Claude"
  )
  expect(() => loadConfig({ ...base, RUNNER_GRACE_SECONDS: "0" })).toThrow(
    "GRACE"
  )
  expect(() => loadConfig({ ...base, RUNNER_GRACE_SECONDS: "1.5" })).toThrow(
    "whole seconds"
  )
  expect(() => loadConfig({ ...base, RUNNER_OUTPUT: "fax" })).toThrow(
    "declare an endpoint"
  )
  const paid = claudeAdapter({ paid: { key: "test", cents: 250 } })
  expect(paid.env({}).ANTHROPIC_API_KEY).toBe("test")
  const { args } = paid.command({ home: "/", worktree: "/", gitDir: "/.git" })
  expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("2.50")
})
it("treats blank settings as unset, as a unit file's KEY= line writes them", () => {
  const config = loadConfig({
    RUNNER_MACHINE: "linux",
    RUNNER_TEAM: "example-team",
    RUNNER_APP_PRINCIPAL: "board:client",
    RUNNER_ENVIRONMENT: "",
    RUNNER_OUTPUT: " ",
    RUNNER_CLAUDE_CENTS: "",
    RUNNER_GRACE_SECONDS: "",
    RUNNER_HEALTH_PORT: "",
  })
  expect(config.endpoint).toEqual({
    environment: "home",
    output: "tailnet",
    claudeCents: 0,
  })
  expect(config.graceMs).toBeUndefined()
  expect(config.healthPort).toBeUndefined()
})
