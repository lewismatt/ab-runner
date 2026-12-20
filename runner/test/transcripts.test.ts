import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { SessionLog } from "../src/log"
import { vi, afterEach, describe, expect, it } from "vitest"
import { MASK } from "../src/mask"
import {
  dirSink,
  retryDelay,
  Transcripts,
  type TranscriptSink,
} from "../src/transcripts"

const RUN = "r_0123456789"
const TASK = "msg_task_1"
const TOKEN = `ghp_${"aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJxx"}`

let dirs: string[] = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "transcripts-test-"))
  dirs.push(dir)
  return dir
}
let open: Transcripts[] = []

afterEach(async () => {
  await Promise.all(open.map((t) => t.stop()))
  open = []
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

/** A store that fails its first `failures` uploads, and remembers what it got. */
function flakySink(failures: number) {
  const stored = new Map<string, { body: Buffer; uploadedAt: Date }>()
  let calls = 0
  const sink: TranscriptSink & {
    calls: () => number
    stored: typeof stored
  } = {
    name: "test store",
    calls: () => calls,
    stored,
    async put(pathname, body) {
      calls++
      if (calls <= failures) throw new Error(`store down (${calls})`)
      stored.set(pathname, { body, uploadedAt: new Date() })
    },
    async *list(prefix) {
      for (const [pathname, { uploadedAt }] of stored)
        if (pathname.startsWith(prefix)) yield { pathname, uploadedAt }
    },
    async delete(pathnames) {
      for (const p of pathnames) stored.delete(p)
    },
  }
  return sink
}

function writeLog(dir: string, run = RUN) {
  mkdirSync(dir, { recursive: true })
  const events = [
    { type: "message", role: "assistant", text: "Working on it." },
    {
      type: "tool_result",
      id: "t1",
      ok: true,
      output: `export GITHUB_TOKEN=${TOKEN}`,
    },
  ].map((e) =>
    JSON.stringify({ v: 1, at: "2026-12-16T09:00:00.000Z", run, ...e })
  )
  writeFileSync(join(dir, `${run}.jsonl`), `${events.join("\n")}\n`)
}

async function until<T>(check: () => T | undefined | false, ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() > end) throw new Error("timed out")
    await new Promise((r) => setTimeout(r, 10))
  }
}

function make(
  dir: string,
  sink: TranscriptSink | null,
  options: { now?: () => Date } = {}
) {
  const labelled: { id: string; labels: Record<string, string> }[] = []
  const transcripts = new Transcripts({
    dir,
    sink,
    labelReply: async (id, labels) => void labelled.push({ id, labels }),
    retryDelay: () => 20,
    ...options,
  })
  open.push(transcripts)
  return { transcripts, labelled }
}

describe("uploading a finished run's transcript (§14.8)", () => {
  it("masks, gzips and uploads the log to sessions/<task id>/<run id>.jsonl.gz", async () => {
    const dir = tempDir()
    writeLog(dir)
    const sink = flakySink(0)
    const { transcripts } = make(dir, sink)

    expect(await transcripts.upload(RUN, TASK)).toBe(true)
    const saved = sink.stored.get(`sessions/${TASK}/${RUN}.jsonl.gz`)
    expect(saved).toBeDefined()
    const text = gunzipSync(saved!.body).toString("utf8")
    expect(text).toContain("Working on it.")
    expect(text).toContain(MASK)
    expect(text).not.toContain(TOKEN)
    // Each line is still a session event.
    for (const line of text.trim().split("\n"))
      expect(JSON.parse(line).run).toBe(RUN)
  })

  it("retries a failed upload until it succeeds, then labels the session reply", async () => {
    const dir = tempDir()
    writeLog(dir)
    const sink = flakySink(3)
    const { transcripts, labelled } = make(dir, sink)

    expect(await transcripts.upload(RUN, TASK)).toBe(false)
    await transcripts.attach(RUN, "reply_1")
    await until(() => labelled.length > 0)

    expect(sink.calls()).toBe(4)
    expect(sink.stored.size).toBe(1)
    expect(labelled).toEqual([
      { id: "reply_1", labels: { transcript: `/sessions/${TASK}/${RUN}` } },
    ])
    // The local copy stays after the upload (kept 7 days).
    expect(existsSync(join(dir, `${RUN}.jsonl`))).toBe(true)
  })

  it("labels the reply at once when the upload landed before the reply was named", async () => {
    const dir = tempDir()
    writeLog(dir)
    const { transcripts, labelled } = make(dir, flakySink(0))
    expect(await transcripts.upload(RUN, TASK)).toBe(true)
    await transcripts.attach(RUN, "reply_1")
    expect(labelled).toHaveLength(1)
  })

  it("keeps retrying across a restart: a new runner picks up the pending upload", async () => {
    const dir = tempDir()
    writeLog(dir)
    const down = flakySink(Number.POSITIVE_INFINITY)
    const first = make(dir, down)
    expect(await first.transcripts.upload(RUN, TASK)).toBe(false)
    await first.transcripts.attach(RUN, "reply_1")
    await first.transcripts.stop()

    const up = flakySink(0)
    const second = make(dir, up)
    await second.transcripts.resume()
    await until(() => second.labelled.length > 0)
    expect(up.stored.has(`sessions/${TASK}/${RUN}.jsonl.gz`)).toBe(true)
    expect(second.labelled[0]).toEqual({
      id: "reply_1",
      labels: { transcript: `/sessions/${TASK}/${RUN}` },
    })
  })

  it("with no store configured, keeps the log marked for upload until one is", async () => {
    const dir = tempDir()
    writeLog(dir)
    const none = make(dir, null)
    expect(none.transcripts.configured).toBe(false)
    expect(await none.transcripts.upload(RUN, TASK)).toBe(false)
    await none.transcripts.attach(RUN, "reply_1")
    await none.transcripts.stop()

    const sink = flakySink(0)
    const later = make(dir, sink)
    await later.transcripts.resume()
    await until(() => later.labelled.length > 0)
    expect(sink.stored.size).toBe(1)
  })

  it("answers false, and writes nothing, when the run left no log", async () => {
    const dir = tempDir()
    const sink = flakySink(0)
    const { transcripts } = make(dir, sink)
    expect(await transcripts.upload(RUN, TASK)).toBe(false)
    expect(sink.calls()).toBe(0)
  })

  it("backs off: 30s, 1m, 2m, 5m, 10m, then every 30 minutes", () => {
    expect([1, 2, 3, 4, 5, 6, 50].map(retryDelay)).toEqual([
      30_000, 60_000, 120_000, 300_000, 600_000, 1_800_000, 1_800_000,
    ])
  })
})

describe("tidying up (§14.8, §14.9)", () => {
  it("removes a local log 7 days after its upload, not before", async () => {
    const dir = tempDir()
    writeLog(dir)
    let now = new Date("2026-12-16T09:00:00.000Z")
    const { transcripts } = make(dir, flakySink(0), { now: () => now })
    await transcripts.upload(RUN, TASK)

    now = new Date("2026-12-22T09:00:00.000Z")
    expect(transcripts.sweepLocal()).toBe(0)
    expect(existsSync(join(dir, `${RUN}.jsonl`))).toBe(true)

    now = new Date("2026-12-23T09:00:01.000Z")
    expect(transcripts.sweepLocal()).toBe(1)
    expect(existsSync(join(dir, `${RUN}.jsonl`))).toBe(false)
  })

  it("never removes a log whose upload is still pending", async () => {
    const dir = tempDir()
    writeLog(dir)
    const { transcripts } = make(dir, flakySink(Number.POSITIVE_INFINITY), {
      now: () => new Date("2027-06-01T00:00:00.000Z"),
    })
    await transcripts.upload(RUN, TASK)
    expect(transcripts.sweepLocal()).toBe(0)
    expect(existsSync(join(dir, `${RUN}.jsonl`))).toBe(true)
  })

  it("deletes transcripts older than the retention setting, and none when it says keep", async () => {
    const sink = flakySink(0)
    const old = new Date("2026-09-01T00:00:00.000Z")
    const recent = new Date("2026-12-10T00:00:00.000Z")
    sink.stored.set("sessions/a/r_aaaaaaaaaa.jsonl.gz", {
      body: Buffer.from(""),
      uploadedAt: old,
    })
    sink.stored.set("sessions/b/r_bbbbbbbbbb.jsonl.gz", {
      body: Buffer.from(""),
      uploadedAt: recent,
    })
    const { transcripts } = make(tempDir(), sink, {
      now: () => new Date("2026-12-16T00:00:00.000Z"),
    })

    expect(await transcripts.applyRetention({ keep: true })).toBe(0)
    expect(sink.stored.size).toBe(2)
    expect(await transcripts.applyRetention({ keep: false, days: 30 })).toBe(1)
    expect([...sink.stored.keys()]).toEqual([
      "sessions/b/r_bbbbbbbbbb.jsonl.gz",
    ])
  })

  it("a local folder can stand in for the store in development", async () => {
    const dir = tempDir()
    writeLog(dir)
    const store = tempDir()
    const { transcripts } = make(dir, dirSink(store))
    expect(await transcripts.upload(RUN, TASK)).toBe(true)
    const file = join(store, "sessions", TASK, `${RUN}.jsonl.gz`)
    expect(existsSync(file)).toBe(true)
    const listed = []
    for await (const blob of dirSink(store).list("sessions/"))
      listed.push(blob.pathname)
    expect(listed).toEqual([`sessions/${TASK}/${RUN}.jsonl.gz`])
  })
})

it("pushes masked snapshots only when changed and retries a failed upload", async () => {
  vi.useFakeTimers()
  const dir = tempDir()
  const sink = flakySink(1)
  const log = new SessionLog(dir, RUN)
  try {
    const store = new Transcripts({
      dir,
      push: true,
      sink,
      labelReply: async () => {},
    })
    const stop = store.follow(TASK, log)
    log.write({ type: "status", state: "started", text: TOKEN })
    await vi.advanceTimersByTimeAsync(15000)
    expect(sink.calls()).toBe(2)
    const bytes = sink.stored.get(`sessions/${TASK}/${RUN}.jsonl.gz`)!.body
    expect(gunzipSync(bytes).toString()).toContain(MASK)
    await stop?.()
    const replacement = new Transcripts({
      dir: tempDir(),
      push: true,
      sink,
      labelReply: async () => {},
    })
    expect(await replacement.upload(RUN, TASK)).toBe(true)
    expect(await replacement.upload(RUN, "another_thread")).toBe(false)
  } finally {
    vi.useRealTimers()
    await log.close()
  }
})
