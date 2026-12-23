/**
 * Persists claim proofs (`epoch`, `token`, `until`) in the private Blob store
 * so a replacement Sandbox-only runner on an ephemeral host (such as a Vercel
 * Daemon) can safely release a dead run's claim using `tasks.held(id, proof)`
 * without ever taking a claim from a live run.
 */
import { del, get, put } from "@vercel/blob"
import type { ClaimStore, SavedClaim } from "./claims"

/** Longest a Blob call may hold up a claim, a renewal or the settling of a run. */
const BLOB_TIMEOUT_MS = 10_000

export function claimStoreKey(
  machine: string,
  task: string,
  harness: string
): string {
  return `claims/${encodeURIComponent(machine)}/${encodeURIComponent(task)}/${encodeURIComponent(harness)}.json`
}

function isSavedClaim(value: unknown): value is SavedClaim {
  if (!value || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  return (
    typeof record.epoch === "number" &&
    Number.isInteger(record.epoch) &&
    typeof record.token === "string" &&
    record.token.length > 0 &&
    typeof record.until === "string" &&
    !Number.isNaN(Date.parse(record.until))
  )
}

export function blobClaimStore(
  token: string,
  machine: string,
  timeoutMs = BLOB_TIMEOUT_MS
): ClaimStore {
  return {
    async get(task, harness) {
      const result = await get(claimStoreKey(machine, task, harness), {
        token,
        access: "private",
        useCache: false,
        abortSignal: AbortSignal.timeout(timeoutMs),
      })
      if (!result || result.statusCode !== 200) return null
      const parsed: unknown = await new Response(result.stream).json()
      return isSavedClaim(parsed) ? parsed : null
    },
    async put(task, harness, claim) {
      await put(claimStoreKey(machine, task, harness), JSON.stringify(claim), {
        access: "private",
        token,
        addRandomSuffix: false,
        allowOverwrite: true,
        abortSignal: AbortSignal.timeout(timeoutMs),
      })
    },
    async delete(task, harness) {
      await del(claimStoreKey(machine, task, harness), {
        token,
        abortSignal: AbortSignal.timeout(timeoutMs),
      })
    },
  }
}
