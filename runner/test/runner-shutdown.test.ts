import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { authorOf } from "../src/board"
import { machineShuttingDown } from "../src/shutdown"
import {
  MACHINE,
  RUN,
  type World,
  registerRunnerCleanup,
  replies,
  requestRun,
  setup,
  thread,
  until,
} from "./helpers/runner-world"

registerRunnerCleanup()

describe("when the runner stops, and starts again (AB-77)", () => {
  const label = (state: string, machine = MACHINE) =>
    `${state}:${machine}/claude:${RUN}`

  /** A run the runner left behind: the label, the started reply, and what's held. */
  async function leftBehind(
    w: World,
    state: "running" | "waiting",
    held: "claude" | "codex" | null = "claude",
    machine = MACHINE
  ) {
    if (held === "claude")
      expect(await w.memory.board.claims.claim(w.taskId, "claude", 3600)).toBe(
        "ok"
      )
    if (held === "codex")
      await w.memory.team.as("codex").tasks.claim(w.taskId, { lease: 3600 })
    if (held)
      await w.memory.team.as(held).label(w.taskId, {
        set: { wip: held, "wip-until": "2099-01-01T00:00:00.000Z" },
      })
    await w.memory.board.reply(w.taskId, "Started on testpc", {
      kind: "run-status",
      run: RUN,
      status: "started",
    })
    await w.memory.team.label(w.taskId, { set: { run: label(state, machine) } })
  }

  it("settles its live runs when it's stopped: releases the claim and closes the session", async () => {
    const w = await setup({ mode: "silent" })
    await w.runner.handle(await requestRun(w))
    await until(async () => replies(await thread(w), "run-status").length > 0)
    await w.runner.stop("the runner is shutting down")

    const t = await thread(w)
    expect(t.message.task?.state).toBe("ready")
    expect(t.message.labels.wip).toBeUndefined()
    expect(t.message.labels.run).toBe(label("stopped"))
    const [session] = replies(t, "session")
    expect(session.labels).toMatchObject({ status: "stopped", exit: "none" })
    expect(session.text).toContain("the runner is shutting down")
    expect(session.text).toContain("the runner released the task")
  })

  it("recovers a run whose closing reply failed during shutdown", async () => {
    const w = await setup({ mode: "silent" })
    const { board } = w.memory
    const reply = board.reply.bind(board)
    board.reply = async (id, text, labels) => {
      if (labels.kind === "session") throw new Error("board unavailable")
      return reply(id, text, labels)
    }
    await w.runner.handle(await requestRun(w))
    await until(async () =>
      replies(await thread(w), "run-status").some(
        (r) => r.labels.status === "started"
      )
    )
    await w.runner.stop()
    board.reply = reply

    const before = await thread(w)
    expect(replies(before, "session")).toEqual([])
    expect(before.message.labels.run).toBe(label("running"))

    await w.newRunner().recover()

    const after = await thread(w)
    expect(after.message.labels.run).toBe(label("stopped"))
    expect(replies(after, "session").map((r) => r.labels.status)).toEqual([
      "stopped",
    ])
    expect(replies(after, "run-status").map((r) => r.labels.status)).toEqual([
      "started",
      "stopped",
    ])
  })

  it.each(["running", "waiting"] as const)(
    "on start, settles a run it left %s, once",
    async (state) => {
      const w = await setup({ mode: "exit" })
      await leftBehind(w, state)
      await w.runner.recover()
      await w.runner.recover() // a second start finds nothing left to do

      const t = await thread(w)
      expect(t.message.task?.state).toBe("ready")
      expect(t.message.labels.wip).toBeUndefined()
      expect(t.message.labels.run).toBe(label("stopped"))
      expect(replies(t, "run-status").map((r) => r.labels.status)).toEqual([
        "started",
        "stopped",
      ])
      const sessions = replies(t, "session")
      expect(sessions).toHaveLength(1)
      expect(sessions[0].labels).toMatchObject({
        kind: "session",
        run: RUN,
        machine: MACHINE,
        harness: "claude",
        status: "stopped",
        exit: "none",
      })
      expect(sessions[0].text).toContain("restarted while this run was going")
      expect(sessions[0].text).toContain("released the task")
      expect(authorOf(sessions[0]).profile).toBe(`runner-${MACHINE}`)
    }
  )

  it("leaves a claim someone else holds alone, and still closes the run", async () => {
    const w = await setup({ mode: "exit" })
    await leftBehind(w, "running", "codex")
    await w.runner.recover()
    const t = await thread(w)
    expect(t.message.task?.state).toBe("claimed")
    expect(t.message.task?.claim?.actor).toMatch(/codex$/)
    expect(t.message.labels.wip).toBe("codex")
    const [session] = replies(t, "session")
    expect(session.labels.status).toBe("stopped")
    expect(session.text).not.toContain("released")
    expect(t.message.labels.run).toBe(label("stopped"))
  })

  it.each(["codex", "claude"])(
    "preserves WIP when %s claims the task during recovery",
    async (harness) => {
      const w = await setup({ mode: "exit" })
      await leftBehind(w, "running")
      const { board, team } = w.memory
      const release = board.claims.release.bind(board.claims)
      // The same harness republishing identical values is the hard case:
      // only clearing `wip` before the release protects it.
      const nextWipUntil =
        harness === "claude"
          ? "2099-01-01T00:00:00.000Z"
          : "2099-01-01T01:00:00.000Z"
      board.claims.release = async (id, profile) => {
        const result = await release(id, profile)
        await team.as(harness).tasks.claim(id, { lease: 3600 })
        await team.as(harness).label(id, {
          set: { wip: harness, "wip-until": nextWipUntil },
        })
        return result
      }

      await w.runner.recover()

      const t = await thread(w)
      expect(t.message.task?.state).toBe("claimed")
      expect(t.message.task?.claim?.actor).toMatch(new RegExp(`${harness}$`))
      expect(t.message.labels).toMatchObject({
        run: label("stopped"),
        wip: harness,
        "wip-until": nextWipUntil,
      })
      expect(replies(t, "session").map((r) => r.labels.status)).toEqual([
        "stopped",
      ])
    }
  )

  // Was "left untouched": a label still reading `running` after the session
  // closed then held the task's area until someone noticed (AB-140).
  it("gives an already-closed run the label its session records, and nothing else", async () => {
    const w = await setup({ mode: "exit" })
    await leftBehind(w, "running")
    await w.memory.board.reply(w.taskId, "Run finished", {
      kind: "session",
      run: RUN,
      machine: MACHINE,
      harness: "claude",
      status: "finished",
      exit: "0",
      duration: "60",
    })
    const before = await thread(w)
    await w.runner.recover()
    const after = await thread(w)
    expect(after.message.labels.run).toBe(label("finished"))
    expect({ ...after.message.labels, run: undefined }).toEqual({
      ...before.message.labels,
      run: undefined,
    })
    expect(after.message.task).toEqual(before.message.task)
    expect(after.replies).toEqual(before.replies)
  })

  it("gives a run left `requested` after it closed the label its session records (AB-140)", async () => {
    const w = await setup({ mode: "exit" })
    await w.memory.board.reply(w.taskId, "Run failed", {
      kind: "session",
      run: RUN,
      machine: MACHINE,
      harness: "claude",
      status: "failed",
      exit: "1",
      duration: "5",
    })
    await w.memory.team.label(w.taskId, {
      set: { run: label("requested") },
    })
    const before = await thread(w)
    await w.runner.recover()
    const after = await thread(w)
    expect(after.message.labels.run).toBe(label("failed"))
    expect(after.replies).toEqual(before.replies)
  })

  it("leaves another machine's runs alone", async () => {
    const w = await setup({ mode: "exit" })
    await leftBehind(w, "running", "claude", "otherpc")
    await w.runner.recover()
    const t = await thread(w)
    expect(t.message.task?.state).toBe("claimed")
    expect(t.message.labels.wip).toBe("claude")
    expect(t.message.labels.run).toBe(label("running", "otherpc"))
    expect(replies(t, "session")).toEqual([])
  })
})

describe("draining before a restart (AB-78)", () => {
  async function anotherTask(w: World, key: string) {
    return (
      await w.memory.team.tasks.create("demo/work", {
        text: `Task ${key}`,
        labels: { key },
      })
    ).task.id
  }

  /** Ends the gated run on the main task as an agent would: hand off and release. */
  async function handOff(w: World) {
    await w.memory.team
      .as("claude")
      .reply(w.taskId, { text: "## Handoff", labels: { kind: "handoff" } })
    await w.memory.board.claims.release(w.taskId, "claude")
    writeFileSync(join(w.dir, "gate"), "")
  }

  it("waits for the run going to end, starts nothing new, and leaves requests for the next runner", async () => {
    const w = await setup({ mode: "gate", slots: 1 })
    const queued = await anotherTask(w, "DM-8")
    const late = await anotherTask(w, "DM-9")
    await w.runner.handle(await requestRun(w))
    await w.runner.handle(await requestRun(w, "r_aaaaaaaaaa", queued))
    await until(async () => replies(await thread(w), "run-status").length > 0)

    let drained = false
    const draining = w.runner.drain().then(() => (drained = true))
    expect(w.runner.state()).toMatchObject({
      draining: true,
      running: [RUN],
      waiting: [],
    })
    expect(
      await w.runner.handle(await requestRun(w, "r_bbbbbbbbbb", late))
    ).toBe("ignored")
    await new Promise((r) => setTimeout(r, 100))
    expect(drained).toBe(false)

    await handOff(w)
    await draining
    expect(replies(await thread(w), "session")[0].labels.status).toBe(
      "finished"
    )
    for (const [id, run] of [
      [queued, "r_aaaaaaaaaa"],
      [late, "r_bbbbbbbbbb"],
    ] as const) {
      const t = await thread(w, id)
      expect(replies(t, "run-status")).toEqual([])
      expect(t.message.labels.run).toBe(`requested:${MACHINE}/claude:${run}`)
      expect(t.message.task?.state).toBe("ready")
    }
    await w.runner.stop()

    // The restarted runner picks both up (one slot: one runs, one waits for it).
    w.runner = w.newRunner()
    await w.runner.recover()
    const { running, waiting } = w.runner.state()
    expect([...running, ...waiting].sort()).toEqual([
      "r_aaaaaaaaaa",
      "r_bbbbbbbbbb",
    ])
  })

  it("stops the runs at once when stop() comes during a drain", async () => {
    const w = await setup({ mode: "silent" })
    await w.runner.handle(await requestRun(w))
    await until(async () => replies(await thread(w), "run-status").length > 0)
    const draining = w.runner.drain()
    await w.runner.stop("the runner was stopped at once")
    await draining

    const t = await thread(w)
    expect(t.message.task?.state).toBe("ready")
    const [session] = replies(t, "session")
    expect(session.labels.status).toBe("stopped")
    expect(session.text).toContain("the runner was stopped at once")
    // stop() again (as main does after the drain) changes nothing.
    await w.runner.stop()
    expect(replies(await thread(w), "session")).toHaveLength(1)
  })

  it("finishes a drain at once when no run is going", async () => {
    const w = await setup({ mode: "exit" })
    await w.runner.drain()
    expect(w.runner.state()).toMatchObject({ draining: true, running: [] })
  })
})

describe("machineShuttingDown (AB-78)", () => {
  const answer = (output: string) => async () => ({ code: 0, output })
  const fails = async () => {
    throw new Error("ENOENT")
  }
  const hangs = () => new Promise<never>(() => {})

  it("is true only when systemd says the system is stopping", async () => {
    for (const underSystemd of [true, false]) {
      expect(
        await machineShuttingDown(answer("stopping\n"), { underSystemd })
      ).toBe(true)
      expect(
        await machineShuttingDown(answer("running\n"), { underSystemd })
      ).toBe(false)
      expect(
        await machineShuttingDown(answer("degraded\n"), { underSystemd })
      ).toBe(false)
    }
  })

  it("errs toward stopping at once under systemd when systemctl fails or doesn't answer", async () => {
    const opts = { timeoutMs: 20 }
    expect(
      await machineShuttingDown(fails, { ...opts, underSystemd: true })
    ).toBe(true)
    expect(
      await machineShuttingDown(hangs, { ...opts, underSystemd: true })
    ).toBe(true)
    expect(
      await machineShuttingDown(fails, { ...opts, underSystemd: false })
    ).toBe(false)
    expect(
      await machineShuttingDown(hangs, { ...opts, underSystemd: false })
    ).toBe(false)
  })
})
