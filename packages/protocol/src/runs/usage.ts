/** Versioned, allowlisted machine usage replies. Each provider keeps its own observation time. */
export const USAGE_PREFIX = "agent-board usage v1\n"
export type UsageWindow = { usedPercent: number; resetsAt: string | null }
export type CodexUsage = {
  asOf: string
  plan: string | null
  fiveHour: UsageWindow | null
  weekly: UsageWindow | null
}
export type ClaudeUsage = {
  asOf: string
  status: string
  window: string | null
  resetsAt: string | null
  utilization: number | null
}
/** One Antigravity model group's limits, as `agy usage --json` reports them (ABR-07). */
export type AntigravityGroup = {
  name: string
  fiveHour: UsageWindow | null
  weekly: UsageWindow | null
}
export type AntigravityUsage = {
  asOf: string
  groups: AntigravityGroup[]
}
export type UsageSnapshot = {
  asOf: string
  codex: CodexUsage | null
  claude: ClaudeUsage | null
  /** Absent from snapshots older than ABR-07: read it as null. */
  antigravity?: AntigravityUsage | null
  other: null
}

export function readUsage(text: string): UsageSnapshot | null {
  if (!text.startsWith(USAGE_PREFIX)) return null
  try {
    const data: unknown = JSON.parse(text.slice(USAGE_PREFIX.length))
    if (!data || typeof data !== "object") return null
    const s = data as UsageSnapshot
    if (
      typeof s.asOf !== "string" ||
      !Number.isFinite(Date.parse(s.asOf)) ||
      !("codex" in s) ||
      !("claude" in s) ||
      s.other !== null
    )
      return null
    return s
  } catch {
    return null
  }
}

/** Missing observations and observations older than the caller's freshness threshold. */
export function usageFresh(
  asOf: string | null | undefined,
  now: number,
  maxAgeMs: number
): boolean {
  if (!asOf) return false
  const age = now - Date.parse(asOf)
  return Number.isFinite(age) && age >= 0 && age <= maxAgeMs
}
