import { execFile, spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { promisify, stripVTControlCharacters } from "node:util"
import { mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { boxArgs, writableDirs } from "./harness/box"
import { CODEX_KEY_VARS } from "./harness/codex"
import { BWRAP } from "./harness/shared"
import type { Env } from "./exec"
import type {
  AntigravityGroup,
  AntigravityUsage,
  ClaudeUsage,
  CodexUsage,
  UsageWindow,
} from "@ab-runner/protocol/runs/usage"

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
  // The SDK documents a top-level `utilization` (0 to 1) for the reported
  // window; older CLIs put it per window under `unifiedWindows` (ABR-07).
  const utilization =
    typeof info.utilization === "number"
      ? info.utilization
      : window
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

const FIVE_HOUR = new Set(["5h", "five_hour", "5-hour", "5_hour"])
const WEEKLY = new Set(["weekly", "week", "7d", "seven_day", "7-day"])
const isoTime = (v: unknown) =>
  typeof v === "string" && Number.isFinite(Date.parse(v))
    ? new Date(Date.parse(v)).toISOString()
    : null

function antigravityWindow(
  bucket: Record<string, unknown>
): UsageWindow | null {
  const remaining = bucket.remaining_fraction ?? bucket.remainingFraction
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return null
  const used = (1 - Math.min(1, Math.max(0, remaining))) * 100
  return {
    usedPercent: Math.round(used * 10) / 10,
    resetsAt: isoTime(bucket.reset_time ?? bucket.resetTime),
  }
}

/**
 * Keeps each model group's name and its 5-hour and weekly windows from
 * `agy usage --json` (`command.data.groups[].buckets[]`, each with `window`,
 * `remaining_fraction` and `reset_time`); everything else is dropped (ABR-07).
 */
export function parseAntigravityUsage(
  value: unknown,
  asOf: string
): AntigravityUsage | null {
  const root = record(value)
  const data = record(record(root?.command)?.data) ?? record(root?.data) ?? root
  if (!Array.isArray(data?.groups)) return null
  const groups = data.groups.flatMap((g): AntigravityGroup[] => {
    const group = record(g)
    if (!group || typeof group.name !== "string" || !group.name.trim())
      return []
    const buckets = Array.isArray(group.buckets)
      ? group.buckets.flatMap((b): Record<string, unknown>[] => {
          const bucket = record(b)
          return bucket ? [bucket] : []
        })
      : []
    const find = (names: Set<string>) => {
      const bucket = buckets.find(
        (b) => typeof b.window === "string" && names.has(b.window.toLowerCase())
      )
      return bucket ? antigravityWindow(bucket) : null
    }
    const fiveHour = find(FIVE_HOUR)
    const weekly = find(WEEKLY)
    if (!fiveHour && !weekly) return []
    return [{ name: group.name.trim().slice(0, 40), fiveHour, weekly }]
  })
  return groups.length ? { asOf, groups: groups.slice(0, 6) } : null
}

const run = promisify(execFile)

/**
 * Antigravity's own CLI reads its quota (`agy usage --json`, agy 1.5.22 and
 * later) and handles its login; unboxed like its models probe, with the
 * adapter's environment, which drops API keys (ABR-07).
 */
export async function readAntigravityUsage(
  command: string,
  env: Env
): Promise<AntigravityUsage> {
  const { stdout } = await run(command, ["usage", "--json"], {
    env: env as NodeJS.ProcessEnv,
    timeout: 15_000,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
  })
  const text = stripVTControlCharacters(stdout)
  const start = text.indexOf("{")
  let value: unknown = null
  try {
    value = JSON.parse(text.slice(start, text.lastIndexOf("}") + 1))
  } catch {
    /* Not JSON: an older agy, or a sign-in message. */
  }
  const usage =
    start >= 0 && parseAntigravityUsage(value, new Date().toISOString())
  if (usage) return usage
  throw new Error("Antigravity usage unavailable")
}

/**
 * The hourly Haiku probe uses one turn in an empty folder with no tools,
 * MCP servers, skills or saved session. It spends a little plan usage and
 * lets Claude Code handle its own login (ABR-07).
 */
export const CLAUDE_PROBE_ARGS = [
  "-p",
  "Reply with OK.",
  "--model",
  "haiku",
  "--max-turns",
  "1",
  "--tools",
  "",
  "--strict-mcp-config",
  "--setting-sources",
  "",
  "--no-chrome",
  "--disable-slash-commands",
  "--no-session-persistence",
  "--output-format",
  "stream-json",
  "--verbose",
] as const

/** Runs the probe and keeps only its rate-limit event (`parseClaudeUsage`). */
export async function readClaudeUsage(
  command: string,
  env: Env
): Promise<ClaudeUsage> {
  const cwd = mkdtempSync(join(tmpdir(), "claude-usage-"))
  const child = spawn(command, [...CLAUDE_PROBE_ARGS], {
    cwd,
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 60_000,
    killSignal: "SIGKILL",
  })
  const lines = createInterface({ input: child.stdout })
  child.on("error", () => lines.close())
  try {
    for await (const line of lines) {
      if (!line.includes("rate_limit_event")) continue
      let msg: unknown
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      const usage = parseClaudeUsage(msg, new Date().toISOString())
      if (usage) return usage
    }
    throw new Error("Claude usage unavailable")
  } finally {
    child.kill()
    rmSync(cwd, { recursive: true, force: true })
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
import { get, put } from "@vercel/blob"
import {
  readUsage,
  USAGE_PREFIX,
  usageKey,
  usageSnapshot,
  type UsageSnapshot,
} from "@ab-runner/protocol/runs/usage"
import type { RunnerBoard } from "./board"

export type UsageProvider = "codex" | "claude" | "antigravity"

/**
 * Where a machine's latest usage snapshot lives (ABR-14): one file in the
 * session store, or one reply on the machine thread that each write edits.
 */
export type UsageSink = {
  /** Names the place; a new value (another machine thread) reloads. Undefined: not reachable yet. */
  where(): string | undefined
  read(): Promise<UsageSnapshot | null>
  write(snapshot: UsageSnapshot): Promise<void>
}

/** A key-value store: the private session store, or a fake in tests. */
export type UsageStore = {
  get(key: string): Promise<string | null>
  put(key: string, body: string): Promise<void>
}

/** The private session store (RUNNER_BLOB_TOKEN), as the month ledgers use it. */
export function blobUsageStore(token: string): UsageStore {
  return {
    async get(key) {
      const result = await get(key, {
        token,
        access: "private",
        useCache: false,
      })
      if (!result || result.statusCode !== 200 || !result.stream) return null
      return new Response(result.stream).text()
    },
    async put(key, body) {
      await put(key, body, {
        access: "private",
        token,
        contentType: "application/json",
        addRandomSuffix: false,
        allowOverwrite: true,
      })
    },
  }
}

/** The machine's snapshot as one store file, overwritten by each write; nothing on the board. */
export function storeUsageSink(store: UsageStore, machine: string): UsageSink {
  const key = usageKey(machine)
  return {
    where: () => key,
    async read() {
      const text = await store.get(key)
      if (text === null) return null
      try {
        return usageSnapshot(JSON.parse(text))
      } catch {
        return null
      }
    },
    write: (snapshot) => store.put(key, JSON.stringify(snapshot)),
  }
}

/**
 * Without a store: the newest usage reply on the machine thread, edited in
 * place. A thread from before ABR-14 holds many; the newest is the one kept.
 * When the reply can't be edited (deleted, or not the runner's), the next
 * write posts a new one and edits that from then on.
 */
export function boardUsageSink(
  board: RunnerBoard,
  thread: () => string | undefined
): UsageSink {
  let reply: string | undefined
  return {
    where: thread,
    async read() {
      const id = thread()
      if (!id) return null
      const { replies } = await board.thread(id)
      const newest = replies
        .filter((r) => !r.deleted)
        .map((r) => ({ id: r.id, snapshot: readUsage(r.text) }))
        .filter((r) => r.snapshot !== null)
        .at(-1)
      reply = newest?.id
      return newest?.snapshot ?? null
    },
    async write(snapshot) {
      const id = thread()
      if (!id) return
      const text = USAGE_PREFIX + JSON.stringify(snapshot)
      if (reply && (await board.edit(reply, text))) return
      reply = (await board.reply(id, text, {})).id
    },
  }
}

/** How far a figure must move to count (ABR-14): one percentage point. */
const POINT = new Map([
  ["usedPercent", 1],
  ["utilization", 0.01],
])

/**
 * Whether a reading says the same as the last one written, whenever each was
 * taken: every percentage within a point of the written one, everything else
 * (status, window, resets, groups) equal. Small moves aren't worth a write,
 * and they're measured from the written value, so they add up (ABR-14).
 */
export function sameReading(a: unknown, b: unknown, key = ""): boolean {
  const point = POINT.get(key)
  if (point !== undefined && typeof a === "number" && typeof b === "number")
    return Math.abs(a - b) < point - 1e-9
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, i) => sameReading(value, b[i]))
    )
  if (a && b && typeof a === "object" && typeof b === "object") {
    const x = a as Record<string, unknown>
    const y = b as Record<string, unknown>
    return [...new Set([...Object.keys(x), ...Object.keys(y)])].every(
      (k) => k === "asOf" || sameReading(x[k], y[k], k)
    )
  }
  return a === b
}

/** An unchanged reading is still written after this long, so its time stays fresh. */
const REFRESH_MS = 60 * 60 * 1000

/** Serialize writes and recover the latest published observation after a restart. */
export class UsagePublisher {
  private work: Promise<void> = Promise.resolve()
  private loaded: string | undefined
  private snapshot: UsageSnapshot | null = null
  private observed: Partial<Record<UsageProvider, string>> = {}
  constructor(
    private sink: UsageSink,
    private now: () => Date,
    private log: (message: string) => void
  ) {}
  private async load(where: string) {
    if (this.loaded === where) return
    this.snapshot = await this.sink.read()
    this.observed = {}
    this.loaded = where
  }
  initialize(): Promise<void> {
    this.work = this.work
      .then(async () => {
        const where = this.sink.where()
        if (!where) return
        await this.load(where)
        if (this.snapshot) return
        const snapshot: UsageSnapshot = {
          asOf: this.now().toISOString(),
          codex: null,
          claude: null,
          antigravity: null,
          other: null,
        }
        await this.sink.write(snapshot)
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
    provider: UsageProvider,
    value: CodexUsage | ClaudeUsage | AntigravityUsage
  ): Promise<void> {
    this.work = this.work
      .then(async () => {
        const where = this.sink.where()
        if (!where) return
        await this.load(where)
        const old = this.snapshot
        const previous = old?.[provider]
        const observedAt = this.observed[provider] ?? previous?.asOf
        if (observedAt && Date.parse(observedAt) > Date.parse(value.asOf))
          return
        if (
          previous &&
          sameReading(previous, value) &&
          Date.parse(value.asOf) - Date.parse(previous.asOf) < REFRESH_MS
        ) {
          this.observed[provider] = value.asOf
          return
        }
        const snapshot: UsageSnapshot = {
          asOf: this.now().toISOString(),
          codex: old?.codex ?? null,
          claude: old?.claude ?? null,
          antigravity: old?.antigravity ?? null,
          other: null,
          [provider]: value,
        }
        await this.sink.write(snapshot)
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
  /** Last observation, null if none, undefined if the snapshot is unreachable. */
  async observedAt(
    provider: UsageProvider
  ): Promise<string | null | undefined> {
    let at: string | null | undefined
    await (this.work = this.work
      .then(async () => {
        const where = this.sink.where()
        if (!where) return
        await this.load(where)
        at = this.observed[provider] ?? this.snapshot?.[provider]?.asOf ?? null
      })
      .catch((error) =>
        this.log(`usage snapshot read failed: ${String(error)}`)
      ))
    return at
  }
  idle() {
    return this.work
  }
}
