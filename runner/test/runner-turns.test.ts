import {
  defaultOrchestrator,
  profileText,
} from "@ab-runner/protocol/runs/profiles"
import { policyText } from "@ab-runner/protocol/runs/policy"
import { reviewRefusal } from "@ab-runner/protocol/runs/request"
import { startChat } from "./helpers/chat"
import { parseSessionEvent } from "@ab-runner/protocol/runs/session-events"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { authorOf } from "../src/board"
import {
  ADMIN,
  MACHINE,
  TEAM,
  RUN,
  type World,
  registerRunnerCleanup,
  replies,
  requestRun,
  setup,
  thread,
  until,
} from "./helpers/runner-world"

const DEFAULT_ORCHESTRATOR = defaultOrchestrator(TEAM, MACHINE)

registerRunnerCleanup()

/** What the harness was told, a turn at a time. */
const prompts = (w: World): string[] =>
  readFileSync(join(w.dir, "prompt.json.all"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))

describe("follow-up turns (AB-70)", () => {
  it.each(["claude", "codex"] as const)(
    "queues one reply during a busy %s turn",
    async (harness) => {
      const w = await setup({ mode: "gate", harness })
      await w.runner.handle(await requestRun(w))
      await until(async () => replies(await thread(w), "run-status").length > 0)
      const reply = { action: "reply", text: "Check again" } as const
      expect(w.runner.control(RUN, reply)).toBe(true)
      expect(w.runner.control(RUN, reply)).toBe(false)
      writeFileSync(join(w.dir, "gate"), "")
      await w.runner.idle()
      // The person's reply goes first, and the runner's own words after it.
      const said = prompts(w)
      expect(said).toHaveLength(4)
      expect(said[1]).toBe(reply.text)
      expect(said[2]).toContain("Carry on from where you stopped")
    }
  )

  it.each(["claude", "codex"] as const)(
    "tells %s to carry on twice in the same session, then frees the task (ABR-34)",
    async (harness) => {
      const w = await setup({ mode: "replay", harness })
      await w.runner.handle(await requestRun(w))
      await w.runner.idle()
      const [brief, first, last, ...more] = prompts(w)
      expect(more).toEqual([])
      expect(brief).toContain(`You are \`${harness}\``)
      expect(first).toContain("Carry on from where you stopped")
      expect(first).not.toContain("last reminder")
      expect(last).toContain("last reminder")
      const args = JSON.parse(
        readFileSync(join(w.dir, "prompt.json.args"), "utf8")
      )
      if (harness === "claude")
        expect(args.slice(1, 3)).toEqual([
          "--resume",
          "bca57c77-6a33-4f55-8a2d-738d14fcc119",
        ])
      else
        expect(args.slice(-6)).toEqual([
          "exec",
          "resume",
          "--json",
          "--dangerously-bypass-approvals-and-sandbox",
          "01a27b2d-edb8-7771-936d-024bfbd8c7a9",
          "-",
        ])
      const t = await thread(w)
      expect(t.message.task?.state).toBe("ready")
      expect(t.message.labels.wip).toBeUndefined()
      expect(t.message.labels["wip-until"]).toBeUndefined()
      expect(t.message.labels.run).toBe(`stopped:${MACHINE}/${harness}:${RUN}`)
      const statuses = replies(t, "run-status")
      expect(statuses.map((r) => r.labels.status)).toEqual([
        "started",
        "resumed",
        "resumed",
        "stopped",
      ])
      expect(statuses[1].text).toContain("carry on (1 of 2)")
      const [session] = replies(t, "session")
      expect(session.labels.status).toBe("stopped")
      expect(session.text).toContain("told it 2 times to carry on")
      expect(session.text).toContain("the runner released the task")
    }
  )

  it.each(["handoff", "question"] as const)(
    "ends as finished when the agent settles with a %s after being told to carry on",
    async (kind) => {
      const w = await setup({ mode: "replay", harness: "codex" })
      const { board, team } = w.memory
      const reply = board.reply.bind(board)
      // The agent's work in its second turn: it posts and lets go of the task.
      board.reply = async (id, text, labels) => {
        if (labels.status === "resumed") {
          await team
            .as("codex")
            .reply(id, { text: "Settled", labels: { kind } })
          await board.claims.release(id, "codex")
        }
        return reply(id, text, labels)
      }
      await w.runner.handle(await requestRun(w))
      await w.runner.idle()
      expect(prompts(w)).toHaveLength(2)
      const t = await thread(w)
      expect(t.message.labels.run).toBe(`finished:${MACHINE}/codex:${RUN}`)
      expect(replies(t, "session")[0].text).not.toContain("without a handoff")
    }
  )

  it("stops at once when the agent let go of the task without finishing it", async () => {
    const w = await setup({ mode: "gate", harness: "codex" })
    await w.runner.handle(await requestRun(w))
    await until(async () => replies(await thread(w), "run-status").length > 0)
    await w.memory.board.claims.release(w.taskId, "codex")
    writeFileSync(join(w.dir, "gate"), "")
    await w.runner.idle()
    expect(prompts(w)).toHaveLength(1)
    const [session] = replies(await thread(w), "session")
    expect(session.text).toContain("no longer holds the task")
    expect(session.text).not.toContain("released the task")
  })

  it("carries on when the board can't renew the claim just then", async () => {
    const w = await setup({ mode: "replay", harness: "codex" })
    const { claims } = w.memory.board
    claims.renew = async () => {
      throw new Error("board unavailable")
    }
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()
    expect(prompts(w)).toHaveLength(3)
    expect((await thread(w)).message.task?.state).toBe("ready")
  })
})

describe("a Codex run (AB-65)", () => {
  it("keeps the claim on manual Stop", async () => {
    const w = await setup({ mode: "gate", harness: "codex" })
    expect(await w.runner.handle(await requestRun(w))).toBe("queued")
    await until(async () => {
      const log = join(w.dir, "logs", `${RUN}.jsonl`)
      return (
        existsSync(log) && readFileSync(log, "utf8").includes("Fixed `add`")
      )
    })
    expect(w.runner.control(RUN, { action: "stop" })).toBe(true)
    await w.runner.idle()
    const t = await thread(w)
    expect(t.message.task?.state).toBe("claimed")
    expect(t.message.labels.run).toBe(`stopped:${MACHINE}/codex:${RUN}`)
    expect(replies(t, "session")[0].text).toContain("An admin stopped")
    // The prompt arrived whole, and stdin closed (the fake only answers at EOF).
    const prompt = readFileSync(join(w.dir, "prompt.json"), "utf8")
    expect(prompt).toContain("You are `codex`")
    expect(prompt).toContain("Pass `--as codex` on every board write")
    expect(prompt).toContain(
      join(w.dir, "repos", "demo.wt", "codex", "dm-7-make-the-demo-work")
    )

    const childEnv = JSON.parse(readFileSync(join(w.dir, "env.json"), "utf8"))
    expect(childEnv.OPENAI_API_KEY).toBeUndefined()
    expect(childEnv.RUNNER_SECRET).toBeUndefined()

    const events = readFileSync(join(w.dir, "logs", `${RUN}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => parseSessionEvent(l)!)
    expect(events.filter((e) => e.type === "file_change")).toHaveLength(3)
    expect(
      events.find((e) => e.type === "status" && e.state === "session")
    ).toMatchObject({ session: "01a27b2d-edb8-7771-936d-024bfbd8c7a9" })
  })

  it("holds the claim as codex, so the agent's own release as codex works", async () => {
    const w = await setup({ mode: "gate", harness: "codex" })
    await w.runner.handle(await requestRun(w))
    await until(async () => replies(await thread(w), "run-status").length > 0)
    // Someone else can't take it, and codex's own release is the claim's.
    expect(
      await w.memory.board.claims.claim(w.taskId, "claude", 3600)
    ).not.toBe("ok")
    await w.memory.team
      .as("codex")
      .reply(w.taskId, { text: "## Handoff", labels: { kind: "handoff" } })
    await w.memory.team.as("codex").label(w.taskId, {
      set: { stage: "review" },
      unset: ["wip", "wip-until"],
    })
    expect(await w.memory.board.claims.release(w.taskId, "codex")).toBe("ok")
    writeFileSync(join(w.dir, "gate"), "")
    await w.runner.idle()

    const t = await thread(w)
    const [session] = replies(t, "session")
    expect(session.labels.status).toBe("finished")
    expect(session.text).not.toContain("without a handoff")
    expect(t.message.labels.stage).toBe("review")
  })

  it("reports a turn that failed as a failed run", async () => {
    const w = await setup({
      mode: "replay",
      harness: "codex",
      stream: "codex-error.jsonl",
    })
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()
    const t = await thread(w)
    expect(replies(t, "session")[0].labels).toMatchObject({
      status: "failed",
      exit: "1",
    })
    expect(t.message.labels.run).toBe(`failed:${MACHINE}/codex:${RUN}`)
    expect(t.message.task?.state).toBe("ready")
  })

  /** A Codex run whose first turn ends at the usage limit. */
  const limited = async () => {
    const w = await setup({ mode: "replay", harness: "codex" })
    const stream = join(w.dir, "limit.jsonl")
    writeFileSync(
      stream,
      [
        { type: "thread.started", thread_id: "t-1" },
        { type: "turn.started" },
        {
          type: "turn.failed",
          error: { message: "You've hit your usage limit. Try again later." },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n")
    )
    w.env.FAKE_STREAM = stream
    return w
  }

  it.each([
    [true, "stops this run and frees the task."],
    [false, "stops this run."],
  ])("says what a usage limit does (claimed: %s)", async (claimed, words) => {
    const w = await limited()
    if (!claimed) {
      // The agent gave the task back before its usage ran out.
      const read = w.memory.board.thread.bind(w.memory.board)
      w.memory.board.thread = async (id) => {
        const t = await read(id)
        const { task } = t.message
        return task?.state === "claimed"
          ? {
              ...t,
              message: { ...t.message, task: { ...task, state: "ready" } },
            }
          : t
      }
    }
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()
    const said = replies(await thread(w), "run-status").find(
      (r) => r.labels.status === "usage-limit"
    )
    expect(said?.text).toMatch(new RegExp(`${words.replace(".", "\\.")}$`))
  })

  it("says so when the usage limit ends the run", async () => {
    const w = await limited()
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()
    const t = await thread(w)
    expect(replies(t, "run-status").map((r) => r.labels.status)).toEqual([
      "started",
      "usage-limit",
      "stopped",
    ])
    // Freed at once: usage can take hours to come back (ABR-34).
    expect(t.message.task?.state).toBe("ready")
    expect(t.message.labels.run).toBe(`stopped:${MACHINE}/codex:${RUN}`)
    expect(prompts(w)).toHaveLength(1)
    const [session] = replies(t, "session")
    expect(session.text).toContain("usage limit")
  })
})

it("resumes a chat on a second turn with no task to renew", async () => {
  const w = await setup({ mode: "replay", slots: 1 })
  const id = await startChat(w.memory.team.as(ADMIN), {
    repo: "example-org/demo",
    machine: MACHINE,
    harness: "claude",
    prompt: "Explain this repository",
    id: crypto.randomUUID(),
  })
  const [request] = replies(await thread(w, id), "run")
  await w.runner.handle(request)
  const turns = async () =>
    replies(await thread(w, id), "run-status").filter(
      (r) => r.labels.status === "waiting"
    ).length
  await until(async () => (await turns()) === 1)
  expect(
    w.runner.control(request.labels.run, {
      action: "reply",
      text: "What else?",
    })
  ).toBe(true)
  await until(async () => (await turns()) === 2)
  expect(readFileSync(w.env.FAKE_PROMPT_OUT, "utf8")).toContain("What else?")
  w.runner.control(request.labels.run, { action: "cancel" })
  await w.runner.idle()
  expect((await thread(w, id)).message.labels.run).toMatch(/^cancelled:/)
})

it.each([
  {
    stage: "implement",
    review: "agent",
    author: "external",
    reviewers: ["claude"],
    reason: "The task must be at stage=review (current stage: implement).",
  },
  {
    stage: "review",
    review: "human",
    author: "external",
    reviewers: ["claude"],
    reason: "The task must have agent review (current policy: human).",
  },
  {
    stage: "review",
    review: "agent",
    author: null,
    reviewers: ["claude"],
    reason:
      "The task has no kind=handoff reply naming its last implementer. Ask the implementer to post a handoff.",
  },
  {
    stage: "review",
    review: "agent",
    author: "claude",
    reviewers: ["claude"],
    reason: "claude is the last implementer and cannot review its own work.",
  },
  {
    stage: "review",
    review: "agent",
    author: "external",
    reviewers: ["codex"],
    reason: "claude is not in the configured reviewers list.",
  },
] as const)("refuses a review before claiming: $reason", async (example) => {
  const w = await setup({
    mode: "exit",
    taskLabels: { stage: example.stage, review: example.review },
  })
  const { team, board } = w.memory
  await team.as(ADMIN).post("agent-board/projects", {
    text: policyText({
      reviews: {
        enabled: false,
        reviewers: [...example.reviewers],
        merge: true,
      },
    }),
    labels: { kind: "policy" },
  })
  if (example.author)
    await team.as(example.author).reply(w.taskId, {
      text: "Ready for review.",
      labels: { kind: "handoff" },
    })
  // A summary from an external implementer does not establish independence.
  await team.as("external").reply(w.taskId, {
    text: "Ready for review.",
    labels: { kind: "summary" },
  })
  const claim = vi.spyOn(board.claims, "claim")
  await w.runner.handle(await requestRun(w, RUN, w.taskId, ADMIN, "review"))
  await w.runner.idle()
  const t = await thread(w)
  expect(claim).not.toHaveBeenCalled()
  expect(t.message.task?.state).toBe("ready")
  expect(t.message.labels.run).toBe(`cancelled:${MACHINE}/claude:${RUN}`)
  expect(replies(t, "run-status")).toMatchObject([
    { labels: { status: "refused" }, text: `Not started: ${example.reason}` },
  ])
})

it("explains an unattributed handoff", () => {
  expect(
    reviewRefusal(
      {
        key: "DM-7",
        nativeState: "ready",
        stage: "review",
        reviewPolicy: "agent",
        labels: {},
        latestHandoff: { author: null },
      },
      "claude",
      ["claude"]
    )
  ).toBe("The latest handoff has no identifiable author.")
})

it.each(["approve", "changes"] as const)(
  "finishes a review run when the reviewer posts %s and releases the claim",
  async (verdict) => {
    const w = await setup({
      mode: "gate",
      taskLabels: {
        stage: "review",
        review: "agent",
        pr: "https://github.com/example-org/demo/pull/7",
      },
    })
    const { board, team } = w.memory
    await team.as("external").reply(w.taskId, {
      text: "Ready for review.",
      labels: { kind: "handoff" },
    })
    await w.runner.handle(await requestRun(w, RUN, w.taskId, ADMIN, "review"))
    await until(async () =>
      replies(await thread(w), "run-status").some(
        (r) => r.labels.status === "started"
      )
    )
    await team.as("claude").reply(w.taskId, {
      text: "## Review",
      labels: { kind: "review", verdict },
    })
    await team.as("claude").reply(w.taskId, {
      text: "Review summary.",
      labels: { kind: "summary" },
    })
    await team.label(w.taskId, {
      set: { stage: verdict === "changes" ? "implement" : "review" },
      unset: ["wip", "wip-until"],
    })
    await board.claims.release(w.taskId, "claude")
    writeFileSync(join(w.dir, "gate"), "")
    await w.runner.idle()

    const t = await thread(w)
    expect(t.message.task?.state).toBe("ready")
    expect(t.message.labels.run).toBe(`finished:${MACHINE}/claude:${RUN}`)
    const [session] = replies(t, "session")
    expect(session.labels.status).toBe("finished")
    expect(session.text).not.toContain("without a handoff")
  }
)

it("requests one review per handoff on another harness only when enabled", async () => {
  const {
    runner,
    memory: { team, board },
    taskId,
  } = await setup({
    mode: "exit",
    slots: 1,
    taskLabels: { stage: "review", review: "agent" },
    models: { test: ["medium", "high"] },
  })
  const machine = (await board.registryRoots()).find(
    (r) => r.labels.kind === "machine"
  )!
  await team.label(machine.id, { set: { "default-claude": "test:high" } })
  await team
    .as("codex")
    .reply(taskId, { text: "ready", labels: { kind: "handoff" } })
  const config = (await board.registryRoots()).find(
    (r) => r.labels.kind === "config"
  )!
  await runner.scanReviews()
  expect((await board.thread(taskId)).message.labels.run).toBeUndefined()
  await team.label(config.id, {
    set: { "auto-review": "on", reviewers: "claude" },
  })
  await runner.scanReviews()
  expect((await board.thread(taskId)).message.labels.run).toBeUndefined()
  await team.as(ADMIN).post("agent-board/projects", {
    text: policyText({
      reviews: { enabled: true, reviewers: ["claude"], merge: true },
    }),
    labels: { kind: "policy" },
  })
  await team.label(taskId, { set: { review: "human" } })
  await runner.scanReviews()
  await team.label(taskId, { set: { review: "agent" } })
  await team
    .as("claude")
    .reply(taskId, { text: "revised", labels: { kind: "handoff" } })
  await runner.scanReviews()
  expect((await board.thread(taskId)).message.labels.run).toBeUndefined()
  await team
    .as("codex")
    .reply(taskId, { text: "final", labels: { kind: "handoff" } })
  await Promise.all([runner.scanReviews(), runner.scanReviews()])
  await runner.idle()
  await runner.scanReviews()
  const { replies } = await board.thread(taskId)
  const requests = replies.filter((r) => r.labels.kind === "run")
  expect(requests).toMatchObject([
    {
      labels: {
        mode: "review",
        harness: "claude",
        model: "test",
        effort: "high",
      },
    },
  ])
  expect(
    replies.find((r) => r.labels.kind === "session")?.labels
  ).toMatchObject({ model: "test", effort: "high" })
  expect(authorOf(requests[0]).profile).toBe(board.profile)
  expect(replies.filter((r) => r.labels.status === "started")).toHaveLength(1)
})

it("reviews a task whose claim has run out, and not one still held", async () => {
  let ahead = 0
  const w = await setup({
    mode: "exit",
    taskLabels: { stage: "review", review: "agent" },
    runner: { now: () => new Date(Date.now() + ahead) },
  })
  const { board, team } = w.memory
  await team
    .as("codex")
    .reply(w.taskId, { text: "ready", labels: { kind: "handoff" } })
  await team.as(ADMIN).post("agent-board/projects", {
    text: policyText({
      reviews: { enabled: true, reviewers: ["claude"], merge: true },
    }),
    labels: { kind: "policy" },
  })
  await team.as("codex").tasks.claim(w.taskId, { lease: 3600 })
  const requests = async () =>
    replies(await board.thread(w.taskId), "run").map((r) => r.labels.mode)
  await w.runner.scanReviews()
  expect(await requests()).toEqual([])
  // The board goes on saying `claimed`: only its time tells.
  ahead = 3600_000 + 1000
  await w.runner.scanReviews()
  expect((await board.thread(w.taskId)).message.task?.state).toBe("claimed")
  expect(await requests()).toEqual(["review"])
  await w.runner.idle()
})

it("leaves automatic reviews unrequested while all slots are busy", async () => {
  const w = await setup({ mode: "gate", slots: 1 })
  const { board, team } = w.memory
  const { task } = await team.tasks.create("demo/work", {
    text: "Review",
    labels: { key: "DM-8", stage: "review", review: "agent" },
  })
  await team
    .as("codex")
    .reply(task.id, { text: "ready", labels: { kind: "handoff" } })
  await w.runner.handle(await requestRun(w))
  await team.as(ADMIN).post("agent-board/projects", {
    text: policyText({
      reviews: { enabled: true, reviewers: ["claude"], merge: true },
    }),
    labels: { kind: "policy" },
  })
  await w.runner.scanReviews()
  expect(w.runner.state().free).toBe(0)
  expect((await board.thread(task.id)).message.labels.run).toBeUndefined()
})

it("starts and resumes the orchestrator profile in an empty scratch workspace", async () => {
  const prepareWorktree = vi.fn(async () => {
    throw new Error("Unexpected checkout")
  })
  const w = await setup({
    mode: "replay",
    slots: 1,
    models: { test: ["high"] },
    runner: { prepareWorktree },
  })
  const app = w.memory.team.as(ADMIN)
  await app.post("agent-board/projects", {
    text: profileText({
      ...DEFAULT_ORCHESTRATOR,
      endpoint: MACHINE,
      choice: { model: "test", effort: "high" },
    }),
    labels: { kind: "profile", profile: "orchestrator" },
  })
  const id = await startChat(app, {
    profile: {
      name: "orchestrator",
      choice: { model: "test", effort: "high" },
    },
    machine: MACHINE,
    harness: DEFAULT_ORCHESTRATOR.harness,
    prompt: "What is ready?",
    id: crypto.randomUUID(),
  })
  const [request] = replies(await thread(w, id), "run")
  expect(await w.runner.handle(request)).toBe("queued")
  await until(async () =>
    replies(await thread(w, id), "run-status").some(
      (r) => r.labels.status === "waiting"
    )
  )
  expect(prepareWorktree).not.toHaveBeenCalled()
  const { readdirSync, existsSync } = await import("node:fs")
  const workspace = join(w.dir, "logs", "tmp", request.labels.run, "workspace")
  expect(readdirSync(workspace)).toEqual([])
  expect(
    w.runner.control(request.labels.run, {
      action: "reply",
      text: "Check again",
    })
  ).toBe(true)
  await until(
    async () =>
      replies(await thread(w, id), "run-status").filter(
        (r) => r.labels.status === "waiting"
      ).length === 2
  )
  expect(readdirSync(workspace)).toEqual([])
  w.runner.control(request.labels.run, { action: "cancel" })
  await w.runner.idle()
  expect(existsSync(workspace)).toBe(false)
})

it("refuses a queued orchestrator run when dispatch is changed back to press", async () => {
  const w = await setup({ mode: "gate", slots: 1 })
  const { team } = w.memory
  const app = team.as(ADMIN)
  const second = (
    await team.tasks.create("demo/work", {
      text: "Another task",
      labels: { key: "DM-8" },
    })
  ).task
  await app.post("agent-board/projects", {
    text: policyText({ dispatch: "direct" }),
    labels: { kind: "policy" },
  })
  await w.runner.handle(await requestRun(w))
  const next = await requestRun(w, "r_aaaaaaaaaa", second.id, "orchestrator")
  expect(await w.runner.handle(next)).toBe("queued")
  await until(async () =>
    replies(await thread(w), "run-status").some(
      (r) => r.labels.status === "started"
    )
  )
  await app.post("agent-board/projects", {
    text: policyText({ dispatch: "press" }),
    labels: { kind: "policy" },
  })
  w.runner.control(RUN, { action: "cancel" })
  await w.runner.idle()
  const stopped = await thread(w, second.id)
  expect(stopped.message.labels.run).toMatch(/^cancelled:/)
  expect(replies(stopped, "run-status").map((r) => r.labels.status)).toEqual([
    "refused",
  ])
})

it("refuses an unenforceable profile before claiming or making a worktree", async () => {
  const prepareWorktree = vi.fn(async () => {
    throw new Error("Unexpected checkout")
  })
  const w = await setup({
    mode: "exit",
    slots: 1,
    models: { test: ["high"] },
    runner: { prepareWorktree },
  })
  const { team, board } = w.memory
  await team.as(ADMIN).post("agent-board/projects", {
    text: profileText({
      ...DEFAULT_ORCHESTRATOR,
      name: "bad-profile",
      endpoint: MACHINE,
      instructions: { kind: "prompt", text: "Work" },
      limits: { kind: "codex", sandbox: "read-only" },
      choice: { model: "test", effort: "high" },
    }),
    labels: { kind: "profile", profile: "bad-profile" },
  })
  await team.label(w.taskId, {
    set: { run: `requested:${MACHINE}/claude:${RUN}` },
  })
  const request = await team.as(ADMIN).reply(w.taskId, {
    text: "Requested",
    labels: {
      kind: "run",
      run: RUN,
      machine: MACHINE,
      harness: "claude",
      profile: "bad-profile",
      model: "test",
      effort: "high",
    },
  })
  const claim = vi.spyOn(board.claims, "claim")
  await w.runner.handle(request)
  await w.runner.idle()
  expect(prepareWorktree).not.toHaveBeenCalled()
  expect(claim).not.toHaveBeenCalled()
  expect(
    replies(await thread(w), "run-status").map((r) => r.labels.status)
  ).toEqual(["refused"])
})
