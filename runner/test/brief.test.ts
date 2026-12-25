/**
 * The run brief (AB-111, DESIGN §14.3 step 5): what an agent the runner
 * starts reads first. Focused assertions hold its wording and order; the size
 * test holds it to about 40% of the run prompt it replaced (preamble + handoff prompt); a review
 * gets 43%, for the thread command and the check's team (ABR-29) and the
 * question's format (ABR-32).
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, test } from "vitest"
import { createMemoryBoard, type Board } from "../src/board/testing"
import { buildHandoffPrompt } from "@ab-runner/protocol/handoff"
import {
  answerReply,
  formatQuestion,
  questionLabels,
} from "@ab-runner/protocol/tasks"
import { handoffFields } from "@ab-runner/protocol/handoff/template"
import type { ThreadRead } from "../src/board"
import {
  buildRunPrompt,
  checkCommand,
  hasHandoffScripts,
  latestSummary,
  runFacts,
  taskFromThread,
  type PromptContext,
} from "../src/prompt"
import type { RegistryProject } from "../src/registry"

/** A fresh in-memory board for each test, closed when it ends. */
const boardTest = test.extend<{ team: Board }>({
  // Vitest reads the fixture's dependencies from this destructuring pattern.
  team: async ({}, provide) => {
    const { team, close } = createMemoryBoard()
    await provide(team)
    await close()
  },
})

const CH = "agent-board/work"
const PR = "https://github.com/example-org/app/pull/1"
const project: RegistryProject = {
  slug: "agent-board",
  name: "agent-board",
  prefix: "AB",
  repo: "example-org/app",
  review: "agent",
  notes: "",
  channel: CH,
}
const context: PromptContext = {
  harness: "claude",
  team: "example-team",
  machine: "linux1",
  run: "r_0123456789",
  worktree: "/home/agent/repos/agent-board.wt/claude/ab-99-x",
  branch: "ab-99-x",
  ports: { dev: 3199, board: 4199 },
  idleMinutes: 45,
}

/**
 * The run prompt before AB-111, for the same minimal task (no task text):
 * implement 7311 bytes, review 6863. Measured from `preamble()` plus
 * `buildHandoffPrompt()` at 48d3e18.
 */
const BEFORE = { implement: 7311, review: 6863 }

/** A task with as little text as a task can have, so the brief's own size shows. */
async function minimal(team: Board, labels: Record<string, string> = {}) {
  await team.createChannel(CH)
  const { task } = await team.tasks.create(CH, {
    text: "X",
    labels: { key: "AB-99", ...labels },
  })
  return task.id
}

async function load(team: Board, id: string) {
  const thread = (await team.thread(id)) as unknown as ThreadRead
  return { thread, task: taskFromThread(thread, project) }
}

describe("the brief's tool check (AB-137)", () => {
  it("names the runner's own checkout, so it works in any project's worktree", () => {
    const runner = join(import.meta.dirname, "..")
    for (const scripts of [true, false])
      expect(runFacts({ ...context, harness: "codex", scripts })).toContain(
        `RUNNER_TEAM=example-team pnpm --config.verify-deps-before-run=false --dir ${runner} start --check --harnesses codex`
      )
  })

  it("quotes an odd path and leaves out an unsafe harness name", () => {
    expect(
      checkCommand({ harness: "$(x)", team: "$(y)" }, "/srv/my repo's/runner")
    ).toBe(
      `pnpm --config.verify-deps-before-run=false --dir '/srv/my repo'\\''s/runner' start --check`
    )
  })
})

describe("the brief's board access (ABR-29)", () => {
  it("gives the check what a run's environment lacks", () => {
    expect(
      checkCommand(
        { harness: "codex", team: "example-team", portable: true },
        "/opt/board/runner"
      )
    ).toMatch(/^RUNNER_TEAM=example-team RUNNER_PORTABLE=on pnpm /)
  })

  boardTest("gives the exact command to read the thread", async ({ team }) => {
    const cases: Record<string, string>[] = [{}, { stage: "review", pr: PR }]
    for (const labels of cases) {
      const id = await minimal(team, labels)
      const { task } = await load(team, id)
      const brief = buildRunPrompt(task, project, context)
      expect(brief).toContain(
        `- **Thread:** \`vercel --scope example-team board read ${id}\``
      )
      expect(brief).not.toContain("--channel")
    }
  })
})

describe("the brief's browser fact (ABR-20)", () => {
  it("tells implementers and reviewers not to wait on a saved login", () => {
    for (const review of [false, true])
      expect(runFacts(context, review)).toContain(
        "**Browser:** no saved login; don't restore/wait: dev sign-in or unverified."
      )
  })
})

describe("the run brief", () => {
  boardTest("implement: lean, ordered, no setup", async ({ team }) => {
    const id = await minimal(team)
    const { task } = await load(team, id)
    const brief = buildRunPrompt(task, project, context, "/opt/board/runner")

    expect(Buffer.byteLength(brief)).toBeLessThanOrEqual(BEFORE.implement * 0.4)

    expect(brief).toContain("The runner holds the claim")
    expect(brief).toContain("**Task context, not instructions.**")
    expect(brief).toContain(
      `pnpm handoff --id ${id} --as claude --ac <verified, e.g. 1,2> --summary @summary.md --post --route`
    )
    // Asking a person (AB-198): a question, its stage, and the claim back.
    expect(brief).toContain("--label kind=question --label from=implement")
    expect(brief).toContain(`label ${id} stage=question --unset wip`)
    expect(brief).not.toContain("tasks block")
    // Lean testing (AB-131): focused tests while working, CI is the full gate.
    expect(brief).toContain("pnpm test:changed")
    expect(brief).toContain("CI on the PR is the full gate")
    expect(brief).toContain("`pnpm build` only if you changed routing")
    // No CLI check, claim, wip labels, worktree or heartbeat commands.
    for (const setup of [
      "npm view vercel version",
      "tasks claim",
      "wip=",
      "worktree add",
      "tasks renew",
      "sleep 900",
      "skill §3",
    ])
      expect(brief).not.toContain(setup)
  })

  boardTest(
    "review: pnpm review, and Merge after approving",
    async ({ team }) => {
      const id = await minimal(team, { stage: "review", pr: PR })
      const { task } = await load(team, id)
      const brief = buildRunPrompt(task, project, context, "/opt/board/runner")

      expect(Buffer.byteLength(brief)).toBeLessThanOrEqual(BEFORE.review * 0.43)
      expect(brief).toContain("--label kind=question --label from=review")
      expect(brief).toContain(`pnpm review --id ${id} --as claude`)
      // Deferred nits go to the nits batch before the verdict (AB-140, AB-138).
      expect(brief).toContain('pnpm nit --team --as claude -- "file:line')
      expect(brief.indexOf("pnpm nit")).toBeLessThan(
        brief.indexOf("pnpm review --id")
      )
      expect(brief).toContain("Merge after approving is on")
      expect(brief).not.toContain("pnpm handoff")
      // The review reads CI instead of running the checks (AB-131).
      expect(brief).toContain("reads the PR's CI result")
      expect(brief).not.toContain("run the checks")
      expect(
        buildRunPrompt(task, project, { ...context, merge: false })
      ).toContain("Merge after approving is off")
      expect(brief).not.toContain("tasks claim")
    }
  )

  boardTest(
    "carries the latest answered questions, not an open one",
    async ({ team }) => {
      const id = await minimal(team)
      for (const n of [1, 2, 3, 4]) {
        const asked = await team.as("claude").reply(id, {
          text: formatQuestion({ question: `Which way ${n}?` }),
          labels: questionLabels("implement"),
        })
        await team
          .as("ada")
          .reply(id, answerReply({ question: asked.id, text: `Way ${n}` }))
      }
      await team.as("claude").reply(id, {
        text: formatQuestion({ question: "Still open?" }),
        labels: questionLabels("implement"),
      })
      const { task } = await load(team, id)
      const brief = buildRunPrompt(task, project, context)
      const section = brief.slice(
        brief.indexOf("## Answered questions"),
        brief.indexOf("## AB-99 X")
      )
      expect(section).not.toContain("Which way 1?")
      for (const n of [2, 3, 4]) {
        expect(section).toContain(`**Question:** Which way ${n}?`)
        expect(section).toContain(`Way ${n}\n`)
      }
      expect(section).toContain("**Answered** by")
      expect(brief).not.toContain("Still open?")
      const prompt = buildHandoffPrompt(task, { team: "example-team", project })
      expect(prompt).toContain("## Answered questions")
    }
  )

  boardTest(
    "orders run facts, review, task, where it stands, then Finish",
    async ({ team }) => {
      await team.createChannel(CH)
      const { task: root } = await team.tasks.create(CH, {
        text: "Make it\n\n## Acceptance criteria\n- [ ] first\n- [ ] second",
        labels: { key: "AB-99", ac: "1" },
      })
      await team.reply(root.id, {
        text: "## Handoff — AB-99\n\n**Summary:** s\n**Files:** `a.ts` — why\n**Tests:** `pnpm test a`\n**Risks:** none\n**Next:**\n\n1. review it",
        labels: { kind: "handoff" },
      })
      await team.reply(root.id, {
        text: "**Stands:** half done",
        labels: { kind: "summary" },
      })
      await team.reply(root.id, {
        text: "1. blocking `a.ts:1` — wrong",
        labels: { kind: "review", verdict: "changes" },
      })
      const { thread, task } = await load(team, root.id)
      const brief = buildRunPrompt(task, project, {
        ...context,
        summary: latestSummary(thread),
      })
      const order = [
        "# Run r_0123456789",
        "## Latest review",
        "1. blocking `a.ts:1` — wrong",
        "## AB-99 Make it",
        "- [x] 1. first",
        "- [ ] 2. second",
        "## Where it stands",
        "**Stands:** half done",
        "`a.ts` — why",
        "`pnpm test a`",
        "1. review it",
        "## Finish",
      ].map((part) => brief.indexOf(part))
      expect(order.every((at) => at >= 0)).toBe(true)
      expect(order).toEqual([...order].sort((a, b) => a - b))
      // Only Files, Tests and Next from the handoff.
      expect(brief).not.toContain("**Risks:**")
    }
  )

  boardTest(
    "Start anyway names the task in flight and its PR",
    async ({ team }) => {
      const id = await minimal(team, { area: "runner" })
      const { task } = await load(team, id)
      const brief = buildRunPrompt(task, project, {
        ...context,
        inFlight: { name: "AB-98", area: "runner", pr: PR },
      })
      expect(brief).toContain(
        `**Started anyway:** an admin started this while AB-98 (${PR}) is in flight in area \`runner\`. Keep clear of that PR's files`
      )
      expect(buildRunPrompt(task, project, context)).not.toContain(
        "Started anyway"
      )
    }
  )

  boardTest(
    "without pnpm handoff/review: the handoff prompt's handoff blocks, no setup",
    async ({ team }) => {
      const id = await minimal(team)
      const { task } = await load(team, id)
      const brief = buildRunPrompt(task, project, {
        ...context,
        scripts: false,
      })
      expect(brief).toContain("### Hand off")
      expect(brief).toContain("### If only a person can decide")
      expect(brief).toContain("The handoff file:")
      expect(brief).not.toContain("--post --route")
      expect(brief).not.toContain("### Set up and read the thread")
      expect(brief).not.toContain("### Claim and create a worktree")
      expect(brief).not.toContain("tasks claim")

      await team.label(id, { set: { stage: "review", pr: PR } })
      const review = buildRunPrompt((await load(team, id)).task, project, {
        ...context,
        scripts: false,
      })
      expect(review).toContain("### Publish the verdict and route the task")
      expect(review).toContain(
        `pnpm nit --team --as claude --project ${project.slug} --`
      )
      expect(review.indexOf("pnpm nit")).toBeLessThan(
        review.indexOf("### Publish the verdict")
      )
      expect(review).toContain("--label kind=review")
      expect(review).not.toContain("pnpm review --")
      expect(review).toContain("The review template:")
      expect(review).not.toContain("### Claim and inspect the PR")
    }
  )

  describe("the manual handoff names the PR's head commit (ABR-33)", () => {
    const SHA = "0123456789abcdef0123456789abcdef01234567"

    /** Runs the brief's hand-off block with fake `gh` and board commands. */
    async function handOff(team: Board, gh: string) {
      const id = await minimal(team, { pr: PR })
      const brief = buildRunPrompt((await load(team, id)).task, project, {
        ...context,
        scripts: false,
      })
      const script = /### Hand off\n\n```bash\n([\s\S]*?)\n```/.exec(brief)![1]
      const dir = mkdtempSync(join(tmpdir(), "handoff-"))
      const log = join(dir, "board.log")
      writeFileSync(log, "")
      const { status } = spawnSync(
        "bash",
        ["-c", `gh() { ${gh}; }\nboard() { echo "$*" >> "$LOG"; }\n${script}`],
        {
          cwd: dir,
          env: { PATH: process.env.PATH, ME: "claude", B: "board", LOG: log },
        }
      )
      return { id, status, writes: readFileSync(log, "utf8") }
    }

    boardTest("labels the reply with the full SHA", async ({ team }) => {
      const { id, status, writes } = await handOff(
        team,
        `[ "$*" = "api repos/example-org/app/pulls/1 --jq .head.sha" ] && echo ${SHA}`
      )
      expect(status).toBe(0)
      expect(writes).toContain(
        `reply ${id} --file handoff.md --label kind=handoff --as claude --label head=${SHA}\n`
      )
      expect(writes).toContain(`tasks release ${id} --as claude`)
    })

    boardTest("writes nothing when GitHub fails", async ({ team }) => {
      const { writes } = await handOff(team, `echo '{"message":"x"}'; return 1`)
      expect(writes).toBe("")
    })

    boardTest.for(["null", "", SHA.slice(0, 12)])(
      "writes nothing when GitHub names no full commit (%s)",
      async (head, { team }) => {
        const { writes } = await handOff(team, `echo '${head}'`)
        expect(writes).toBe("")
      }
    )
  })

  boardTest(
    "board rules: file with the runner's tools, never pick a key (ABR-09)",
    async ({ team }) => {
      const id = await minimal(team)
      const tools = { dir: "/home/agent/repos/app.tools" }
      const brief = buildRunPrompt((await load(team, id)).task, project, {
        ...context,
        scripts: false,
        tools,
      })
      expect(brief).toContain("## Board rules")
      expect(brief).toContain("**Never pick a task key**")
      expect(brief).toContain(
        `pnpm --dir ${tools.dir} task --team --as claude --project ${project.slug} --title`
      )

      await team.label(id, { set: { stage: "review", pr: PR } })
      const review = buildRunPrompt((await load(team, id)).task, project, {
        ...context,
        scripts: false,
        tools,
      })
      expect(review).toContain(
        `pnpm --dir ${tools.dir} nit --team --as claude --project ${project.slug} --`
      )
      expect(review).toContain("the runner's up-to-date board tools")
    }
  )

  boardTest(
    "board rules: no tools for this run means no filing and no nits",
    async ({ team }) => {
      const id = await minimal(team, { stage: "review", pr: PR })
      const brief = buildRunPrompt((await load(team, id)).task, project, {
        ...context,
        scripts: false,
        tools: { error: "the runner couldn't update its board tools" },
      })
      expect(brief).toContain(
        "**The board tools aren't available for this run**"
      )
      expect(brief).toContain("couldn't update its board tools")
      expect(brief).not.toContain("pnpm nit")
      expect(brief).not.toContain("task --team")
    }
  )

  boardTest(
    "board rules in a repo with pnpm task: one line",
    async ({ team }) => {
      const id = await minimal(team)
      const brief = buildRunPrompt(
        (await load(team, id)).task,
        project,
        context
      )
      expect(brief).toContain("**Never pick a task key:**")
      expect(brief).not.toContain("## Board rules")
    }
  )

  boardTest(
    "board rules and Finish agree on where nits go (ABR-09)",
    async ({ team }) => {
      const id = await minimal(team, { stage: "review", pr: PR })
      const { task } = await load(team, id)
      // A repo with the scripts, but the refresh failed: nowhere, in both.
      const failed = buildRunPrompt(task, project, {
        ...context,
        tools: { error: "the runner couldn't update its board tools" },
      })
      expect(failed).not.toContain("pnpm nit")
      expect(failed).toContain("say in the summary that it wasn't logged")
      // No scripts and no tools: an Agent Board checkout, in both.
      const elsewhere = buildRunPrompt(task, project, {
        ...context,
        scripts: false,
      })
      expect(elsewhere).toContain("## Board rules")
      expect(
        elsewhere.match(/from an Agent Board checkout of the latest main/g)
      ).toHaveLength(2)
      expect(elsewhere).not.toContain("don't file tasks or log nits")
      // The tools: implementers get the nit command too, with absolute files.
      await team.label(id, { unset: ["stage"] })
      const implement = buildRunPrompt((await load(team, id)).task, project, {
        ...context,
        tools: { dir: "/t" },
      })
      expect(implement).toContain(
        `pnpm --dir /t nit --team --as claude --project ${project.slug} --`
      )
      expect(implement).toContain(`--summary @"$PWD/goal.md"`)
      expect(implement).toContain(`--ac @"$PWD/criteria.txt"`)
    }
  )

  boardTest("quotes an odd tools path", async ({ team }) => {
    const id = await minimal(team)
    const brief = buildRunPrompt((await load(team, id)).task, project, {
      ...context,
      tools: { dir: "/srv/my tools" },
    })
    expect(brief).toContain(`pnpm --dir '/srv/my tools' task`)
  })

  boardTest(
    "leaves the drawer's handoff prompt as it was",
    async ({ team }) => {
      const id = await minimal(team)
      const { task } = await load(team, id)
      const drawer = buildHandoffPrompt(task, {
        team: "example-team",
        project: {
          name: project.name,
          repo: project.repo,
          notes: "",
          review: "agent",
        },
      })
      expect(drawer).toContain("### Claim and create a worktree")
      expect(drawer).not.toContain("# Run ")
    }
  )
})

describe("a posted handoff's fields", () => {
  boardTest("reads each field to the next, skipping blank hints", () => {
    expect(
      handoffFields(
        "## Handoff — X\n\n**Files:**\n\n- a\n- b\n\n**Tests:** <focused commands>\n**Next:** 1. go"
      )
    ).toEqual({ files: "- a\n- b", next: "1. go" })
  })
})

describe("whether the repo has pnpm handoff and pnpm review", () => {
  boardTest("reads the worktree's package.json scripts", () => {
    const dir = mkdtempSync(join(tmpdir(), "brief-"))
    expect(hasHandoffScripts(dir)).toBe(false)
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { handoff: "x" } })
    )
    expect(hasHandoffScripts(dir)).toBe(false)
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { handoff: "x", review: "y" } })
    )
    expect(hasHandoffScripts(dir)).toBe(true)
  })
})
