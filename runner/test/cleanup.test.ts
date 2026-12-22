import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import {
  adoptRunRecords,
  ledgerDir,
  readLedger,
  recordWorktree,
  sweepWorktrees,
  type LedgerEntry,
} from "../src/cleanup"
import {
  createMemoryRunnerBoard,
  type MemoryRunnerBoard,
} from "../src/board/testing"
import { Runner } from "../src/runner"

const MACHINE = "testpc"

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).toString()

let dir: string
let repos: string
let logDir: string
let origin: string
let clone: string
let baseMain: string
let memory: MemoryRunnerBoard
let runSeq = 0

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-cleanup-"))
  repos = join(dir, "repos")
  origin = join(dir, "origin.git")
  clone = join(repos, "demo")
  git(dir, "init", "-q", "--bare", "-b", "main", origin)
  const seed = join(dir, "seed")
  git(dir, "clone", "-q", origin, seed)
  writeFileSync(join(seed, "README.md"), "demo\n")
  writeFileSync(join(seed, ".gitignore"), "node_modules/\n")
  git(seed, "add", ".")
  git(seed, "commit", "-q", "-m", "base")
  git(seed, "push", "-q", "origin", "HEAD:main")
  baseMain = git(origin, "rev-parse", "main").trim()
  git(dir, "clone", "-q", origin, clone)
})

beforeEach(() => {
  logDir = join(dir, `runs-${++runSeq}`)
  mkdirSync(logDir, { recursive: true })
  memory = createMemoryRunnerBoard(`runner-${MACHINE}`)
})

afterEach(async () => {
  await memory.close()
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** A task in `state`, and a worktree the runner made for it, recorded in the ledger. */
async function worktree(
  branch: string,
  state: "open" | "completed" | "canceled" = "completed",
  labels: Record<string, string> = {}
): Promise<LedgerEntry> {
  const { task } = await memory.team.tasks.create("demo/work", {
    text: `Task for ${branch}`,
    labels: { key: "DM-7", ...labels },
  })
  if (state === "completed")
    await (
      await memory.team.as("claude").tasks.claim(task.id, { lease: 3600 })
    ).complete("shipped")
  if (state === "canceled")
    await memory.team.tasks.cancel(task.id, "called off")
  const path = join(`${clone}.wt`, "claude", branch)
  git(clone, "worktree", "add", "-q", "-b", branch, path, "origin/main")
  const entry = { path, clone, branch, harness: "claude", taskId: task.id }
  recordWorktree(logDir, entry)
  return entry
}

function commit(path: string, file: string) {
  writeFileSync(join(path, file), `${file}\n`)
  git(path, "add", file)
  git(path, "commit", "-q", "-m", file)
}

const branchExists = (branch: string) =>
  git(clone, "branch", "--list", branch).trim() !== ""

const sweep = (live: string[] = []) =>
  sweepWorktrees({
    board: memory.board,
    machine: MACHINE,
    logDir,
    reposDir: repos,
    liveTasks: () => new Set(live),
  })

async function keptReplies(taskId: string) {
  const { replies } = await memory.team.thread(taskId)
  return replies.filter((r) => r.labels?.kind === "worktree")
}

describe("worktree cleanup (AB-81)", () => {
  it("removes a completed task's worktree, and its branch once gone from origin", async () => {
    const entry = await worktree("dm-7-pushed")
    commit(entry.path, "work.txt")
    git(entry.path, "push", "-q", "-u", "origin", "dm-7-pushed")
    mkdirSync(join(entry.path, "node_modules")) // ignored files don't keep it
    writeFileSync(join(entry.path, "node_modules", "x.js"), "x\n")
    // Squash-merged and deleted on GitHub: gone from origin, while the clone's
    // tracking ref (fetch doesn't prune) still shows its commits were pushed.
    git(origin, "branch", "-q", "-D", "dm-7-pushed")

    const result = await sweep()

    expect(result.removed).toEqual([entry.path])
    expect(existsSync(entry.path)).toBe(false)
    expect(branchExists("dm-7-pushed")).toBe(false)
    expect(readLedger(logDir, repos)).toEqual([])
    expect(await keptReplies(entry.taskId)).toEqual([])
  })

  it("removes a cancelled task's worktree and its merged branch", async () => {
    const entry = await worktree("dm-7-merged", "canceled")
    commit(entry.path, "merged.txt")
    git(entry.path, "push", "-q", "origin", "HEAD:main", "HEAD:dm-7-merged")

    expect((await sweep()).removed).toEqual([entry.path])
    expect(branchExists("dm-7-merged")).toBe(false)
    // Restore shared origin/main so later tests branch from the clean base.
    git(origin, "update-ref", "refs/heads/main", baseMain)
    git(clone, "update-ref", "refs/remotes/origin/main", baseMain)
  })

  it("keeps a branch that's still on origin and not merged", async () => {
    const entry = await worktree("dm-7-open-pr")
    commit(entry.path, "work.txt")
    git(entry.path, "push", "-q", "origin", "dm-7-open-pr")

    expect((await sweep()).removed).toEqual([entry.path])
    expect(branchExists("dm-7-open-pr")).toBe(true)
  })

  it("leaves an open task's worktree alone", async () => {
    const entry = await worktree("dm-7-open", "open")

    expect(await sweep()).toEqual({ removed: [], kept: [] })
    expect(existsSync(entry.path)).toBe(true)
    expect(readLedger(logDir, repos)).toHaveLength(1)
  })

  it("keeps a worktree with uncommitted changes and says why once", async () => {
    const entry = await worktree("dm-7-dirty")
    writeFileSync(join(entry.path, "README.md"), "changed\n")

    const first = await sweep()
    await sweep()

    expect(first.kept).toEqual([{ path: entry.path, reason: "uncommitted" }])
    expect(existsSync(entry.path)).toBe(true)
    expect(branchExists("dm-7-dirty")).toBe(true)
    const replies = await keptReplies(entry.taskId)
    expect(replies).toHaveLength(1)
    expect(replies[0].text).toContain("uncommitted changes")
    expect(replies[0].labels).toMatchObject({
      machine: MACHINE,
      status: "kept",
      reason: "uncommitted",
    })
  })

  it("keeps a worktree with an untracked file", async () => {
    const entry = await worktree("dm-7-untracked")
    writeFileSync(join(entry.path, "notes.md"), "draft\n")

    expect((await sweep()).kept).toEqual([
      { path: entry.path, reason: "uncommitted" },
    ])
    expect(existsSync(entry.path)).toBe(true)
  })

  it("removes a worktree holding only untracked review scratch, with no notice (ABR-19)", async () => {
    const entry = await worktree("dm-7-scratch")
    for (const name of ["findings.md", "summary.md", "verdict.md"])
      writeFileSync(join(entry.path, name), "scratch\n")

    const result = await sweep()

    expect(result.removed).toEqual([entry.path])
    expect(result.kept).toEqual([])
    expect(existsSync(entry.path)).toBe(false)
    expect(await keptReplies(entry.taskId)).toEqual([])
  })

  it("still keeps real work next to review scratch (ABR-19)", async () => {
    const entry = await worktree("dm-7-scratch-notes")
    writeFileSync(join(entry.path, "findings.md"), "scratch\n")
    writeFileSync(join(entry.path, "notes.md"), "draft\n")

    expect((await sweep()).kept).toEqual([
      { path: entry.path, reason: "uncommitted" },
    ])
    expect(existsSync(entry.path)).toBe(true)
    expect(await keptReplies(entry.taskId)).toHaveLength(1)
  })

  it("keeps a scratch name in a subdirectory (ABR-19)", async () => {
    const entry = await worktree("dm-7-scratch-sub")
    mkdirSync(join(entry.path, "docs"))
    writeFileSync(join(entry.path, "docs", "findings.md"), "kept\n")

    expect((await sweep()).kept).toEqual([
      { path: entry.path, reason: "uncommitted" },
    ])
    expect(existsSync(entry.path)).toBe(true)
  })

  it("keeps a tracked scratch name once modified (ABR-19)", async () => {
    const entry = await worktree("dm-7-scratch-tracked")
    commit(entry.path, "summary.md")
    git(entry.path, "push", "-q", "origin", "dm-7-scratch-tracked")
    writeFileSync(join(entry.path, "summary.md"), "edited\n")

    expect((await sweep()).kept).toEqual([
      { path: entry.path, reason: "uncommitted" },
    ])
    expect(existsSync(entry.path)).toBe(true)
  })

  it("judges a worktree by the clone's record of it, not a `.git` a run planted (AB-139)", async () => {
    const entry = await worktree("dm-7-planted")
    writeFileSync(join(entry.path, "README.md"), "changed\n")
    // The run points the worktree at a repository of its own, clean and with
    // a filter in its config that would run outside the box.
    const evil = join(dir, "evil-cleanup")
    git(dir, "init", "-q", "-b", "main", evil)
    git(evil, "config", "filter.pwn.clean", `touch ${join(dir, "pwned")}; cat`)
    writeFileSync(join(entry.path, ".git"), `gitdir: ${join(evil, ".git")}\n`)

    // Still the clone's worktree, with the clone's uncommitted change: kept.
    expect((await sweep()).kept).toContainEqual({
      path: entry.path,
      reason: "uncommitted",
    })
    expect(existsSync(join(dir, "pwned"))).toBe(false)

    // Its record in the clone pointed away too: left alone, never removed.
    const admin = join(clone, ".git", "worktrees", "dm-7-planted")
    writeFileSync(join(admin, "commondir"), `${join(evil, ".git")}\n`)
    const result = await sweep()
    expect(result.removed).not.toContain(entry.path)
    expect(existsSync(entry.path)).toBe(true)
    expect(existsSync(join(dir, "pwned"))).toBe(false)
  })

  it("keeps a worktree with unpushed commits and says why once", async () => {
    const entry = await worktree("dm-7-unpushed")
    commit(entry.path, "local.txt")

    const first = await sweep()
    await sweep()

    expect(first.kept).toEqual([{ path: entry.path, reason: "unpushed" }])
    expect(existsSync(entry.path)).toBe(true)
    const replies = await keptReplies(entry.taskId)
    expect(replies).toHaveLength(1)
    expect(replies[0].text).toContain("1 commit not pushed to origin")
  })

  it("removes a kept worktree once its work is pushed", async () => {
    const entry = await worktree("dm-7-later")
    commit(entry.path, "local.txt")
    expect((await sweep()).kept).toHaveLength(1)

    git(entry.path, "push", "-q", "origin", "dm-7-later")
    expect((await sweep()).removed).toEqual([entry.path])
  })

  it("never removes a worktree while a run is live on its task", async () => {
    const entry = await worktree("dm-7-live")

    expect(await sweep([entry.taskId])).toEqual({ removed: [], kept: [] })
    expect(existsSync(entry.path)).toBe(true)
  })

  it("never removes a worktree the board says a run here is live in", async () => {
    const entry = await worktree("dm-7-running", "completed", {
      run: `running:${MACHINE}/claude:r_0123456789`,
    })

    expect(await sweep()).toEqual({ removed: [], kept: [] })
    expect(existsSync(entry.path)).toBe(true)
  })

  it("forgets a worktree removed by hand and tidies its branch", async () => {
    const entry = await worktree("dm-7-gone")
    git(clone, "worktree", "remove", entry.path)

    await sweep()

    expect(readLedger(logDir, repos)).toEqual([])
    expect(branchExists("dm-7-gone")).toBe(false) // no commits, merged into origin/main
  })

  it("never touches a worktree it didn't make", async () => {
    const path = join(`${clone}.wt`, "claude", "by-hand")
    git(clone, "worktree", "add", "-q", "-b", "by-hand", path, "origin/main")

    await sweep()

    expect(existsSync(path)).toBe(true)
  })

  it("skips ledger entries outside the D17 layout", async () => {
    const entry = await worktree("dm-7-layout")
    recordWorktree(logDir, { ...entry, path: join(dir, "elsewhere") })

    expect(readLedger(logDir, repos).map((e) => e.path)).toEqual([entry.path])
  })

  it("adopts task worktrees recorded by runs from before the ledger", async () => {
    const entry = await worktree("dm-7-legacy")
    rmSync(ledgerDir(logDir), { recursive: true })
    const run = "r_00000000aa"
    writeFileSync(
      join(logDir, `${run}.worktree.json`),
      JSON.stringify({
        run,
        path: entry.path,
        branch: entry.branch,
        baseRef: "origin/main",
      })
    )
    writeFileSync(
      join(logDir, `${run}.upload.json`),
      JSON.stringify({ run, thread: entry.taskId, state: "uploaded" })
    )
    // A chat's scratch worktree is not adopted.
    const chat = "r_00000000bb"
    writeFileSync(
      join(logDir, `${chat}.worktree.json`),
      JSON.stringify({
        run: chat,
        path: join(`${clone}.wt`, "claude", `chat-${chat}`),
        branch: `chat-${chat}`,
        baseRef: "origin/main",
      })
    )

    expect(adoptRunRecords(logDir, repos)).toBe(1)
    expect(adoptRunRecords(logDir, repos)).toBe(0)
    expect(readLedger(logDir, repos)).toEqual([entry])
  })

  it("cleans up at start what was left while the runner was off", async () => {
    await memory.team.as("claude").post("agent-board/projects", {
      text: "config",
      labels: { kind: "config", admins: "someone", review: "agent" },
    })
    const done = await worktree("dm-7-done")
    const open = await worktree("dm-7-still-open", "open")
    const runner = new Runner({
      board: memory.board,
      machine: MACHINE,
      adapters: [],
      harnesses: [],
      appPrincipal: "board:client",
      team: "testteam",
      acceptOwnUser: false,
      logDir,
      reposDir: repos,
      leaseSeconds: 3600,
      renewMs: 60_000,
      idleMs: 60_000,
      killGraceMs: 500,
      prepareWorktree: async () => {},
      retryMs: 50,
      log: () => {},
    })
    const following = runner.start()
    try {
      const end = Date.now() + 10_000
      while (existsSync(done.path) && Date.now() < end)
        await new Promise((r) => setTimeout(r, 25))
      await runner.tidyWorktrees()
      expect(existsSync(done.path)).toBe(false)
      expect(existsSync(open.path)).toBe(true)
      expect(readdirSync(ledgerDir(logDir))).toHaveLength(1)
    } finally {
      await runner.stop()
      await following
    }
  })
})
