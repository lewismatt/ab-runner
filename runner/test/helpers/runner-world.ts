import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach } from "vitest"
import { type MessageView } from "../../src/board"
import {
  createMemoryRunnerBoard,
  type MemoryRunnerBoard,
} from "../../src/board/testing"
import { claudeAdapter } from "../../src/harness/claude"
import { codexAdapter } from "../../src/harness/codex"
import { Runner, type RunnerOptions } from "../../src/runner"
import { Transcripts, type TranscriptSink } from "../../src/transcripts"

export const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url))
export const ADMIN = "owner-1234"
export const MACHINE = "testpc"
export const TEAM = "testteam"
// Distinct per worker so parallel runner test files never collide on AGENT_BOARD_RUN teardown.
export const RUN = `r_${randomBytes(5).toString("hex")}`

export type World = {
  memory: MemoryRunnerBoard
  runner: Runner
  newRunner: () => Runner
  dir: string
  taskId: string
  env: Record<string, string>
  harness: "claude" | "codex"
}

let world: World | undefined

export function registerRunnerCleanup() {
  afterEach(async () => {
    if (!world) return
    await world.runner.stop("test over")
    await world.memory.close()
    rmSync(world.dir, { recursive: true, force: true })
    world = undefined
  })
}

/** A registry, a task, and a runner whose harness is `fake-claude.mjs` (or `fake-codex.mjs`) in `mode`. */
export async function setup(options: {
  mode: "replay" | "exit" | "gate" | "silent"
  harness?: "claude" | "codex"
  /** The recorded output the fake harness replays. */
  stream?: string
  slots?: number
  idleMs?: number
  renewMs?: number
  minRenewMs?: number
  taskLabels?: Record<string, string>
  /** Where the session logs go, relative to the test's folder (default `logs`). */
  logDir?: string
  /** Where transcripts upload (AB-69); none by default. */
  transcriptSink?: TranscriptSink
  /** More environment for the fake harness. */
  env?: Record<string, string>
  /** More runner options (store pruning, the clock). */
  models?: Record<string, string[]>
  runner?: Partial<RunnerOptions>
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
  if (options.slots)
    await team.post("agent-board/projects", {
      text: "testpc",
      labels: {
        kind: "machine",
        machine: MACHINE,
        slots: String(options.slots),
      },
    })
  const { task } = await team.tasks.create("demo/work", {
    text: "Make the demo work\n\n## Acceptance criteria\n- [ ] it works",
    labels: { key: "DM-7", priority: "P1", ...options.taskLabels },
  })

  const dir = mkdtempSync(join(tmpdir(), "runner-test-"))
  const env = {
    PATH: process.env.PATH ?? "",
    FAKE_MODE: options.mode,
    FAKE_STREAM: fixture(
      options.stream ??
        (options.harness === "codex"
          ? "codex-exec.jsonl"
          : "claude-stream.jsonl")
    ),
    FAKE_GATE: join(dir, "gate"),
    FAKE_PROMPT_OUT: join(dir, "prompt.json"),
    FAKE_ENV_OUT: join(dir, "env.json"),
    ANTHROPIC_API_KEY: "should-not-reach-the-harness",
    OPENAI_API_KEY: "should-not-reach-the-harness",
    RUNNER_SECRET: "runner-only",
    ...options.env,
  }
  const harness = options.harness ?? "claude"
  const real = harness === "codex" ? codexAdapter() : claudeAdapter()
  const adapter = {
    ...real,
    models: options.models ? async () => options.models! : undefined,
    command: (paths: Parameters<typeof real.command>[0], resume?: string) => ({
      command: process.execPath,
      args: [
        fixture(`fake-${harness}.mjs`),
        ...real.command(paths, resume).args,
      ],
    }),
  }
  const newRunner = () =>
    new Runner({
      board: memory.board,
      machine: MACHINE,
      adapters: [adapter],
      harnesses: [harness],
      appPrincipal: "board:client", // the in-memory board's handle stands in for the app
      team: TEAM,
      acceptOwnUser: false,
      logDir: join(dir, options.logDir ?? "logs"),
      reposDir: join(dir, "repos"),
      leaseSeconds: 3600,
      renewMs: options.renewMs ?? 60_000,
      minRenewMs: options.minRenewMs ?? 20,
      idleMs: options.idleMs ?? 60_000,
      killGraceMs: 500,
      prepareWorktree: async (plan) =>
        void mkdirSync(plan.path, { recursive: true }),
      env,
      retryMs: 50,
      transcripts: options.transcriptSink
        ? new Transcripts({
            dir: join(dir, options.logDir ?? "logs"),
            sink: options.transcriptSink,
            labelReply: (id, labels) => memory.board.labelMessage(id, labels),
            retryDelay: () => 20,
          })
        : null,
      ...options.runner,
    })
  world = {
    memory,
    runner: newRunner(),
    newRunner,
    dir,
    taskId: task.id,
    env,
    harness,
  }
  return world
}

/** Requests a run as the app does: the `run` label, then the request reply as an admin's profile. */
export async function requestRun(
  w: World,
  run = RUN,
  taskId = w.taskId,
  as = ADMIN,
  mode: "implement" | "review" = "implement"
): Promise<MessageView> {
  await w.memory.team.label(taskId, {
    set: { run: `requested:${MACHINE}/${w.harness}:${run}` },
  })
  return w.memory.team.as(as).reply(taskId, {
    text: `Run requested on ${MACHINE} with ${w.harness}`,
    labels: {
      kind: "run",
      run,
      machine: MACHINE,
      harness: w.harness,
      mode,
    },
  })
}

export async function thread(w: World, id = w.taskId) {
  return w.memory.team.thread(id)
}

export const replies = (t: { replies: MessageView[] }, kind: string) =>
  t.replies.filter((r) => r.labels?.kind === kind)

export async function until<T>(
  check: () => Promise<T | undefined | false>,
  ms = 5000
): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error("timed out")
    await new Promise((r) => setTimeout(r, 10))
  }
}
