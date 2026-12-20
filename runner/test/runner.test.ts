import { startChat } from "./helpers/chat"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { describe, expect, it } from "vitest"
import { parseSessionEvent } from "@agent-board/protocol/runs/session-events"
import { authorOf } from "../src/board"
import { ClaimCommandError } from "../src/board/claims"
import { readWorktreeRecord } from "../src/web/files"
import { type TranscriptSink } from "../src/transcripts"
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

describe("a run, start to finish (§14.3)", () => {
  it("claims as the harness, starts the CLI with the prompt, logs events, and releases a claim left held", async () => {
    const w = await setup({ mode: "exit", env: { NODE_ENV: "production" } })
    expect(await w.runner.handle(await requestRun(w))).toBe("queued")
    await w.runner.idle()

    const t = await thread(w)
    expect(t.message.labels.run).toBe(`finished:${MACHINE}/claude:${RUN}`)
    expect(t.message.labels.wip).toBeUndefined()
    expect(t.message.task?.state).toBe("ready") // released, since the agent didn't hand off

    const [started] = replies(t, "run-status")
    expect(started.labels).toEqual({
      kind: "run-status",
      run: RUN,
      status: "started",
    })
    expect(authorOf(started).profile).toBe(`runner-${MACHINE}`)
    expect(started.text).toContain("dm-7-make-the-demo-work")

    const [session] = replies(t, "session")
    expect(session.labels).toMatchObject({
      kind: "session",
      run: RUN,
      machine: MACHINE,
      harness: "claude",
      status: "finished",
      exit: "0",
    })
    expect(session.text).toContain(
      "ended without a handoff, so the runner released the task"
    )

    // The claim was the harness's: the task's event trail names claude.
    const prompt = JSON.parse(readFileSync(join(w.dir, "prompt.json"), "utf8"))
    expect(prompt.type).toBe("user")
    expect(prompt.message.content).toContain("The runner holds the claim")
    expect(prompt.message.content).toContain("## DM-7 Make the demo work")
    expect(prompt.message.content).toContain(
      join(w.dir, "repos", "demo.wt", "claude", "dm-7-make-the-demo-work")
    )
    expect(prompt.message.content).toContain("on 3107")

    // Where it worked, for the Files view (AB-71).
    expect(
      readWorktreeRecord(join(w.dir, "logs"), RUN, join(w.dir, "repos"))
    ).toEqual({
      run: RUN,
      path: join(
        w.dir,
        "repos",
        "demo.wt",
        "claude",
        "dm-7-make-the-demo-work"
      ),
      branch: "dm-7-make-the-demo-work",
      baseRef: "origin/main",
      clone: join(w.dir, "repos", "demo"),
    })

    const childEnv = JSON.parse(readFileSync(join(w.dir, "env.json"), "utf8"))
    expect(childEnv.ANTHROPIC_API_KEY).toBeUndefined()
    expect(childEnv.RUNNER_SECRET).toBeUndefined()
    expect(childEnv.NODE_ENV).toBeUndefined()
    expect(childEnv).toMatchObject({
      AGENT_BOARD_RUN: RUN,
      AGENT_BOARD_TASK: w.taskId,
      AGENT_BOARD_DEV_PORT: "3107",
    })

    const events = readFileSync(join(w.dir, "logs", `${RUN}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => parseSessionEvent(l)!)
    expect(events.every((e) => e && e.run === RUN && e.v === 1)).toBe(true)
    const kinds = new Set(events.map((e) => e.type))
    expect([...kinds].sort()).toEqual([
      "file_change",
      "message",
      "status",
      "tool_call",
      "tool_result",
    ])
    expect(events[0]).toMatchObject({ type: "status", state: "started" })
    expect(events.at(-1)).toMatchObject({
      type: "status",
      state: "exited",
      exit: 0,
    })
  })

  it("leaves the task as the agent left it when it hands off and releases", async () => {
    const w = await setup({ mode: "gate" })
    await w.runner.handle(await requestRun(w))
    await until(async () => replies(await thread(w), "run-status").length > 0)
    // The agent hands off and releases, as the handoff prompt says.
    await w.memory.team
      .as("claude")
      .reply(w.taskId, { text: "## Handoff", labels: { kind: "handoff" } })
    await w.memory.team.as("claude").label(w.taskId, {
      set: { stage: "review" },
      unset: ["wip", "wip-until"],
    })
    expect(await w.memory.board.claims.release(w.taskId, "claude")).toBe("ok")
    writeFileSync(join(w.dir, "gate"), "")
    await w.runner.idle()

    const t = await thread(w)
    const [session] = replies(t, "session")
    expect(session.labels.status).toBe("finished")
    expect(session.text).not.toContain("without a handoff")
    expect(t.message.labels.stage).toBe("review")
    expect(t.message.labels.run).toBe(`finished:${MACHINE}/claude:${RUN}`)
    expect(replies(t, "run-status").map((r) => r.labels.status)).toEqual([
      "started",
    ])
  })

  it("says it's waiting for input when a turn ends with the task still claimed, and stops it when nothing more comes", async () => {
    const w = await setup({ mode: "replay", idleMs: 400 })
    await w.runner.handle(await requestRun(w))
    const waiting = await until(async () => {
      const t = await thread(w)
      return (
        replies(t, "run-status").find((r) => r.labels.status === "waiting") && t
      )
    })
    expect(waiting.message.labels.run).toBe(`waiting:${MACHINE}/claude:${RUN}`)
    expect(waiting.message.task?.state).toBe("claimed")
    await w.runner.idle()

    const t = await thread(w)
    expect(replies(t, "run-status").map((r) => r.labels.status)).toEqual([
      "started",
      "waiting",
      "stopped",
    ])
    const [session] = replies(t, "session")
    expect(session.labels.status).toBe("stopped")
    expect(session.text).toContain("no output for")
    expect(t.message.labels.run).toBe(`stopped:${MACHINE}/claude:${RUN}`)
    expect(t.message.task?.state).toBe("ready")
  })

  it("stops a run with no output for the set time, and reports it", async () => {
    const w = await setup({ mode: "silent", idleMs: 300 })
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()
    const t = await thread(w)
    expect(replies(t, "run-status").map((r) => r.labels.status)).toEqual([
      "started",
      "stopped",
    ])
    expect(replies(t, "session")[0].labels).toMatchObject({ status: "stopped" })
    expect(t.message.task?.state).toBe("ready")
  })

  it("stops the run when the claim is lost", async () => {
    const w = await setup({ mode: "silent", renewMs: 30 })
    await w.runner.handle(await requestRun(w))
    await until(async () => (await thread(w)).message.task?.state === "claimed")
    await w.memory.team.tasks.cancel(w.taskId, "called off by a person")
    await w.runner.idle()
    const t = await thread(w)
    const [session] = replies(t, "session")
    expect(session.labels.status).toBe("stopped")
    expect(session.text).toContain("the claim was lost")
    expect(t.message.task?.state).toBe("canceled")
  })

  it("renews sooner when the board grants a shorter lease than asked (AB-91)", async () => {
    // renewMs alone would renew once a minute; a board that grants 150 ms leases is renewed every 50 ms.
    const w = await setup({ mode: "silent", renewMs: 60_000, minRenewMs: 20 })
    const claims = w.memory.board.claims
    const renew = claims.renew.bind(claims)
    let renewals = 0
    claims.renew = async (...args) => (renewals++, renew(...args))
    claims.granted = () => new Date(Date.now() + 150).toISOString()
    await w.runner.handle(await requestRun(w))
    await until(async () => renewals >= 2, 5_000)
    expect((await thread(w)).message.task?.state).toBe("claimed")
  })

  it("keeps renewing after a renewal times out (AB-140)", async () => {
    const w = await setup({ mode: "silent", renewMs: 30, minRenewMs: 20 })
    const claims = w.memory.board.claims
    const renew = claims.renew.bind(claims)
    let renewals = 0
    claims.renew = async (...args) => {
      // The first two hang until the CLI call is killed.
      if (++renewals <= 2)
        throw new ClaimCommandError("vercel board tasks renew timed out")
      return renew(...args)
    }
    await w.runner.handle(await requestRun(w))
    await until(async () => renewals >= 4, 5_000)
    expect((await thread(w)).message.task?.state).toBe("claimed")
  })

  it("keeps wip-until ahead while a long run lives, and clears it at the end (AB-100)", async () => {
    const clock = { ms: Date.parse("2026-12-17T12:00:00.000Z") }
    const w = await setup({
      mode: "gate",
      renewMs: 25,
      runner: { now: () => new Date(clock.ms) },
    })
    const claims = w.memory.board.claims
    const renew = claims.renew.bind(claims)
    let renewals = 0
    claims.renew = async (...args) => (renewals++, renew(...args))
    await w.runner.handle(await requestRun(w))
    const wipUntil = async () => (await thread(w)).message.labels["wip-until"]
    await until(async () => (await wipUntil()) === "2026-12-17T14:00:00.000Z")

    // Past the claim's two hours: the heartbeat moves wip-until two hours on from now.
    clock.ms = Date.parse("2026-12-17T14:30:00.000Z")
    await until(async () => (await wipUntil()) === "2026-12-17T16:30:00.000Z")
    expect((await thread(w)).message.task?.state).toBe("claimed")

    // With more than an hour left, renewals leave it alone.
    clock.ms = Date.parse("2026-12-17T15:00:00.000Z")
    const before = renewals
    await until(async () => renewals >= before + 2)
    expect(await wipUntil()).toBe("2026-12-17T16:30:00.000Z")

    writeFileSync(w.env.FAKE_GATE, "exit")
    await w.runner.idle()
    const t = await thread(w)
    expect(t.message.labels.wip).toBeUndefined()
    expect(t.message.labels["wip-until"]).toBeUndefined()
  })

  it("doesn't restore wip-until when the agent settles between a renewal's read and its write (AB-100)", async () => {
    const clock = { ms: Date.parse("2026-12-17T12:00:00.000Z") }
    const w = await setup({
      mode: "gate",
      renewMs: 25,
      runner: { now: () => new Date(clock.ms) },
    })
    const { board, team } = w.memory
    const labelAs = board.labelAs.bind(board)
    let settled = false
    board.labelAs = async (harness, id, set, unset, expected) => {
      // The renewal has read the task as claimed; now the agent hands off, clearing its labels and the claim.
      if (set["wip-until"] && clock.ms > Date.parse("2026-12-17T13:00:00Z")) {
        settled = true
        const agent = team.as("claude")
        await agent.reply(id, {
          text: "handoff",
          labels: { kind: "handoff" },
        })
        await agent.label(id, { unset: ["wip", "wip-until"] })
        await board.claims.release(id, "claude")
      }
      return labelAs(harness, id, set, unset, expected)
    }
    await w.runner.handle(await requestRun(w))
    const wipUntil = async () => (await thread(w)).message.labels["wip-until"]
    await until(async () => (await wipUntil()) === "2026-12-17T14:00:00.000Z")

    clock.ms = Date.parse("2026-12-17T14:30:00.000Z")
    await until(async () => settled)
    writeFileSync(w.env.FAKE_GATE, "go")
    await w.runner.idle()
    expect((await thread(w)).message.labels["wip-until"]).toBeUndefined()
  })

  it("finishes after handoff without waiting for a stalled renewal thread read (AB-100)", async () => {
    const start = Date.parse("2026-12-17T12:00:00.000Z")
    const clock = { ms: start }
    const w = await setup({
      mode: "gate",
      renewMs: 25,
      runner: { now: () => new Date(clock.ms) },
    })
    const { board, team } = w.memory
    const releaseRead = Promise.withResolvers<void>()
    const read = board.thread.bind(board)
    let stalled = false
    board.thread = async (id) => {
      const snapshot = await read(id)
      if (clock.ms !== start && !stalled) {
        stalled = true
        await releaseRead.promise
      }
      return snapshot
    }

    try {
      await w.runner.handle(await requestRun(w))
      await until(async () => existsSync(w.env.FAKE_PROMPT_OUT))
      clock.ms = Date.parse("2026-12-17T14:30:00.000Z")
      await until(async () => stalled)

      const agent = team.as("claude")
      await agent.reply(w.taskId, {
        text: "handoff",
        labels: { kind: "handoff" },
      })
      await agent.label(w.taskId, { unset: ["wip", "wip-until"] })
      await board.claims.release(w.taskId, "claude")
      writeFileSync(w.env.FAKE_GATE, "go")
      await until(
        async () =>
          (await thread(w)).message.labels.run ===
          `finished:${MACHINE}/claude:${RUN}`,
        3000
      )
      await w.runner.idle()
      expect(replies(await thread(w), "session")[0]?.labels.status).toBe(
        "finished"
      )

      // A later claim by the same harness passes the wip fence. The old read
      // must not start a write even though its snapshot still shows a live claim.
      await agent.tasks.claim(w.taskId, { lease: 3600 })
      const nextExpiry = "2026-12-17T17:00:00.000Z"
      await agent.label(w.taskId, {
        set: { wip: "claude", "wip-until": nextExpiry },
      })
      releaseRead.resolve()
      await setImmediate()
      expect((await thread(w)).message.labels["wip-until"]).toBe(nextExpiry)
    } finally {
      releaseRead.resolve()
    }
  })

  it("doesn't wait on a stalled claim renewal to finish a run (AB-100)", async () => {
    const w = await setup({ mode: "gate", renewMs: 25 })
    const { board } = w.memory
    // The CLI that renews hangs: its promise never settles.
    let stalled = false
    board.claims.renew = () => ((stalled = true), new Promise(() => {}))
    await w.runner.handle(await requestRun(w))
    await until(async () => stalled)
    writeFileSync(w.env.FAKE_GATE, "exit")
    await Promise.race([
      w.runner.idle(),
      new Promise((_, no) =>
        setTimeout(() => no(new Error("run waited on the renewal")), 6_000)
      ),
    ])
    expect((await thread(w)).message.labels["wip-until"]).toBeUndefined()
  })

  it("refuses a task someone else holds", async () => {
    const w = await setup({ mode: "exit" })
    await w.memory.team.as("codex").tasks.claim(w.taskId, { lease: 3600 })
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()
    const t = await thread(w)
    // A held task's handoff prompt has no role to give, so the runner never claims.
    expect(replies(t, "run-status").map((r) => r.labels.status)).toEqual([
      "refused",
    ])
    expect(replies(t, "session")).toEqual([])
    expect(t.message.labels.run).toBe(`cancelled:${MACHINE}/claude:${RUN}`)
  })
})

describe("when the board or the disk fails partway (review of AB-64)", () => {
  const boom = () => {
    throw new Error("board unavailable")
  }

  it("gives the claim back and says so when a label write fails after the claim", async () => {
    const w = await setup({ mode: "exit" })
    const { board } = w.memory
    const labelAs = board.labelAs.bind(board)
    let calls = 0
    board.labelAs = async (...args) =>
      ++calls === 1 ? boom() : labelAs(...args)
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()

    const t = await thread(w)
    expect(t.message.task?.state).toBe("ready")
    expect(t.message.labels.wip).toBeUndefined()
    expect(t.message.labels.run).toBe(`failed:${MACHINE}/claude:${RUN}`)
    const statuses = replies(t, "run-status")
    expect(statuses.map((r) => r.labels.status)).toEqual(["refused"])
    expect(statuses[0].text).toContain("board unavailable")
    expect(replies(t, "session")).toEqual([])
    expect(existsSync(join(w.dir, "prompt.json"))).toBe(false) // the CLI never started
  })

  it("gives the claim back, and never renews it, when the log can't be written", async () => {
    const w = await setup({ mode: "exit", logDir: "not-a-folder", renewMs: 20 })
    writeFileSync(join(w.dir, "not-a-folder"), "") // a file where the log folder should be
    const { claims } = w.memory.board
    const renew = claims.renew.bind(claims)
    let renewals = 0
    claims.renew = async (...args) => (renewals++, renew(...args))
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()
    await new Promise((r) => setTimeout(r, 150))

    const t = await thread(w)
    expect(renewals).toBe(0)
    expect(t.message.task?.state).toBe("ready")
    expect(t.message.labels.wip).toBeUndefined()
    expect(t.message.labels.run).toBe(`failed:${MACHINE}/claude:${RUN}`)
    expect(replies(t, "run-status").map((r) => r.labels.status)).toEqual([
      "refused",
    ])
  })

  it("posts the session reply once when a board write fails while settling up", async () => {
    const w = await setup({ mode: "exit" })
    const { board } = w.memory
    const labelIf = board.labelIf.bind(board)
    board.labelIf = async (id, key, value, expected) =>
      value.startsWith("finished:") ? boom() : labelIf(id, key, value, expected)
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()

    const t = await thread(w)
    const sessions = replies(t, "session")
    expect(sessions).toHaveLength(1)
    expect(sessions[0].labels.status).toBe("finished")
    expect(replies(t, "run-status").map((r) => r.labels.status)).not.toContain(
      "stopped"
    )
    expect(t.message.task?.state).toBe("ready")
  })

  it("still records the session when the release fails", async () => {
    const w = await setup({ mode: "exit" })
    const { claims } = w.memory.board
    claims.release = async () => boom()
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()

    const t = await thread(w)
    const sessions = replies(t, "session")
    expect(sessions).toHaveLength(1)
    expect(sessions[0].labels.status).toBe("finished")
    expect(sessions[0].text).toContain("It ended without a handoff.")
    expect(t.message.labels.wip).toBeUndefined()
    expect(t.message.labels.run).toBe(`finished:${MACHINE}/claude:${RUN}`)
  })
})

describe("the transcript, when a run ends (AB-69)", () => {
  /** A store that fails its first `failures` uploads. */
  const store = (failures = 0) => {
    const saved = new Map<string, Buffer>()
    let calls = 0
    const sink: TranscriptSink = {
      name: "test store",
      async put(pathname, body) {
        if (++calls <= failures) throw new Error("store down")
        saved.set(pathname, body)
      },
      async *list() {},
      async delete() {},
    }
    return { sink, saved }
  }

  it("uploads the log and links the app's route from the session reply", async () => {
    const { sink, saved } = store()
    const w = await setup({ mode: "exit", transcriptSink: sink })
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()

    expect([...saved.keys()]).toEqual([`sessions/${w.taskId}/${RUN}.jsonl.gz`])
    const [session] = replies(await thread(w), "session")
    expect(session.labels.transcript).toBe(`/sessions/${w.taskId}/${RUN}`)
    expect(session.text).toContain(
      `[/sessions/${w.taskId}/${RUN}](/sessions/${w.taskId}/${RUN})`
    )
    expect(session.text).not.toMatch(/blob\.vercel-storage\.com/)
  })

  it("posts the reply without the label while the upload retries, and adds it once it lands", async () => {
    const { sink, saved } = store(2)
    const w = await setup({ mode: "exit", transcriptSink: sink })
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()

    const [first] = replies(await thread(w), "session")
    expect(first.labels.transcript).toBeUndefined()
    expect(first.text).toContain("once it finishes uploading")
    const labelled = await until(async () => {
      const [session] = replies(await thread(w), "session")
      return session.labels.transcript ? session : undefined
    })
    expect(labelled.labels.transcript).toBe(`/sessions/${w.taskId}/${RUN}`)
    expect(saved.size).toBe(1)
  })

  it("recovers a chat without claiming a task and records the scratch session", async () => {
    const w = await setup({
      mode: "exit",
      slots: 1,
      transcriptSink: store().sink,
    })
    const id = await startChat(w.memory.team.as(ADMIN), {
      repo: "example-org/demo",
      machine: MACHINE,
      harness: "claude",
      prompt: "Explain the parser",
      id: crypto.randomUUID(),
    })
    await w.runner.recover()
    await w.runner.idle()
    const t = await w.memory.board.thread(id)
    expect(t.message.labels.run).toMatch(/^finished:/)
    expect(t.message.task).toBeFalsy()
    expect(t.message.labels.wip).toBeUndefined()
    const [session] = replies(t, "session")
    expect(session.text).toContain(`/sessions/${id}/${session.labels.run}`)
    expect(
      existsSync(join(w.dir, "repos/demo.wt/claude/chat-" + session.labels.run))
    ).toBe(true)
    expect(readFileSync(w.env.FAKE_PROMPT_OUT, "utf8")).toContain(
      "Explain the parser"
    )
  })
})
