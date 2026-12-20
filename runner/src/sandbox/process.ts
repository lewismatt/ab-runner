/**
 * A command running in a Vercel Sandbox, shaped like the child process the
 * run already drives (AB-152): stdin written through, stdout and stderr read
 * from the command's log stream, `close` once it exits. `kill` signals the
 * command in the box; there is no local process or process group.
 */
import { EventEmitter } from "node:events"
import { PassThrough, Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"

/** The parts of `@vercel/sandbox`'s `Command` the bridge uses. */
export type BoxCommand = {
  writeStdin(data: string): Promise<void>
  closeStdin(): Promise<void>
  logs(): AsyncIterable<{ stream: "stdout" | "stderr"; data: string }>
  wait(): Promise<{ exitCode: number | null }>
  kill(signal?: NodeJS.Signals): Promise<void>
}

export class SandboxChild extends EventEmitter {
  readonly pid = undefined
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin: Writable
  private killedWith: NodeJS.Signals | null = null

  constructor(private readonly command: BoxCommand) {
    super()
    let writes = Promise.resolve()
    // One decoder for the stream: a character split across two chunks stays whole.
    const decoder = new StringDecoder("utf8")
    const send = (text: string) => {
      if (text) writes = writes.then(() => command.writeStdin(text))
      return writes
    }
    this.stdin = new Writable({
      write: (chunk: Buffer | string, _encoding, done) => {
        send(typeof chunk === "string" ? chunk : decoder.write(chunk)).then(
          () => done(),
          done
        )
      },
      final: (done) => {
        send(decoder.end())
          .then(() => command.closeStdin())
          .then(() => done(), done)
      },
    })
    void this.pump()
  }

  /** Copies the log stream out, then reports the exit once both have ended. */
  private async pump() {
    let failure: unknown
    try {
      for await (const line of this.command.logs())
        (line.stream === "stderr" ? this.stderr : this.stdout).write(line.data)
    } catch (error) {
      failure = error
    }
    let code: number | null = null
    try {
      code = (await this.command.wait()).exitCode
    } catch (error) {
      failure ??= error
    }
    this.stdout.end()
    this.stderr.end()
    if (failure && code === null && !this.killedWith)
      this.emit(
        "error",
        failure instanceof Error ? failure : new Error(String(failure))
      )
    // A command the box ended after a signal reports no code, as a local one would.
    if (code === null && this.killedWith) this.signalCode = this.killedWith
    else this.exitCode = code
    // `close` after the streams have flushed, as Node's own child processes do.
    setImmediate(() => this.emit("close", this.exitCode, this.signalCode))
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false
    this.killedWith = signal
    this.command.kill(signal).catch(() => {})
    return true
  }
}
