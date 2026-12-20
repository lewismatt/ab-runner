/**
 * One local log per run (DESIGN §14.8): newline-delimited session events at
 * `<log dir>/<run id>.jsonl`, readable by the agent user only. AB-66 serves it
 * live over Tailscale; AB-69 uploads it to Blob when the run ends.
 *
 * Reply text as it is written (AB-94) goes to live followers only: the log
 * keeps the text of each message under way in memory, sends it on, and drops
 * it when the final message is written. The file, and so the saved
 * transcript, holds final messages only.
 */
import {
  createWriteStream,
  mkdirSync,
  openSync,
  readFileSync,
  type WriteStream,
} from "node:fs"
import { join } from "node:path"
import {
  endsTurn,
  parseSessionEvent,
  SESSION_EVENT_VERSION,
  type PartialMessage,
  type SessionEvent,
  type SessionEventBody,
} from "@agent-board/protocol/runs/session-events"

export class SessionLog {
  readonly path: string
  private readonly stream: WriteStream
  private readonly history: SessionEvent[] = []
  private readonly listeners = new Set<
    (event: SessionEvent, seq: number) => void
  >()
  private readonly closeListeners = new Set<() => void>()
  private readonly partialListeners = new Set<(p: PartialMessage) => void>()
  /** The text of each message under way, by subagent call ("" for the agent's own). */
  private readonly partials = new Map<string, string>()
  private closed = false
  /** The first write error, if the log stopped being written. */
  failed: Error | undefined

  constructor(
    dir: string,
    readonly run: string,
    private readonly now: () => Date = () => new Date()
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.path = join(dir, `${run}.jsonl`)
    // Opened here, so an unwritable log dir fails the run's setup rather than the process later.
    const fd = openSync(this.path, "a", 0o600)
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      if (!line) continue
      const existing = parseSessionEvent(line)
      if (existing) this.history.push(existing)
    }
    this.stream = createWriteStream(this.path, { fd })
    // A write that fails later (a full disk) is lost, not fatal: the board keeps the run's trail.
    this.stream.on("error", (error) => {
      this.failed ??= error
    })
  }

  /** Events recorded so far, in order. */
  events(): readonly SessionEvent[] {
    return this.history
  }

  /** Writes one event and tells the listeners. */
  write(body: SessionEventBody): SessionEvent {
    const event = {
      v: SESSION_EVENT_VERSION,
      at: this.now().toISOString(),
      run: this.run,
      ...body,
    } as SessionEvent
    if (this.closed || this.stream.writableEnded) return event
    // The final message replaces the text typed out so far; a turn's end
    // settles every message.
    if (body.type === "message" && body.role === "assistant")
      this.partials.delete(body.parent ?? "")
    if (endsTurn(body)) this.partials.clear()
    this.history.push(event)
    const seq = this.history.length
    this.stream.write(`${JSON.stringify(event)}\n`)
    for (const listener of this.listeners) listener(event, seq)
    return event
  }

  /** More text for the message under way: sent to live followers, never written. */
  partial({ text, parent }: { text: string; parent?: string }): void {
    if (this.closed || !text) return
    const key = parent ?? ""
    this.partials.set(key, (this.partials.get(key) ?? "") + text)
    const p: PartialMessage = {
      run: this.run,
      ...(parent ? { parent } : {}),
      append: text,
    }
    for (const listener of this.partialListeners) listener(p)
  }

  /**
   * Replays events after `after` (0-based count; 1-based SSE id) and follows
   * live writes until the log closes, with no gap or overlap between them.
   */
  follow(options: {
    after?: number
    onEvent: (event: SessionEvent, seq: number) => void
    /** Reply text under way (AB-94): what's written so far first, then each addition. */
    onPartial?: (partial: PartialMessage) => void
    onClose: () => void
  }): () => void {
    const start = Math.max(0, options.after ?? 0)
    for (let i = start; i < this.history.length; i++) {
      options.onEvent(this.history[i], i + 1)
    }
    if (this.closed) {
      options.onClose()
      return () => {}
    }
    const onPartial = options.onPartial
    if (onPartial) {
      for (const [key, text] of this.partials)
        onPartial({
          run: this.run,
          ...(key ? { parent: key } : {}),
          replace: text,
        })
      this.partialListeners.add(onPartial)
    }
    this.listeners.add(options.onEvent)
    this.closeListeners.add(options.onClose)
    return () => {
      this.listeners.delete(options.onEvent)
      this.closeListeners.delete(options.onClose)
      if (onPartial) this.partialListeners.delete(onPartial)
    }
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true
      const closing = [...this.closeListeners]
      this.listeners.clear()
      this.closeListeners.clear()
      this.partialListeners.clear()
      this.partials.clear()
      for (const fn of closing) fn()
    }
    if (this.stream.destroyed)
      return this.failed ? Promise.reject(this.failed) : Promise.resolve()
    return new Promise((resolve, reject) =>
      this.stream.end((error?: Error | null) =>
        error ? reject(error) : resolve()
      )
    )
  }
}
