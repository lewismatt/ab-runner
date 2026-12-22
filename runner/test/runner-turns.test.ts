import {
  defaultOrchestrator,
  profileText,
} from "@ab-runner/protocol/runs/profiles"
import { policyText } from "@ab-runner/protocol/runs/policy"
import { reviewRefusal } from "@ab-runner/protocol/runs/request"
import { startChat } from "./helpers/chat"
import { parseSessionEvent } from "@ab-runner/protocol/runs/session-events"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { authorOf } from "../src/board"
import {
  ADMIN,
  MACHINE,
  TEAM,
  RUN,
  registerRunnerCleanup,
  replies,
  requestRun,
  setup,
  thread,
  until,
} from "./helpers/runner-world"

const DEFAULT_ORCHESTRATOR = defaultOrchestrator(TEAM, MACHINE)

registerRunnerCleanup()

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
      await until(async () =>
        replies(await thread(w), "run-status").some(
          (r) => r.labels.status === "waiting"
        )
      )
      expect(readFileSync(join(w.dir, "prompt.json"), "utf8")).toContain(
        reply.text
      )
      w.runner.control(RUN, { action: "cancel" })
      await w.runner.idle()
    }
  )

  it.each(["claude", "codex"] as const)(
    "delivers a second turn to %s and cancels",
    async (harness) => {
      const w = await setup({ mode: "replay", harness })
      await w.runner.handle(await requestRun(w))
      await until(async () =>
        replies(await thread(w), "run-status").some(
          (r) => r.labels.status === "waiting"
        )
      )
      expect(
        w.runner.control(RUN, { action: "reply", text: "Continue please" })
      ).toBe(true)
      await until(
        async () =>
          replies(await thread(w), "run-status").filter(
            (r) => r.labels.status === "waiting"
          ).length === 2
      )
      expect(readFileSync(join(w.dir, "prompt.json"), "utf8")).toContain(
        "Continue please"
      )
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
      expect(w.runner.control(RUN, { action: "cancel" })).toBe(true)
      await w.runner.idle()
      const t = await thread(w)
      expect(t.message.task?.state).toBe("ready")
      expect(t.message.labels.run).toBe(
        `cancelled:${MACHINE}/${harness}:${RUN}`
      )
      expect(replies(t, "run-status").map((r) => r.labels.status)).toEqual([
        "started",
        "waiting",
        "resumed",
        "waiting",
        "cancelled",
      ])
    }
  )
})

describe("a Codex run (AB-65)", () => {
  it("keeps the claim on manual Stop after codex exits", async () => {
    const w = await setup({ mode: "replay", harness: "codex" })
    expect(await w.runner.handle(await requestRun(w))).toBe("queued")
    await until(async () =>
      replies(await thread(w), "run-status").some(
        (r) => r.labels.status === "waiting"
      )
    )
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

  it("says so when the usage limit ends the run", async () => {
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
    await w.runner.handle(await requestRun(w))
    await until(async () =>
      replies(await thread(w), "run-status").some(
        (r) => r.labels.status === "usage-limit"
      )
    )
    expect((await thread(w)).message.labels.run).toBe(
      `limited:${MACHINE}/codex:${RUN}`
    )
    w.runner.control(RUN, { action: "cancel" })
    await w.runner.idle()
    const t = await thread(w)
    expect(replies(t, "run-status").map((r) => r.labels.status)).toEqual([
      "started",
      "usage-limit",
      "cancelled",
    ])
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

it.each([
  "gh is missing or cannot run on the agent user's PATH.",
  "gh is installed but could not authenticate to github.com.",
])("refuses a review before claiming when %s", async (message) => {
  const checkGitHubCli = vi.fn(async () => ({ ok: false, message }))
  const w = await setup({
    mode: "exit",
    taskLabels: { stage: "review", review: "agent" },
    runner: { checkGitHubCli },
  })
  const { team, board } = w.memory
  const config = (await board.registryRoots()).find(
    (entry) => entry.labels.kind === "config"
  )!
  await team.label(config.id, { set: { reviewers: w.harness } })
  await team
    .as("codex")
    .reply(w.taskId, { text: "ready", labels: { kind: "handoff" } })
  const claim = vi.spyOn(board.claims, "claim")
  const request = await requestRun(w, RUN, w.taskId, ADMIN, "review")
  await w.runner.handle(request)
  await w.runner.idle()
  await w.runner.handle(request)

  const t = await thread(w)
  expect(checkGitHubCli).toHaveBeenCalledTimes(1)
  expect(claim).not.toHaveBeenCalled()
  expect(t.message.task?.state).toBe("ready")
  expect(t.message.labels.run).toBe(`cancelled:${MACHINE}/claude:${RUN}`)
  expect(replies(t, "run-status")).toMatchObject([
    { labels: { status: "refused" }, text: `Not started: ${message}` },
  ])
  expect(replies(t, "session")).toHaveLength(0)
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
      runner: {
        checkGitHubCli: async () => ({ ok: true, message: "authenticated" }),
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
    runner: {
      checkGitHubCli: async () => ({ ok: true, message: "authenticated" }),
    },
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
