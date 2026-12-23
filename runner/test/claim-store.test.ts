import { del, get, put } from "@vercel/blob"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { blobClaimStore, claimStoreKey } from "../src/board/claim-store"

vi.mock("@vercel/blob", () => ({ del: vi.fn(), get: vi.fn(), put: vi.fn() }))

const claim = { epoch: 3, token: "proof", until: "2026-12-23T10:00:00.000Z" }
const key = claimStoreKey("linux1", "msg_1", "claude")
const stored = (value: unknown) =>
  ({
    statusCode: 200,
    stream: new Response(JSON.stringify(value)).body,
  }) as unknown as Awaited<ReturnType<typeof get>>

describe("blobClaimStore", () => {
  beforeEach(() => vi.resetAllMocks())

  it("saves, reads and deletes a claim proof under the machine's own key", async () => {
    const store = blobClaimStore("store-token", "linux1")
    vi.mocked(get).mockResolvedValue(stored(claim))

    await store.put("msg_1", "claude", claim)
    expect(await store.get("msg_1", "claude")).toEqual(claim)
    await store.delete("msg_1", "claude")

    expect(key).toBe("claims/linux1/msg_1/claude.json")
    expect(vi.mocked(put)).toHaveBeenCalledWith(
      key,
      JSON.stringify(claim),
      expect.objectContaining({ access: "private", allowOverwrite: true })
    )
    expect(vi.mocked(get)).toHaveBeenCalledWith(
      key,
      expect.objectContaining({ access: "private", useCache: false })
    )
    expect(vi.mocked(del)).toHaveBeenCalledWith(key, expect.anything())
  })

  it("has no proof when none is stored or it is malformed", async () => {
    const store = blobClaimStore("store-token", "linux1")
    vi.mocked(get).mockResolvedValueOnce(null)
    expect(await store.get("msg_1", "claude")).toBeNull()
    vi.mocked(get).mockResolvedValueOnce(stored({ ...claim, token: "" }))
    expect(await store.get("msg_1", "claude")).toBeNull()
  })

  it("gives up on a Blob call that never answers", async () => {
    const hang = (options?: { abortSignal?: AbortSignal }) =>
      new Promise<never>((_, reject) =>
        options!.abortSignal!.addEventListener("abort", () =>
          reject(options!.abortSignal!.reason)
        )
      )
    vi.mocked(get).mockImplementation((_, options) => hang(options))
    vi.mocked(put).mockImplementation((_, __, options) => hang(options))
    vi.mocked(del).mockImplementation((_, options) => hang(options))
    const store = blobClaimStore("store-token", "linux1", 5)

    await expect(store.get("msg_1", "claude")).rejects.toThrow(/timeout/i)
    await expect(store.put("msg_1", "claude", claim)).rejects.toThrow(
      /timeout/i
    )
    await expect(store.delete("msg_1", "claude")).rejects.toThrow(/timeout/i)
  })
})
