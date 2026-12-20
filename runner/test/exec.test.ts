import { describe, expect, it } from "vitest"
import { execFile } from "../src/exec"

describe("execFile", () => {
  it("collects output and the exit code", async () => {
    expect(
      await execFile(process.execPath, [
        "-e",
        "console.log('hi'); process.exit(3)",
      ])
    ).toEqual({ code: 3, output: "hi\n" })
  })

  it("kills a command still going at its timeout (AB-86)", async () => {
    const started = Date.now()
    const out = await execFile(
      process.execPath,
      ["-e", "setInterval(() => {}, 1e3)"],
      { timeoutMs: 100 }
    )
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(out.code).toBeNull()
    expect(out.output).toContain("timed out after 100ms and was killed")
  })

  it("kills one that ignores SIGTERM too", async () => {
    const out = await execFile(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1e3)"],
      { timeoutMs: 100, killGraceMs: 50 }
    )
    expect(out.code).toBeNull()
  })
})
