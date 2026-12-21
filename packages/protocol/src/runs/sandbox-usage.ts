/**
 * The month's Vercel Sandbox compute (AB-152), as the runner records it in the
 * private store beside the paid ledger: how long Sandboxes ran (memory is
 * billed for that) and their active CPU (CPU is billed only for that).
 */
export type SandboxMonth = {
  seconds: number
  activeCpuMs: number
  runs: number
}

/** This month's paid reservations and Sandbox compute, as Settings shows them. */
export type MonthUsage = {
  /** Cents reserved by paid starts this UTC month. */
  spentCents: number
  sandbox: SandboxMonth
}

/** The month's ledger key, by UTC month, as the paid ledger's (`spend/…`). */
export const sandboxKey = (now: Date) =>
  `sandbox/${now.toISOString().slice(0, 7)}.json`

/** The month's paid reservations, as the runner's `runner/src/spend.ts` keeps
 * them. */
export const spendKey = (now: Date) =>
  `spend/${now.toISOString().slice(0, 7)}.json`

const count = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0

export function validSandboxMonth(value: unknown): value is SandboxMonth {
  if (!value || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  return count(v.seconds) && count(v.activeCpuMs) && count(v.runs)
}

/** Whole minutes, at least one for any time at all: "under a minute" reads oddly beside dollars. */
export function minutesText(ms: number): string {
  if (ms <= 0) return "0 minutes"
  const minutes = Math.max(1, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return `${hours} hour${hours === 1 ? "" : "s"}${rest ? ` ${rest} min` : ""}`
}
