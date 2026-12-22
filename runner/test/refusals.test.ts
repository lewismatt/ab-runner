import { expect, it } from "vitest"
import { choiceRefusal, reviewRefusal } from "../src/run.js"

const choice = { model: "m1", effort: "high" }

it("names the choice when the catalog lacks it", () => {
  expect(
    choiceRefusal("claude", choice, { discovered: true, models: true })
  ).toBe(
    "Not started: claude does not offer m1 at high effort. Reopen the run dialog."
  )
})

it("says discovery failed only when it was attempted", () => {
  expect(
    choiceRefusal("claude", choice, { discovered: true, models: false })
  ).toContain("model discovery failed")
  const none = choiceRefusal("pi", choice, { discovered: false, models: false })
  expect(none).toContain("cannot list its models")
  expect(none).not.toContain("discovery failed")
})

it("never prints undefined without a choice", () => {
  expect(
    choiceRefusal("pi", undefined, { discovered: true, models: false })
  ).not.toContain("undefined")
})

it("tells automatic reviews apart from manual ones", () => {
  expect(reviewRefusal("claude", true)).toContain("automatic reviews are off")
  expect(reviewRefusal("claude", true)).not.toContain("run dialog")
  expect(reviewRefusal("claude", false)).toContain("reopen the run dialog")
})
