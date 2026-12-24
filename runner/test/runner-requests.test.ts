import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { policyText } from "@ab-runner/protocol/runs/policy"
import { describe, expect, it } from "vitest"
import { antigravityAdapter } from "../src/harness/antigravity"
import { claudeAdapter } from "../src/harness/claude"
import { codexAdapter } from "../src/harness/codex"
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
} from "./helpers/runner-world"

registerRunnerCleanup()

describe("which requests run, and when", () => {
  it("acts once on a request handled twice at the same time", async () => {
    const w = await setup({ mode: "exit" })
    const request = await requestRun(w)
    await expect(
      Promise.all([w.runner.handle(request), w.runner.handle(request)])
    ).resolves.toEqual(["queued", "ignored"])
    await w.runner.idle()
  })

  it("starts nothing while the task's question is open", async () => {
    const w = await setup({ mode: "exit" })
    await w.memory.team.label(w.taskId, { set: { stage: "question" } })
    expect(await w.runner.handle(await requestRun(w))).toBe("queued")
    await w.runner.idle()
    const t = await thread(w)
    expect(
      replies(t, "run-status").map((r) => [r.labels.status, r.text])
    ).toEqual([
      [
        "refused",
        "Not started: This task waits for a person's answer to its question. Don't claim it until it's answered.",
      ],
    ])
    expect(t.message.task?.state).toBe("ready")
    expect(t.message.labels.stage).toBe("question")
    expect(existsSync(join(w.dir, "prompt.json"))).toBe(false)
  })

  it("refuses a request written with a harness profile, once", async () => {
    const w = await setup({ mode: "exit" })
    const forged = await requestRun(w, RUN, w.taskId, "claude")
    expect(await w.runner.handle(forged)).toBe("refused")
    expect(await w.runner.handle(forged)).toBe("ignored")
    await w.runner.idle()
    const t = await thread(w)
    expect(
      replies(t, "run-status").map((r) => [r.labels.status, r.text])
    ).toEqual([
      [
        "refused",
        "Not started: run requests are taken only from an admin, through the board app or their own login.",
      ],
    ])
    expect(t.message.task?.state).toBe("ready")
    // AB-107: a refused implement request no longer shows as requested.
    expect(t.message.labels.run).toBe(`cancelled:${MACHINE}/claude:${RUN}`)
    expect(existsSync(join(w.dir, "prompt.json"))).toBe(false)
  })

  it("cancels an implement request for a harness the machine doesn't enable", async () => {
    const w = await setup({ mode: "exit" })
    await w.memory.team.label(w.taskId, {
      set: { run: `requested:${MACHINE}/codex:${RUN}` },
    })
    const request = await w.memory.team.as(ADMIN).reply(w.taskId, {
      text: `Run requested on ${MACHINE} with codex`,
      labels: {
        kind: "run",
        run: RUN,
        machine: MACHINE,
        harness: "codex",
        mode: "implement",
      },
    })
    expect(await w.runner.handle(request)).toBe("refused")
    await w.runner.idle()
    const t = await thread(w)
    expect(replies(t, "run-status").map((r) => r.labels.status)).toEqual([
      "refused",
    ])
    expect(t.message.labels.run).toBe(`cancelled:${MACHINE}/codex:${RUN}`)
    expect(t.message.task?.state).toBe("ready")
  })

  it("takes a request once, however often it arrives", async () => {
    const w = await setup({ mode: "exit" })
    const request = await requestRun(w)
    expect(await w.runner.handle(request)).toBe("queued")
    expect(await w.runner.handle(request)).toBe("ignored")
    await w.runner.idle()
    expect(replies(await thread(w), "session")).toHaveLength(1)
  })

  it("drops a request whose label says it was cancelled", async () => {
    const w = await setup({ mode: "exit" })
    const request = await requestRun(w)
    await w.memory.team.label(w.taskId, {
      set: { run: `cancelled:${MACHINE}/claude:${RUN}` },
    })
    await w.runner.handle(request)
    await w.runner.idle()
    const t = await thread(w)
    expect(replies(t, "run-status")).toEqual([])
    expect(t.message.task?.state).toBe("ready")
  })

  it("does not refuse an already started request replayed after its label moved on", async () => {
    const w = await setup({ mode: "exit" })
    const request = await requestRun(w)
    await w.runner.handle(request)
    await w.runner.idle()
    const statuses = replies(await thread(w), "run-status")
    await w.runner.stop()
    const next = `requested:${MACHINE}/${w.harness}:r_1111111111`
    await w.memory.team.label(w.taskId, { set: { run: next } })
    w.runner = w.newRunner()
    await w.runner.handle(request)
    await w.runner.idle()
    const t = await thread(w)
    expect(t.message.labels.run).toBe(next)
    expect(replies(t, "run-status")).toEqual(statuses)
    expect(replies(t, "session")).toHaveLength(1)
  })

  it("starts one only when a slot is free", async () => {
    const w = await setup({ mode: "gate", slots: 1 })
    const second = (
      await w.memory.team.tasks.create("demo/work", {
        text: "Another task",
        labels: { key: "DM-8" },
      })
    ).task
    await w.runner.handle(await requestRun(w))
    await w.runner.handle(await requestRun(w, "r_aaaaaaaaaa", second.id))
    await until(async () => replies(await thread(w), "run-status").length > 0)
    expect(w.runner.state()).toMatchObject({
      slots: 1,
      free: 0,
      running: [RUN],
      waiting: ["r_aaaaaaaaaa"],
    })
    expect((await thread(w, second.id)).message.task?.state).toBe("ready")

    writeFileSync(join(w.dir, "gate"), "") // both fake runs pass the gate once it exists
    await w.memory.team
      .as("claude")
      .reply(w.taskId, { text: "## Handoff", labels: { kind: "handoff" } })
    await w.memory.board.claims.release(w.taskId, "claude")
    // The first run ends; the second takes its slot.
    await until(async () => replies(await thread(w), "session").length > 0)
    await until(
      async () => replies(await thread(w, second.id), "run-status").length > 0
    )
    expect(
      replies(await thread(w, second.id), "run-status")[0].labels.status
    ).toBe("started")
    expect(w.runner.state()).toMatchObject({
      free: 0,
      running: ["r_aaaaaaaaaa"],
      waiting: [],
    })
  })

  it("on start, picks up a request made while it was off", async () => {
    const w = await setup({ mode: "exit" })
    await requestRun(w)
    await w.runner.recover()
    await w.runner.idle()
    expect(replies(await thread(w), "session")[0].labels.status).toBe(
      "finished"
    )
  })

  it("follows the board for new requests", async () => {
    const w = await setup({ mode: "exit" })
    const following = w.runner.start()
    await new Promise((r) => setTimeout(r, 100))
    await requestRun(w)
    await until(async () => replies(await thread(w), "session").length > 0)
    await w.runner.stop()
    await following
    expect(replies(await thread(w), "session")[0].labels.status).toBe(
      "finished"
    )
  })

  it("publishes the enabled Antigravity catalog on the machine heartbeat", async () => {
    const adapter = antigravityAdapter()
    adapter.models = async () => ({ "gemini-4-neon": ["low", "high"] })
    const w = await setup({
      mode: "exit",
      slots: 2,
      runner: { adapters: [adapter], harnesses: ["antigravity"] },
    })
    const following = w.runner.start()
    try {
      await until(async () => {
        const threads = await w.memory.team.threads({
          channel: "agent-board/projects",
        })
        const machine = threads.threads.find(
          (t) => t.message.labels?.machine === MACHINE
        )
        return (
          machine?.message.labels?.["models-antigravity"] ===
          "gemini-4-neon:low,high"
        )
      })
    } finally {
      await w.runner.stop()
      await following
    }
  })

  it("logs masked diagnostics for failed local and SSH catalog probes", async () => {
    const adapters = [claudeAdapter(), codexAdapter(), antigravityAdapter()]
    const logs: string[] = []
    const token = `sk-ant-${"a".repeat(28)}`
    for (const adapter of adapters)
      adapter.models = async () => {
        throw new Error(
          `\x1b[31mProbe denied\x1b[0m\nAuthorization: Bearer ${token}`
        )
      }
    const w = await setup({
      mode: "exit",
      slots: 2,
      runner: {
        adapters,
        harnesses: adapters.map((adapter) => adapter.name),
        remoteAdapters: [adapters[0]],
        discoverEndpoint: {
          remote: async () => {
            throw new Error("Connection refused")
          },
        },
        log: (line) => logs.push(line),
      },
    })
    const following = w.runner.start()
    try {
      await until(async () =>
        logs.includes(
          "Model discovery failed for claude on remote: Connection refused"
        )
      )
      for (const adapter of adapters)
        expect(logs).toContain(
          `Model discovery failed for ${adapter.name}: Probe denied Authorization: Bearer [masked]`
        )
    } finally {
      await w.runner.stop()
      await following
    }
  })

  it("heartbeats without an empty models label for a disabled harness (AB-123)", async () => {
    const adapter = antigravityAdapter()
    adapter.models = async () => ({ "gemini-4-neon": ["low", "high"] })
    const w = await setup({
      mode: "exit",
      slots: 2,
      runner: { adapters: [adapter], harnesses: ["claude"] },
    })
    const following = w.runner.start()
    try {
      await until(async () => {
        const threads = await w.memory.team.threads({
          channel: "agent-board/projects",
        })
        const machine = threads.threads.find(
          (t) => t.message.labels?.machine === MACHINE
        )
        return (
          !!machine?.message.labels?.seen &&
          machine.message.labels["models-antigravity"] === undefined
        )
      })
    } finally {
      await w.runner.stop()
      await following
    }
  })

  it("never starts a run from the label alone", async () => {
    const w = await setup({ mode: "exit" })
    await w.memory.team.label(w.taskId, {
      set: { run: `requested:${MACHINE}/claude:${RUN}` },
    })
    await w.runner.recover()
    await w.runner.idle()
    const t = await thread(w)
    expect(t.replies).toEqual([])
    expect(t.message.task?.state).toBe("ready")
  })

  describe("orchestrator profile under direct-home, over the board feed (ABR-15)", () => {
    const post = async (
      w: Awaited<ReturnType<typeof setup>>,
      label: string,
      mode: "implement" | "review" = "review"
    ) => {
      await w.memory.team.as(ADMIN).post("agent-board/projects", {
        text: policyText({ dispatch: "direct-home" }),
        labels: { kind: "policy" },
      })
      await w.memory.team.label(w.taskId, { set: { run: label } })
      await w.memory.team.as("orchestrator").reply(w.taskId, {
        text: `Run requested on ${MACHINE} with ${w.harness}`,
        labels: {
          kind: "run",
          run: RUN,
          machine: MACHINE,
          harness: w.harness,
          mode,
        },
      })
    }

    it("starts a request whose run label is well formed", async () => {
      const w = await setup({ mode: "exit" })
      const following = w.runner.start()
      try {
        await new Promise((r) => setTimeout(r, 100))
        await post(w, `requested:${MACHINE}/${w.harness}:${RUN}`, "implement")
        await until(
          async () => replies(await thread(w), "run-status").length > 0
        )
        expect(replies(await thread(w), "run-status")[0].labels.status).toBe(
          "started"
        )
      } finally {
        await w.runner.stop()
        await following
      }
    })

    it.each([false, true])(
      "answers reply-before-label dispatch with a previous run label (busy area: %s)",
      async (busy) => {
        const previous = `finished:${MACHINE}/claude:r_1111111111`
        const w = await setup({
          mode: "exit",
          taskLabels: { area: "ui", run: previous },
        })
        if (busy) {
          const { task } = await w.memory.team.tasks.create("demo/work", {
            text: "Other work",
            labels: { key: "DM-8", area: "ui" },
          })
          await w.memory.board.claims.claim(task.id, "codex", 3600)
        }
        await w.memory.team.as(ADMIN).post("agent-board/projects", {
          text: policyText({ dispatch: "direct-home" }),
          labels: { kind: "policy" },
        })
        // The feed delivers the reply while the previous run's label is still set.
        const following = w.runner.start()
        try {
          await new Promise((r) => setTimeout(r, 100))
          const request = await w.memory.team
            .as("orchestrator")
            .reply(w.taskId, {
              text: "Run requested",
              labels: {
                kind: "run",
                run: RUN,
                machine: MACHINE,
                harness: w.harness,
                mode: "implement",
              },
            })
          await until(
            async () => replies(await thread(w), "run-status").length > 0
          )
          await w.runner.idle()
          const t = await thread(w)
          const [status, ...more] = replies(t, "run-status")
          expect(more).toEqual([])
          expect(status.labels).toMatchObject({ status: "refused", run: RUN })
          expect(status.text).toContain(
            "reply may have arrived before the label was set"
          )
          expect(t.message.labels.run).toBe(previous)
          expect(t.message.task?.state).toBe("ready")
          // The label written late and replayed reply cannot silently revive the refused run.
          await w.memory.team.label(w.taskId, {
            set: { run: `requested:${MACHINE}/${w.harness}:${RUN}` },
          })
          expect(await w.runner.handle(request)).toBe("ignored")
          await w.runner.idle()
          expect(replies(await thread(w), "run-status")).toHaveLength(1)
          expect(replies(await thread(w), "session")).toEqual([])
          expect(existsSync(join(w.dir, "prompt.json"))).toBe(false)
        } finally {
          await w.runner.stop()
          await following
        }
        // Recovery also honours the refusal instead of queueing the late label.
        w.runner = w.newRunner()
        await w.runner.recover()
        await w.runner.idle()
        const recovered = await thread(w)
        expect(recovered.message.labels.run).toBe(
          `cancelled:${MACHINE}/${w.harness}:${RUN}`
        )
        expect(replies(recovered, "run-status")).toHaveLength(1)
        expect(replies(recovered, "session")).toEqual([])
      }
    )

    it("answers a request whose run label has a slash for the colon, never silence", async () => {
      const w = await setup({ mode: "exit" })
      const following = w.runner.start()
      try {
        await new Promise((r) => setTimeout(r, 100))
        const malformed = `requested:${MACHINE}/${w.harness}/${RUN}`
        await post(w, malformed)
        await until(
          async () => replies(await thread(w), "run-status").length > 0
        )
        await w.runner.idle()
        const t = await thread(w)
        const [status, ...more] = replies(t, "run-status")
        expect(more).toEqual([])
        expect(status.labels).toMatchObject({ status: "refused", run: RUN })
        expect(status.text).toContain(malformed)
        expect(status.text).toContain(
          `requested:${MACHINE}/${w.harness}:${RUN}`
        )
        expect(replies(t, "session")).toEqual([])
        expect(existsSync(join(w.dir, "prompt.json"))).toBe(false)
      } finally {
        await w.runner.stop()
        await following
      }
    })

    it("answers a request on a task with no run label", async () => {
      const w = await setup({ mode: "exit" })
      await w.memory.team.as(ADMIN).post("agent-board/projects", {
        text: policyText({ dispatch: "direct-home" }),
        labels: { kind: "policy" },
      })
      const request = await w.memory.team.as("orchestrator").reply(w.taskId, {
        text: "Run requested",
        labels: {
          kind: "run",
          run: RUN,
          machine: MACHINE,
          harness: w.harness,
          mode: "review",
        },
      })
      expect(await w.runner.handle(request)).toBe("queued")
      await w.runner.idle()
      const [status] = replies(await thread(w), "run-status")
      expect(status.labels.status).toBe("refused")
      expect(status.text).toContain("has no run label")
    })
  })
})
