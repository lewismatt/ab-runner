/** Merging an approved task's pull request (ABR-31): an admin's `kind=merge` reply. */
import { mergeRequestReply } from "@ab-runner/protocol/runs/request"
import { afterEach, describe, expect, it } from "vitest"
import type { MessageView } from "../src/board"
import { mergeRequested } from "../src/requests"
import { FakeGitHub, PR } from "./helpers/fake-github"
import {
  ADMIN,
  MACHINE,
  registerRunnerCleanup,
  replies,
  setup,
  thread,
  until,
  type World,
} from "./helpers/runner-world"

let gh: FakeGitHub

registerRunnerCleanup()
afterEach(() => gh.close())

/** A task in review with an open PR whose CI passed. */
async function world(taskLabels: Record<string, string> = {}): Promise<World> {
  gh = new FakeGitHub()
  return setup({
    mode: "exit",
    taskLabels: { stage: "review", pr: PR, ...taskLabels },
    runner: { mergeIO: gh.io(), mergeRetryMs: 20 },
  })
}

/** Asks as the app does: a reply under an admin's profile. */
const ask = (
  w: World,
  {
    as = ADMIN,
    pr = PR,
    head = gh.head,
    machine = MACHINE,
  }: { as?: string; pr?: string; head?: string; machine?: string } = {}
): Promise<MessageView> =>
  w.memory.team.as(as).reply(w.taskId, mergeRequestReply({ machine, pr, head }))

const statuses = async (w: World) =>
  replies(await thread(w), "merge-status").map((r) => r.labels.status)

const state = async (w: World) => (await thread(w)).message.task?.state

async function expectMerged(w: World, head = gh.head) {
  expect(await state(w)).toBe("completed")
  expect(gh.merges).toEqual([
    `PUT repos/example-org/demo/pulls/12/merge merge_method=squash sha=${head}`,
  ])
  expect((await statuses(w)).filter((s) => s === "merged")).toHaveLength(1)
}

/** The reason is on the thread, the task is open in review, and nothing merged. */
async function expectRefused(w: World, reason: RegExp) {
  const t = await thread(w)
  const last = replies(t, "merge-status").at(-1)!
  expect(last.labels.status).toBe("refused")
  expect(last.text).toMatch(reason)
  expect(t.message.task?.state).toBe("ready")
  expect(t.message.labels.stage).toBe("review")
  expect(gh.merged).toBe(false)
}

describe("a merge an admin asks for", () => {
  it("squash-merges the approved commit, then completes the task", async () => {
    const w = await world()
    const following = w.runner.start()
    const request = await ask(w)
    await until(async () => (await statuses(w)).includes("merged"))
    await expectMerged(w)
    const t = await thread(w)
    expect(t.message.task?.result).toBe(`approved by ${ADMIN}: ${PR}`)
    expect(replies(t, "merge-status")[0].labels).toMatchObject({
      request: request.id,
      head: gh.head,
    })
    await w.runner.stop()
    await following
  })

  it("completes the task only once GitHub shows the merge", async () => {
    const w = await world()
    // GitHub says yes, but the PR shows it two reads later.
    gh.onMerge = () => ({ code: 0, stdout: "{}", stderr: "" })
    const seen: (string | undefined)[] = []
    gh.onSleep = async () => {
      seen.push(await state(w))
      if (seen.length === 2) gh.merge()
    }
    expect(await w.runner.merge(await ask(w))).toBe("merged")
    expect(seen).toEqual(["claimed", "claimed"])
    await expectMerged(w)
  })

  it("tries again when it can't learn whether GitHub merged, and merges once", async () => {
    const w = await world()
    gh.onMerge = () => ({ code: null, stdout: "", stderr: "" })
    expect(await w.runner.merge(await ask(w))).toBe("retry")
    expect(await state(w)).toBe("ready")
    expect(await statuses(w)).toEqual([])
    gh.merge() // it had
    await until(async () => (await statuses(w)).includes("merged"))
    await expectMerged(w)
  })

  it("completes the task when the PR is already merged at that commit", async () => {
    const w = await world()
    gh.merge()
    expect(await w.runner.merge(await ask(w))).toBe("merged")
    expect(await state(w)).toBe("completed")
    expect(gh.writes).toEqual([])
  })

  it("merges once on repeated requests and redelivered ones", async () => {
    const w = await world()
    const first = await ask(w)
    const second = await ask(w)
    await Promise.all([
      w.runner.merge(first),
      w.runner.merge(second),
      w.runner.merge(second),
    ])
    expect(await w.runner.merge(await ask(w))).toBe("ignored")
    await expectMerged(w)
  })
})

describe("a PR that is only behind main", () => {
  it("is updated, tested again, and merged at the updated head", async () => {
    const w = await world()
    gh.advanceMain()
    let waits = 0
    gh.onSleep = () => {
      if (++waits === 1) gh.ci.set(gh.tip, { conclusion: null })
      if (waits === 3) gh.ci.set(gh.tip, { conclusion: "success" })
    }
    expect(await w.runner.merge(await ask(w))).toBe("merged")
    expect(gh.tip).not.toBe(gh.head)
    await expectMerged(w, gh.tip)
    expect(await statuses(w)).toEqual(["updating", "merged"])
  })

  it("isn't merged when CI fails on the updated head", async () => {
    const w = await world()
    gh.advanceMain()
    gh.onSleep = () => void gh.ci.set(gh.tip, { conclusion: "failure" })
    expect(await w.runner.merge(await ask(w))).toBe("refused")
    await expectRefused(w, /CI failed \(failure\) on the PR updated with main/)
    expect(gh.merges).toEqual([])
  })

  it("isn't merged when the new head carries more than main", async () => {
    const w = await world()
    gh.advanceMain()
    gh.smuggle = true
    expect(await w.runner.merge(await ask(w))).toBe("refused")
    await expectRefused(w, /new commits/)
    expect(gh.merges).toEqual([])
  })

  it("isn't merged when someone else updated it", async () => {
    const w = await world()
    gh.advanceMain()
    gh.update()
    gh.ci.set(gh.tip, { conclusion: "success" })
    expect(await w.runner.merge(await ask(w))).toBe("refused")
    await expectRefused(w, /new commits/)
  })

  it("is finished by the next runner when this one stops while waiting", async () => {
    const w = await world()
    gh.advanceMain()
    let stopping: Promise<void> | undefined
    gh.onSleep = () => void (stopping ??= w.runner.stop())
    expect(await w.runner.merge(await ask(w))).toBe("stopped")
    await stopping
    expect(await statuses(w)).toEqual(["updating"])
    expect(await state(w)).toBe("ready")

    gh.ci.set(gh.tip, { conclusion: "success" })
    const next = w.newRunner()
    await next.recover()
    await next.idle()
    await expectMerged(w, gh.tip)
    await next.stop()
  })

  it("isn't merged when the task is sent back while CI runs", async () => {
    const w = await world()
    gh.advanceMain()
    gh.onSleep = async () => {
      if (gh.ci.has(gh.tip)) return
      await w.memory.team.as(ADMIN).reply(w.taskId, {
        text: "Wait",
        labels: { kind: "review", verdict: "changes" },
      })
      gh.ci.set(gh.tip, { conclusion: "success" })
    }
    expect(await w.runner.merge(await ask(w))).toBe("refused")
    await expectRefused(w, /sent back after this approval/)
    expect(gh.merges).toEqual([])
  })
})

describe("a PR that can't be merged", () => {
  it.each<[string, () => void, RegExp]>([
    ["has new commits", () => void gh.push(), /new commits/],
    [
      "failed CI",
      () => void gh.ci.set(gh.head, { conclusion: "failure" }),
      /CI failed/,
    ],
    [
      "is still in CI",
      () => void gh.ci.set(gh.head, { conclusion: null }),
      /CI is still running/,
    ],
    ["never ran CI", () => gh.ci.clear(), /CI has not started/],
    [
      "passed only another workflow's check",
      () => void gh.ci.set(gh.head, { conclusion: "success", workflow: "X" }),
      /CI has not started/,
    ],
    [
      "passed CI only for another PR",
      () => void gh.ci.set(gh.head, { conclusion: "success", pr: 13 }),
      /CI has not started/,
    ],
    [
      "conflicts with main",
      () => void (gh.mergeable = false),
      /conflicts with main/,
    ],
    [
      "never gets a mergeable answer",
      () => void (gh.mergeable = null),
      /still working out/,
    ],
    ["is closed", () => void (gh.state = "closed"), /closed/],
    [
      "can't be reached without a GitHub sign-in",
      () => void (gh.signedIn = false),
      /no working GitHub sign-in/,
    ],
    [
      "GitHub refuses to merge",
      () =>
        void (gh.onMerge = () => ({
          code: 1,
          stdout: "",
          stderr: "gh: Pull Request is not mergeable (HTTP 405)\n",
        })),
      /GitHub refused the merge: Pull Request is not mergeable/,
    ],
  ])("says why when it %s", async (_, break_, reason) => {
    const w = await world()
    break_()
    expect(await w.runner.merge(await ask(w))).toBe("refused")
    await expectRefused(w, reason)
    expect(await statuses(w)).toEqual(["refused"])
  })

  it("says why when it was merged at another commit", async () => {
    const w = await world()
    gh.push()
    gh.merge()
    expect(await w.runner.merge(await ask(w))).toBe("refused")
    expect(await state(w)).toBe("ready")
  })

  it("is merged by a later request once it can be", async () => {
    const w = await world()
    gh.ci.set(gh.head, { conclusion: null })
    const first = await ask(w)
    await w.runner.merge(first)
    gh.ci.set(gh.head, { conclusion: "success" })
    expect(await w.runner.merge(first)).toBe("ignored")
    expect(await w.runner.merge(await ask(w))).toBe("merged")
    await expectMerged(w)
  })
})

describe("what the board has to say first", () => {
  it.each([
    [
      "a PR from another repository",
      { pr: "https://github.com/example-org/other/pull/12" },
      /isn't in the task's repository/,
    ],
    [
      "a PR the task doesn't name",
      { pr: PR.replace("12", "13") },
      /isn't the one the task names/,
    ],
  ])("refuses %s", async (_, request, reason) => {
    const w = await world()
    expect(await w.runner.merge(await ask(w, request))).toBe("refused")
    await expectRefused(w, reason)
    expect(gh.writes).toEqual([])
  })

  it("refuses a task that left review, or that someone holds", async () => {
    const w = await world({ stage: "implement" })
    expect(await w.runner.merge(await ask(w))).toBe("refused")
    await w.memory.team.label(w.taskId, { set: { stage: "review" } })
    await w.memory.team.as("codex").tasks.claim(w.taskId)
    expect(await w.runner.merge(await ask(w))).toBe("refused")
    expect(await state(w)).toBe("claimed")
    expect(gh.writes).toEqual([])
  })

  it.each([
    ["a harness", { as: "claude" }],
    ["the orchestrator", { as: "orchestrator" }],
    ["an admin for another machine", { machine: "otherpc" }],
  ])("ignores a request from %s", async (_, request) => {
    const w = await world()
    expect(await w.runner.merge(await ask(w, request))).toBe("ignored")
    expect(await statuses(w)).toEqual([])
    expect(await state(w)).toBe("ready")
    expect(gh.writes).toEqual([])
  })

  it("takes an admin's word only through the app, never their own login", async () => {
    const w = await world()
    const message = await ask(w)
    const trust = {
      admins: [ADMIN],
      appPrincipal: "board:client",
      acceptOwnUser: true,
      personPrincipal: /^vercel:user:/,
    }
    expect(mergeRequested(message, trust)?.admin).toBe(ADMIN)
    const own = {
      ...message,
      by: { principal: "vercel:user:u_1" },
      author: { kind: "person", handle: ADMIN, verified: true },
    } as unknown as MessageView
    expect(mergeRequested(own, trust)).toBeNull()
  })
})

describe("a merge asked for while the runner was off", () => {
  it("is done on start", async () => {
    const w = await world()
    await ask(w)
    await w.runner.recover()
    await w.runner.idle()
    await expectMerged(w)
  })

  it("completes a task whose PR was merged just before the runner stopped", async () => {
    const w = await world()
    await ask(w)
    gh.merge()
    await w.runner.recover()
    await w.runner.idle()
    expect(await state(w)).toBe("completed")
    expect(gh.writes).toEqual([])
  })

  it("isn't tried again once it was answered", async () => {
    const w = await world()
    gh.ci.set(gh.head, { conclusion: "failure" })
    await w.runner.merge(await ask(w))
    gh.ci.set(gh.head, { conclusion: "success" })
    await w.runner.recover()
    await w.runner.idle()
    expect(await statuses(w)).toEqual(["refused"])
    expect(gh.writes).toEqual([])
  })
})
