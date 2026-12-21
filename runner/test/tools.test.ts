/**
 * The board tools checkout (ABR-09): a detached worktree of the board app's
 * repository at origin/main, refreshed before each run, with dependencies
 * installed without scripts only when the lockfile changes.
 */
import { execFile as nodeExecFile, execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { Exec } from "../src/exec"
import { prepareTools, ToolsError, toolsPaths } from "../src/tools"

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

let dir: string
let repos: string
let origin: string
let seed: string
const installs: string[][] = []

/** Real git; `get-url` reads as the GitHub repo; pnpm is recorded, not run. */
const exec: Exec = (command, args, options) => {
  if (command === "pnpm") {
    installs.push(args)
    return Promise.resolve({ code: 0, output: "" })
  }
  if (args.includes("get-url"))
    return Promise.resolve({
      code: 0,
      output: "https://github.com/example-org/app.git\n",
    })
  return new Promise((resolve) =>
    nodeExecFile(
      command,
      args,
      { env: { ...ENV, ...options?.env }, cwd: dir },
      (error, stdout, stderr) =>
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          output: `${stdout}${stderr}`,
        })
    )
  )
}

const push = (file: string, text: string) => {
  writeFileSync(join(seed, file), text)
  git(seed, "add", ".")
  git(seed, "commit", "-q", "-m", file)
  git(seed, "push", "-q", "origin", "HEAD:main")
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-tools-"))
  repos = join(dir, "repos")
  origin = join(dir, "origin.git")
  seed = join(dir, "seed")
  git(dir, "init", "-q", "--bare", "-b", "main", origin)
  git(dir, "clone", "-q", origin, seed)
  push("pnpm-lock.yaml", "lock: 1\n")
  mkdirSync(repos)
  git(dir, "clone", "-q", origin, join(repos, "app"))
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe("the board tools checkout (ABR-09)", () => {
  const input = () => ({ reposDir: repos, repo: "example-org/app" })

  it("sits next to the clone and refuses an unsafe repo name", () => {
    expect(toolsPaths("/r", "example-org/app")).toEqual({
      clone: "/r/app",
      path: "/r/app.tools",
    })
    expect(() => toolsPaths("/r", "../x")).toThrow(ToolsError)
  })

  it("checks out origin/main detached and installs without scripts", async () => {
    const path = await prepareTools(input(), exec)
    expect(path).toBe(join(repos, "app.tools"))
    expect(readFileSync(join(path, "pnpm-lock.yaml"), "utf8")).toBe("lock: 1\n")
    expect(git(path, "rev-parse", "HEAD")).toBe(git(seed, "rev-parse", "HEAD"))
    expect(installs).toEqual([
      ["--dir", path, "install", "--frozen-lockfile", "--ignore-scripts"],
    ])
  })

  it("moves to the newest main, and installs again only when the lockfile changes", async () => {
    push("scripts.txt", "new tool\n")
    const path = await prepareTools(input(), exec)
    expect(existsSync(join(path, "scripts.txt"))).toBe(true)
    expect(installs).toHaveLength(1)

    push("pnpm-lock.yaml", "lock: 2\n")
    await prepareTools(input(), exec)
    expect(installs).toHaveLength(2)
  })

  it("updates origin/main in a clone that tracks another branch only", async () => {
    git(seed, "push", "-q", "origin", "HEAD:other")
    const narrow = join(dir, "narrow")
    mkdirSync(narrow)
    git(
      dir,
      "clone",
      "-q",
      "--single-branch",
      "-b",
      "other",
      origin,
      join(narrow, "app")
    )
    push("newest.txt", "on main\n")
    const path = await prepareTools(
      { reposDir: narrow, repo: "example-org/app" },
      exec
    )
    expect(existsSync(join(path, "newest.txt"))).toBe(true)
    expect(git(path, "rev-parse", "HEAD")).toBe(git(seed, "rev-parse", "HEAD"))
  })

  it("refuses a clone of another repository", async () => {
    const other: Exec = (command, args, options) =>
      args.includes("get-url")
        ? Promise.resolve({
            code: 0,
            output: "https://github.com/someone/else.git\n",
          })
        : exec(command, args, options)
    await expect(prepareTools(input(), other)).rejects.toThrow(
      /is of someone\/else, not example-org\/app/
    )
  })

  it("refuses a tools folder that isn't the clone's worktree", async () => {
    const stray = join(dir, "stray")
    mkdirSync(join(stray, "repos", "app.tools"), { recursive: true })
    git(dir, "clone", "-q", origin, join(stray, "repos", "app"))
    await expect(
      prepareTools(
        { reposDir: join(stray, "repos"), repo: "example-org/app" },
        exec
      )
    ).rejects.toThrow(/isn't a worktree of/)
  })
})
