import { describe, expect, it, vi } from "vitest"
import type { MessageView } from "../src/board"
import { areaSnapshot, blockerFor } from "../src/area"
import { ghPrOpen, parsePrUrl } from "../src/github"

const NOW = new Date("2026-12-17T12:00:00.000Z")

function root(id: string, labels: Record<string, string>): MessageView {
  return {
    id,
    channel: "demo/work",
    text: `Task ${id}`,
    re: null,
    replyTo: null,
    thread: id,
    labels,
    reactions: {},
    by: { actor: "board:client", principal: "board:client", profile: null },
    noSync: false,
    origin: null,
    from: null,
    createdAt: "2026-12-17T10:00:00.000Z",
    editedAt: null,
    deleted: false,
    undelivered: {},
    version: 1,
    task: { state: "ready", needs: [] },
  } as unknown as MessageView
}

describe("the area snapshot (AB-116)", () => {
  const pr = (n: number) => `https://github.com/example-org/demo/pull/${n}`

  it("asks about the review PRs in the areas that matter only, once each", async () => {
    const prOpen = vi.fn(async (url: string) => url === pr(1))
    const snapshot = await areaSnapshot(
      [
        root("a", { key: "DM-1", area: "ui" }),
        root("b", { key: "DM-2", area: "ui", stage: "review", pr: pr(1) }),
        root("c", { key: "DM-3", area: "board", stage: "review", pr: pr(2) }),
        root("d", { key: "DM-4", area: "ui", stage: "review", pr: pr(1) }),
      ],
      new Set(["ui"]),
      prOpen,
      NOW
    )
    expect(prOpen.mock.calls).toEqual([[pr(1)]])
    expect(blockerFor(snapshot, "a").blocker?.key).toBe("DM-2")
    expect(blockerFor(snapshot, "gone")).toEqual({ task: null, blocker: null })
  })

  it("counts a PR it can't ask about as open, and a closed one not", async () => {
    const roots = [
      root("a", { key: "DM-1", area: "ui" }),
      root("b", { key: "DM-2", area: "ui", stage: "review", pr: pr(5) }),
    ]
    const ask = async (answer: boolean | null | Error) =>
      blockerFor(
        await areaSnapshot(
          roots,
          new Set(["ui"]),
          async () => {
            if (answer instanceof Error) throw answer
            return answer
          },
          NOW
        ),
        "a"
      ).blocker?.key ?? null
    expect(await ask(null)).toBe("DM-2")
    expect(await ask(new Error("gh failed"))).toBe("DM-2")
    expect(await ask(false)).toBeNull()
    expect(
      blockerFor(
        await areaSnapshot(roots, new Set(["ui"]), undefined, NOW),
        "a"
      ).blocker?.key
    ).toBe("DM-2")
  })
})

describe("whether a PR is open (AB-116)", () => {
  it("reads GitHub PR links only", () => {
    expect(parsePrUrl("https://github.com/example-org/app/pull/93")).toEqual({
      owner: "example-org",
      repo: "app",
      number: 93,
    })
    expect(
      parsePrUrl("https://github.com/example-org/app/pull/93/files")
    ).toMatchObject({ number: 93 })
    expect(parsePrUrl("https://example.com/a/b/pull/1")).toBeNull()
    expect(parsePrUrl("example-org/app#93")).toBeNull()
  })

  it("asks gh once a minute per PR, without the runner's own secrets", async () => {
    let now = 0
    const state = vi.fn<
      (
        path: string,
        env: Record<string, string | undefined>
      ) => Promise<string | null>
    >(async (path) =>
      path.endsWith("/1") ? "open" : path.endsWith("/2") ? "closed" : null
    )
    const open = ghPrOpen(
      { PATH: "/bin", RUNNER_BLOB_TOKEN: "secret", GH_DEBUG: "1" },
      60_000,
      () => now,
      state
    )
    const url = (n: number) => `https://github.com/o/r/pull/${n}`
    expect(await open(url(1))).toBe(true)
    expect(await open(url(2))).toBe(false)
    expect(await open(url(3))).toBeNull()
    expect(await open("not a link")).toBeNull()
    expect(await open(url(1))).toBe(true)
    expect(state).toHaveBeenCalledTimes(3)
    expect(state.mock.calls[0][0]).toBe("repos/o/r/pulls/1")
    const env = state.mock.calls[0][1]
    expect(env.RUNNER_BLOB_TOKEN).toBeUndefined()
    expect(env.GH_DEBUG).toBeUndefined()
    expect(env.GH_PROMPT_DISABLED).toBe("1")
    now = 61_000
    await open(url(1))
    expect(state).toHaveBeenCalledTimes(4)
  })
})
