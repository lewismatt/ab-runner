import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { BoardError } from "@vercel/board"
import { policyText } from "@ab-runner/protocol/runs/policy"
import {
  defaultOrchestrator,
  profileText,
} from "@ab-runner/protocol/runs/profiles"
import { FEED_WAIT_S, retryAfterMs, type RunnerBoard } from "../src/board"
import { recordWorktree } from "../src/cleanup"
import {
  ADMIN,
  MACHINE,
  RUN,
  TEAM,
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
  it("reuses the cached registry while the live feed is up, ignoring own heartbeats and replies, and invalidates on root changes or TTL", async () => {
    const clock = { ms: Date.parse("2026-12-21T12:00:00.000Z") }
    const w = await setup({
      mode: "exit",
      slots: 2,
      runner: {
        now: () => new Date(clock.ms),
        heartbeatMs: 60_000,
        registryTtlMs: 15 * 60_000,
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
      await until(async () => replies(await thread(w), "session").length === 1)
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
  })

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
})
