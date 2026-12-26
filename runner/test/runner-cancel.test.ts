/** Cancelling a run from the board (ABR-30): an admin's `kind=run-cancel` reply. */
import { cancelRequestReply } from "@ab-runner/protocol/runs/request"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  runStatusLabels,
  sessionLabels,
} from "@ab-runner/protocol/runs/records"
import type { MessageView } from "../src/board"
import {
  ADMIN,
  MACHINE,
  RUN,
  registerRunnerCleanup,
  replies,
  requestRun,
  setup,
  thread,
  until,
  type World,
} from "./helpers/runner-world"

registerRunnerCleanup()

const OTHER = "r_aaaaaaaaaa"

/** Asks to cancel as the app does: a reply under an admin's profile. */
const requestCancel = (
  w: World,
  {
    run = RUN,
    machine = MACHINE,
    as = ADMIN,
    taskId = w.taskId,
  }: { run?: string; machine?: string; as?: string; taskId?: string } = {}
): Promise<MessageView> =>
  w.memory.team.as(as).reply(taskId, cancelRequestReply({ run, machine }))

const label = (w: World, state: string, run = RUN) =>
  `${state}:${MACHINE}/${w.harness}:${run}`

const statuses = async (w: World, id = w.taskId) =>
  replies(await thread(w, id), "run-status").map((r) => r.labels.status)

const started = (w: World) =>
  until(async () => (await statuses(w)).includes("started"))

/** The task is free again, at the stage it was in, and says the run was cancelled. */
async function expectReady(w: World, id = w.taskId, run = RUN) {
  const { message } = await thread(w, id)
  expect(message.task?.state).toBe("ready")
  expect(message.labels.run).toBe(label(w, "cancelled", run))
  expect(message.labels.wip).toBeUndefined()
  expect(message.labels["wip-until"]).toBeUndefined()
}

function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { open, opened }
}

describe("a run going on this machine", () => {
  it("stops, gives the claim back and leaves the task Ready at its stage", async () => {
    const w = await setup({ mode: "gate", taskLabels: { stage: "implement" } })
    const following = w.runner.start()
    await requestRun(w)
    await started(w)
    expect((await thread(w)).message.task?.state).toBe("claimed")
    await requestCancel(w)
    await until(async () => replies(await thread(w), "session").length > 0)
    await w.runner.idle()
    await expectReady(w)
    const t = await thread(w)
    expect(t.message.labels.stage).toBe("implement")
    expect(await statuses(w)).toEqual(["started", "cancelled"])
    expect(replies(t, "session").map((r) => r.labels.status)).toEqual([
      "cancelled",
    ])
    await w.runner.stop()
    await following
  })

  it("stops in a turn the runner asked for (ABR-34)", async () => {
    const w = await setup({ mode: "gate", harness: "codex" })
    const { board } = w.memory
    const reply = board.reply.bind(board)
    board.reply = async (id, text, labels) => {
      if (labels.status === "resumed") rmSync(w.env.FAKE_GATE) // the next turn hangs
      return reply(id, text, labels)
    }
    writeFileSync(w.env.FAKE_GATE, "")
    await w.runner.handle(await requestRun(w))
    await until(async () => (await statuses(w)).includes("resumed"))
    expect(await w.runner.cancel(await requestCancel(w))).toBe("cancelled")
    await w.runner.idle()
    await expectReady(w)
  })

  it("acts once on a repeated request", async () => {
    const w = await setup({ mode: "gate" })
    await w.runner.handle(await requestRun(w))
    await started(w)
    await w.runner.cancel(await requestCancel(w))
    await w.runner.cancel(await requestCancel(w))
    await w.runner.idle()
    expect(await w.runner.cancel(await requestCancel(w))).toBe("ignored")
    await expectReady(w)
    expect(await statuses(w)).toEqual(["started", "cancelled"])
    expect(replies(await thread(w), "session")).toHaveLength(1)
  })

  it("stops while the runner drains", async () => {
    const w = await setup({ mode: "gate" })
    await w.runner.handle(await requestRun(w))
    await started(w)
    const drained = w.runner.drain()
    await w.runner.cancel(await requestCancel(w))
    await drained
    await expectReady(w)
  })

  it("never starts the harness when cancelled during setup, before or after the claim", async () => {
    for (const step of ["claim", "worktree"] as const) {
      const { open, opened } = gate()
      const reached = gate()
      const wait = async () => {
        reached.open()
        await opened
      }
      const w = await setup({
        mode: "exit",
        runner:
          step === "claim"
            ? { reservePaid: async () => (await wait(), true) }
            : { prepareWorktree: wait },
      })
      await w.runner.handle(await requestRun(w))
      await reached.opened
      expect(await w.runner.cancel(await requestCancel(w))).toBe("cancelled")
      open()
      await w.runner.idle()
      await expectReady(w)
      expect(await statuses(w)).toEqual(["cancelled"])
      expect(existsSync(join(w.dir, "prompt.json"))).toBe(false)
      await w.runner.stop()
    }
  })
})

describe("a request that hasn't started", () => {
  it("is dropped while it waits for a slot", async () => {
    const w = await setup({ mode: "gate", slots: 1 })
    const { task } = await w.memory.team.tasks.create("demo/work", {
      text: "Another task",
      labels: { key: "DM-8", stage: "implement" },
    })
    await w.runner.handle(await requestRun(w))
    await w.runner.handle(await requestRun(w, OTHER, task.id))
    await started(w)
    expect(
      await w.runner.cancel(
        await requestCancel(w, { run: OTHER, taskId: task.id })
      )
    ).toBe("cancelled")
    expect(w.runner.state()).toMatchObject({ running: [RUN], waiting: [] })
    await expectReady(w, task.id, OTHER)
    expect(await statuses(w, task.id)).toEqual(["cancelled"])
    await w.runner.cancel(await requestCancel(w))
    await w.runner.idle()
    expect(await statuses(w, task.id)).toEqual(["cancelled"])
  })

  it("is dropped while it's queued behind a busy area", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    const { task } = await w.memory.team.tasks.create("demo/work", {
      text: "In flight",
      labels: { key: "DM-8", area: "ui" },
    })
    await w.memory.team.as("codex").tasks.claim(task.id)
    expect(await w.runner.handle(await requestRun(w))).toBe("held")
    expect((await thread(w)).message.labels.run).toBe(label(w, "queued"))
    expect(await w.runner.cancel(await requestCancel(w))).toBe("cancelled")
    expect(w.runner.state().held).toEqual([])
    await expectReady(w)
    expect(await statuses(w)).toEqual(["queued", "cancelled"])
  })

  it("doesn't say it's queued after a cancel that came in between", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    const { task } = await w.memory.team.tasks.create("demo/work", {
      text: "In flight",
      labels: { key: "DM-8", area: "ui" },
    })
    await w.memory.team.as("codex").tasks.claim(task.id)
    const labelIf = w.memory.board.labelIf.bind(w.memory.board)
    w.memory.board.labelIf = async (id, name, value, was) => {
      const done = await labelIf(id, name, value, was)
      if (value === label(w, "queued"))
        await w.runner.cancel(await requestCancel(w))
      return done
    }
    await w.runner.handle(await requestRun(w))
    await expectReady(w)
    expect(await statuses(w)).toEqual(["cancelled"])
  })

  it.each(["read", "unreadable"])(
    "takes no slot when cancelled during its area check (%s)",
    async (outcome) => {
      const w = await setup({ mode: "exit" })
      const openTasks = w.memory.board.openTasks.bind(w.memory.board)
      const reached = gate()
      const { open, opened } = gate()
      w.memory.board.openTasks = async (channel) => {
        reached.open()
        await opened
        if (outcome === "unreadable") throw new Error("board unavailable")
        return openTasks(channel)
      }
      const handling = w.runner.handle(await requestRun(w))
      await reached.opened
      expect(await w.runner.cancel(await requestCancel(w))).toBe("cancelled")
      open()
      expect(await handling).toBe("ignored")
      expect(w.runner.state()).toMatchObject({ running: [], held: [] })
      await expectReady(w)
      expect(await statuses(w)).toEqual(["cancelled"])
    }
  )

  it("takes no slot when cancelled as its area frees", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    const { task } = await w.memory.team.tasks.create("demo/work", {
      text: "In flight",
      labels: { key: "DM-8", area: "ui" },
    })
    await w.memory.team.as("codex").tasks.claim(task.id)
    expect(await w.runner.handle(await requestRun(w))).toBe("held")
    const labelIf = w.memory.board.labelIf.bind(w.memory.board)
    const reached = gate()
    const { open, opened } = gate()
    let moves = 0
    w.memory.board.labelIf = async (...args) => {
      const moved = await labelIf(...args)
      // The release has moved the label back to `requested`, but not heard yet.
      if (moves++ === 0) {
        reached.open()
        await opened
      }
      return moved
    }
    await w.memory.team.tasks.cancel(task.id, "called off")
    const rechecking = w.runner.recheckHeld()
    await reached.opened
    expect(await w.runner.cancel(await requestCancel(w))).toBe("cancelled")
    open()
    await rechecking
    expect(w.runner.state()).toMatchObject({ running: [], held: [] })
    await expectReady(w)
    expect(await statuses(w)).toEqual(["queued", "cancelled"])
  })

  it("isn't tried again after a failed launch", async () => {
    const w = await setup({ mode: "exit", runner: { launchRetryMs: 30 } })
    const read = w.memory.board.thread.bind(w.memory.board)
    let failures = 0
    w.memory.board.thread = async (id) => {
      if (failures++ === 0) throw new Error("board unavailable")
      return read(id)
    }
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()
    expect(failures).toBe(1)
    expect(await w.runner.cancel(await requestCancel(w))).toBe("cancelled")
    await new Promise((r) => setTimeout(r, 80))
    await w.runner.idle()
    await expectReady(w)
    expect(existsSync(join(w.dir, "prompt.json"))).toBe(false)
    // Nothing is remembered of a run that won't be tried again.
    const { launchFailures } = w.runner as unknown as {
      launchFailures: Map<string, number>
    }
    expect(launchFailures.size).toBe(0)
  })
})

describe("requests it leaves alone", () => {
  it.each([
    ["a harness's", { as: "claude" }],
    ["the orchestrator's", { as: "orchestrator" }],
    ["one for another machine", { machine: "otherpc" }],
    ["one for a run that isn't the task's", { run: OTHER }],
  ])("ignores %s", async (_, options) => {
    const w = await setup({ mode: "gate" })
    await w.runner.handle(await requestRun(w))
    await started(w)
    expect(await w.runner.cancel(await requestCancel(w, options))).toBe(
      "ignored"
    )
    expect(w.runner.state().running).toEqual([RUN])
    const t = await thread(w)
    expect(t.message.labels.run).toBe(label(w, "running"))
    expect(await statuses(w)).toEqual(["started"])
    await w.runner.cancel(await requestCancel(w))
    await w.runner.idle()
  })

  it("doesn't stop a run through another task that names it", async () => {
    const w = await setup({ mode: "gate" })
    await w.runner.handle(await requestRun(w))
    await started(w)
    const { task } = await w.memory.team.tasks.create("demo/work", {
      text: "Another task",
      labels: { key: "DM-8", run: label(w, "running") },
    })
    expect(
      await w.runner.cancel(await requestCancel(w, { taskId: task.id }))
    ).toBe("ignored")
    expect(w.runner.state().running).toEqual([RUN])
    await w.runner.cancel(await requestCancel(w))
    await w.runner.idle()
  })

  it("says that a run had already ended, once per request, and changes nothing else", async () => {
    const w = await setup({ mode: "exit" })
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()
    const before = (await thread(w)).message
    // Two requests waiting together share an answer; a redelivered one has it.
    const first = await requestCancel(w)
    const second = await requestCancel(w)
    expect(await w.runner.cancel(first)).toBe("ended")
    expect(await w.runner.cancel(second)).toBe("ignored")
    expect(await w.runner.cancel(first)).toBe("ignored")
    expect(await w.runner.cancel(await requestCancel(w))).toBe("ended")
    const t = await thread(w)
    expect(t.message.labels).toEqual(before.labels)
    expect(t.message.task?.state).toBe(before.task?.state)
    expect(
      replies(t, "run-status").filter((r) => r.labels.status === "refused")
    ).toHaveLength(2)
  })

  it("answers a request the thread read doesn't show yet", async () => {
    const w = await setup({ mode: "exit" })
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()
    expect(await w.runner.cancel(await requestCancel(w))).toBe("ended")
    const stale = await thread(w)
    const asked = await requestCancel(w)
    // The read lags behind: it has the earlier refusal but not this request.
    vi.spyOn(w.memory.board, "thread").mockResolvedValueOnce(stale)
    expect(await w.runner.cancel(asked)).toBe("ended")
    expect(await statuses(w)).toEqual(["started", "refused", "refused"])
  })
})

describe("a cancel asked for while the runner was off", () => {
  it.each(["requested", "queued"])(
    "drops a %s run instead of starting it",
    async (state) => {
      const w = await setup({ mode: "exit" })
      await requestRun(w)
      await w.memory.team.label(w.taskId, { set: { run: label(w, state) } })
      await requestCancel(w)
      await w.runner.recover()
      await w.runner.idle()
      await expectReady(w)
      expect(await statuses(w)).toEqual(["cancelled"])
      expect(existsSync(join(w.dir, "prompt.json"))).toBe(false)
    }
  )

  it("settles a run it left going as cancelled, and frees the task", async () => {
    const w = await setup({ mode: "exit" })
    await requestRun(w)
    await w.memory.board.claims.claim(w.taskId, w.harness, 3600)
    await w.memory.team.as(w.harness).label(w.taskId, {
      set: {
        run: label(w, "running"),
        wip: w.harness,
        "wip-until": "2026-12-24T00:00:00.000Z",
      },
    })
    await requestCancel(w)
    await w.runner.recover()
    await expectReady(w)
    expect(await statuses(w)).toEqual(["cancelled"])
    expect(
      replies(await thread(w), "session").map((r) => r.labels.status)
    ).toEqual(["cancelled"])
  })

  it("doesn't blame a cancel that was taken back", async () => {
    const w = await setup({ mode: "exit" })
    await requestRun(w)
    await w.memory.board.claims.claim(w.taskId, w.harness, 3600)
    await w.memory.team
      .as(w.harness)
      .label(w.taskId, { set: { run: label(w, "running") } })
    const asked = await requestCancel(w)
    await w.memory.team.as(ADMIN).delete(asked.id)
    await w.runner.cancel(asked)
    const [status] = replies(await thread(w), "run-status")
    expect(status.labels.status).toBe("stopped")
    expect(status.text).not.toContain("admin")
  })

  it("doesn't take a harness's cancel for an admin's", async () => {
    const w = await setup({ mode: "exit" })
    await requestRun(w)
    await requestCancel(w, { as: "claude" })
    await w.runner.recover()
    await w.runner.idle()
    expect(await statuses(w)).toContain("started")
  })
})

describe("a claim an ended run left behind (ABR-37)", () => {
  /** A run that ended with its session recorded, and whose task is still claimed. */
  const leftHeld = async (options: { claim?: "here" | "elsewhere" } = {}) => {
    const w = await setup({ mode: "exit", taskLabels: { stage: "implement" } })
    await requestRun(w)
    const { team, board } = w.memory
    const wip = {
      wip: w.harness,
      "wip-until": "2026-12-24T00:00:00.000Z",
    }
    if (options.claim === "elsewhere")
      await team.as(w.harness).tasks.claim(w.taskId)
    else await board.claims.claim(w.taskId, w.harness, 3600)
    await team
      .as(w.harness)
      .label(w.taskId, { set: { run: label(w, "stopped"), ...wip } })
    await board.reply(w.taskId, "Run started.", runStatusLabels(RUN, "started"))
    await board.reply(
      w.taskId,
      "Run stopped.",
      sessionLabels({
        run: RUN,
        machine: MACHINE,
        harness: w.harness,
        status: "stopped",
        exit: 0,
        durationSeconds: 1,
      })
    )
    return w
  }

  /** Ready again at its stage, with the run's own ending kept. */
  const expectFreed = async (w: World) => {
    const { message } = await thread(w)
    expect(message.task?.state).toBe("ready")
    expect(message.labels).toMatchObject({
      run: label(w, "stopped"),
      stage: "implement",
    })
    expect(message.labels.wip).toBeUndefined()
    expect(message.labels["wip-until"]).toBeUndefined()
    expect(await statuses(w)).toEqual(["started", "cancelled"])
    expect(replies(await thread(w), "session")).toHaveLength(1)
  }

  it("is given back when an admin asks, once", async () => {
    const w = await leftHeld()
    expect(await w.runner.cancel(await requestCancel(w))).toBe("freed")
    await expectFreed(w)
    expect(await w.runner.cancel(await requestCancel(w))).toBe("ignored")
    await expectFreed(w)
  })

  it("is given back on start when an admin asked while the runner was off", async () => {
    const w = await leftHeld()
    await requestCancel(w)
    await w.runner.recover()
    await expectFreed(w)
  })

  it("isn't given back on start for a request already answered", async () => {
    const w = await leftHeld()
    await w.runner.cancel(await requestCancel(w))
    await w.memory.board.claims.claim(w.taskId, w.harness, 3600)
    await w.runner.recover()
    expect((await thread(w)).message.task?.state).toBe("claimed")
    expect(await statuses(w)).toEqual(["started", "cancelled"])
  })

  it("stays when a harness asks", async () => {
    const w = await leftHeld()
    const asked = await requestCancel(w, { as: "claude" })
    expect(await w.runner.cancel(asked)).toBe("ignored")
    await w.runner.recover()
    expect((await thread(w)).message.task?.state).toBe("claimed")
  })

  it("says when it ends if another machine made it, once per request", async () => {
    const w = await leftHeld({ claim: "elsewhere" })
    const until = (await thread(w)).message.task?.claim?.until
    const asked = await requestCancel(w)
    expect(await w.runner.cancel(asked)).toBe("ended")
    expect(await w.runner.cancel(asked)).toBe("ended")
    expect(await w.runner.cancel(await requestCancel(w))).toBe("ended")
    const t = await thread(w)
    expect(t.message.task?.state).toBe("claimed")
    expect(t.message.labels.wip).toBe(w.harness)
    const refused = replies(t, "run-status").filter(
      (r) => r.labels.status === "refused"
    )
    expect(refused).toHaveLength(2)
    for (const { text } of refused) expect(text).toContain(until)
  })

  it("leaves another agent's claim alone", async () => {
    const w = await setup({ mode: "exit" })
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()
    await w.memory.team.as("grok").tasks.claim(w.taskId)
    expect(await w.runner.cancel(await requestCancel(w))).toBe("ended")
    expect((await thread(w)).message.task?.claim?.actor).toContain("grok")
  })

  /** A run that never closed, its label moved by hand, on a task claimed on another machine. */
  const unclosedElsewhere = async () => {
    const w = await setup({ mode: "exit" })
    await requestRun(w)
    const { team, board } = w.memory
    const { task } = await team.as(w.harness).tasks.claim(w.taskId)
    await team.as(w.harness).label(w.taskId, {
      set: {
        run: label(w, "stopped"),
        wip: w.harness,
        "wip-until": "2026-12-26T00:00:00.000Z",
      },
    })
    await board.reply(w.taskId, "Run started.", runStatusLabels(RUN, "started"))
    return { w, until: task.task!.claim!.until }
  }

  /** The other machine's claim and marks, and the run's own label, as they were. */
  const expectUntouched = async (w: World) => {
    const t = await thread(w)
    expect(t.message.task?.state).toBe("claimed")
    expect(t.message.labels).toMatchObject({
      run: label(w, "stopped"),
      wip: w.harness,
      "wip-until": "2026-12-26T00:00:00.000Z",
    })
    expect(replies(t, "session")).toHaveLength(0)
    return t
  }

  it("changes nothing for a run never closed if another machine made the claim", async () => {
    const { w, until } = await unclosedElsewhere()
    expect(await w.runner.cancel(await requestCancel(w))).toBe("ended")
    expect(await w.runner.cancel(await requestCancel(w))).toBe("ended")
    const t = await expectUntouched(w)
    expect(await statuses(w)).toEqual(["started", "refused", "refused"])
    expect(
      replies(t, "run-status").find((r) => r.labels.status === "refused")?.text
    ).toContain(until)
  })

  it("leaves such a claim alone on start", async () => {
    const { w } = await unclosedElsewhere()
    await w.runner.recover()
    await expectUntouched(w)
    expect(await statuses(w)).toEqual(["started"])
  })

  it("says it freed the task even if the labels can't be cleared", async () => {
    const w = await leftHeld()
    vi.spyOn(w.memory.board, "labelAs").mockRejectedValueOnce(
      new Error("offline")
    )
    expect(await w.runner.cancel(await requestCancel(w))).toBe("freed")
    expect((await thread(w)).message.task?.state).toBe("ready")
    expect(await statuses(w)).toEqual(["started", "cancelled"])
  })

  it("closes a run whose label was moved by hand, and frees its task", async () => {
    const w = await setup({ mode: "exit" })
    await requestRun(w)
    const { team, board } = w.memory
    await board.claims.claim(w.taskId, w.harness, 3600)
    await team
      .as(w.harness)
      .label(w.taskId, { set: { run: label(w, "cancelled"), wip: w.harness } })
    await board.reply(w.taskId, "Run started.", runStatusLabels(RUN, "started"))
    expect(await w.runner.cancel(await requestCancel(w))).toBe("cancelled")
    await expectReady(w)
    expect(
      replies(await thread(w), "session").map((r) => r.labels.status)
    ).toEqual(["cancelled"])
  })
})
