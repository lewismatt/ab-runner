import { describe, expect, it } from "vitest"
import type { MessageView } from "../src/board"
import { evaluateRequest, VERCEL_PERSON, type Trust } from "../src/requests"

const APP = "vercel:project:prj_agentboard:production"
const trust: Trust = {
  admins: ["owner-1234"],
  appPrincipal: APP,
  acceptOwnUser: true,
  personPrincipal: VERCEL_PERSON,
}
const context = { machine: "linux1", harnesses: ["claude"], trust }

const labels = {
  kind: "run",
  run: "r_0123456789",
  machine: "linux1",
  harness: "claude",
  mode: "implement",
}

/** A request reply, written by `by` (with `author` as the board shows them). */
function request(
  by: { principal: string; profile: string | null },
  author: Partial<NonNullable<MessageView["author"]>> = {},
  overrides: Partial<MessageView> = {}
): MessageView {
  return {
    id: "m2",
    re: "m1",
    channel: "agent-board/work",
    text: "Run requested on linux1 with claude",
    labels,
    deleted: false,
    by: {
      ...by,
      actor: by.profile ? `${by.principal}+${by.profile}` : by.principal,
    },
    author: {
      id: "x",
      kind: "person",
      handle: "someone",
      name: "someone",
      avatar: null,
      ...author,
    },
    ...overrides,
  } as unknown as MessageView
}

const admin = { principal: APP, profile: "owner-1234" }
const person = (handle: string, verified = true) =>
  request(
    { principal: "vercel:user:Qxbf7YfBKnAqdiwwRtCoEaLE", profile: null },
    { kind: "person", handle, ...(verified ? { verified: true } : {}) }
  )

describe("which run requests the runner takes (§14.4)", () => {
  it("accepts an admin through the board app's production deployment", () => {
    expect(evaluateRequest(request(admin), context)).toMatchObject({
      kind: "accept",
      admin: "owner-1234",
      request: { run: "r_0123456789", harness: "claude" },
    })
  })

  it("matches the admin's profile name without regard to case", () => {
    const shouty = request({ principal: APP, profile: "Owner-1234" })
    expect(evaluateRequest(shouty, context).kind).toBe("accept")
  })

  it("accepts an admin's own login with no profile", () => {
    expect(evaluateRequest(person("owner-1234"), context)).toMatchObject({
      kind: "accept",
    })
  })

  it("refuses the admin's own login when that path is switched off", () => {
    const off = { ...context, trust: { ...trust, acceptOwnUser: false } }
    expect(evaluateRequest(person("owner-1234"), off).kind).toBe("refuse")
  })

  it.each([
    [
      "a harness profile (--as claude)",
      request(
        {
          principal: "vercel:user:Qxbf7YfBKnAqdiwwRtCoEaLE",
          profile: "claude",
        },
        { kind: "agent", handle: "owner-1234/claude" }
      ),
    ],
    [
      "the runner's own profile",
      request(
        {
          principal: "vercel:user:Qxbf7YfBKnAqdiwwRtCoEaLE",
          profile: "runner-linux1",
        },
        { kind: "agent" }
      ),
    ],
    [
      "the app with a non-admin's profile",
      request({ principal: APP, profile: "someone-else" }),
    ],
    [
      "the app's preview deployment",
      request({
        principal: "vercel:project:prj_agentboard:preview",
        profile: "owner-1234",
      }),
    ],
    [
      "another project",
      request({
        principal: "vercel:project:prj_other:production",
        profile: "owner-1234",
      }),
    ],
    [
      "the app with no profile",
      request(
        { principal: APP, profile: null },
        { kind: "deployment" as never }
      ),
    ],
    ["a team member who isn't an admin", person("someone-else")],
    ["an unverified person", person("owner-1234", false)],
    [
      "a GitHub workflow",
      request(
        { principal: "github:repo:123", profile: null },
        { kind: "workflow" as never, handle: "owner-1234" }
      ),
    ],
  ])("refuses %s", (_, message) => {
    const verdict = evaluateRequest(message, context)
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind === "refuse")
      expect(verdict.reason).toContain("only from an admin")
  })

  it("refuses a harness that isn't enabled on the machine", () => {
    const codex = request(admin, {}, {
      labels: { ...labels, harness: "codex" },
    } as Partial<MessageView>)
    const verdict = evaluateRequest(codex, context)
    expect(verdict).toMatchObject({ kind: "refuse" })
    if (verdict.kind === "refuse")
      expect(verdict.reason).toContain("codex isn't enabled on linux1")
  })

  it.each([
    ["another machine's request", { labels: { ...labels, machine: "bigpc" } }],
    ["a malformed request", { labels: { ...labels, run: "nope" } }],
    ["a reply that isn't a request", { labels: { kind: "handoff" } }],
    ["a thread root", { re: null }],
    ["a deleted request", { deleted: true }],
  ])("ignores %s without a reply", (_, overrides) => {
    expect(
      evaluateRequest(
        request(admin, {}, overrides as Partial<MessageView>),
        context
      ).kind
    ).toBe("ignore")
  })

  it("refuses everyone when the registry names no admins (fail closed)", () => {
    const none = { ...context, trust: { ...trust, admins: [] } }
    expect(evaluateRequest(request(admin), none).kind).toBe("refuse")
  })
})

it("requires the exact reply posted by this runner for enabled reviews", () => {
  const by = { principal: "vercel:user:test", profile: "runner-linux1" }
  const on = {
    ...context,
    reviews: { enabled: true, reviewers: ["claude"], merge: true },
  }
  const review = request(by, {}, { labels: { ...labels, mode: "review" } })
  const posted = { ...on, automaticReplyId: review.id }
  expect(evaluateRequest(review, on).kind).toBe("refuse")
  expect(evaluateRequest({ ...review, id: "copied" }, posted).kind).toBe(
    "refuse"
  )
  expect(evaluateRequest(review, posted).kind).toBe("accept")
  expect(
    evaluateRequest(review, { ...context, automaticReplyId: review.id }).kind
  ).toBe("refuse")
  expect(evaluateRequest(request(by), posted).kind).toBe("refuse")
  expect(
    evaluateRequest(
      { ...review, by: { ...review.by, profile: "runner-other" } },
      posted
    ).kind
  ).toBe("refuse")
})

it("only accepts an admin's orchestrator profile while direct dispatch is allowed", () => {
  const signed = request(
    { principal: "vercel:user:abc", profile: "orchestrator" },
    { kind: "agent", handle: "owner-1234/orchestrator", verified: true }
  )
  expect(evaluateRequest(signed, { ...context, dispatch: "press" }).kind).toBe(
    "refuse"
  )
  expect(evaluateRequest(signed, { ...context, dispatch: "direct" }).kind).toBe(
    "accept"
  )
  expect(
    evaluateRequest(signed, { ...context, dispatch: "direct-home" }).kind
  ).toBe("accept")
  expect(
    evaluateRequest(
      { ...signed, labels: { ...signed.labels, override: "area" } },
      { ...context, dispatch: "direct" }
    ).kind
  ).toBe("refuse")
  expect(
    evaluateRequest(
      { ...signed, author: { ...signed.author!, handle: "bob/orchestrator" } },
      { ...context, dispatch: "direct" }
    ).kind
  ).toBe("refuse")
})
