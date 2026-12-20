import { get, put } from "@vercel/blob"
import { validCents } from "@agent-board/protocol/runs/endpoints"

type Ledger = { spent: number; etag?: string }
type Store = {
  read: (key: string) => Promise<Ledger>
  write: (key: string, spent: number, etag?: string) => Promise<void>
}

/** One conditional write across all endpoints. On a race refuse, never run on credit. */
export async function reserve(
  store: Store,
  cap: number,
  cents: number,
  now = new Date()
) {
  if (!validCents(cap) || !validCents(cents) || !cents || cents > cap)
    return false
  const key = `spend/${now.toISOString().slice(0, 7)}.json`
  const { spent, etag } = await store.read(key)
  if (!validCents(spent) || spent + cents > cap) return false
  await store.write(key, spent + cents, etag)
  return true
}

export function spendStore(token: string): Store {
  return {
    async read(key) {
      const result = await get(key, {
        token,
        access: "private",
        useCache: false,
      })
      if (!result) return { spent: 0 }
      if (result.statusCode !== 200 || !result.blob.etag)
        throw new Error("Cannot verify balance")
      return {
        spent: await new Response(result.stream).json(),
        etag: result.blob.etag,
      }
    },
    async write(key, spent, etag) {
      await put(key, JSON.stringify(spent), {
        access: "private",
        token,
        addRandomSuffix: false,
        allowOverwrite: !!etag,
        ifMatch: etag,
      })
    },
  }
}
