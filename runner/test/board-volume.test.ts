import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { BoardError } from "@vercel/board"
import { policyText } from "@ab-runner/protocol/runs/policy"
import {
  defaultOrchestrator,
  profileText,
} from "@ab-runner/protocol/runs/profiles"
import { RunnerBoard, FEED_WAIT_S, retryAfterMs, sdkClaims } from "../src/board"
import { recordWorktree } from "../src/cleanup"
import {
  createHttpBoardStub,
  HTTP_ADMIN_ACTOR,
  HTTP_APP_ACTOR,
  httpActor,
} from "./helpers/http-board-stub"
import { Runner } from "../src/runner"
import { claudeAdapter } from "../src/harness/claude"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import {
  ADMIN,
  MACHINE,
  RUN,
  TEAM,
  fixture,
  registerRunnerCleanup,
  replies,
  requestRun,
  setup,
  thread,
  until,
} from "./helpers/runner-world"

registerRunnerCleanup()

function countBoardCalls(board: RunnerBoard) {
  const counts: Record<string, number> = {}
  const bump = (k: string) => {
    counts[k] = (counts[k] ?? 0) + 1
  }
  const methods = [
    "registryRoots",
    "channelRoots",
    "thread",
    "threadRoot",
    "openTasks",
    "head",
    "reply",
    "edit",
    "labelMessage",
    "labelIf",
    "labelAs",
    "heartbeat",
  ] as const
  for (const name of methods) {
    const orig = (board[name] as (...args: unknown[]) => unknown).bind(board)
    ;(board as unknown as Record<string, unknown>)[name] = (
      ...args: unknown[]
    ) => {
      bump(name)
      return orig(...args)
    }
  }
  const reset = () => {
    for (const k of Object.keys(counts)) delete counts[k]
  }
  return { counts, reset }
}

describe("board API volume and registry caching (ABR-16)", () => {
  // With and without `files` in the heartbeat (ABR-28).
  const itEither = it.each([false, true])
  itEither(
    "reuses the cached registry while the live feed is up, ignoring own heartbeats and replies, and invalidates on root changes or TTL (serves files: %s)",
    async (servesFiles) => {
      const clock = { ms: Date.parse("2026-12-21T12:00:00.000Z") }
      const w = await setup({
        mode: "exit",
        slots: 2,
        runner: {
          now: () => new Date(clock.ms),
          heartbeatMs: 60_000,
          registryTtlMs: 15 * 60_000,
          servesFiles,
        },
      })
      const { team, board } = w.memory
      const machineRoot = (await board.registryRoots()).find(
        (r) => r.labels.kind === "machine"
      )!
      const spy = vi.spyOn(board, "registryRoots")

      const loop = w.runner.start()
      try {
        // Wait for startup heartbeat and live feed.
        await until(async () =>
          Boolean((await team.thread(machineRoot.id)).message.labels.seen)
        )
        await new Promise((r) => setTimeout(r, 80))
        expect(spy).toHaveBeenCalledTimes(1)

        // A periodic heartbeat (within TTL) and a non-root reply in the registry
        // channel do NOT trigger another registryRoots() read.
        clock.ms += 5 * 60_000
        w.runner.beat(true)
        await until(
          async () =>
            (await team.thread(machineRoot.id)).message.labels.seen ===
            "2026-12-21T12:05:00.000Z"
        )
        await team.reply(machineRoot.id, { text: "Change note (reply)" })
        await new Promise((r) => setTimeout(r, 80))

        // An implement run arrives via the live feed: cache hit (0 registryRoots calls).
        await requestRun(w, "r_1111111111")
        await until(
          async () => replies(await thread(w), "session").length === 1
        )
        await w.runner.idle()
        expect(spy).toHaveBeenCalledTimes(1)

        // An admin changes machine slots on the registry root: the live feed
        // invalidates the cache immediately, so the next beat picks up slots=4.
        await team.label(machineRoot.id, { set: { slots: "4" } })
        await new Promise((r) => setTimeout(r, 80))
        clock.ms += 5 * 60_000
        w.runner.beat(true)
        await until(async () => w.runner.state().slots === 4)
        expect(spy).toHaveBeenCalledTimes(2)

        // Once the safety TTL elapses with no events, the next periodic beat refreshes.
        clock.ms += 16 * 60_000
        w.runner.beat(true)
        await until(async () => spy.mock.calls.length === 3)
      } finally {
        await w.runner.stop()
        await loop
      }
    }
  )

  it("deduplicates concurrent refresh() calls into a single registryRoots() read", async () => {
    const w = await setup({ mode: "exit", slots: 2 })
    const spy = vi.spyOn(w.memory.board, "registryRoots")
    await Promise.all([
      w.runner.refresh(),
      w.runner.refresh(),
      w.runner.refresh(),
    ])
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it("preserves policy and profile freshness at launch even while the live feed cache is warm", async () => {
    const w = await setup({
      mode: "gate",
      slots: 1,
    })
    const { team, board } = w.memory
    const app = team.as(ADMIN)
    await app.post("agent-board/projects", {
      text: policyText({ dispatch: "direct" }),
      labels: { kind: "policy" },
    })
    const second = (
      await team.tasks.create("demo/work", {
        text: "Queued orchestrated task",
        labels: { key: "DM-8" },
      })
    ).task

    const spy = vi.spyOn(board, "registryRoots")
    const loop = w.runner.start()
    try {
      await new Promise((r) => setTimeout(r, 80))
      const afterStart = spy.mock.calls.length

      // Fill the single slot with an implement run (cache hit in handle -> 0 refreshes).
      await requestRun(w, "r_1111111111")
      await until(async () =>
        replies(await thread(w), "run-status").some(
          (r) => r.labels.status === "started"
        )
      )
      expect(spy.mock.calls.length).toBe(afterStart)

      // Queue an orchestrated run behind it.
      await requestRun(w, "r_2222222222", second.id, "orchestrator")
      await until(async () => w.runner.state().waiting.includes("r_2222222222"))

      // Admin flips dispatch back to press before the slot frees up.
      await app.post("agent-board/projects", {
        text: policyText({ dispatch: "press" }),
        labels: { kind: "policy" },
      })
      w.runner.control("r_1111111111", { action: "cancel" })
      await until(async () =>
        replies(await thread(w, second.id), "run-status").some(
          (r) => r.labels.status === "refused"
        )
      )
      const t2 = await thread(w, second.id)
      expect(t2.message.labels.run).toMatch(/^cancelled:/)
    } finally {
      await w.runner.stop()
      await loop
    }
  })

  it("reads a fresh registry once at launch for profile runs when handle hit the warm cache", async () => {
    const w = await setup({
      mode: "exit",
      slots: 2,
      models: { test: ["high"] },
    })
    const { team, board } = w.memory
    const app = team.as(ADMIN)
    await app.post("agent-board/projects", {
      text: profileText({
        ...defaultOrchestrator(TEAM, MACHINE),
        name: "reviewer",
        workspace: "repo",
        instructions: { kind: "prompt", text: "Review carefully." },
        limits: { kind: "unrestricted" },
        choice: { model: "test", effort: "high" },
      }),
      labels: { kind: "profile", profile: "reviewer" },
    })
    const spy = vi.spyOn(board, "registryRoots")
    const loop = w.runner.start()
    try {
      await new Promise((r) => setTimeout(r, 80))
      const afterStart = spy.mock.calls.length

      // Request using the profile while cache is warm: handle hits cache (0),
      // launch verifies fresh profile once (1) — total 1, never 2.
      await team.label(w.taskId, {
        set: { run: `requested:${MACHINE}/claude:${RUN}` },
      })
      await app.reply(w.taskId, {
        text: "Profile run",
        labels: {
          kind: "run",
          run: RUN,
          machine: MACHINE,
          harness: "claude",
          mode: "implement",
          profile: "reviewer",
          model: "test",
          effort: "high",
        },
      })
      await until(async () => replies(await thread(w), "session").length === 1)
      await w.runner.idle()
      expect(spy.mock.calls.length - afterStart).toBe(1)
    } finally {
      await w.runner.stop()
      await loop
    }
  })

  it("avoids duplicate thread reads at launch and finish, and scopes worktree sweeps on run finish", async () => {
    const w = await setup({ mode: "gate", slots: 2 })
    const { team, board } = w.memory

    // Seed 3 unrelated open tasks in the worktree ledger.
    const clone = join(w.dir, "repos", "demo")
    for (let i = 0; i < 3; i++) {
      const { task: other } = await team.tasks.create("demo/work", {
        text: `Other task ${i}`,
        labels: { key: `DM-${20 + i}` },
      })
      recordWorktree(join(w.dir, "logs"), {
        path: join(`${clone}.wt`, "claude", `dm-${20 + i}-branch`),
        clone,
        branch: `dm-${20 + i}-branch`,
        harness: "claude",
        taskId: other.id,
      })
    }

    const stats = countBoardCalls(board)
    const loop = w.runner.start()
    try {
      await new Promise((r) => setTimeout(r, 100))
      // Startup sweep uses threadRoot (not full thread) for the 3 ledger entries.
      expect(stats.counts.threadRoot).toBe(3)

      // Launch 1 implement run: 0 registryRoots, 1 thread read (not 2).
      stats.reset()
      await requestRun(w, RUN)
      await until(async () =>
        replies(await thread(w), "run-status").some(
          (r) => r.labels.status === "started"
        )
      )
      await new Promise((r) => setTimeout(r, 80))
      expect(stats.counts.registryRoots ?? 0).toBe(0)
      expect(stats.counts.thread ?? 0).toBe(1)

      // Finish run without handoff: finish() reads thread once (not twice for
      // agentSettled + claimed check), and worktree sweep only checks the
      // finished task (1 threadRoot, not all 4 ledger entries).
      stats.reset()
      writeFileSync(join(w.dir, "gate"), "exit")
      await w.runner.idle()
      await new Promise((r) => setTimeout(r, 100))
      expect(stats.counts.registryRoots ?? 0).toBe(0)
      // At most 2 thread reads (1 onTurnEnd + 1 finish settlement), down from 4+.
      expect(stats.counts.thread ?? 0).toBeLessThanOrEqual(2)
      expect(stats.counts.threadRoot ?? 0).toBeLessThanOrEqual(1)
    } finally {
      await w.runner.stop()
      await loop
    }
  })

  it("skips already-checked review tasks while live and re-checks when a thread gets new activity", async () => {
    const clock = { ms: Date.parse("2026-12-21T12:00:00.000Z") }
    const w = await setup({
      mode: "exit",
      slots: 2,
      runner: {
        now: () => new Date(clock.ms),
        checkGitHubCli: async () => ({ ok: true, message: "authenticated" }),
      },
    })
    const { team, board } = w.memory
    await team.as(ADMIN).post("agent-board/projects", {
      text: policyText({
        reviews: { enabled: true, reviewers: ["claude"], merge: true },
      }),
      labels: { kind: "policy" },
    })
    // A human-review task (pre-filtered before board.thread) and an agent-review
    // task whose last handoff was by claude (ineligible until another harness hands off).
    await team.tasks.create("demo/work", {
      text: "Human review task",
      labels: { key: "DM-10", stage: "review", review: "human" },
    })
    const { task: selfHandoff } = await team.tasks.create("demo/work", {
      text: "Claude handoff task",
      labels: { key: "DM-11", stage: "review", review: "agent" },
    })
    await team
      .as("claude")
      .reply(selfHandoff.id, { text: "Handoff", labels: { kind: "handoff" } })

    const stats = countBoardCalls(board)
    const loop = w.runner.start()
    try {
      await new Promise((r) => setTimeout(r, 100))
      // Startup scanned: skipped DM-10 before board.thread, checked DM-11 once.
      const startupThreads = stats.counts.thread ?? 0
      expect(startupThreads).toBe(2) // 1 usage init + 1 DM-11

      // Subsequent idle heartbeat: 0 openTasks, 0 thread, 0 registryRoots!
      stats.reset()
      clock.ms += 5 * 60_000
      w.runner.beat(true)
      await new Promise((r) => setTimeout(r, 100))
      expect(stats.counts.registryRoots ?? 0).toBe(0)
      expect(stats.counts.openTasks ?? 0).toBe(0)
      expect(stats.counts.thread ?? 0).toBe(0)
      expect(stats.counts.heartbeat).toBe(1)

      // Activity on DM-11 (codex hands off) clears DM-11 from the skip cache and
      // marks reviews dirty, so the next beat picks it up and starts a review!
      await team
        .as("codex")
        .reply(selfHandoff.id, { text: "Revised", labels: { kind: "handoff" } })
      await new Promise((r) => setTimeout(r, 80))
      clock.ms += 5 * 60_000
      w.runner.beat(true)
      await until(
        async () =>
          replies(await thread(w, selfHandoff.id), "session").length === 1
      )
    } finally {
      await w.runner.stop()
      await loop
    }
  })

  it("polls the event feed without a label filter and respects 429 Retry-After on errors", async () => {
    const w = await setup({
      mode: "exit",
      slots: 2,
      runner: { retryMs: 10 },
    })
    const { team } = w.memory
    const poll = team.poll.bind(team)
    const queries: unknown[] = []
    let failOnce = true
    const delays: number[] = []
    let failedAt = 0

    vi.spyOn(team, "poll").mockImplementation(async (query, signal) => {
      queries.push(query)
      // Let head() succeed (last: 1), then simulate one 429 with Retry-After on follow().
      if (query && !("last" in query) && failOnce) {
        failOnce = false
        failedAt = Date.now()
        throw new BoardError("rate_limited", "Too many requests", 429, {
          retryAfter: 1,
        })
      }
      if (failedAt && query && !("last" in query)) {
        delays.push(Date.now() - failedAt)
        failedAt = 0
      }
      return poll(query, signal)
    })

    expect(
      retryAfterMs(
        new BoardError("rate_limited", "429", 429, { retryAfter: 42 })
      )
    ).toBe(42_000)
    expect(retryAfterMs(new Error("network"))).toBe(0)

    const loop = w.runner.start()
    try {
      await until(async () => delays.length > 0, 3_000)
      expect(delays[0]).toBeGreaterThanOrEqual(900)
      // Feed polls never pass a `label` filter and use FEED_WAIT_S after going live.
      const feedQueries = queries.filter(
        (q): q is Record<string, unknown> =>
          q !== null && typeof q === "object" && !("last" in q)
      )
      expect(feedQueries.length).toBeGreaterThanOrEqual(2)
      for (const q of feedQueries) expect(q.label).toBeUndefined()
      expect(feedQueries.some((q) => q.wait === FEED_WAIT_S)).toBe(true)
    } finally {
      await w.runner.stop()
      await loop
    }
  })

  it("does not let an invalidated registry read overwrite newer slots or return stale data", async () => {
    const w = await setup({ mode: "exit", slots: 2 })
    const { team, board } = w.memory
    const machineRoot = (await board.registryRoots()).find(
      (r) => r.labels.kind === "machine"
    )!
    const origRegistryRoots = board.registryRoots.bind(board)
    let firstReadStarted!: () => void
    const firstStarted = new Promise<void>((r) => (firstReadStarted = r))
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => (releaseFirst = r))
    let pauseNext = false

    vi.spyOn(board, "registryRoots").mockImplementation(async () => {
      const snapshot = await origRegistryRoots()
      if (pauseNext) {
        pauseNext = false
        firstReadStarted()
        await firstGate
      }
      return snapshot
    })

    const loop = w.runner.start()
    try {
      // Wait for startup and live feed connection (initial 2 slots).
      await until(async () =>
        Boolean((await team.thread(machineRoot.id)).message.labels.seen)
      )
      await new Promise((r) => setTimeout(r, 80))
      expect(w.runner.state().slots).toBe(2)

      // Start a deferred refresh that captured the 2-slot snapshot at gen N.
      pauseNext = true
      const staleCaller = w.runner.refresh()
      await firstStarted

      // Change machine slots to 4 and wait for the live feed to invalidate gen N.
      await team.label(machineRoot.id, { set: { slots: "4" } })
      await new Promise((r) => setTimeout(r, 80))

      // A newer refresh completes FIRST and resizes slots to 4.
      const fresh = await w.runner.refresh()
      expect(fresh.machine.slots).toBe(4)
      expect(w.runner.state().slots).toBe(4)

      // Now complete the older 2-slot read: it must NOT overwrite slots or
      // hand the 2-slot snapshot back to its caller.
      releaseFirst()
      const staleResult = await staleCaller
      expect(staleResult.machine.slots).toBe(4)
      expect(w.runner.state().slots).toBe(4)
    } finally {
      releaseFirst()
      await w.runner.stop()
      await loop
    }
  })

  it("re-reads policy after a slow area check before launching an immediate orchestrated run", async () => {
    const w = await setup({ mode: "exit", slots: 2 })
    const { team, board } = w.memory
    const app = team.as(ADMIN)
    await app.post("agent-board/projects", {
      text: policyText({ dispatch: "direct" }),
      labels: { kind: "policy" },
    })

    const origOpenTasks = board.openTasks.bind(board)
    let areaEntered!: () => void
    const entered = new Promise<void>((r) => (areaEntered = r))
    let releaseArea!: () => void
    const gate = new Promise<void>((r) => (releaseArea = r))
    let pausedOnce = false
    vi.spyOn(board, "openTasks").mockImplementation(async (channel) => {
      const roots = await origOpenTasks(channel)
      if (!pausedOnce && channel === "demo/work") {
        pausedOnce = true
        areaEntered()
        await gate
      }
      return roots
    })

    const loop = w.runner.start()
    try {
      await new Promise((r) => setTimeout(r, 80))
      await requestRun(w, "r_3333333333", w.taskId, "orchestrator")
      await entered
      // Flip policy from direct -> press while openTasks is paused.
      await app.post("agent-board/projects", {
        text: policyText({ dispatch: "press" }),
        labels: { kind: "policy" },
      })
      releaseArea()
      await until(async () =>
        replies(await thread(w), "run-status").some(
          (r) => r.labels.status === "refused"
        )
      )
      const t = await thread(w)
      expect(t.message.labels.run).toMatch(/^cancelled:/)
      expect(replies(t, "session")).toHaveLength(0)
    } finally {
      releaseArea()
      await w.runner.stop()
      await loop
    }
  })

  it("does not re-cache a review task when a handoff arrives while its thread read is in flight", async () => {
    const w = await setup({
      mode: "exit",
      slots: 2,
      runner: {
        checkGitHubCli: async () => ({ ok: true, message: "authenticated" }),
      },
    })
    const { team, board } = w.memory
    await team.as(ADMIN).post("agent-board/projects", {
      text: policyText({
        reviews: { enabled: true, reviewers: ["claude"], merge: true },
      }),
      labels: { kind: "policy" },
    })
    const { task: selfHandoff } = await team.tasks.create("demo/work", {
      text: "Claude handoff task",
      labels: { key: "DM-11", stage: "review", review: "agent" },
    })
    await team
      .as("claude")
      .reply(selfHandoff.id, { text: "Handoff", labels: { kind: "handoff" } })

    const origThread = board.thread.bind(board)
    let holdEntered!: () => void
    const entered = new Promise<void>((r) => (holdEntered = r))
    let releaseHold!: () => void
    const gate = new Promise<void>((r) => (releaseHold = r))
    let heldOnce = false
    vi.spyOn(board, "thread").mockImplementation(async (id) => {
      const snap = await origThread(id)
      if (!heldOnce && id === selfHandoff.id) {
        heldOnce = true
        holdEntered()
        await gate
      }
      return snap
    })

    const loop = w.runner.start()
    try {
      await entered
      // Codex posts a new handoff while the stale claude-handoff snapshot is in flight.
      await team
        .as("codex")
        .reply(selfHandoff.id, { text: "Revised", labels: { kind: "handoff" } })
      await new Promise((r) => setTimeout(r, 80))
      releaseHold()
      // Next beat must re-read DM-11 and start the review (not skip it indefinitely).
      await until(async () => {
        w.runner.beat(false, true)
        return replies(await thread(w, selfHandoff.id), "session").length === 1
      }, 4_000)
    } finally {
      releaseHold()
      await w.runner.stop()
      await loop
    }
  })

  it("reconciles skipped review tasks after the safety TTL even when feed activity is missed", async () => {
    const clock = { ms: Date.parse("2026-12-21T12:00:00.000Z") }
    const w = await setup({
      mode: "exit",
      slots: 2,
      runner: {
        now: () => new Date(clock.ms),
        registryTtlMs: 15 * 60_000,
        checkGitHubCli: async () => ({ ok: true, message: "authenticated" }),
      },
    })
    const { team, board } = w.memory
    await team.as(ADMIN).post("agent-board/projects", {
      text: policyText({
        reviews: { enabled: true, reviewers: ["claude"], merge: true },
      }),
      labels: { kind: "policy" },
    })
    const { task: selfHandoff } = await team.tasks.create("demo/work", {
      text: "Claude handoff task",
      labels: { key: "DM-12", stage: "review", review: "agent" },
    })
    await team
      .as("claude")
      .reply(selfHandoff.id, { text: "Handoff", labels: { kind: "handoff" } })

    const origFollow = board.follow.bind(board)
    vi.spyOn(board, "follow").mockImplementation(
      async function* (machine, after, signal, hooks) {
        for await (const ev of origFollow(machine, after, signal, hooks)) {
          // Simulate silently dropped activity event for DM-12.
          if (ev.kind === "activity" && ev.threadId === selfHandoff.id) continue
          yield ev
        }
      }
    )

    const stats = countBoardCalls(board)
    const loop = w.runner.start()
    try {
      await new Promise((r) => setTimeout(r, 100))
      stats.reset()

      // Post codex handoff; its activity event is dropped by the mock feed.
      await team
        .as("codex")
        .reply(selfHandoff.id, { text: "Missed", labels: { kind: "handoff" } })
      await new Promise((r) => setTimeout(r, 80))

      // Before the 15-minute reconciliation window elapses, the skip cache still skips DM-12.
      clock.ms += 5 * 60_000
      w.runner.beat(true)
      await new Promise((r) => setTimeout(r, 100))
      expect(stats.counts.thread ?? 0).toBe(0)

      // Past 15 minutes, periodic reconciliation clears the skip cache and starts the review.
      clock.ms += 11 * 60_000
      w.runner.beat(true)
      await until(
        async () =>
          replies(await thread(w, selfHandoff.id), "session").length === 1
      )
    } finally {
      await w.runner.stop()
      await loop
    }
  })
})

describe("HTTP-level board-API volume measurement (ABR-16)", () => {
  it("measures @vercel/board HTTP requests for idle, active, finishing phases and pagination", async () => {
    const realSetTimeout = globalThis.setTimeout
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    })
    const dir = mkdtempSync(join(tmpdir(), "runner-http-vol-"))
    let runner: Runner | undefined
    let loop: Promise<void> | undefined
    const advance = async (ms: number, stepMs = 5_000) => {
      for (let done = 0; done < ms; done += stepMs) {
        const dt = Math.min(stepMs, ms - done)
        await vi.advanceTimersByTimeAsync(dt)
      }
    }
    try {
      const stub = createHttpBoardStub(() => Date.now())
      stub.createRoot({
        channel: "agent-board/projects",
        text: "config",
        labels: { kind: "config", admins: ADMIN, review: "agent" },
      })
      stub.createRoot({
        channel: "agent-board/projects",
        text: policyText({
          reviews: { enabled: true, reviewers: ["claude"], merge: true },
        }),
        labels: { kind: "policy" },
      })
      stub.createRoot({
        channel: "agent-board/projects",
        text: "Demo notes",
        labels: {
          slug: "demo",
          name: "Demo",
          prefix: "DM",
          repo: "example-org/demo",
          accent: "#123456",
          review: "agent",
        },
      })
      stub.createRoot({
        channel: "agent-board/projects",
        text: MACHINE,
        labels: { kind: "machine", machine: MACHINE, slots: "2" },
      })
      // 5 review-stage tasks already handled by claude (ineligible until new handoff).
      for (let i = 0; i < 5; i++) {
        const r = stub.createRoot({
          channel: "demo/work",
          text: `Review task ${i}`,
          labels: { key: `DM-${10 + i}`, stage: "review", review: "agent" },
          task: { state: "ready" },
        })
        stub.addReply(r.id, {
          text: "Handoff",
          labels: { kind: "handoff" },
          actor: httpActor(HTTP_ADMIN_ACTOR, "claude"),
        })
      }
      const task = stub.createRoot({
        channel: "demo/work",
        text: "Make demo work",
        labels: { key: "DM-7", priority: "P1" },
        task: { state: "ready" },
      })
      // 5 ledger entries for worktrees.
      const clone = join(dir, "repos", "demo")
      for (let i = 0; i < 5; i++) {
        recordWorktree(join(dir, "logs"), {
          path: join(`${clone}.wt`, "claude", `dm-${10 + i}`),
          clone,
          branch: `dm-${10 + i}`,
          harness: "claude",
          taskId: task.id,
        })
      }

      const board = new RunnerBoard(stub.team, {
        profile: `runner-${MACHINE}`,
        claims: sdkClaims(stub.team),
      })
      const real = claudeAdapter()
      const adapter = {
        ...real,
        command: (
          paths: Parameters<typeof real.command>[0],
          resume?: string
        ) => ({
          command: process.execPath,
          args: [
            fixture("fake-claude.mjs"),
            ...real.command(paths, resume).args,
          ],
        }),
      }
      const usageStore = {
        get: async () => null,
        put: async () => {},
      }
      runner = new Runner({
        board,
        machine: MACHINE,
        adapters: [adapter],
        harnesses: ["claude"],
        appPrincipal:
          HTTP_APP_ACTOR.principal.type === "project"
            ? `vercel:project:${HTTP_APP_ACTOR.principal.projectId}:${HTTP_APP_ACTOR.principal.environment}`
            : "",
        team: TEAM,
        acceptOwnUser: false,
        logDir: join(dir, "logs"),
        reposDir: join(dir, "repos"),
        leaseSeconds: 3600,
        renewMs: 15 * 60_000,
        minRenewMs: 20,
        idleMs: 30 * 60_000,
        killGraceMs: 500,
        prepareWorktree: async (plan) =>
          void mkdirSync(plan.path, { recursive: true }),
        env: {
          PATH: process.env.PATH ?? "",
          FAKE_MODE: "gate",
          FAKE_STREAM: fixture("claude-stream.jsonl"),
          FAKE_GATE: join(dir, "gate"),
          FAKE_PROMPT_OUT: join(dir, "prompt.json"),
          FAKE_ENV_OUT: join(dir, "env.json"),
        },
        retryMs: 50,
        usageStore,
        checkGitHubCli: async () => ({ ok: true, message: "authenticated" }),
      })

      loop = runner.start()
      await advance(5_000, 1_000)

      // 1) Idle steady state: 30-minute window (includes 6 heartbeats, 2 TTL refreshes + reconciles, quiet feed).
      stub.resetRequests()
      await advance(30 * 60_000, 5_000)
      const idleTotal = stub.requests.length
      const idleRate = idleTotal / 30
      const idleRoutes = stub.byRoute()

      // 1b) Idle with background unrelated board writes (10 replies in 5 minutes).
      stub.resetRequests()
      const unrelated = stub.createRoot({
        channel: "demo/work",
        text: "Unrelated thread",
        labels: { key: "DM-50" },
        task: { state: "ready" },
      })
      for (let i = 0; i < 10; i++) {
        await advance(25_000, 5_000)
        stub.addReply(unrelated.id, {
          text: `Background comment ${i}`,
          actor: HTTP_ADMIN_ACTOR,
        })
      }
      await advance(50_000, 5_000)
      const idleWritesTotal = stub.requests.length
      const idleWritesRate = idleWritesTotal / 5
      const idleWritesRoutes = stub.byRoute()

      // 2) Active steady state: launch 1 run, confirm it is running, then measure a 15-minute window.
      stub.resetRequests()
      stub.setLabels(task.id, {
        set: { run: `requested:${MACHINE}/claude:${RUN}` },
        actor: HTTP_APP_ACTOR,
      })
      stub.addReply(task.id, {
        text: "Implement DM-7",
        labels: {
          kind: "run",
          run: RUN,
          machine: MACHINE,
          harness: "claude",
          mode: "implement",
        },
        actor: httpActor(HTTP_APP_ACTOR, ADMIN),
      })
      await advance(10_000, 500)
      expect(runner.state().running).toContain(RUN)
      const launchCount = stub.requests.length
      const launchRoutes = stub.byRoute()

      stub.resetRequests()
      await advance(15 * 60_000, 5_000)
      expect(runner.state().running).toContain(RUN)
      const activeTotal = stub.requests.length
      const activeRate = activeTotal / 15
      const activeRoutes = stub.byRoute()

      // 3) Finishing phase: finish the run and measure a 1-minute elapsed window.
      stub.resetRequests()
      writeFileSync(join(dir, "gate"), "exit")
      // Let the child fake-claude process observe the gate file and exit.
      const exitDeadline = performance.now() + 2_000
      while (
        runner.state().running.length > 0 &&
        performance.now() < exitDeadline
      ) {
        await new Promise((r) => realSetTimeout(r, 20))
        await vi.advanceTimersByTimeAsync(200)
      }
      expect(runner.state().running).toHaveLength(0)
      await runner.idle()
      // Complete the 1-minute finishing window (including post-finish feed polling & heartbeat).
      await advance(58_000, 2_000)
      const finishTotal = stub.requests.length
      const finishRoutes = stub.byRoute()

      // 4) Pagination checks against real 100-item API page caps.
      const bigThread = stub.createRoot({
        channel: "demo/work",
        text: "Long thread",
        labels: { key: "DM-99" },
        task: { state: "ready" },
        extraReplies: 120,
      })
      stub.resetRequests()
      const readThread = await board.thread(bigThread.id)
      const threadPageReqs = stub.requests.length
      const threadPageRoutes = stub.byRoute()
      expect(readThread.replies).toHaveLength(120)
      expect(threadPageReqs).toBeGreaterThanOrEqual(2)

      // >100 roots in a channel and >100 open tasks.
      for (let i = 0; i < 105; i++) {
        stub.createRoot({
          channel: "pager/roots",
          text: `Root ${i}`,
        })
        stub.createRoot({
          channel: "pager/tasks",
          text: `Task ${i}`,
          labels: { key: `PG-${i}` },
          task: { state: "ready" },
        })
      }
      stub.resetRequests()
      const pagedRoots = await board.channelRoots("pager/roots")
      const rootsPageReqs = stub.requests.length
      expect(pagedRoots).toHaveLength(105)
      expect(rootsPageReqs).toBeGreaterThanOrEqual(2)

      stub.resetRequests()
      const pagedTasks = await board.openTasks("pager/tasks")
      const tasksPageReqs = stub.requests.length
      expect(pagedTasks).toHaveLength(105)
      expect(tasksPageReqs).toBeGreaterThanOrEqual(2)

      // Combined steady-state rate: 1 idle runner + 1 runner with 1 active run.
      const combinedRate = idleRate + activeRate

      console.info(
        JSON.stringify(
          {
            idle30m: {
              total: idleTotal,
              windowMin: 30,
              perMin: Number(idleRate.toFixed(2)),
              routes: idleRoutes,
            },
            idleWith10Writes5m: {
              total: idleWritesTotal,
              windowMin: 5,
              perMin: Number(idleWritesRate.toFixed(2)),
              routes: idleWritesRoutes,
            },
            launchBurst10s: {
              total: launchCount,
              windowSec: 10,
              routes: launchRoutes,
            },
            active15m: {
              total: activeTotal,
              windowMin: 15,
              perMin: Number(activeRate.toFixed(2)),
              routes: activeRoutes,
            },
            finishing1m: {
              total: finishTotal,
              windowMin: 1,
              perMin: finishTotal,
              routes: finishRoutes,
            },
            combinedSteadyStatePerMin: Number(combinedRate.toFixed(2)),
            limitPerMin: 600,
            pagination: {
              thread120Replies: {
                httpRequests: threadPageReqs,
                routes: threadPageRoutes,
              },
              channelRoots105: { httpRequests: rootsPageReqs },
              openTasks105: { httpRequests: tasksPageReqs },
            },
          },
          null,
          2
        )
      )

      // Assert well under the 600 req/min limit across every phase.
      expect(idleRate).toBeLessThan(15)
      expect(idleWritesRate).toBeLessThan(20)
      expect(activeRate).toBeLessThan(20)
      expect(finishTotal).toBeLessThan(60)
      expect(combinedRate).toBeLessThan(30)
    } finally {
      if (runner) {
        await runner.stop("test over")
        await advance(1_000, 200)
      }
      if (loop) await loop
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
