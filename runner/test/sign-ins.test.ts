/** The sign-ins a run needs, checked before it claims (ABR-35). */
import { describe, expect, it, vi } from "vitest"
import { claudeAdapter } from "../src/harness/claude"
import { codexAdapter } from "../src/harness/codex"
import { signInCheck } from "../src/sign-ins"
import {
  ADMIN,
  MACHINE,
  RUN,
  registerRunnerCleanup,
  replies,
  requestRun,
  setup,
  thread,
} from "./helpers/runner-world"

registerRunnerCleanup()

const claude = claudeAdapter()
const codex = { ...codexAdapter(), bwrap: "" }

/** A check whose probes fail for commands that contain any of `failing`. */
function checker(
  failing: string[] = [],
  options: Partial<Parameters<typeof signInCheck>[0]> = {}
) {
  const calls: { line: string; env: Record<string, string | undefined> }[] = []
  const check = signInCheck({
    env: {
      HOME: "/nonexistent",
      RUNNER_TEAM: "example-team",
      RUNNER_SECRET: "runner-only",
      ANTHROPIC_API_KEY: "not-for-the-harness",
      GH_DEBUG: "api",
    },
    logDir: "/nonexistent/logs",
    succeeds: async (command, args, env) => {
      const line = [command, ...args].join(" ")
      calls.push({ line, env })
      return !failing.some((f) => line.includes(f))
    },
    ...options,
  })
  return { check, calls, lines: () => calls.map((c) => c.line) }
}

describe("the check", () => {
  it("asks the board, GitHub and the harness with the run's own environment", async () => {
    const { check, calls, lines } = checker()
    expect(await check(claude)).toEqual({ ok: true })
    expect(lines()).toEqual(
      expect.arrayContaining([
        "vercel --scope example-team board whoami",
        "gh api --hostname github.com user --silent",
        "claude auth status",
      ])
    )
    for (const { env } of calls) {
      expect(env.RUNNER_SECRET).toBeUndefined()
      expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    }
    const gh = calls.find((c) => c.line.startsWith("gh api"))!
    expect(gh.env.GH_DEBUG).toBeUndefined()
  })

  it.each([
    ["board whoami", "not signed in for team example-team", "vercel login"],
    ["gh api", "could not authenticate to github.com", "gh auth login"],
    ["gh --version", "gh is missing", "Install GitHub CLI"],
    ["claude auth", "claude is installed but not signed in", "run `claude`"],
  ])("names %s and its fix", async (failing, problem, fix) => {
    const result = await checker([failing]).check(claude)
    expect(result).toMatchObject({ ok: false })
    const { message } = result as { message: string }
    expect(message).toContain(problem)
    expect(message).toContain(fix)
  })

  it("names every sign-in that failed", async () => {
    const result = await checker(["board whoami", "gh api"]).check(claude)
    expect(result).toMatchObject({
      ok: false,
      message: expect.stringMatching(/board CLI.*github\.com/s),
    })
  })

  it("runs a boxed harness's checks in its box", async () => {
    const { check, lines } = checker()
    await check({ ...codex, bwrap: "/usr/bin/bwrap" })
    expect(lines().length).toBeGreaterThan(0)
    for (const line of lines())
      expect(line).toMatch(/^\/usr\/bin\/bwrap .* -- (vercel|gh|codex) /)
  })

  it("tries a failed probe once more before it refuses", async () => {
    let failures = 1
    const { check } = checker([], {
      succeeds: async (_, args) => !(args.includes("whoami") && failures-- > 0),
    })
    expect(await check(claude)).toEqual({ ok: true })
  })

  it("says that a probe timed out", async () => {
    let clock = 0
    const { check } = checker([], {
      now: () => clock,
      timeoutMs: 1000,
      succeeds: async (_, args) => {
        if (!args.includes("whoami")) return true
        clock += 1000
        return false
      },
    })
    expect(await check(claude)).toMatchObject({
      message: expect.stringContaining("timed out"),
    })
  })
})

describe("a slow check", () => {
  /** Each `whoami` in turn takes `times[i]` ms and fails. */
  const slow = (times: number[]) => {
    let clock = 0
    return checker([], {
      now: () => clock,
      timeoutMs: 1000,
      succeeds: async (_, args) => {
        if (!args.includes("whoami")) return true
        await Promise.resolve()
        clock += times.shift() ?? 0
        return false
      },
    }).check
  }

  it("is named when only the first try timed out", async () => {
    expect(await slow([1000, 10])(claude)).toMatchObject({
      message: expect.stringContaining("timed out"),
    })
    expect(await slow([10, 10])(claude)).not.toMatchObject({
      message: expect.stringContaining("timed out"),
    })
  })

  it("is named to every run that waited for it", async () => {
    const check = slow([1000, 1000])
    for (const result of await Promise.all([check(claude), check(claude)]))
      expect(result).toMatchObject({
        message: expect.stringContaining("timed out"),
      })
  })
})

describe("reusing a check", () => {
  it("shares a passing one between runs, for a while", async () => {
    let clock = 0
    const { check, lines } = checker([], { now: () => clock, ttlMs: 1000 })
    await Promise.all([check(claude), check(claude)])
    const first = lines().length
    expect(lines().filter((l) => l.includes("whoami"))).toHaveLength(1)
    // Another unboxed harness only adds its own sign-in.
    await check(codex)
    expect(lines().slice(first)).toEqual([
      "codex --version",
      "codex login status",
    ])
    clock = 1000
    await check(claude)
    expect(lines().filter((l) => l.includes("whoami"))).toHaveLength(2)
  })

  it("asks again after a failure", async () => {
    const failing = ["board whoami"]
    const { check } = checker(failing)
    expect((await check(claude)).ok).toBe(false)
    failing.length = 0
    expect((await check(claude)).ok).toBe(true)
  })
})

describe("a run", () => {
  it.each(["implement", "review"] as const)(
    "isn't started, and claims nothing, when a sign-in fails (%s)",
    async (mode) => {
      const message = "board CLI is installed but not signed in."
      const checkSignIns = vi.fn(async () => ({ ok: false as const, message }))
      const w = await setup({
        mode: "exit",
        taskLabels:
          mode === "review" ? { stage: "review", review: "agent" } : {},
        runner: { checkSignIns },
      })
      const { team, board } = w.memory
      if (mode === "review") {
        const config = (await board.registryRoots()).find(
          (entry) => entry.labels.kind === "config"
        )!
        await team.label(config.id, { set: { reviewers: w.harness } })
        await team
          .as("codex")
          .reply(w.taskId, { text: "ready", labels: { kind: "handoff" } })
      }
      const claim = vi.spyOn(board.claims, "claim")
      const request = await requestRun(w, RUN, w.taskId, ADMIN, mode)
      await w.runner.handle(request)
      await w.runner.idle()
      await w.runner.handle(request)

      const t = await thread(w)
      expect(checkSignIns).toHaveBeenCalledTimes(1)
      expect(claim).not.toHaveBeenCalled()
      expect(t.message.task?.state).toBe("ready")
      expect(t.message.labels.run).toBe(`cancelled:${MACHINE}/claude:${RUN}`)
      expect(replies(t, "run-status")).toMatchObject([
        {
          labels: { status: "refused" },
          text: `Not started: on ${MACHINE}, ${message}`,
        },
      ])
      expect(replies(t, "session")).toHaveLength(0)
    }
  )

  it("starts when they pass", async () => {
    const checkSignIns = vi.fn(async () => ({ ok: true as const }))
    const w = await setup({ mode: "exit", runner: { checkSignIns } })
    await w.runner.handle(await requestRun(w))
    await w.runner.idle()
    expect(checkSignIns).toHaveBeenCalledTimes(1)
    const [started] = replies(await thread(w), "run-status")
    expect(started.labels.status).toBe("started")
    expect(started.text).not.toContain("weren't checked")
  })
})
