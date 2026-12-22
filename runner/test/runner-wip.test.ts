import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  ADMIN,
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

describe("the WIP limit (AB-116)", () => {
  /** A second task in the demo queue, in `area`, held by codex unless `claim` is false. */
  async function busyTask(
    w: World,
    area = "ui",
    labels: Record<string, string> = {},
    claim = true
  ) {
    const { task } = await w.memory.team.tasks.create("demo/work", {
      text: "Busy work in the same area",
      labels: { key: "DM-8", area, ...labels },
    })
    if (claim) await w.memory.board.claims.claim(task.id, "codex", 3600)
    return task.id
  }

  async function overrideRun(w: World, run = RUN) {
    await w.memory.team.label(w.taskId, {
      set: { run: `requested:${MACHINE}/claude:${run}` },
    })
    return w.memory.team.as(ADMIN).reply(w.taskId, {
      text: `Run requested on ${MACHINE} with claude, started anyway while its area is busy`,
      labels: {
        kind: "run",
        run,
        machine: MACHINE,
        harness: "claude",
        mode: "implement",
        override: "area",
      },
    })
  }

  it("queues an implement request behind a task in flight in its area, says so once, and starts it when the area frees", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    const busy = await busyTask(w)
    const request = await requestRun(w)
    expect(await w.runner.handle(request)).toBe("held")
    expect(w.runner.state()).toMatchObject({ held: [RUN], waiting: [] })
    let t = await thread(w)
    expect(t.message.labels.run).toBe(`queued:${MACHINE}/claude:${RUN}`)
    expect(t.message.task?.state).toBe("ready")
    expect(
      replies(t, "run-status").map((r) => [
        r.labels.status,
        r.labels.behind,
        r.text,
      ])
    ).toEqual([
      [
        "queued",
        "DM-8",
        `Queued behind DM-8 (area ui). ${MACHINE} starts this run once DM-8 is no longer in flight.`,
      ],
    ])

    // Still busy: nothing new is said, nothing starts.
    await w.runner.recheckHeld()
    t = await thread(w)
    expect(replies(t, "run-status")).toHaveLength(1)
    expect(existsSync(join(w.dir, "prompt.json"))).toBe(false)

    await w.memory.board.claims.release(busy, "codex")
    await w.runner.recheckHeld()
    await w.runner.idle()
    t = await thread(w)
    expect(w.runner.state()).toMatchObject({ held: [] })
    expect(
      replies(t, "run-status")
        .slice(0, 2)
        .map((r) => r.labels.status)
    ).toEqual(["queued", "started"])
    expect(replies(t, "session")[0].labels.status).toBe("finished")
  })

  it("checks queued runs again on its own while it follows the board", async () => {
    const w = await setup({
      mode: "exit",
      taskLabels: { area: "ui" },
      runner: { areaCheckMs: 50 },
    })
    const busy = await busyTask(w)
    const following = w.runner.start()
    await new Promise((r) => setTimeout(r, 100))
    await requestRun(w)
    await until(async () =>
      replies(await thread(w), "run-status").some(
        (r) => r.labels.status === "queued"
      )
    )
    await w.memory.board.claims.release(busy, "codex")
    await until(async () => replies(await thread(w), "session").length > 0)
    await w.runner.stop()
    await following
  })

  it("starts at once when the other in-flight task is in another area, or the task has none", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    await busyTask(w, "protocol")
    expect(await w.runner.handle(await requestRun(w))).toBe("queued")
    await w.runner.idle()
    expect(replies(await thread(w), "session")).toHaveLength(1)
  })

  it("counts a live run and an open review PR as in flight, and a merged or closed one not", async () => {
    const prOpen = vi.fn(async (url: string) => url.endsWith("/1"))
    const w = await setup({
      mode: "exit",
      taskLabels: { area: "ui" },
      runner: { prOpen },
    })
    const review = await busyTask(
      w,
      "ui",
      { stage: "review", pr: "https://github.com/example-org/demo/pull/1" },
      false
    )
    expect(await w.runner.handle(await requestRun(w))).toBe("held")
    expect(prOpen).toHaveBeenCalledWith(
      "https://github.com/example-org/demo/pull/1"
    )

    // The PR merged: the run starts.
    await w.memory.team.label(review, {
      set: { pr: "https://github.com/example-org/demo/pull/2" },
    })
    await w.runner.recheckHeld()
    await w.runner.idle()
    expect(replies(await thread(w), "session")).toHaveLength(1)
  })

  it("counts a review PR it can't ask GitHub about as open", async () => {
    const w = await setup({
      mode: "exit",
      taskLabels: { area: "ui" },
      runner: { prOpen: async () => null },
    })
    await busyTask(
      w,
      "ui",
      { stage: "review", pr: "https://github.com/example-org/demo/pull/3" },
      false
    )
    expect(await w.runner.handle(await requestRun(w))).toBe("held")
  })

  it("names the new blocker when the first one ends and another is in flight", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    const first = await busyTask(w)
    await w.runner.handle(await requestRun(w))
    const { task: second } = await w.memory.team.tasks.create("demo/work", {
      text: "More work in the area",
      labels: { key: "DM-9", area: "ui" },
    })
    await w.memory.board.claims.claim(second.id, "grok", 3600)
    await w.memory.board.claims.release(first, "codex")
    await w.runner.recheckHeld()
    const t = await thread(w)
    expect(replies(t, "run-status").map((r) => r.labels.behind)).toEqual([
      "DM-8",
      "DM-9",
    ])
    expect(t.message.labels.run).toBe(`queued:${MACHINE}/claude:${RUN}`)
  })

  it("names a blocker again when it comes back after another one", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    const first = await busyTask(w)
    await w.runner.handle(await requestRun(w))
    const { task: second } = await w.memory.team.tasks.create("demo/work", {
      text: "More work in the area",
      labels: { key: "DM-9", area: "ui" },
    })
    await w.memory.board.claims.claim(second.id, "grok", 3600)
    await w.memory.board.claims.release(first, "codex")
    await w.runner.recheckHeld()
    await w.memory.board.claims.claim(first, "codex", 3600)
    await w.memory.board.claims.release(second.id, "grok")
    await w.runner.recheckHeld()
    expect(
      replies(await thread(w), "run-status").map((r) => r.labels.behind)
    ).toEqual(["DM-8", "DM-9", "DM-8"])
  })

  it("holds a request when the area can't be read, and decides on a later look", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    const busy = await busyTask(w)
    vi.spyOn(w.memory.board, "openTasks").mockRejectedValueOnce(
      new Error("board unreachable")
    )
    expect(await w.runner.handle(await requestRun(w))).toBe("held")
    let t = await thread(w)
    expect(w.runner.state()).toMatchObject({ held: [RUN], waiting: [] })
    expect(t.message.labels.run).toBe(`requested:${MACHINE}/claude:${RUN}`)
    expect(replies(t, "run-status")).toEqual([])
    expect(replies(t, "session")).toEqual([])

    // The next look works and finds the area busy: queued behind it.
    await w.runner.recheckHeld()
    t = await thread(w)
    expect(t.message.labels.run).toBe(`queued:${MACHINE}/claude:${RUN}`)
    expect(replies(t, "run-status").map((r) => r.labels.behind)).toEqual([
      "DM-8",
    ])
    expect(replies(t, "session")).toEqual([])

    await w.memory.board.claims.release(busy, "codex")
    await w.runner.recheckHeld()
    await w.runner.idle()
    expect(replies(await thread(w), "session")).toHaveLength(1)
  })

  it("starts a request held after a failed look once a look finds its area free", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    vi.spyOn(w.memory.board, "openTasks").mockRejectedValueOnce(
      new Error("board unreachable")
    )
    expect(await w.runner.handle(await requestRun(w))).toBe("held")
    await w.runner.recheckHeld()
    await w.runner.idle()
    const t = await thread(w)
    expect(w.runner.state()).toMatchObject({ held: [] })
    expect(
      replies(t, "run-status").some((r) => r.labels.status === "queued")
    ).toBe(false)
    expect(replies(t, "session")).toHaveLength(1)
  })

  it("refuses a reply with a mismatched label after retrying a failed area read", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    const request = await requestRun(w)
    const previous = `finished:${MACHINE}/claude:r_1111111111`
    await w.memory.team.label(w.taskId, { set: { run: previous } })
    vi.spyOn(w.memory.board, "openTasks").mockRejectedValueOnce(
      new Error("board unreachable")
    )
    expect(await w.runner.handle(request)).toBe("held")
    await w.runner.recheckHeld()
    const t = await thread(w)
    expect(w.runner.state()).toMatchObject({ held: [] })
    expect(t.message.labels.run).toBe(previous)
    expect(replies(t, "run-status")).toMatchObject([
      { labels: { status: "refused", run: RUN } },
    ])
    expect(replies(t, "session")).toEqual([])
  })

  it("queues a reply whose label arrives just after the first queue write fails", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    const busy = await busyTask(w)
    const request = await requestRun(w)
    const label = `requested:${MACHINE}/claude:${RUN}`
    await w.memory.team.label(w.taskId, { unset: ["run"] })
    const { board } = w.memory
    const labelIf = board.labelIf.bind(board)
    vi.spyOn(board, "labelIf").mockImplementationOnce(async (...args) => {
      const result = await labelIf(...args)
      expect(result).toBe(false)
      await w.memory.team.label(w.taskId, { set: { run: label } })
      return result
    })
    expect(await w.runner.handle(request)).toBe("held")
    await w.runner.recheckHeld()
    expect(
      replies(await thread(w), "run-status").map((r) => r.labels.status)
    ).toEqual(["queued"])
    await w.memory.board.claims.release(busy, "codex")
    await w.runner.recheckHeld()
    await w.runner.idle()
    expect(replies(await thread(w), "session")).toHaveLength(1)
  })

  it("looks at the area again when a request that waited for a slot gets one", async () => {
    const w = await setup({
      mode: "gate",
      slots: 1,
      taskLabels: { area: "ui" },
    })
    const { task: other } = await w.memory.team.tasks.create("demo/work", {
      text: "Work in another area",
      labels: { key: "DM-10", area: "protocol" },
    })
    await w.runner.handle(await requestRun(w, "r_aaaaaaaaaa", other.id))
    await until(async () =>
      replies(await thread(w, other.id), "run-status").some(
        (r) => r.labels.status === "started"
      )
    )
    expect(await w.runner.handle(await requestRun(w))).toBe("queued")
    expect(w.runner.state()).toMatchObject({
      running: ["r_aaaaaaaaaa"],
      waiting: [RUN],
    })

    // The area fills while the request waits for the slot.
    const busy = await busyTask(w)
    await w.memory.team
      .as("claude")
      .reply(other.id, { text: "## Handoff", labels: { kind: "handoff" } })
    await w.memory.board.claims.release(other.id, "claude")
    writeFileSync(join(w.dir, "gate"), "")
    await until(async () =>
      replies(await thread(w), "run-status").some(
        (r) => r.labels.status === "queued"
      )
    )
    await w.runner.idle()
    let t = await thread(w)
    expect(w.runner.state()).toMatchObject({ held: [RUN], running: [] })
    expect(t.message.labels.run).toBe(`queued:${MACHINE}/claude:${RUN}`)
    expect(
      replies(t, "run-status").map((r) => [r.labels.status, r.labels.behind])
    ).toEqual([["queued", "DM-8"]])
    expect(replies(t, "session")).toEqual([])

    await w.memory.board.claims.release(busy, "codex")
    await w.runner.recheckHeld()
    await until(async () =>
      replies(await thread(w), "run-status").some(
        (r) => r.labels.status === "started"
      )
    )
    t = await thread(w)
    expect(t.message.labels.run).toMatch(/^running:/)
    await w.runner.stop()
  })

  it("never queues a review", async () => {
    const w = await setup({
      mode: "exit",
      taskLabels: { area: "ui", stage: "review", review: "agent" },
      runner: {
        checkGitHubCli: async () => ({ ok: true, message: "authenticated" }),
      },
    })
    await busyTask(w)
    await w.memory.team.as("codex").reply(w.taskId, {
      text: "## Handoff",
      labels: { kind: "handoff" },
    })
    const openTasks = vi.spyOn(w.memory.board, "openTasks")
    const request = await requestRun(w, RUN, w.taskId, ADMIN, "review")
    expect(await w.runner.handle(request)).toBe("queued")
    await w.runner.idle()
    const t = await thread(w)
    expect(openTasks).not.toHaveBeenCalled()
    expect(
      replies(t, "run-status").some((r) => r.labels.status === "queued")
    ).toBe(false)
    expect(t.message.labels.run).not.toMatch(/^queued:/)
  })

  it("starts a request an admin started anyway, whatever the area, and names the task in flight", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    const pr = "https://github.com/example-org/demo/pull/3"
    await busyTask(w, "ui", { pr })
    expect(await w.runner.handle(await overrideRun(w))).toBe("queued")
    await w.runner.idle()
    // The brief says what to keep clear of (AB-111).
    expect(readFileSync(join(w.dir, "prompt.json"), "utf8")).toContain(
      `an admin started this while DM-8 (${pr}) is in flight in area \`ui\`. Keep clear of that PR's files`
    )
    const t = await thread(w)
    expect(replies(t, "run-status")[0].labels.status).toBe("started")
    expect(
      replies(t, "run-status").some((r) => r.labels.status === "queued")
    ).toBe(false)
    expect(replies(t, "session")).toHaveLength(1)
  })

  it("still warns about the area when the Start-anyway lookup fails", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    await busyTask(w, "ui", {
      pr: "https://github.com/example-org/demo/pull/3",
    })
    const request = await overrideRun(w)
    vi.spyOn(w.memory.board, "openTasks").mockRejectedValue(new Error("down"))
    expect(await w.runner.handle(request)).toBe("queued")
    await w.runner.idle()
    const prompt = readFileSync(join(w.dir, "prompt.json"), "utf8")
    expect(prompt).toContain("may be in flight")
    expect(prompt).toContain("keep clear of that PR's files")
  })

  it("drops a queued run that Start anyway replaced, and starts the new one", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    await busyTask(w)
    await w.runner.handle(await requestRun(w))
    const NEW = "r_bbbbbbbbbb"
    expect(await w.runner.handle(await overrideRun(w, NEW))).toBe("queued")
    await w.runner.idle()
    await w.runner.recheckHeld()
    const t = await thread(w)
    expect(w.runner.state()).toMatchObject({ held: [] })
    expect(replies(t, "session").map((r) => r.labels.run)).toEqual([NEW])
  })

  it("leaves a queued run queued when it drains, and the next runner queues it again without a second status", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    const busy = await busyTask(w)
    await w.runner.handle(await requestRun(w))
    await w.runner.drain()
    expect(w.runner.state()).toMatchObject({ held: [] })
    expect((await thread(w)).message.labels.run).toBe(
      `queued:${MACHINE}/claude:${RUN}`
    )
    await w.runner.stop()

    w.runner = w.newRunner()
    await w.runner.recover()
    expect(w.runner.state()).toMatchObject({ held: [RUN] })
    expect(replies(await thread(w), "run-status")).toHaveLength(1)

    // The area frees while it's off: on start it goes straight back to requested and runs.
    await w.runner.stop()
    await w.memory.board.claims.release(busy, "codex")
    w.runner = w.newRunner()
    await w.runner.recover()
    await w.runner.idle()
    expect(replies(await thread(w), "session")[0].labels.status).toBe(
      "finished"
    )
  })

  it("drops a queued run whose task closed, and leaves no live label on it", async () => {
    const w = await setup({ mode: "exit", taskLabels: { area: "ui" } })
    await busyTask(w)
    await w.runner.handle(await requestRun(w))
    await w.memory.team.tasks.cancel(w.taskId, "called off")
    await w.runner.recheckHeld()
    const t = await thread(w)
    expect(w.runner.state()).toMatchObject({ held: [] })
    expect(t.message.labels.run).toBe(`cancelled:${MACHINE}/claude:${RUN}`)
  })
})
