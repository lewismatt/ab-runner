import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { codexAdapter, codexParser } from "../src/harness/codex"
import {
  codexRollouts,
  hunks,
  patchEdits,
  type PatchSource,
} from "../src/harness/codex-rollout"

const CWD = "/home/agent/repos/demo.wt/codex/ab-1-demo"
const THREAD = "01a27b2d-edb8-7771-936d-024bfbd8c7a9"

/** A rollout line as Codex 0.177.4 writes a completed patch (recorded on linux1, Dec 16). */
const record = (at: string, changes: Record<string, unknown>, done?: number) =>
  JSON.stringify({
    timestamp: at,
    ordinal: 17,
    type: "event_msg",
    payload: {
      type: "item_completed",
      thread_id: THREAD,
      turn_id: "t",
      item: {
        type: "FileChange",
        id: "exec-1",
        changes,
        status: "completed",
        stdout: "Success. Updated the following files:\nM a.txt\n",
        stderr: "",
      },
      ...(done === undefined
        ? {}
        : { started_at_ms: done - 1, completed_at_ms: done }),
    },
  }) + "\n"

/** A patch waiting for its edits, as the parser asks for it. */
const waiting = (at: number, ...files: [string, string][]) => ({
  changes: files.map(([kind, path]) => ({ path, kind })),
  at,
})
const AT = Date.parse("2026-12-17T06:00:00Z")

describe("a Codex patch's edits (AB-93)", () => {
  it("reads each hunk of a unified diff as a before-and-after snippet", () => {
    expect(
      hunks(
        "a.txt",
        "@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n@@ -9,1 +9,2 @@\n nine\n+ten\n"
      )
    ).toEqual([
      { path: "a.txt", old: "one\ntwo\nthree\n", new: "one\nTWO\nthree\n" },
      { path: "a.txt", old: "nine\n", new: "nine\nten\n" },
    ])
  })

  it("takes the newline off the side git's marker follows", () => {
    // Adding the final newline, then removing it.
    expect(
      hunks("a", "@@ -1 +1 @@\n-hello\n\\ No newline at end of file\n+hello\n")
    ).toEqual([{ path: "a", old: "hello", new: "hello\n" }])
    expect(
      hunks("a", "@@ -1 +1 @@\n-hello\n+hello\n\\ No newline at end of file\n")
    ).toEqual([{ path: "a", old: "hello\n", new: "hello" }])
    // A context line without one: both sides.
    expect(
      hunks(
        "a",
        "@@ -1,2 +1,2 @@\n-x\n+y\n end\n\\ No newline at end of file\n"
      )
    ).toEqual([{ path: "a", old: "x\nend", new: "y\nend" }])
  })

  it("reads a created, deleted, updated and moved file", () => {
    expect(
      patchEdits({
        "/w/new.md": { type: "add", content: "hi\n" },
        "/w/old.md": { type: "delete", content: "bye\n" },
        "/w/gone.md": { type: "delete" },
        "/w/a.js": {
          type: "update",
          unified_diff: "@@ -1 +1 @@\n-a\n+b\n",
          move_path: null,
        },
        "/w/b.js": {
          type: "update",
          unified_diff: "@@ -1 +1 @@\n-c\n+d\n",
          move_path: "/w/c.js",
        },
      })
    ).toEqual([
      { path: "/w/new.md", old: "", new: "hi\n" },
      { path: "/w/old.md", old: "bye\n", new: "" },
      { path: "/w/a.js", old: "a\n", new: "b\n" },
      { path: "/w/c.js", old: "c\n", new: "d\n" },
    ])
  })
})

describe("Codex's rollouts as the source of patches", () => {
  const setup = () => {
    const sessions = mkdtempSync(join(tmpdir(), "codex-sessions-"))
    const day = join(sessions, "2026", "12", "16")
    mkdirSync(day, { recursive: true })
    const file = join(day, `rollout-2026-12-16T22-09-06-${THREAD}.jsonl`)
    return { sessions, file }
  }
  const since = Date.parse("2026-12-17T05:00:00Z")

  it("matches a patch by its files, once, and skips patches from before the run", () => {
    const { sessions, file } = setup()
    writeFileSync(
      file,
      // A resumed thread's earlier turn patched the same file.
      record("2026-12-17T04:00:00Z", {
        "/w/a.txt": { type: "add", content: "earlier\n" },
      }) +
        record("2026-12-17T05:09:10Z", {
          "/w/a.txt": { type: "add", content: "now\n" },
        })
    )
    const source = codexRollouts({ sessions, since })
    const a = waiting(AT, ["add", "/w/a.txt"])
    expect(source(THREAD, [a], false)).toEqual([
      [{ path: "/w/a.txt", old: "", new: "now\n" }],
    ])
    expect(source(THREAD, [a], false)).toEqual([null])
    expect(source("another-thread", [a], false)).toEqual([null])
  })

  it("reads on from where it stopped, keeping a half-written line for later", () => {
    const { sessions, file } = setup()
    const line = record("2026-12-17T05:09:12Z", {
      "/w/b.txt": { type: "add", content: "bee\n" },
    })
    writeFileSync(file, line.slice(0, 40))
    const source = codexRollouts({ sessions, since })
    const b = waiting(AT, ["add", "/w/b.txt"])
    expect(source(THREAD, [b], false)).toEqual([null])
    appendFileSync(file, line.slice(40))
    expect(source(THREAD, [b], false)).toEqual([
      [{ path: "/w/b.txt", old: "", new: "bee\n" }],
    ])
  })

  it("finds nothing when Codex kept no rollout", () => {
    const source = codexRollouts({
      sessions: join(tmpdir(), "no-such-codex-sessions"),
      since,
    })
    expect(source(THREAD, [waiting(AT, ["add", "/w/a.txt"])], false)).toEqual([
      null,
    ])
  })

  it("never matches a record of the same file with another kind", () => {
    const { sessions, file } = setup()
    writeFileSync(
      file,
      record("2026-12-17T05:09:10Z", {
        "/w/a.txt": { type: "delete", content: "gone\n" },
      })
    )
    const source = codexRollouts({ sessions, since })
    expect(source(THREAD, [waiting(AT, ["add", "/w/a.txt"])], false)).toEqual([
      null,
    ])
  })

  const update = (from: string, to: string) => ({
    "/w/a.txt": {
      type: "update",
      unified_diff: `@@ -1 +1 @@\n-${from}\n+${to}\n`,
      move_path: null,
    },
  })
  const OLD_MIDDLE = [{ path: "/w/a.txt", old: "old\n", new: "middle\n" }]
  const MIDDLE_NEW = [{ path: "/w/a.txt", old: "middle\n", new: "new\n" }]

  it("matches patches to the same file in the order they completed, once each has its record", () => {
    const { sessions, file } = setup()
    writeFileSync(file, "")
    const source = codexRollouts({ sessions, since })
    const first = waiting(AT, ["update", "/w/a.txt"])
    const second = waiting(AT + 5000, ["update", "/w/a.txt"])
    // The first completion is read before its record is written.
    expect(source(THREAD, [first], false)).toEqual([null])
    appendFileSync(
      file,
      record("2026-12-17T06:00:00Z", update("old", "middle"), AT) +
        record("2026-12-17T06:00:05Z", update("middle", "new"), AT + 5000)
    )
    expect(source(THREAD, [first, second], false)).toEqual([
      OLD_MIDDLE,
      MIDDLE_NEW,
    ])
  })

  it("leaves patches to the same file paths only while their records can't be told apart", () => {
    const { sessions, file } = setup()
    // Only the second patch's record, completed after the first was read.
    writeFileSync(
      file,
      record("2026-12-17T06:00:05Z", update("middle", "new"), AT + 5000)
    )
    const source = codexRollouts({ sessions, since })
    const first = waiting(AT, ["update", "/w/a.txt"])
    const second = waiting(AT + 5000, ["update", "/w/a.txt"])
    expect(source(THREAD, [first], false)).toEqual([null])
    expect(source(THREAD, [first, second], false)).toEqual([null, null])
    // At the turn's end it gives up on both, and drops the record.
    expect(source(THREAD, [first, second], true)).toEqual([null, null])
    expect(source(THREAD, [second], false)).toEqual([null])
  })

  it("matches records without completion times by order and count", () => {
    const { sessions, file } = setup()
    writeFileSync(
      file,
      record("2026-12-17T06:00:00Z", update("old", "middle")) +
        record("2026-12-17T06:00:05Z", update("middle", "new"))
    )
    const source = codexRollouts({ sessions, since })
    const first = waiting(AT, ["update", "/w/a.txt"])
    const second = waiting(AT + 5000, ["update", "/w/a.txt"])
    // Two records, one patch read so far: which is it? Wait for the second.
    expect(source(THREAD, [first], false)).toEqual([null])
    expect(source(THREAD, [first, second], false)).toEqual([
      OLD_MIDDLE,
      MIDDLE_NEW,
    ])
  })
})

describe("the Codex adapter with its patches' edits (AB-93)", () => {
  const lines = readFileSync(
    fileURLToPath(new URL("./fixtures/codex-exec.jsonl", import.meta.url)),
    "utf8"
  )
    .split("\n")
    .filter(Boolean)
  const PATHS = ["NOTES.md", "README.md", "math.js"].map((p) => `${CWD}/${p}`)
  const EDITS = [
    { path: `${CWD}/NOTES.md`, old: "", new: "# Notes\n" },
    { path: `${CWD}/README.md`, old: "# Demo\n", new: "" },
    { path: `${CWD}/math.js`, old: "a - b\n", new: "a + b\n" },
  ]
  const SHORT = [
    { path: "NOTES.md", old: "", new: "# Notes\n" },
    { path: "README.md", old: "# Demo\n", new: "" },
    { path: "math.js", old: "a - b\n", new: "a + b\n" },
  ]

  it("puts the edits on the patch's result, relative to the worktree", () => {
    const asked: [string, string[]][] = []
    const source: PatchSource = (thread, pending) => {
      asked.push([thread, pending.flatMap((p) => p.changes.map((c) => c.path))])
      return pending.map(() => EDITS)
    }
    const parse = codexParser(CWD, source)
    const events = lines.flatMap((l) => parse(l).events)
    const results = events.filter(
      (e) => e.type === "tool_result" && e.id === "item_5"
    )
    expect(results).toEqual([
      expect.objectContaining({ ok: true, edits: SHORT }),
    ])
    expect(asked).toEqual([[THREAD, PATHS]])
    // Commands get no edits.
    expect(
      events.filter((e) => e.type === "tool_result" && e.edits).length
    ).toBe(1)
  })

  it("adds the edits at the turn's end when the rollout had them only then", () => {
    let ready = false
    const parse = codexParser(CWD, (_, pending) =>
      pending.map(() => (ready ? EDITS : null))
    )
    const before = lines.slice(0, -1).flatMap((l) => parse(l).events)
    const first = before.filter(
      (e) => e.type === "tool_result" && e.id === "item_5"
    )
    expect(first).toEqual([
      expect.not.objectContaining({ edits: expect.anything() }),
    ])
    ready = true
    const end = parse(lines.at(-1)!).events
    expect(end.map((e) => e.type)).toEqual(["tool_result", "status"])
    expect(end[0]).toMatchObject({
      type: "tool_result",
      id: "item_5",
      ok: true,
      output: (first[0] as { output: string }).output,
      edits: SHORT,
    })
  })

  it("adds nothing at the turn's end when the edits never turn up", () => {
    const parse = codexParser(CWD, (_, pending) => pending.map(() => null))
    const events = lines.flatMap((l) => parse(l).events)
    expect(
      events.filter((e) => e.type === "tool_result" && e.id === "item_5")
    ).toHaveLength(1)
  })
})

describe("two Codex patches to one file, the first's record late (AB-93 review)", () => {
  const item = (id: string) =>
    JSON.stringify({
      type: "item.completed",
      item: {
        id,
        type: "file_change",
        changes: [{ path: `${CWD}/a.txt`, kind: "update" }],
        status: "completed",
      },
    })
  const update = (from: string, to: string) => ({
    [`${CWD}/a.txt`]: {
      type: "update",
      unified_diff: `@@ -1 +1 @@\n-${from}\n+${to}\n`,
      move_path: null,
    },
  })

  it("gives each its own diff, live and at the turn's end", () => {
    const sessions = mkdtempSync(join(tmpdir(), "codex-sessions-"))
    const day = join(sessions, "2026", "12", "17")
    mkdirSync(day, { recursive: true })
    const file = join(day, `rollout-2026-12-17T06-00-00-${THREAD}.jsonl`)
    writeFileSync(file, "")
    const parse = codexAdapter({ sessions }).parser(CWD)
    const events = [
      JSON.stringify({ type: "thread.started", thread_id: THREAD }),
      JSON.stringify({ type: "turn.started" }),
    ].flatMap((l) => parse(l).events)

    // old → middle completes; Codex's record of it isn't readable yet.
    const t1 = Date.now()
    events.push(...parse(item("item_1")).events)
    // Both records land before middle → new completes.
    const t2 = Date.now()
    appendFileSync(
      file,
      record(new Date(t1).toISOString(), update("old", "middle"), t1) +
        record(new Date(t2).toISOString(), update("middle", "new"), t2)
    )
    events.push(...parse(item("item_2")).events)
    events.push(
      ...parse(JSON.stringify({ type: "turn.completed", usage: {} })).events
    )

    const results = events.filter((e) => e.type === "tool_result")
    expect(
      results.map((e) => [
        e.type === "tool_result" && e.id,
        "edits" in e && e.edits,
      ])
    ).toEqual([
      ["item_1", false],
      ["item_1", [{ path: "a.txt", old: "old\n", new: "middle\n" }]],
      ["item_2", [{ path: "a.txt", old: "middle\n", new: "new\n" }]],
    ])
  })
})
