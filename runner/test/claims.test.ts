import { afterEach, describe, expect, it } from "vitest"
import {
  ClaimCommandError,
  cliClaims,
  outcomeFromOutput,
  sdkClaims,
  untilFromJson,
} from "../src/board/claims"
import {
  createMemoryRunnerBoard,
  type MemoryRunnerBoard,
} from "../src/board/testing"

describe("claims through the vercel board CLI (D15)", () => {
  const calls: string[][] = []
  const exec =
    (answer: { code: number | null; output: string }) =>
    async (command: string, args: string[]) => {
      calls.push([command, ...args])
      return answer
    }

  afterEach(() => {
    calls.length = 0
  })

  it("claims, renews and releases as the harness with a 1-hour lease, with no shell", async () => {
    const claims = cliClaims(
      ["vercel", "--scope", "example-team", "board"],
      exec({ code: 0, output: "yours for 1h" })
    )
    expect(await claims.claim("msg_1", "claude", 3600)).toBe("ok")
    expect(await claims.renew("msg_1", "claude", 3600)).toBe("ok")
    expect(await claims.release("msg_1", "claude")).toBe("ok")
    expect(calls).toEqual([
      [
        "vercel",
        "--scope",
        "example-team",
        "board",
        "tasks",
        "claim",
        "msg_1",
        "--lease",
        "1h",
        "--as",
        "claude",
        "--json",
      ],
      [
        "vercel",
        "--scope",
        "example-team",
        "board",
        "tasks",
        "renew",
        "msg_1",
        "--lease",
        "1h",
        "--as",
        "claude",
        "--json",
      ],
      [
        "vercel",
        "--scope",
        "example-team",
        "board",
        "tasks",
        "release",
        "msg_1",
        "--as",
        "claude",
        "--json",
      ],
    ])
  })

  it.each([
    ["task_claimed", "taken"],
    ["task_blocked", "taken"],
    ["claim_lost", "lost"],
    ["claim_not_held", "lost"],
  ] as const)("reads %s in the JSON answer as %s", (code, outcome) => {
    const answer = JSON.stringify({
      status: "error",
      reason: code,
      message: "You hold no claim on task #msg_1 as claude.",
      cliVersion: "69.2.0",
    })
    expect(outcomeFromOutput(1, answer)).toBe(outcome)
    // The banner or a warning can come before the answer on the same output.
    expect(outcomeFromOutput(1, `Vercel CLI 69.2.0\n${answer}\n`)).toBe(outcome)
  })

  it.each([
    ["task_claimed", "taken"],
    ["claim_not_held", "lost"],
  ] as const)(
    "still reads %s from an older CLI's text output as %s",
    (code, outcome) => {
      expect(
        outcomeFromOutput(1, `error: ${code}\n  See where it stands`)
      ).toBe(outcome)
    }
  )

  it("gives up on a CLI call that hangs, with an error the run handles (AB-140)", async () => {
    // A CLI that never answers: node, waiting forever, given the claim's arguments.
    const claims = cliClaims(
      [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      undefined,
      200
    )
    const started = Date.now()
    await expect(claims.claim("msg_1", "claude", 3600)).rejects.toThrow(
      /timed out after 200ms/
    )
    await expect(claims.release("msg_1", "claude")).rejects.toBeInstanceOf(
      ClaimCommandError
    )
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  it("reads a claim the CLI says is gone as lost, so the run isn't failed (AB-80)", async () => {
    const claims = cliClaims(
      ["vercel", "--scope", "example-team", "board"],
      exec({
        code: 1,
        output: JSON.stringify({
          status: "error",
          reason: "claim_not_held",
          message: "You hold no claim on task #msg_1 as claude. It's ready.",
        }),
      })
    )
    expect(await claims.renew("msg_1", "claude", 3600)).toBe("lost")
  })

  it("throws on a JSON reason it doesn't recognize, even when the message names a known code", async () => {
    const claims = cliClaims(
      ["vercel", "board"],
      exec({
        code: 1,
        output: JSON.stringify({
          status: "error",
          reason: "not_logged_in",
          message: "Sign in again; your claim_not_held check can't run.",
        }),
      })
    )
    await expect(claims.renew("msg_1", "claude", 3600)).rejects.toThrow(
      /not_logged_in/
    )
  })

  it("remembers when the board says each claim ends, and forgets it when the claim ends (AB-91)", async () => {
    let until = "2026-12-17T03:22:35.541Z"
    const claims = cliClaims(["vercel", "board"], async () => ({
      code: 0,
      // 69.4.0's `--json` answer to claim and renew: the claim, then the task.
      output: JSON.stringify({
        claim: { actor: "u+claude", until },
        task: { task: { claim: { epoch: 1, until } } },
      }),
    }))
    expect(claims.granted("msg_1", "claude")).toBeUndefined()
    await claims.claim("msg_1", "claude", 3600)
    expect(claims.granted("msg_1", "claude")).toBe(until)
    until = "2026-12-17T03:27:35.541Z"
    await claims.renew("msg_1", "claude", 3600)
    expect(claims.granted("msg_1", "claude")).toBe(until)
    expect(claims.granted("msg_1", "codex")).toBeUndefined()
    // A renewal that fails for a reason it can't read keeps the last grant: the claim may stand.
    const flaky = cliClaims(["vercel", "board"], async (_c, args) =>
      args.includes("claim")
        ? { code: 0, output: JSON.stringify({ claim: { until } }) }
        : { code: 1, output: "fetch failed" }
    )
    await flaky.claim("msg_1", "claude", 3600)
    await expect(flaky.renew("msg_1", "claude", 3600)).rejects.toThrow()
    expect(flaky.granted("msg_1", "claude")).toBe(until)
    await claims.release("msg_1", "claude")
    expect(claims.granted("msg_1", "claude")).toBeUndefined()
  })

  it("reads `until` from the CLI's JSON, or nothing from text and malformed times", () => {
    const at = "2026-12-17T03:22:35.541Z"
    expect(untilFromJson(JSON.stringify({ claim: { until: at } }))).toBe(at)
    expect(
      untilFromJson(
        `note\n${JSON.stringify({ task: { task: { claim: { until: at } } } })}`
      )
    ).toBe(at)
    expect(untilFromJson("yours for 1h")).toBeUndefined()
    expect(
      untilFromJson(JSON.stringify({ claim: { until: "soon" } }))
    ).toBeUndefined()
  })

  it("throws on a failure it doesn't recognize, rather than guessing", async () => {
    const claims = cliClaims(
      ["vercel", "board"],
      exec({ code: 1, output: "error: not_logged_in" })
    )
    await expect(claims.renew("msg_1", "claude", 3600)).rejects.toThrow(
      /not_logged_in/
    )
  })
})

describe("claims through the SDK (tests and local development)", () => {
  let memory: MemoryRunnerBoard
  afterEach(async () => {
    await memory?.close()
  })

  it("claims once, and a second claimer finds it taken", async () => {
    memory = createMemoryRunnerBoard()
    const { task } = await memory.team.tasks.create("demo/work", "a task")
    const first = sdkClaims(memory.team)
    const second = sdkClaims(memory.team)
    expect(await first.claim(task.id, "claude", 3600)).toBe("ok")
    expect(await second.claim(task.id, "codex", 3600)).toBe("taken")
    const { message } = await memory.team.thread(task.id)
    expect(message.task?.claim).toBeTruthy()
  })

  it("knows the lease the board granted, as claimed and as renewed (AB-91)", async () => {
    memory = createMemoryRunnerBoard()
    const { task } = await memory.team.tasks.create("demo/work", "a task")
    const claims = sdkClaims(memory.team)
    const before = Date.now()
    await claims.claim(task.id, "claude", 3600)
    const claimed = Date.parse(claims.granted(task.id, "claude") ?? "")
    expect(claimed - before).toBeGreaterThanOrEqual(3595_000)
    await claims.renew(task.id, "claude", 60)
    const renewed = Date.parse(claims.granted(task.id, "claude") ?? "")
    expect(renewed - Date.now()).toBeLessThanOrEqual(60_000)
    expect(renewed - Date.now()).toBeGreaterThan(50_000)
    await claims.release(task.id, "claude")
    expect(claims.granted(task.id, "claude")).toBeUndefined()
  })

  it("reports a claim lost when the task moves on", async () => {
    memory = createMemoryRunnerBoard()
    const { task } = await memory.team.tasks.create("demo/work", "a task")
    const claims = sdkClaims(memory.team)
    await claims.claim(task.id, "claude", 3600)
    await memory.team.tasks.cancel(task.id, "called off")
    expect(await claims.renew(task.id, "claude", 3600)).toBe("lost")
    expect(await claims.release(task.id, "claude")).toBe("lost")
  })
})
