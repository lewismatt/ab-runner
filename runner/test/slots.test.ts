import { describe, expect, it } from "vitest"
import { Slots } from "../src/slots"

describe("runs at once (§14.9)", () => {
  it("starts no more than its slots, first come first served", () => {
    const slots = new Slots<string>(2)
    for (const id of ["a", "b", "c"]) slots.enqueue(id, id)
    expect(slots.next()?.id).toBe("a")
    expect(slots.next()?.id).toBe("b")
    expect(slots.next()).toBeNull()
    expect(slots.free).toBe(0)
    expect(slots.waiting()).toEqual(["c"])
    slots.finish("a")
    expect(slots.free).toBe(1)
    expect(slots.next()?.id).toBe("c")
  })

  it("takes a request once, whether it's running or waiting", () => {
    const slots = new Slots<string>(1)
    expect(slots.enqueue("a", "a")).toBe(true)
    expect(slots.enqueue("a", "a")).toBe(false)
    slots.next()
    expect(slots.enqueue("a", "a")).toBe(false)
    expect(slots.has("a")).toBe(true)
  })

  it("drops a waiting request", () => {
    const slots = new Slots<string>(1)
    slots.enqueue("a", "a")
    expect(slots.drop("a")).toBe(true)
    expect(slots.next()).toBeNull()
  })

  it("resizes without stopping runs already going", () => {
    const slots = new Slots<string>(2)
    slots.enqueue("a", "a")
    slots.enqueue("b", "b")
    slots.next()
    slots.next()
    slots.resize(1)
    expect(slots.free).toBe(0)
    slots.finish("a")
    expect(slots.free).toBe(0)
    slots.finish("b")
    expect(slots.free).toBe(1)
    slots.resize(0)
    expect(slots.size).toBe(1)
  })

  it("refuses a nonsense size", () => {
    expect(() => new Slots(0)).toThrow(RangeError)
  })
})
