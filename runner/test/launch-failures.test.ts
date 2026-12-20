/**
 * A request whose launch fails before the run starts never sits as
 * `requested`, holding its area until a restart (AB-140): an unregistered
 * project is refused and cancelled at once, a failure that may pass is tried
 * again, and one that doesn't is refused and cancelled after a few tries.
 */
import { describe, expect, it, vi } from "vitest"
import { LAUNCH_TRIES } from "../src/runner"
import {
  MACHINE,
  RUN,
  registerRunnerCleanup,
  replies,
  requestRun,
  setup,
  thread,
  until,
} from "./helpers/runner-world"

registerRunnerCleanup()

const label = (state: string) => `${state}:${MACHINE}/claude:${RUN}`

describe("a run that can't start (AB-140)", () => {
  it("fails closed before claiming when a paid reservation fails", async () => {
    const w = await setup({
      mode: "exit",
      runner: {
        reservePaid: async () => {
          throw new Error("unavailable")
        },
      },
    })
    const claim = vi.spyOn(w.memory.board.claims, "claim")
    await w.runner.handle(await requestRun(w))
    const reply = await until(
      async () =>
        replies(await thread(w), "run-status").find(
          (r) => r.labels.status === "refused"
        ) || false
    )
    expect(reply.text).toContain("monthly cap")
    expect(claim).not.toHaveBeenCalled()
  })
  it("cancels the request when the task isn't in a registered project", async () => {
    const w = await setup({ mode: "exit" })
    await w.memory.team.createChannel("other/work")
    const { task } = await w.memory.team.tasks.create("other/work", {
      text: "Somewhere else",
      labels: { key: "OT-1" },
    })
    await w.runner.handle(await requestRun(w, RUN, task.id))
    const t = await until(async () => {
      const t = await thread(w, task.id)
      return t.message.labels.run === label("cancelled") && t
    })
    expect(replies(t, "run-status").map((r) => r.labels.status)).toEqual([
      "refused",
    ])
  })

  it("tries again after a failure that may pass, and the run starts", async () => {
    const w = await setup({ mode: "exit", runner: { launchRetryMs: 20 } })
    const read = vi.spyOn(w.memory.board, "thread")
    read.mockRejectedValueOnce(new Error("board unavailable"))
    await w.runner.handle(await requestRun(w))
    const t = await until(async () => {
      const t = await thread(w)
      return replies(t, "session").length > 0 && t
    })
    expect(replies(t, "run-status").map((r) => r.labels.status)).toContain(
      "started"
    )
    expect(t.message.labels.run).not.toBe(label("requested"))
  })

  it(`refuses and cancels after ${LAUNCH_TRIES} failed tries`, async () => {
    const w = await setup({ mode: "exit", runner: { launchRetryMs: 20 } })
    const original = w.memory.board.thread.bind(w.memory.board)
    vi.spyOn(w.memory.board, "thread").mockImplementation(async (id) => {
      if (id === w.taskId) throw new Error("board unavailable")
      return original(id)
    })
    await w.runner.handle(await requestRun(w))
    const t = await until(async () => {
      const t = await w.memory.team.thread(w.taskId)
      return t.message.labels.run === label("cancelled") && t
    })
    const refused = replies(t, "run-status")
    expect(refused.map((r) => r.labels.status)).toEqual(["refused"])
    expect(refused[0].text).toContain(`after ${LAUNCH_TRIES} tries`)
    expect(refused[0].text).toContain("board unavailable")
    expect(w.memory.board.thread).toHaveBeenCalledTimes(LAUNCH_TRIES)
  })

  it("doesn't claim when it's stopped while it's being set up", async () => {
    const w = await setup({ mode: "exit" })
    const original = w.memory.board.thread.bind(w.memory.board)
    let reads = 0
    vi.spyOn(w.memory.board, "thread").mockImplementation(async (id) => {
      // The run's own read of the request, just before it claims: stop now.
      if (id === w.taskId && ++reads === 2) void w.runner.stop("shutting down")
      return original(id)
    })
    const claim = vi.spyOn(w.memory.board.claims, "claim")
    await w.runner.handle(await requestRun(w))
    await until(async () => reads >= 2)
    await w.runner.stop("shutting down")
    expect(claim).not.toHaveBeenCalled()
    const t = await thread(w)
    expect(t.message.task?.state).not.toBe("claimed")
    // Left for the next runner to pick up.
    expect(t.message.labels.run).toBe(label("requested"))
  })
})
