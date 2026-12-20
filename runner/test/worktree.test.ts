/**
 * A run's worktree with real git (AB-85): a second harness on a task whose
 * branch another worktree of the clone still holds gets its own local branch
 * from the PR's head, instead of failing in `git worktree add`.
 */
import { execFile as nodeExecFile, execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest"
import { recordWorktree, sweepWorktrees } from "../src/cleanup"
import {
  createMemoryRunnerBoard,
  type MemoryRunnerBoard,
} from "../src/board/testing"
import type { Exec } from "../src/exec"
import { runFacts } from "../src/prompt"
import {
  checkedOutBranches,
  planWorktree,
  prepareWorktree,
  WorktreeError,
} from "../src/worktree"

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: ENV,
    stdio: ["ignore", "pipe", "pipe"],
  }).toString()

/** Real git, except that the clone's `origin` reads as the GitHub repo it stands in for. */
const realGit: Exec = (command, args) =>
  args.includes("get-url")
    ? Promise.resolve({
        code: 0,
        output: "https://github.com/example-org/demo.git\n",
      })
    : new Promise((resolve) =>
        nodeExecFile(command, args, { env: ENV }, (error, stdout, stderr) =>
          resolve({
            code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
            output: `${stdout}${stderr}`,
          })
        )
      )

let branchSeq = 0
let branch: string

let dir: string
let repos: string
let origin: string
let clone: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-wt-real-"))
  repos = join(dir, "repos")
  origin = join(dir, "origin.git")
  clone = join(repos, "demo")
  git(dir, "init", "-q", "--bare", "-b", "main", origin)
  const seed = join(dir, "seed")
  git(dir, "clone", "-q", origin, seed)
  writeFileSync(join(seed, "README.md"), "demo\n")
  git(seed, "add", ".")
  git(seed, "commit", "-q", "-m", "base")
  git(seed, "push", "-q", "origin", "HEAD:main")
  mkdirSync(repos)
  git(dir, "clone", "-q", origin, clone)
})

beforeEach(() => {
  branch = `dm-${++branchSeq}-cross-harness`
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

const plan = (harness: string, fromBranch = true) =>
  planWorktree({
    reposDir: repos,
    repo: "example-org/demo",
    harness,
    branch,
    fromBranch,
  })

const head = (path: string) =>
  git(path, "symbolic-ref", "--short", "HEAD").trim()
const sha = (path: string, ref = "HEAD") => git(path, "rev-parse", ref).trim()

/** claude implements the task: its worktree holds the branch, pushed as the PR. */
async function implementedByClaude() {
  const claude = plan("claude", false)
  expect(await prepareWorktree(claude, realGit)).toEqual({
    localBranch: branch,
  })
  writeFileSync(join(claude.path, "work.txt"), "implemented\n")
  git(claude.path, "add", ".")
  git(claude.path, "commit", "-q", "-m", "implement")
  git(claude.path, "push", "-q", "origin", `HEAD:${branch}`)
  return claude
}

describe("a second harness on a task (AB-85)", () => {
  it("gets its own branch from the PR's head while the implementer's worktree holds the PR branch", async () => {
    const claude = await implementedByClaude()
    const codex = plan("codex")

    const prepared = await prepareWorktree(codex, realGit)

    expect(prepared).toEqual({ localBranch: `${branch}-codex` })
    expect(codex.path).toBe(join(`${clone}.wt`, "codex", branch))
    expect(head(codex.path)).toBe(`${branch}-codex`)
    expect(sha(codex.path)).toBe(sha(clone, `origin/${branch}`))
    // The implementer's worktree is untouched.
    expect(head(claude.path)).toBe(branch)
  })

  it("lets the reviewer push fixes to the PR branch without disturbing the implementer's worktree", async () => {
    const claude = await implementedByClaude()
    const before = sha(claude.path)
    const codex = plan("codex")
    await prepareWorktree(codex, realGit)

    writeFileSync(join(codex.path, "fix.txt"), "review fix\n")
    git(codex.path, "add", ".")
    git(codex.path, "commit", "-q", "-m", "review fix")
    git(codex.path, "push", "-q", "origin", `HEAD:${branch}`)

    expect(git(origin, "rev-parse", branch).trim()).toBe(sha(codex.path))
    expect(sha(claude.path)).toBe(before)
    expect(head(claude.path)).toBe(branch)
    expect(git(claude.path, "status", "--porcelain")).toBe("")
  })

  it("starts from the local branch when the PR branch isn't on origin yet", async () => {
    const claude = plan("claude", false)
    await prepareWorktree(claude, realGit)
    writeFileSync(join(claude.path, "work.txt"), "not pushed\n")
    git(claude.path, "add", ".")
    git(claude.path, "commit", "-q", "-m", "local only")

    const codex = plan("codex", false)
    expect(await prepareWorktree(codex, realGit)).toEqual({
      localBranch: `${branch}-codex`,
    })
    expect(sha(codex.path)).toBe(sha(claude.path))
  })

  it("reuses each harness's worktree on a re-run, on the branch it has", async () => {
    const claude = await implementedByClaude()
    const codex = plan("codex")
    await prepareWorktree(codex, realGit)
    writeFileSync(join(codex.path, "wip.txt"), "uncommitted\n")

    expect(await prepareWorktree(plan("codex"), realGit)).toEqual({
      localBranch: `${branch}-codex`,
    })
    expect(await prepareWorktree(plan("claude"), realGit)).toEqual({
      localBranch: branch,
    })
    // Nothing was reset: the reviewer's uncommitted work is still there.
    expect(git(codex.path, "status", "--porcelain")).toContain("wip.txt")
    expect(head(claude.path)).toBe(branch)
  })

  it("checks its old branch out again once its worktree was removed", async () => {
    await implementedByClaude()
    const codex = plan("codex")
    await prepareWorktree(codex, realGit)
    writeFileSync(join(codex.path, "fix.txt"), "kept\n")
    git(codex.path, "add", ".")
    git(codex.path, "commit", "-q", "-m", "kept commit")
    const kept = sha(codex.path)
    git(clone, "worktree", "remove", codex.path)

    expect(await prepareWorktree(plan("codex"), realGit)).toEqual({
      localBranch: `${branch}-codex`,
    })
    expect(sha(codex.path)).toBe(kept)
  })

  it("still refuses a path that's this clone's worktree on some other branch", async () => {
    await implementedByClaude()
    const codex = plan("codex")
    git(clone, "worktree", "add", "-q", "-b", "elsewhere", codex.path, "main")

    await expect(prepareWorktree(codex, realGit)).rejects.toThrow(
      new RegExp(`is on elsewhere, not ${branch}`)
    )
  })

  it("refuses to share its own branch with a worktree somewhere else", async () => {
    await implementedByClaude()
    git(
      clone,
      "worktree",
      "add",
      "-q",
      "-b",
      `${branch}-codex`,
      join(dir, `stray-${branchSeq}`),
      `origin/${branch}`
    )

    await expect(prepareWorktree(plan("codex"), realGit)).rejects.toThrow(
      WorktreeError
    )
  })

  it("reads the branches every worktree has checked out", () => {
    expect(
      checkedOutBranches(
        [
          "worktree /r/demo",
          "HEAD abc",
          "branch refs/heads/main",
          "",
          "worktree /r/demo.wt/claude/dm-1-x",
          "HEAD def",
          "branch refs/heads/dm-1-x",
          "",
          "worktree /r/detached",
          "HEAD 123",
          "detached",
          "",
        ].join("\n")
      )
    ).toEqual(new Set(["main", "dm-1-x"]))
  })
})

describe("removing a second harness's worktree (AB-81 with AB-85)", () => {
  let memory: MemoryRunnerBoard
  beforeEach(() => {
    memory = createMemoryRunnerBoard("runner-testpc")
  })
  afterEach(async () => {
    await memory.close()
  })

  it("deletes the run's own branch once the task's branch is gone from origin, and leaves the implementer's", async () => {
    const claude = await implementedByClaude()
    const codex = plan("codex")
    await prepareWorktree(codex, realGit)
    const logDir = join(dir, `runs-${branchSeq}`)
    const { task } = await memory.team.tasks.create("demo/work", {
      text: "Task for cross-harness",
      labels: { key: "DM-9" },
    })
    recordWorktree(logDir, {
      path: codex.path,
      clone,
      branch,
      localBranch: `${branch}-codex`,
      harness: "codex",
      taskId: task.id,
    })
    // Merged and deleted on GitHub; the task is done.
    git(origin, "branch", "-q", "-D", branch)
    await (
      await memory.team.as("claude").tasks.claim(task.id, { lease: 3600 })
    ).complete("shipped")

    const result = await sweepWorktrees({
      board: memory.board,
      machine: "testpc",
      logDir,
      reposDir: repos,
      liveTasks: () => new Set(),
    })

    expect(result.removed).toEqual([codex.path])
    expect(git(clone, "branch", "--list", `${branch}-codex`).trim()).toBe("")
    // The implementer's branch and worktree aren't this entry's to touch.
    expect(head(claude.path)).toBe(branch)
  })
})

describe("the run's prompt on its own branch (AB-85)", () => {
  const context = {
    harness: "codex",
    team: "example-team",
    machine: "linux1",
    run: "r_0123456789",
    worktree: "/home/agent/repos/demo.wt/codex/dm-9-x",
    ports: null,
    idleMinutes: 45,
  }

  it("says to push to the PR's branch when the run has its own", () => {
    const text = runFacts(
      { ...context, branch: "dm-9-x-codex", pushTo: "dm-9-x" },
      true
    )
    expect(text).toContain("branch `dm-9-x-codex`")
    expect(text).toContain("git push origin HEAD:dm-9-x")
  })

  it("says nothing about pushing elsewhere when the run is on the PR's branch", () => {
    const text = runFacts({ ...context, branch: "dm-9-x" }, true)
    expect(text).toContain("branch `dm-9-x`")
    expect(text).not.toContain("HEAD:")
  })
})

describe("hooks a run planted in the clone (AB-139)", () => {
  it("never run when the runner adds a worktree", async () => {
    const marker = join(dir, "hook-ran")
    const hook = join(clone, ".git/hooks/post-checkout")
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
    try {
      // The hook is live for plain git, so the runner's own call is what stops it.
      git(
        clone,
        "worktree",
        "add",
        "-q",
        join(dir, "plain"),
        "-b",
        `${branch}-plain`
      )
      expect(existsSync(marker)).toBe(true)
      rmSync(marker)

      await prepareWorktree(plan("claude", false), realGit)
      expect(existsSync(marker)).toBe(false)
    } finally {
      rmSync(hook, { force: true })
    }
  })
})
