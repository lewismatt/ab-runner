import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { authorOf, RunnerBoard, sdkClaims } from "../src/board"
import type { ClaimStore, SavedClaim } from "../src/board/claims"
import {
  drainDeadlineMs,
  machineShuttingDown,
  SETTLE_GRACE_MS,
} from "../src/shutdown"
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
    state: "running" | "waiting" | "cancelled" | "stopped",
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

  it.each(["cancelled", "stopped"] as const)(
    "on start, frees a task whose run someone marked %s while the claim stayed (ABR-34)",
    async (state) => {
      const w = await setup({ mode: "exit" })
      await leftBehind(w, state)
      await w.runner.recover()
      await w.runner.recover()

      const t = await thread(w)
      expect(t.message.task?.state).toBe("ready")
      expect(t.message.labels.wip).toBeUndefined()
      expect(t.message.labels.run).toBe(label(state))
      const sessions = replies(t, "session")
      expect(sessions).toHaveLength(1)
      expect(sessions[0].labels.status).toBe(state)
      expect(sessions[0].text).toContain(`its label was set to ${state}`)
      expect(sessions[0].text).toContain("released the task")
    }
  )

  it.each(["a run it closed itself", "someone else's claim"] as const)(
    "on start, leaves the claim of %s alone when the run's label has ended",
    async (what) => {
      const w = await setup({ mode: "exit" })
      const closed = what === "a run it closed itself"
      await leftBehind(w, "stopped", closed ? "claude" : "codex")
      // An admin's Stop keeps the claim on purpose, and has its session reply.
      if (closed)
        await w.memory.board.reply(w.taskId, "Stopped", {
          kind: "session",
          run: RUN,
          status: "stopped",
        })
      await w.runner.recover()
      const t = await thread(w)
      expect(t.message.task?.state).toBe("claimed")
      expect(t.message.labels.wip).toBe(closed ? "claude" : "codex")
      expect(replies(t, "session")).toHaveLength(closed ? 1 : 0)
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

describe("drainDeadlineMs (ABR-26)", () => {
  it("reserves SETTLE_GRACE_MS before hard exit and never goes negative", () => {
    expect(drainDeadlineMs(105_000)).toBe(105_000 - SETTLE_GRACE_MS)
    expect(drainDeadlineMs(60_000)).toBe(60_000 - SETTLE_GRACE_MS)
    expect(drainDeadlineMs(SETTLE_GRACE_MS)).toBe(0)
    expect(drainDeadlineMs(30_000)).toBe(0)
  })
})

describe("ephemeral claim token recovery (ABR-26)", () => {
  const memoryClaimStore = (): ClaimStore & {
    entries: Map<string, SavedClaim>
  } => {
    const entries = new Map<string, SavedClaim>()
    const key = (task: string, harness: string) => `${task}\u0000${harness}`
    return {
      entries,
      get: async (task, harness) => entries.get(key(task, harness)) ?? null,
      put: async (task, harness, claim) => {
        entries.set(key(task, harness), claim)
      },
      delete: async (task, harness) => {
        entries.delete(key(task, harness))
      },
    }
  }

  it("releases a dead runner's claim using the saved proof and deletes it", async () => {
    const store = memoryClaimStore()
    const w = await setup({ mode: "exit" })
    const oldClaims = sdkClaims(w.memory.team, { store })
    expect(await oldClaims.claim(w.taskId, "claude", 3600)).toBe("ok")
    expect(store.entries.size).toBe(1)

    await w.memory.team.as("claude").label(w.taskId, {
      set: { wip: "claude", "wip-until": "2099-01-01T00:00:00.000Z" },
    })
    await w.memory.board.reply(w.taskId, "Started", {
      kind: "run-status",
      run: RUN,
      status: "started",
    })
    await w.memory.team.label(w.taskId, {
      set: { run: `waiting:${MACHINE}/claude:${RUN}` },
    })

    // Fresh RunnerBoard simulates a replacement instance with empty memory.
    const freshBoard = new RunnerBoard(w.memory.team, {
      profile: `runner-${MACHINE}`,
      claims: sdkClaims(w.memory.team, { store }),
    })
    // Swap the board on the replacement runner via a new Runner instance.
    const { Runner } = await import("../src/runner")
    const replacement = new Runner({
      board: freshBoard,
      machine: MACHINE,
      adapters: [],
      harnesses: ["claude"],
      appPrincipal: "board:client",
      team: "demo",
      acceptOwnUser: false,
      logDir: join(w.dir, "logs"),
      reposDir: join(w.dir, "repos"),
      leaseSeconds: 3600,
      renewMs: 60_000,
      idleMs: 60_000,
      killGraceMs: 500,
      prepareWorktree: async () => {},
    })
    await replacement.recover()

    const t = await thread(w)
    expect(t.message.task?.state).toBe("ready")
    expect(t.message.labels.wip).toBeUndefined()
    expect(t.message.labels.run).toBe(`stopped:${MACHINE}/claude:${RUN}`)
    expect(store.entries.size).toBe(0)
    const [session] = replies(t, "session")
    expect(session.labels.status).toBe("stopped")
    expect(session.text).toContain("released the task when it started again")
  })

  it("settles the run and never steals a live claim when the saved token is stale or lost", async () => {
    const store = memoryClaimStore()
    const w = await setup({ mode: "exit" })

    // Old claim saved, released, then a newer claim took over (higher epoch).
    const oldClaim = await w.memory.team
      .as("claude")
      .tasks.claim(w.taskId, { lease: 3600 })
    await store.put(w.taskId, "claude", {
      epoch: oldClaim.epoch,
      token: oldClaim.token,
      until: oldClaim.until,
    })
    await oldClaim.release()
    const liveClaim = await w.memory.team
      .as("claude")
      .tasks.claim(w.taskId, { lease: 3600 })

    await w.memory.team.as("claude").label(w.taskId, {
      set: { wip: "claude", "wip-until": "2099-01-01T00:00:00.000Z" },
    })
    await w.memory.board.reply(w.taskId, "Started", {
      kind: "run-status",
      run: RUN,
      status: "started",
    })
    await w.memory.team.label(w.taskId, {
      set: { run: `waiting:${MACHINE}/claude:${RUN}` },
    })

    const freshBoard = new RunnerBoard(w.memory.team, {
      profile: `runner-${MACHINE}`,
      claims: sdkClaims(w.memory.team, { store }),
    })
    const { Runner } = await import("../src/runner")
    const replacement = new Runner({
      board: freshBoard,
      machine: MACHINE,
      adapters: [],
      harnesses: ["claude"],
      appPrincipal: "board:client",
      team: "demo",
      acceptOwnUser: false,
      logDir: join(w.dir, "logs"),
      reposDir: join(w.dir, "repos"),
      leaseSeconds: 3600,
      renewMs: 60_000,
      idleMs: 60_000,
      killGraceMs: 500,
      prepareWorktree: async () => {},
    })
    await replacement.recover()

    const t = await thread(w)
    expect(t.message.task?.state).toBe("claimed")
    expect(t.message.task?.epoch).toBe(liveClaim.epoch)
    expect(t.message.labels.run).toBe(`stopped:${MACHINE}/claude:${RUN}`)
    expect(store.entries.size).toBe(0)
    const [session] = replies(t, "session")
    expect(session.labels.status).toBe("stopped")
    expect(session.text).toContain("claim token unavailable")
    await liveClaim.release()
  })

  it("settles the run and reports the unavailable token when no store entry exists", async () => {
    const store = memoryClaimStore()
    const w = await setup({ mode: "exit" })
    await w.memory.team.as("claude").tasks.claim(w.taskId, { lease: 3600 })
    await w.memory.team.as("claude").label(w.taskId, {
      set: { wip: "claude", "wip-until": "2099-01-01T00:00:00.000Z" },
    })
    await w.memory.board.reply(w.taskId, "Started", {
      kind: "run-status",
      run: RUN,
      status: "started",
    })
    await w.memory.team.label(w.taskId, {
      set: { run: `running:${MACHINE}/claude:${RUN}` },
    })

    const freshBoard = new RunnerBoard(w.memory.team, {
      profile: `runner-${MACHINE}`,
      claims: sdkClaims(w.memory.team, { store }),
    })
    const { Runner } = await import("../src/runner")
    const replacement = new Runner({
      board: freshBoard,
      machine: MACHINE,
      adapters: [],
      harnesses: ["claude"],
      appPrincipal: "board:client",
      team: "demo",
      acceptOwnUser: false,
      logDir: join(w.dir, "logs"),
      reposDir: join(w.dir, "repos"),
      leaseSeconds: 3600,
      renewMs: 60_000,
      idleMs: 60_000,
      killGraceMs: 500,
      prepareWorktree: async () => {},
    })
    await replacement.recover()

    const t = await thread(w)
    expect(t.message.task?.state).toBe("claimed")
    expect(t.message.labels.run).toBe(`stopped:${MACHINE}/claude:${RUN}`)
    const [session] = replies(t, "session")
    expect(session.labels.status).toBe("stopped")
    expect(session.text).toContain("claim token unavailable")
  })
})
