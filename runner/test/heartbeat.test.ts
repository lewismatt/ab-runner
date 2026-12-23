import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BoardError } from "@vercel/board"
import {
  machineStatus,
  parseMachine,
  servesFiles,
} from "@ab-runner/protocol/runs/settings"
import {
  createMemoryRunnerBoard,
  type MemoryRunnerBoard,
} from "../src/board/testing"
import { claudeAdapter } from "../src/harness/claude"
import { HeartbeatScheduler } from "../src/heartbeat"
import type { RunnerRegistry } from "../src/registry"
import { DEFAULT_HEARTBEAT_MS, Runner, RUNNER_VERSION } from "../src/runner"

const fixture = (name: string) =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const ADMIN = "owner-1234"
const MACHINE = "linux1"

type World = {
  memory: MemoryRunnerBoard
  runner: Runner
  dir: string
  clock: { ms: number }
  machineThreadId: string | null
  createTask: (key: string) => Promise<string>
  requestRun: (taskId: string, run: string) => Promise<void>
}

let world: World | undefined

afterEach(async () => {
  if (!world) return
  await world.runner.stop("test over")
  await world.memory.close()
  rmSync(world.dir, { recursive: true, force: true })
  world = undefined
})

async function setupHeartbeatWorld(options: {
  withMachineThread?: boolean
  slots?: number
  heartbeatMs?: number
}): Promise<World> {
  const memory = createMemoryRunnerBoard(`runner-${MACHINE}`)
  const { team } = memory
  await team.as("claude").post("agent-board/projects", {
    text: "config",
    labels: { kind: "config", admins: ADMIN, review: "agent" },
  })
  await team.as("claude").post("agent-board/projects", {
    text: "Demo agent notes.",
    labels: {
      slug: "demo",
      name: "Demo",
      prefix: "DM",
      repo: "example-org/demo",
      accent: "#123456",
      review: "agent",
    },
  })

  let machineThreadId: string | null = null
  if (options.withMachineThread !== false) {
    const post = await team.post("agent-board/projects", {
      text: "Added linux1",
      labels: {
        kind: "machine",
        machine: MACHINE,
        address: "linux1.tail1234.ts.net",
        slots: String(options.slots ?? 2),
        harnesses: "claude",
      },
    })
    machineThreadId = post.id
  }

  const dir = mkdtempSync(join(tmpdir(), "runner-hb-"))
  const clock = { ms: Date.parse("2026-12-15T20:00:00.000Z") }
  const real = claudeAdapter()
  const adapter = {
    ...real,
    command: () => ({
      command: process.execPath,
      args: [fixture("fake-claude.mjs")],
    }),
  }

  const runner = new Runner({
    board: memory.board,
    machine: MACHINE,
    adapters: [adapter],
    harnesses: ["claude"],
    appPrincipal: "board:client",
    team: "testteam",
    acceptOwnUser: false,
    logDir: join(dir, "logs"),
    reposDir: join(dir, "repos"),
    leaseSeconds: 3600,
    renewMs: 60_000,
    idleMs: 60_000,
    killGraceMs: 500,
    heartbeatMs: options.heartbeatMs ?? 60_000,
    now: () => new Date(clock.ms),
    prepareWorktree: async (plan) =>
      void mkdirSync(plan.path, { recursive: true }),
    env: {
      PATH: process.env.PATH ?? "",
      FAKE_MODE: "gate",
      FAKE_STREAM: fixture("claude-stream.jsonl"),
      FAKE_GATE: join(dir, "gate"),
    },
    retryMs: 50,
  })

  const createTask = async (key: string) => {
    const { task } = await team.tasks.create("demo/work", {
      text: `Task ${key}`,
      labels: { key, priority: "P1" },
    })
    return task.id
  }

  const requestRun = async (taskId: string, run: string) => {
    await team.label(taskId, {
      set: { run: `requested:${MACHINE}/claude:${run}` },
    })
    const msg = await team.as(ADMIN).reply(taskId, {
      text: `Run ${run}`,
      labels: {
        kind: "run",
        run,
        machine: MACHINE,
        harness: "claude",
        mode: "implement",
      },
    })
    await runner.handle(msg)
  }

  world = {
    memory,
    runner,
    dir,
    clock,
    machineThreadId,
    createTask,
    requestRun,
  }
  return world
}

async function until<T>(
  check: () => Promise<T | undefined | false>,
  ms = 5000
): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error("timed out")
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe("machine heartbeat on agent-board/projects (§14.9, AC 5)", () => {
  it("defaults the periodic interval to 5 minutes", () => {
    expect(DEFAULT_HEARTBEAT_MS).toBe(5 * 60_000)
  })

  it("updates seen, free, and runner when slots fill and free, matching Settings parseMachine", async () => {
    const w = await setupHeartbeatWorld({ slots: 2 })
    const readMachine = async () => {
      const t = await w.memory.team.thread(w.machineThreadId!)
      const parsed = parseMachine(t.message.labels, t.message.id)
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) throw new Error(parsed.problems.join("; "))
      return { labels: t.message.labels, machine: parsed.machine }
    }

    // Start two runs to fill both slots (`free` -> 0)
    const t1 = await w.createTask("DM-1")
    const t2 = await w.createTask("DM-2")
    await w.requestRun(t1, "r_1111111111")
    await until(async () => (await readMachine()).machine.heartbeat?.free === 1)

    w.clock.ms += 10_000
    await w.requestRun(t2, "r_2222222222")
    const full = await until(async () => {
      const m = await readMachine()
      return m.machine.heartbeat?.free === 0 ? m : false
    })

    expect(full.machine.heartbeat).toEqual({
      seen: "2026-12-15T20:00:10.000Z",
      free: 0,
      runner: RUNNER_VERSION,
    })
    expect(machineStatus(full.machine.heartbeat, w.clock.ms)).toBe("online")
    // Preserves Settings' own labels and stays within the 8-label machine thread budget (§14.9).
    expect(Object.keys(full.labels).length).toBeLessThanOrEqual(8)
    expect(full.machine.address).toBe("linux1.tail1234.ts.net")
    expect(full.machine.slots).toBe(2)
    expect(full.machine.harnesses).toEqual(["claude"])

    // Finish both runs: `free` returns to 2 with the updated timestamp.
    for (const taskId of [t1, t2]) {
      await until(async () =>
        (await w.memory.team.thread(taskId)).replies.some(
          (r) =>
            r.labels?.kind === "run-status" && r.labels.status === "started"
        )
      )
      await w.memory.team
        .as("claude")
        .reply(taskId, { text: "## Handoff", labels: { kind: "handoff" } })
      await w.memory.board.claims.release(taskId, "claude")
    }
    w.clock.ms += 25_000
    writeFileSync(join(w.dir, "gate"), "")
    await w.runner.idle()

    const freed = await readMachine()
    expect(freed.machine.heartbeat).toEqual({
      seen: "2026-12-15T20:00:35.000Z",
      free: 2,
      runner: RUNNER_VERSION,
    })
  })

  it("writes the heartbeat on start and refreshes periodically, picking up a machine thread added later", async () => {
    const w = await setupHeartbeatWorld({
      withMachineThread: false,
      heartbeatMs: 40,
    })
    const loop = w.runner.start()
    await new Promise((r) => setTimeout(r, 60))

    // Settings adds the `kind=machine` thread while the runner is already up.
    w.clock.ms += 60_000
    const added = await w.memory.team.post("agent-board/projects", {
      text: "Added linux1",
      labels: {
        kind: "machine",
        machine: MACHINE,
        slots: "3",
      },
    })

    const updated = await until(async () => {
      const t = await w.memory.team.thread(added.id)
      return t.message.labels.seen ? t.message.labels : false
    })
    expect(updated).toMatchObject({
      kind: "machine",
      machine: MACHINE,
      slots: "3",
      seen: "2026-12-15T20:01:00.000Z",
      free: "3",
      runner: RUNNER_VERSION,
    })

    // Advance the clock and confirm the periodic timer refreshes `seen`.
    w.clock.ms += 300_000
    await until(async () => {
      const t = await w.memory.team.thread(added.id)
      return t.message.labels.seen === "2026-12-15T20:06:00.000Z"
    })

    await w.runner.stop()
    await loop
  })

  it("reports no free slots while draining for a restart (AB-78)", async () => {
    const w = await setupHeartbeatWorld({ slots: 2 })
    const free = async () => {
      const t = await w.memory.team.thread(w.machineThreadId!)
      const parsed = parseMachine(t.message.labels, t.message.id)
      return parsed.ok ? parsed.machine.heartbeat?.free : undefined
    }
    const t1 = await w.createTask("DM-1")
    await w.requestRun(t1, "r_1111111111")
    await until(async () => (await free()) === 1)

    const draining = w.runner.drain()
    await until(async () => (await free()) === 0)

    await until(async () =>
      (await w.memory.team.thread(t1)).replies.some(
        (r) => r.labels?.kind === "run-status" && r.labels.status === "started"
      )
    )
    await w.memory.team
      .as("claude")
      .reply(t1, { text: "## Handoff", labels: { kind: "handoff" } })
    await w.memory.board.claims.release(t1, "claude")
    writeFileSync(join(w.dir, "gate"), "")
    await draining
    expect(await free()).toBe(0)
  })
})

describe("files=on in the heartbeat (ABR-28)", () => {
  async function beatWith(
    servesFiles: boolean,
    labels: Record<string, string> = {}
  ) {
    const memory = createMemoryRunnerBoard(`runner-${MACHINE}`)
    const thread = await memory.team.post("agent-board/projects", {
      text: "Added linux1",
      labels: { kind: "machine", machine: MACHINE, slots: "2", ...labels },
    })
    const registry = {
      machineThread: { id: thread.id, name: MACHINE },
      reviews: { enabled: false },
    } as RunnerRegistry
    const heartbeat = memory.board.heartbeat.bind(memory.board)
    let full = false
    memory.board.heartbeat = async (id, machine, beat) => {
      if (full && beat.files)
        throw new BoardError("too_many_labels", "16 labels at most", 400)
      return heartbeat(id, machine, beat)
    }
    const logged: string[] = []
    const scheduler = new HeartbeatScheduler({
      board: memory.board,
      machine: MACHINE,
      version: RUNNER_VERSION,
      adapters: [],
      reconcileMs: 60_000,
      now: () => new Date(),
      log: (line) => logged.push(line),
      signal: new AbortController().signal,
      getRegistry: () => registry,
      refreshRegistry: async () => registry,
      ensureRegistry: async () => registry,
      enabledHarnesses: () => [],
      isFeedLive: () => false,
      isDraining: () => false,
      freeSlots: () => 1,
      laneFree: () => ({}),
      endpointsForHeartbeat: () => [
        { environment: "home", output: "push", claudeCents: 0 },
      ],
      servesFiles,
      shouldScanReviews: () => false,
      isReviewStale: () => false,
      scanReviews: async () => {},
    })
    return {
      logged,
      fill: () => (full = true),
      beat: async () => {
        scheduler.beat()
        await scheduler.idle()
        const { labels: now } = (await memory.team.thread(thread.id)).message
        const parsed = parseMachine(now, thread.id)
        if (!parsed.ok) throw new Error(parsed.problems.join("; "))
        return { labels: now, machine: parsed.machine }
      },
      close: () => memory.close(),
    }
  }
  const address = "linux1.tail1234.ts.net:8443"

  it("tells the app that a push machine serves files", async () => {
    const w = await beatWith(true, { address })
    const { labels, machine } = await w.beat()
    await w.close()
    expect(labels.files).toBe("on")
    // The endpoint label is what older apps read, and it says what it did.
    expect(labels.endpoint).toBe("home:push:0")
    expect(servesFiles(machine)).toBe(true)
  })

  it("adds nothing without the setting, and clears a label left behind", async () => {
    const w = await beatWith(false, { address, files: "on" })
    const { labels, machine } = await w.beat()
    await w.close()
    expect(labels).not.toHaveProperty("files")
    expect(servesFiles(machine)).toBe(false)
  })

  it("keeps the machine online when its thread has no room for the label", async () => {
    const w = await beatWith(true)
    w.fill()
    const { labels } = await w.beat()
    await w.close()
    expect(labels.seen).toBeDefined()
    expect(labels).not.toHaveProperty("files")
    expect(w.logged).toEqual([expect.stringContaining("no room for files=on")])
  })

  it("reads older machines as before", () => {
    const at = (endpoint: string | undefined, more = {}) => {
      const parsed = parseMachine(
        {
          kind: "machine",
          machine: MACHINE,
          address,
          ...(endpoint ? { endpoint } : {}),
          ...more,
        },
        "msg_1"
      )
      if (!parsed.ok) throw new Error(parsed.problems.join("; "))
      return servesFiles(parsed.machine)
    }
    expect(at(undefined)).toBe(true)
    expect(at("home:tailnet:0")).toBe(true)
    expect(at("home:push:0")).toBe(false)
    expect(at("home:push:0", { files: "on" })).toBe(true)
    expect(at("home:push:0", { files: "on", address: undefined })).toBe(false)
  })
})

describe("review scan from a heartbeat", () => {
  it("uses the settings in force after model discovery", async () => {
    const settings = (enabled: boolean) =>
      ({ reviews: { enabled } }) as RunnerRegistry
    let registry = settings(true)
    const scanReviews = vi.fn(async () => {})
    const memory = createMemoryRunnerBoard(`runner-${MACHINE}`)
    const scheduler = new HeartbeatScheduler({
      board: memory.board,
      machine: MACHINE,
      version: RUNNER_VERSION,
      adapters: [
        {
          ...claudeAdapter(),
          // Automatic reviews are turned off while the CLI is still answering.
          models: async () => {
            registry = settings(false)
            return {}
          },
        },
      ],
      reconcileMs: 60_000,
      now: () => new Date(),
      log: () => {},
      signal: new AbortController().signal,
      getRegistry: () => registry,
      refreshRegistry: async () => registry,
      ensureRegistry: async () => registry,
      enabledHarnesses: () => ["claude"],
      isFeedLive: () => false,
      isDraining: () => false,
      freeSlots: () => 1,
      laneFree: () => ({}),
      endpointsForHeartbeat: () => undefined,
      shouldScanReviews: () => true,
      isReviewStale: () => true,
      scanReviews,
    })

    scheduler.beat()
    await scheduler.idle()
    await memory.close()

    expect(registry.reviews.enabled).toBe(false)
    expect(scanReviews).not.toHaveBeenCalled()
  })
})
