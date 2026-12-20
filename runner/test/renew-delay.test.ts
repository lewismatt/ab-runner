import { describe, expect, it } from "vitest"
import { MIN_RENEW_MS, renewDelay, WIP_MS, wipDue } from "../src/run"

describe("renewDelay: the heartbeat fits inside the lease the board grants (AB-91)", () => {
  const now = Date.parse("2026-12-17T02:00:00.000Z")
  const at = (ms: number) => new Date(now + ms).toISOString()
  const FIFTEEN_MIN = 15 * 60_000

  it("keeps the 15-minute heartbeat when the board grants the full hour", () => {
    expect(renewDelay(FIFTEEN_MIN, at(3600_000), now)).toBe(FIFTEEN_MIN)
  })

  it("renews at a third of a 5-minute cap, so two renewals fit before it lapses", () => {
    const delay = renewDelay(FIFTEEN_MIN, at(300_000), now)
    expect(delay).toBe(100_000)
    expect(2 * delay).toBeLessThan(300_000)
  })

  it("renews within any lease the board can grant (30 s to 1 h)", () => {
    for (const seconds of [30, 60, 300, 900, 1800, 3600]) {
      const lease = seconds * 1000
      const delay = renewDelay(FIFTEEN_MIN, at(lease), now)
      expect(delay).toBeLessThan(lease)
      expect(delay).toBeLessThanOrEqual(FIFTEEN_MIN)
    }
  })

  it("keeps renewMs when the board says nothing, or something unreadable", () => {
    expect(renewDelay(FIFTEEN_MIN, undefined, now)).toBe(FIFTEEN_MIN)
    expect(renewDelay(FIFTEEN_MIN, "soon", now)).toBe(FIFTEEN_MIN)
  })

  it("renews promptly, but doesn't spin, when the lease is already past", () => {
    expect(renewDelay(FIFTEEN_MIN, at(-60_000), now)).toBe(MIN_RENEW_MS)
  })
})

describe("wipDue: wip-until moves on once half its two hours are gone (AB-100)", () => {
  const now = Date.parse("2026-12-17T02:00:00.000Z")

  it("leaves a fresh wip-until alone", () => {
    expect(wipDue(now + WIP_MS, now)).toBe(false)
    expect(wipDue(now + WIP_MS / 2 + 1, now)).toBe(false)
  })

  it("moves it on with an hour or less left, or once it has passed", () => {
    expect(wipDue(now + WIP_MS / 2, now)).toBe(true)
    expect(wipDue(now - 1, now)).toBe(true)
  })
})
