import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { homedir } from "node:os"
import { join } from "node:path"
import { boxArgs, writableDirs } from "./harness/box"
import { CODEX_KEY_VARS } from "./harness/codex"
import { BWRAP } from "./harness/shared"
import type { Env } from "./exec"
import type {
  ClaudeUsage,
  CodexUsage,
  UsageWindow,
} from "@agent-board/protocol/runs/usage"

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null
const time = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 8640000000000
    ? new Date(v * 1000).toISOString()
    : null
const windowOf = (v: unknown): UsageWindow | null => {
  const w = record(v)
  return w &&
    typeof w.usedPercent === "number" &&
    Number.isFinite(w.usedPercent)
    ? { usedPercent: w.usedPercent, resetsAt: time(w.resetsAt) }
    : null
}
export function parseCodexUsage(
  value: unknown,
  asOf: string
): CodexUsage | null {
  const result = record(record(value)?.result)
  const limits = record(result?.rateLimits)
  if (!limits) return null
  const windows = [record(limits.primary), record(limits.secondary)]
  const five = windows.find((w) => w?.windowDurationMins === 300)
  const weekly = windows.find((w) => w?.windowDurationMins === 10080)
  return {
    asOf,
    plan: typeof limits.planType === "string" ? limits.planType : null,
    fiveHour: windowOf(five),
    weekly: windowOf(weekly),
  }
}
export function parseClaudeUsage(
  value: unknown,
  asOf: string
): ClaudeUsage | null {
  const msg = record(value)
  const info = record(msg?.rate_limit_info)
  if (
    msg?.type !== "rate_limit_event" ||
    !info ||
    typeof info.status !== "string"
  )
    return null
  const window =
    typeof info.rateLimitType === "string" ? info.rateLimitType : null
  const utilization = window
    ? record(record(info.unifiedWindows)?.[window])?.utilization
    : undefined
  return {
    asOf,
    status: info.status,
    window,
    resetsAt: time(info.resetsAt),
    utilization:
      typeof utilization === "number" && Number.isFinite(utilization)
        ? utilization
        : null,
  }
}

/**
 * Only Codex's own CLI handles its login; discard all non-usage fields and diagnostics.
 * In the box like a run, or unboxed where portable mode has no bubblewrap (`BWRAP` empty).
 */
export async function readCodexUsage(
  command: string,
  base: Env,
  bwrap: string = BWRAP
): Promise<CodexUsage> {
  const home = base.HOME ?? homedir()
  const paths = { home, worktree: home, gitDir: join(home, ".codex") }
  // The probe has no worktree; only Codex's own state is writable.
  const writable = writableDirs(".codex", paths).filter(
    (p) => p === join(home, ".codex")
  )
  const env = { ...base }
  for (const key of Object.keys(env))
    if (
      key.startsWith("RUNNER_") ||
      CODEX_KEY_VARS.includes(key as (typeof CODEX_KEY_VARS)[number])
    )
      delete env[key]
  const [file, args] = bwrap
    ? [bwrap, [...boxArgs(paths, writable), command, "app-server"]]
    : [command, ["app-server"]]
  const child = spawn(file, args, {
    env: env as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 15000,
    killSignal: "SIGKILL",
  })
  const lines = createInterface({ input: child.stdout })
  child.on("error", () => lines.close())
  child.stdin.on("error", () => lines.close())
  try {
    child.stdin.write(
      JSON.stringify({
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "agent-board", version: "1" } },
      }) + "\n"
    )
    child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n")
    child.stdin.write(
      JSON.stringify({ id: 2, method: "account/rateLimits/read", params: {} }) +
        "\n"
    )
    for await (const line of lines) {
      let msg: unknown
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (record(msg)?.id !== 2) continue
      const data = parseCodexUsage(msg, new Date().toISOString())
      if (data) return data
      throw new Error("Codex usage unavailable")
    }
    throw new Error("Codex usage unavailable")
  } finally {
    child.stdin.end()
    child.kill()
  }
}

import {
  readUsage,
  USAGE_PREFIX,
  type UsageSnapshot,
} from "@agent-board/protocol/runs/usage"
import type { RunnerBoard } from "./board"

/** Serialize writes and recover the latest published observation after a restart. */
/** Whether two readings say the same, whenever each was taken. */
const sameReading = (a: object, b: object) => {
  const values = (u: object) =>
    JSON.stringify(Object.entries(u).filter(([key]) => key !== "asOf"))
  return values(a) === values(b)
}

export class UsagePublisher {
  private work: Promise<void> = Promise.resolve()
  private loadedThread: string | undefined
  private snapshot: UsageSnapshot | null = null
  private observed: Partial<Record<"codex" | "claude", string>> = {}
  constructor(
    private board: RunnerBoard,
    private thread: () => string | undefined,
    private now: () => Date,
    private log: (message: string) => void
  ) {}
  private async load(id: string) {
    if (this.loadedThread === id) return
    const { replies } = await this.board.thread(id)
    this.snapshot =
      replies
        .filter((r) => !r.deleted)
        .map((r) => readUsage(r.text))
        .filter((s): s is UsageSnapshot => s !== null)
        .at(-1) ?? null
    this.observed = {}
    this.loadedThread = id
  }
  initialize(): Promise<void> {
    this.work = this.work
      .then(async () => {
        const id = this.thread()
        if (!id) return
        await this.load(id)
        if (this.snapshot) return
        const snapshot: UsageSnapshot = {
          asOf: this.now().toISOString(),
          codex: null,
          claude: null,
          other: null,
        }
        await this.board.reply(id, USAGE_PREFIX + JSON.stringify(snapshot), {})
        this.snapshot = snapshot
      })
      .catch((error) =>
        this.log(
          `usage snapshot write failed: ${error instanceof Error ? error.message : String(error)}`
        )
      )
    return this.work
  }
  update(
    provider: "codex" | "claude",
    value: CodexUsage | ClaudeUsage
  ): Promise<void> {
    this.work = this.work
      .then(async () => {
        const id = this.thread()
        if (!id) return
        await this.load(id)
        const old = this.snapshot
        const previous = old?.[provider]
        const observedAt = this.observed[provider] ?? previous?.asOf
        if (observedAt && Date.parse(observedAt) > Date.parse(value.asOf))
          return
        if (previous) {
          if (
            sameReading(previous, value) &&
            Date.parse(value.asOf) - Date.parse(previous.asOf) < 60 * 60 * 1000
          ) {
            this.observed[provider] = value.asOf
            return
          }
        }
        const snapshot: UsageSnapshot = {
          asOf: this.now().toISOString(),
          codex: old?.codex ?? null,
          claude: old?.claude ?? null,
          other: null,
          [provider]: value,
        }
        await this.board.reply(id, USAGE_PREFIX + JSON.stringify(snapshot), {})
        this.snapshot = snapshot
        this.observed[provider] = value.asOf
      })
      .catch((error) =>
        this.log(
          `usage snapshot write failed: ${error instanceof Error ? error.message : String(error)}`
        )
      )
    return this.work
  }
  idle() {
    return this.work
  }
}
