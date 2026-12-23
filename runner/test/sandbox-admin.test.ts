import { Sandbox } from "@vercel/sandbox"
import { describe, expect, it, vi } from "vitest"
import { realSandboxAdmin, type SandboxSettings } from "../src/sandbox/host"

vi.mock("@vercel/sandbox", () => ({ Sandbox: { get: vi.fn(), list: vi.fn() } }))

const fail = (message: string) => async () => {
  throw new Error(message)
}
const admin = (stop: () => Promise<void>, remove: () => Promise<void>) => {
  vi.mocked(Sandbox.get).mockResolvedValue({
    stop,
    delete: remove,
  } as unknown as Awaited<ReturnType<typeof Sandbox.get>>)
  const logged: string[] = []
  return {
    logged,
    admin: realSandboxAdmin({} as SandboxSettings, (line) => logged.push(line)),
  }
}

describe("realSandboxAdmin.stopAndDelete", () => {
  it("succeeds when the Sandbox was stopped, and logs a failed delete", async () => {
    const w = admin(async () => {}, fail("busy"))
    await w.admin.stopAndDelete("box")
    expect(w.logged).toEqual(["Sandbox box: delete failed: busy"])
  })

  it("succeeds when only the delete worked", async () => {
    const w = admin(fail("stop refused"), async () => {})
    await expect(w.admin.stopAndDelete("box")).resolves.toBeUndefined()
  })

  it("rejects when neither worked: it may still be running", async () => {
    const w = admin(fail("stop refused"), fail("busy"))
    await expect(w.admin.stopAndDelete("box")).rejects.toThrow("stop refused")
  })
})
