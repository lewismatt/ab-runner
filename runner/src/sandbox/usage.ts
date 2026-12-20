/**
 * Sandbox compute per month (AB-152): each run's time is added to
 * `sandbox/YYYY-MM.json` (UTC) in the same private store as the paid ledger
 * (`spend.ts`), with the same conditional write, so Settings can show the
 * month's total beside the cap. Vercel bills a Sandbox's memory for as long as
 * it runs and its CPU only while active, so both are kept. A lost race is
 * retried; a store that can't be written leaves the time in the session reply.
 */
import { get, put } from "@vercel/blob"
import {
  sandboxKey,
  validSandboxMonth,
  type SandboxMonth,
} from "@agent-board/protocol/runs/sandbox-usage"
import type { SandboxTime } from "./host"

export type MonthStore = {
  read: (key: string) => Promise<{ month: SandboxMonth; etag?: string }>
  write: (key: string, month: SandboxMonth, etag?: string) => Promise<void>
}

export async function addSandboxTime(
  store: MonthStore,
  time: SandboxTime,
  now = new Date(),
  tries = 3
): Promise<boolean> {
  if (!validSandboxMonth({ ...time, runs: 1 }) || time.seconds <= 0)
    return false
  const key = sandboxKey(now)
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const { month, etag } = await store.read(key)
      const next = {
        seconds: month.seconds + time.seconds,
        activeCpuMs: month.activeCpuMs + time.activeCpuMs,
        runs: month.runs + 1,
      }
      if (!validSandboxMonth(next)) return false
      await store.write(key, next, etag)
      return true
    } catch {
      // A concurrent write moved the ETag, or the store didn't answer: read again.
    }
  }
  return false
}

export function monthStore(token: string): MonthStore {
  return {
    async read(key) {
      const result = await get(key, {
        token,
        access: "private",
        useCache: false,
      })
      if (!result) return { month: { seconds: 0, activeCpuMs: 0, runs: 0 } }
      if (result.statusCode !== 200 || !result.blob.etag)
        throw new Error("Cannot read the Sandbox ledger")
      const month = await new Response(result.stream).json()
      if (!validSandboxMonth(month))
        throw new Error("The Sandbox ledger is malformed")
      return { month, etag: result.blob.etag }
    },
    async write(key, month, etag) {
      await put(key, JSON.stringify(month), {
        access: "private",
        token,
        addRandomSuffix: false,
        allowOverwrite: !!etag,
        ifMatch: etag,
      })
    },
  }
}
