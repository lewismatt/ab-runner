import { describe, expect, it } from "vitest"
import {
  cancelRequestReply,
  mergeRequestReply,
} from "@ab-runner/protocol/runs/request"
import {
  formatRunLabel,
  parseCancelRequest,
  parseMergeRequest,
  parseRunLabel,
  parseRunRequest,
  runStatusLabels,
  sessionLabels,
} from "@ab-runner/protocol/runs/records"
import {
  capOutput,
  MAX_OUTPUT,
  parseSessionEvent,
} from "@ab-runner/protocol/runs/session-events"

describe("the run label (§14.4)", () => {
  it("round-trips", () => {
    const label = {
      state: "running",
      machine: "linux1",
      harness: "claude",
      run: "r_3fa9c1d2e4",
    } as const
    expect(formatRunLabel(label)).toBe("running:linux1/claude:r_3fa9c1d2e4")
    expect(parseRunLabel("running:linux1/claude:r_3fa9c1d2e4")).toEqual(label)
  })

  it.each([
    undefined,
    "",
    "running:linux1/claude",
    "paused:linux1/claude:r_3fa9c1d2e4",
    "running:linux1/claude:r_XYZ",
    "running:small pc/claude:r_3fa9c1d2e4",
    "running:linux1/Claude:r_3fa9c1d2e4",
  ])("rejects %j", (value) => {
    expect(parseRunLabel(value)).toBeNull()
  })
})

describe("cancel request labels (ABR-30)", () => {
  const request = { run: "r_0123456789", machine: "linux1" }

  it("round-trips, and isn't a run request to an older runner", () => {
    const { labels } = cancelRequestReply(request)
    expect(parseCancelRequest(labels)).toEqual({ ok: true, request })
    expect(parseRunRequest(labels).ok).toBe(false)
  })

  it.each([
    undefined,
    { kind: "run", ...request },
    { kind: "run-cancel", machine: "linux1" },
    { kind: "run-cancel", run: "r_nope", machine: "linux1" },
    { kind: "run-cancel", run: request.run, machine: "small pc" },
  ])("rejects %j", (labels) => {
    expect(parseCancelRequest(labels).ok).toBe(false)
  })
})

describe("run request labels", () => {
  const labels = {
    kind: "run",
    run: "r_0123456789",
    machine: "linux1",
    harness: "claude",
    mode: "implement",
  }

  it("reads a request", () => {
    expect(parseRunRequest(labels)).toEqual({
      ok: true,
      request: {
        run: "r_0123456789",
        machine: "linux1",
        harness: "claude",
        mode: "implement",
      },
    })
  })

  it("reads an admin's Start anyway, and nothing else as one (AB-116)", () => {
    expect(parseRunRequest({ ...labels, override: "area" })).toMatchObject({
      ok: true,
      request: { override: true },
    })
    const parsed = parseRunRequest({ ...labels, override: "yes" })
    expect(parsed.ok && "override" in parsed.request).toBe(false)
  })

  it("defaults mode to implement", () => {
    const rest: Record<string, string> = { ...labels }
    delete rest.mode
    expect(parseRunRequest(rest)).toMatchObject({
      ok: true,
      request: { mode: "implement" },
    })
  })

  it.each([
    [{ ...labels, kind: "handoff" }, "not a run request"],
    [{ ...labels, run: "123" }, "isn't a run id"],
    [{ ...labels, machine: "" }, "machine"],
    [{ ...labels, harness: "rm -rf" }, "harness"],
    [{ ...labels, mode: "deploy" }, "mode"],
  ])("refuses %j", (bad, problem) => {
    const parsed = parseRunRequest(bad)
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.problem).toContain(problem)
  })
})

describe("reply labels fit the budget (D37)", () => {
  it("a status reply carries 3", () => {
    expect(
      Object.keys(runStatusLabels("r_0123456789", "started"))
    ).toHaveLength(3)
  })

  it("a queued status reply carries 4: what it waits on (AB-116)", () => {
    expect(runStatusLabels("r_0123456789", "queued", "AB-12")).toEqual({
      kind: "run-status",
      run: "r_0123456789",
      status: "queued",
      behind: "AB-12",
    })
    // Only a queued reply names a blocker.
    expect(
      Object.keys(runStatusLabels("r_0123456789", "started", "AB-12"))
    ).toHaveLength(3)
  })

  it("a session reply carries 8 at most, and names a missing exit code", () => {
    const labels = sessionLabels({
      run: "r_0123456789",
      machine: "linux1",
      harness: "claude",
      status: "stopped",
      exit: null,
      durationSeconds: 61.4,
      transcript: "/sessions/r_0123456789",
    })
    expect(Object.keys(labels)).toHaveLength(8)
    expect(labels).toMatchObject({
      kind: "session",
      exit: "none",
      duration: "61",
    })
  })
})

describe("session events", () => {
  it("caps long tool output", () => {
    expect(capOutput("x".repeat(MAX_OUTPUT + 5))).toEqual({
      output: "x".repeat(MAX_OUTPUT),
      truncated: true,
    })
    expect(capOutput("short")).toEqual({ output: "short" })
  })

  it("reads a log line and skips what isn't one", () => {
    const line = JSON.stringify({
      v: 1,
      at: "2026-12-15T00:00:00.000Z",
      run: "r_0123456789",
      type: "status",
      state: "started",
    })
    expect(parseSessionEvent(line)).toMatchObject({
      type: "status",
      state: "started",
    })
    expect(parseSessionEvent("{torn")).toBeNull()
    expect(
      parseSessionEvent(
        JSON.stringify({ v: 2, at: "x", run: "r", type: "status" })
      )
    ).toBeNull()
    expect(
      parseSessionEvent(
        JSON.stringify({ v: 1, at: "x", run: "r", type: "other" })
      )
    ).toBeNull()
  })
})

describe("a merge request (ABR-31)", () => {
  const request = {
    machine: "linux1",
    pr: "https://github.com/your-team/demo/pull/7",
    head: "a".repeat(40),
  }

  it("round-trips through the reply's labels", () => {
    expect(parseMergeRequest(mergeRequestReply(request).labels)).toEqual({
      ok: true,
      request,
    })
  })

  it.each<Record<string, string>>([
    { kind: "run" },
    { machine: "linux 1" },
    { pr: "https://github.com/your-team/demo/pull/7/files" },
    { pr: "https://example.com/your-team/demo/pull/7" },
    { head: "abc1234" },
    { head: "main" },
  ])("rejects %j", (change) => {
    const labels = { ...mergeRequestReply(request).labels, ...change }
    expect(parseMergeRequest(labels).ok).toBe(false)
  })
})
