/**
 * Finished transcripts (DESIGN §14.8, D41, AB-69). When a run ends, its log
 * is masked (`./mask.ts`), gzipped and uploaded to the private Blob store
 * `agent-board-sessions` at `sessions/<task-or-chat id>/<run id>.jsonl.gz`.
 * A failed upload is retried, with backoff, until it succeeds, across
 * restarts: a marker file beside the log (`<run id>.upload.json`) remembers
 * what's pending and which session reply to label once it lands. The local
 * log is kept 7 days after the upload, then removed. The retention setting
 * (§14.9) deletes transcripts from the store after a set time.
 */
import { gzipSync } from "node:zlib"
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { del, list, put } from "@vercel/blob"
import { RUN_ID } from "@agent-board/protocol/runs/records"
import { isExpired, type Retention } from "@agent-board/protocol/runs/settings"
import {
  TRANSCRIPT_PREFIX,
  transcriptPath,
  transcriptRoute,
} from "@agent-board/protocol/runs/transcripts"
import { maskLog } from "./mask"

/** Where transcripts go: the Blob store, or a folder for runner development. */
export type TranscriptSink = {
  readonly name: string
  put(pathname: string, body: Buffer): Promise<void>
  list(prefix: string): AsyncIterable<{ pathname: string; uploadedAt: Date }>
  delete(pathnames: string[]): Promise<void>
}

/** The private Blob store, with a read-write token scoped to it (§14.8). */
export function blobSink(token: string): TranscriptSink {
  return {
    name: "Vercel Blob",
    async put(pathname, body) {
      await put(pathname, body, {
        access: "private",
        token,
        contentType: "application/gzip",
        addRandomSuffix: false,
        // A retry after an upload that landed but wasn't acknowledged writes the same bytes again.
        allowOverwrite: true,
      })
    },
    async *list(prefix) {
      let cursor: string | undefined
      for (;;) {
        const page = await list({ prefix, token, limit: 1000, cursor })
        for (const blob of page.blobs)
          yield { pathname: blob.pathname, uploadedAt: blob.uploadedAt }
        if (!page.hasMore || !page.cursor) return
        cursor = page.cursor
      }
    },
    async delete(pathnames) {
      if (pathnames.length > 0) await del(pathnames, { token })
    },
  }
}

/**
 * A local folder standing in for the store, for runner development with a
 * local board (`RUNNER_TRANSCRIPT_DIR`): the app reads the same folder with
 * `TRANSCRIPT_DIR`. Never used on a home machine's installed runner.
 */
export function dirSink(root: string): TranscriptSink {
  const walk = function* (dir: string, prefix: string): Generator<string> {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = `${prefix}${entry.name}`
      if (entry.isDirectory()) yield* walk(join(dir, entry.name), `${path}/`)
      else yield path
    }
  }
  return {
    name: `folder ${root}`,
    async put(pathname, body) {
      const file = join(root, pathname)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(`${file}.part`, body)
      renameSync(`${file}.part`, file)
    },
    async *list(prefix) {
      for (const pathname of walk(root, ""))
        if (pathname.startsWith(prefix) && !pathname.endsWith(".part"))
          yield {
            pathname,
            uploadedAt: statSync(join(root, pathname)).mtime,
          }
    },
    async delete(pathnames) {
      for (const pathname of pathnames)
        rmSync(join(root, pathname), { force: true })
    },
  }
}

/** What a marker file remembers about one run's transcript. */
type Marker = {
  run: string
  /** The task or chat thread the run belongs to. */
  thread: string
  /** The session reply to label with `transcript` once the upload lands. */
  reply: string | null
  state: "pending" | "uploaded"
  uploadedAt: string | null
  attempts: number
}

/** How long to wait before retry `attempt` (1-based): 30s, 1m, 2m, 5m, 10m, then every 30m. */
export function retryDelay(attempt: number): number {
  const steps = [30, 60, 120, 300, 600]
  return (steps[attempt - 1] ?? 1800) * 1000
}

export type TranscriptsOptions = {
  /** The run logs' folder (`RUNNER_LOG_DIR`); markers live beside the logs. */
  dir: string
  push?: boolean
  /** Null when no store is configured: logs are kept and marked pending until one is. */
  sink: TranscriptSink | null
  /** Labels a session reply once its transcript is uploaded. */
  labelReply: (replyId: string, labels: Record<string, string>) => Promise<void>
  /** Days a local log is kept after its upload (§14.8: 7). */
  keepLocalDays?: number
  retryDelay?: (attempt: number) => number
  now?: () => Date
  log?: (line: string) => void
}

export class Transcripts {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly inflight = new Map<string, Promise<boolean>>()
  private stopped = false
  private readonly now: () => Date
  private readonly log: (line: string) => void
  private readonly delay: (attempt: number) => number

  constructor(private readonly options: TranscriptsOptions) {
    this.now = options.now ?? (() => new Date())
    this.log = options.log ?? (() => {})
    this.delay = options.retryDelay ?? retryDelay
  }

  /** Serialize snapshots with the final upload. Coalesce events while Blob is slow. */
  follow(thread: string, log: import("./log").SessionLog) {
    const sink = this.options.sink
    if (!sink || !this.options.push) return
    const path = transcriptPath(thread, log.run)
    let count = 0
    let busy: Promise<void> | undefined
    const tick = () => {
      const events = log.events()
      if (busy || count === events.length) return
      const size = events.length
      const text = events.map((e) => JSON.stringify(e)).join("\n") + "\n"
      busy = sink
        .put(path, gzipSync(maskLog(text)))
        .then(
          () => {
            count = size
          },
          () => this.log(`live transcript ${log.run}: upload failed, retrying`)
        )
        .finally(() => {
          busy = undefined
        })
    }
    const timer = setInterval(tick, 5000)
    timer.unref()
    log.follow({ onEvent: () => {}, onClose: () => clearInterval(timer) })
    return async () => {
      clearInterval(timer)
      await busy
    }
  }

  get configured(): boolean {
    return this.options.sink !== null
  }

  private logPath(run: string) {
    return join(this.options.dir, `${run}.jsonl`)
  }

  private markerPath(run: string) {
    return join(this.options.dir, `${run}.upload.json`)
  }

  private readMarker(run: string): Marker | null {
    try {
      const marker = JSON.parse(
        readFileSync(this.markerPath(run), "utf8")
      ) as Marker
      return marker.run === run ? marker : null
    } catch {
      return null
    }
  }

  private writeMarker(marker: Marker): void {
    const path = this.markerPath(marker.run)
    writeFileSync(`${path}.part`, JSON.stringify(marker), { mode: 0o600 })
    renameSync(`${path}.part`, path)
  }

  /**
   * Uploads a finished run's log now. Answers true when it's in the store;
   * otherwise it's retried in the background until it is, and the session
   * reply named with `attach` is labelled then.
   */
  async upload(run: string, thread: string): Promise<boolean> {
    if (!RUN_ID.test(run)) throw new Error(`"${run}" isn't a run id`)
    const path = transcriptPath(thread, run) // checks the thread id before anything is written
    if (!existsSync(this.logPath(run))) {
      // A replacement host can still link the last durable checkpoint.
      if (this.options.push && this.options.sink) {
        for await (const entry of this.options.sink.list(path))
          if (entry.pathname === path) return true
      }
      this.log(`transcript ${run}: no local log to upload`)
      return false
    }
    const marker = this.readMarker(run)
    if (marker?.state === "uploaded") return true
    if (!marker)
      this.writeMarker({
        run,
        thread,
        reply: null,
        state: "pending",
        uploadedAt: null,
        attempts: 0,
      })
    if (!this.options.sink) {
      this.log(
        `transcript ${run}: no transcript store configured (RUNNER_BLOB_TOKEN); kept on this machine until one is`
      )
      return false
    }
    return this.attempt(run)
  }

  /** Names the session reply to label once a pending upload lands; labels it now if it already has. */
  async attach(run: string, replyId: string): Promise<void> {
    const marker = this.readMarker(run)
    if (!marker) return
    this.writeMarker({ ...marker, reply: replyId })
    if (marker.state === "uploaded")
      await this.label({ ...marker, reply: replyId })
  }

  /** One upload attempt; on failure the next is scheduled. Never throws. */
  private attempt(run: string): Promise<boolean> {
    const running = this.inflight.get(run)
    if (running) return running
    clearTimeout(this.timers.get(run))
    this.timers.delete(run)
    const work = this.tryUpload(run).finally(() => this.inflight.delete(run))
    this.inflight.set(run, work)
    return work
  }

  private async tryUpload(run: string): Promise<boolean> {
    const sink = this.options.sink
    const marker = this.readMarker(run)
    if (!sink || !marker || this.stopped) return false
    if (marker.state === "uploaded") return true
    let text: string
    try {
      text = await readFile(this.logPath(run), "utf8")
    } catch (error) {
      // Nothing left to upload: stop retrying, and say so.
      this.log(`transcript ${run}: the local log is gone (${String(error)})`)
      rmSync(this.markerPath(run), { force: true })
      return false
    }
    const attempts = marker.attempts + 1
    try {
      const body = gzipSync(Buffer.from(maskLog(text), "utf8"))
      await sink.put(transcriptPath(marker.thread, run), body)
    } catch (error) {
      this.writeMarker({ ...marker, attempts })
      const wait = this.delay(attempts)
      this.log(
        `transcript ${run}: upload attempt ${attempts} failed, retrying in ${Math.round(wait / 1000)}s: ${error instanceof Error ? error.message : String(error)}`
      )
      this.schedule(run, wait)
      return false
    }
    const uploaded: Marker = {
      // Re-read: `attach` may have named the reply while the upload ran.
      ...(this.readMarker(run) ?? marker),
      state: "uploaded",
      uploadedAt: this.now().toISOString(),
      attempts,
    }
    this.writeMarker(uploaded)
    this.log(`transcript ${run}: uploaded to ${sink.name}`)
    if (uploaded.reply) await this.label(uploaded)
    return true
  }

  private schedule(run: string, wait: number) {
    if (this.stopped) return
    const timer = setTimeout(() => {
      this.timers.delete(run)
      void this.attempt(run)
    }, wait)
    timer.unref?.()
    this.timers.set(run, timer)
  }

  /** Adds `transcript` to the session reply; a failure is retried with the next resume. */
  private async label(marker: Marker): Promise<void> {
    if (!marker.reply) return
    try {
      await this.options.labelReply(marker.reply, {
        transcript: transcriptRoute(marker.run, marker.thread),
      })
      this.writeMarker({ ...marker, reply: null })
    } catch (error) {
      this.log(
        `transcript ${marker.run}: labelling the session reply failed: ${String(error)}`
      )
    }
  }

  /** On start: picks up uploads and labels a previous process left pending. */
  async resume(): Promise<void> {
    for (const run of this.markedRuns()) {
      const marker = this.readMarker(run)
      if (!marker) continue
      if (marker.state === "uploaded") {
        if (marker.reply) await this.label(marker)
        continue
      }
      if (this.options.sink) void this.attempt(run)
    }
  }

  /** Runs with a marker file. */
  private markedRuns(): string[] {
    if (!existsSync(this.options.dir)) return []
    return readdirSync(this.options.dir)
      .map((name) => /^(r_[0-9a-f]{10})\.upload\.json$/.exec(name)?.[1])
      .filter((run): run is string => Boolean(run))
  }

  /** Removes local logs uploaded more than 7 days ago (§14.8). Answers how many. */
  sweepLocal(): number {
    const keepMs = (this.options.keepLocalDays ?? 7) * 86_400_000
    let removed = 0
    for (const run of this.markedRuns()) {
      const marker = this.readMarker(run)
      if (marker?.state !== "uploaded" || !marker.uploadedAt || marker.reply)
        continue
      if (this.now().getTime() - Date.parse(marker.uploadedAt) < keepMs)
        continue
      rmSync(this.logPath(run), { force: true })
      rmSync(this.markerPath(run), { force: true })
      rmSync(join(this.options.dir, `${run}.worktree.json`), { force: true })
      removed++
    }
    return removed
  }

  /** Deletes transcripts in the store older than the retention setting (§14.9). Answers how many. */
  async applyRetention(retention: Retention): Promise<number> {
    const sink = this.options.sink
    if (!sink || retention.keep) return 0
    const now = this.now()
    const expired: string[] = []
    for await (const blob of sink.list(TRANSCRIPT_PREFIX))
      if (isExpired(retention, blob.uploadedAt, now))
        expired.push(blob.pathname)
    for (let i = 0; i < expired.length; i += 100)
      await sink.delete(expired.slice(i, i + 100))
    if (expired.length > 0)
      this.log(
        `retention: deleted ${expired.length} transcript${expired.length === 1 ? "" : "s"} older than ${retention.days} days`
      )
    return expired.length
  }

  /** Stops retrying (the runner is stopping); markers stay for the next start. */
  async stop(): Promise<void> {
    this.stopped = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    await Promise.all(this.inflight.values())
  }
}
