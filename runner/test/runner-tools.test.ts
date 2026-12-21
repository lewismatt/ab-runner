/**
 * The board tools at run start (ABR-09): a refresh that fails still starts
 * the run, says so in its started status, and gives the agent the brief
 * without the tools; one that works names the folder.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  registerRunnerCleanup,
  replies,
  requestRun,
  setup,
  thread,
  until,
} from "./helpers/runner-world"

registerRunnerCleanup()

const started = async (w: Awaited<ReturnType<typeof setup>>) => {
  await until(async () =>
    replies(await thread(w), "run-status").some(
      (r) => r.labels.status === "started"
    )
  )
  return replies(await thread(w), "run-status").find(
    (r) => r.labels.status === "started"
  )!
}

describe("the board tools at run start (ABR-09)", () => {
  it("starts without them when the refresh fails, and says so", async () => {
    const w = await setup({
      mode: "exit",
      runner: {
        prepareTools: () => Promise.reject(new Error("git fetch failed")),
      },
    })
    await w.runner.handle(await requestRun(w))
    const status = await started(w)
    expect(status.text).toContain(
      "Board tools unavailable: the runner couldn't update its board tools"
    )
    await w.runner.idle()
    const prompt = readFileSync(join(w.dir, "prompt.json"), "utf8")
    expect(prompt).toContain("The board tools aren't available for this run")
    expect(prompt).not.toContain("git fetch failed")
  })

  it("names the refreshed folder in the brief", async () => {
    const w = await setup({
      mode: "exit",
      runner: { prepareTools: () => Promise.resolve("/srv/tools") },
    })
    await w.runner.handle(await requestRun(w))
    const status = await started(w)
    expect(status.text).not.toContain("Board tools unavailable")
    await w.runner.idle()
    expect(readFileSync(join(w.dir, "prompt.json"), "utf8")).toContain(
      "pnpm --dir /srv/tools task --team"
    )
  })
})
