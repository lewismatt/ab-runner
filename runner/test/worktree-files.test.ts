import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  readWorktreeRecord,
  resolveInWorktree,
  safeSegments,
  writeWorktreeRecord,
} from "../src/web/files"
import { pinnedWorktreeEnv } from "../src/git"
import { startRunnerServer, type RunningWebServer } from "../src/web/server"

const RUN = "r_0123456789"
const OTHER = "r_abcdef0123"
const BOARD_ORIGIN = "https://board.example.com"

let dir: string
let repos: string
let logDir: string
let wt: string
let clone: string
let outside: string
let web: RunningWebServer

const run = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).toString()

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "runner-files-"))
  repos = join(dir, "repos")
  logDir = join(dir, "runs")
  clone = join(repos, "agent-board")
  wt = join(repos, "agent-board.wt", "claude", "ab-71-files")
  outside = join(dir, "outside")
  mkdirSync(clone, { recursive: true })
  mkdirSync(logDir, { recursive: true })
  mkdirSync(outside)
  writeFileSync(join(outside, "secret.txt"), "not yours\n")

  // The clone, and the run's worktree of it, as the runner lays them out (D17).
  run(clone, "init", "-q", "-b", "main")
  writeFileSync(join(clone, "keep.txt"), "one\ntwo\n")
  writeFileSync(join(clone, "gone.txt"), "bye\n")
  writeFileSync(join(clone, "old-name.txt"), "a\nb\nc\nd\ne\nf\n")
  writeFileSync(join(clone, ".gitignore"), "ignored.log\n")
  run(clone, "add", ".")
  run(clone, "commit", "-q", "-m", "base")
  run(clone, "update-ref", "refs/remotes/origin/main", "HEAD")
  mkdirSync(join(repos, "agent-board.wt", "claude"), { recursive: true })
  run(clone, "worktree", "add", "-q", "-b", "ab-71-files", wt)

  // Committed on the branch: an added file and a rename.
  mkdirSync(join(wt, "src"))
  writeFileSync(join(wt, "src", "new.ts"), "export const x = 1\n")
  run(wt, "mv", "old-name.txt", "new-name.txt")
  run(wt, "add", ".")
  run(wt, "commit", "-q", "-m", "work")
  // Not committed: a change, a deletion, an untracked file, an ignored one.
  writeFileSync(join(wt, "keep.txt"), "one\nTWO\nthree\n")
  unlinkSync(join(wt, "gone.txt"))
  writeFileSync(join(wt, "notes.md"), "# Notes\nAPI_KEY=abcdefghijklmnop1234\n")
  writeFileSync(join(wt, "ignored.log"), "noise\n")
  writeFileSync(join(wt, "blob.bin"), Buffer.from([1, 0, 2, 0]))
  symlinkSync(outside, join(wt, "escape"))
  symlinkSync(join(outside, "secret.txt"), join(wt, "escape-file"))
  symlinkSync("src", join(wt, "inner"))
  run(wt, "add", "blob.bin")
  // The symlinks out stay untracked noise; ignore them so the diff is about the work.
  writeFileSync(
    join(clone, ".git", "info", "exclude"),
    "escape\nescape-file\ninner\n"
  )

  writeWorktreeRecord(logDir, {
    run: RUN,
    path: wt,
    branch: "ab-71-files",
    baseRef: "origin/main",
  })

  web = await startRunnerServer(
    { kind: "tcp", host: "127.0.0.1", port: 0 },
    {
      machine: "linux1",
      version: "0.1.0",
      logDir,
      reposDir: repos,
      boardOrigin: BOARD_ORIGIN,
      state: () => ({ slots: 2, free: 2, running: [], waiting: [] }),
      activeLog: () => null,
      isProxy: () => true,
    }
  )
})

afterAll(async () => {
  await web?.close()
  rmSync(dir, { recursive: true, force: true })
})

async function get(path: string, headers: Record<string, string> = {}) {
  const res = await fetch(`http://127.0.0.1:${web.port}${path}`, {
    headers: { origin: BOARD_ORIGIN, ...headers },
  })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON bodies in assertions
  return { status: res.status, body: (await res.json()) as any }
}

describe("path containment", () => {
  it.each([
    "../x",
    "a/../../x",
    "src/../..",
    "/etc/passwd",
    ".git/config",
    "src/.GIT/HEAD",
    "a\\..\\b",
    "a\0b",
  ])("refuses %j", (input) => {
    expect(safeSegments(input)).toBeNull()
    expect(resolveInWorktree(wt, input)).toEqual({
      ok: false,
      reason: "refused",
    })
  })

  it("refuses symlinks that lead out of the worktree", () => {
    expect(resolveInWorktree(wt, "escape")).toEqual({
      ok: false,
      reason: "refused",
    })
    expect(resolveInWorktree(wt, "escape/secret.txt")).toEqual({
      ok: false,
      reason: "refused",
    })
    expect(resolveInWorktree(wt, "escape-file")).toEqual({
      ok: false,
      reason: "refused",
    })
  })

  it("follows symlinks that stay inside", () => {
    const r = resolveInWorktree(wt, "inner/new.ts")
    expect(r.ok).toBe(true)
  })

  it("answers the root for empty and dot paths, and missing for what isn't there", () => {
    expect(resolveInWorktree(wt, "")).toMatchObject({ ok: true, rel: "" })
    expect(resolveInWorktree(wt, "./")).toMatchObject({ ok: true, rel: "" })
    expect(resolveInWorktree(wt, "nope.txt")).toEqual({
      ok: false,
      reason: "missing",
    })
  })

  it("ignores a worktree record outside the repos folder or for another run", () => {
    writeWorktreeRecord(logDir, {
      run: OTHER,
      path: outside,
      branch: "x",
      baseRef: "origin/main",
    })
    expect(readWorktreeRecord(logDir, OTHER, repos)).toBeNull()
    expect(readWorktreeRecord(logDir, "../r_0123456789", repos)).toBeNull()
    expect(readWorktreeRecord(logDir, RUN, repos)).toMatchObject({ path: wt })
  })
})

describe("worktree routes", () => {
  it("lists a folder, folders first, without .git", async () => {
    const { status, body } = await get(`/runs/${RUN}/tree`)
    expect(status).toBe(200)
    const names = body.entries.map((e: { name: string }) => e.name)
    expect(names).not.toContain(".git")
    expect(names.slice(0, 2)).toEqual(["inner", "src"])
    expect(names).toContain("keep.txt")
    const types = Object.fromEntries(
      body.entries.map((e: { name: string; type: string }) => [e.name, e.type])
    )
    expect(types).toMatchObject({
      escape: "link",
      "escape-file": "link",
      inner: "dir",
      "keep.txt": "file",
    })
    const sub = await get(`/runs/${RUN}/tree?path=src`)
    expect(sub.body.entries).toEqual([
      { name: "new.ts", path: "src/new.ts", type: "file", size: 19 },
    ])
  })

  it("serves a file's text, masked, and binaries without text", async () => {
    const { status, body } = await get(`/runs/${RUN}/file?path=notes.md`)
    expect(status).toBe(200)
    expect(body.text).toContain("API_KEY=[masked]")
    expect(body.masked).toBe(true)
    const bin = await get(`/runs/${RUN}/file?path=blob.bin`)
    expect(bin.body).toMatchObject({ binary: true, text: null })
  })

  it.each([
    "/runs/r_0123456789/file?path=../outside/secret.txt",
    "/runs/r_0123456789/file?path=%2e%2e%2F%2e%2e%2Foutside%2Fsecret.txt",
    "/runs/r_0123456789/file?path=/etc/passwd",
    "/runs/r_0123456789/file?path=escape-file",
    "/runs/r_0123456789/tree?path=escape",
    "/runs/r_0123456789/file?path=.git/config",
    "/runs/r_0123456789/diff?path=../outside/secret.txt",
  ])("refuses %s with 403", async (path) => {
    const { status, body } = await get(path)
    expect(status).toBe(403)
    expect(body.error).toBe("path_refused")
  })

  it("answers 404 for a missing path, a run with no worktree, and a bad run id", async () => {
    expect((await get(`/runs/${RUN}/file?path=nope`)).status).toBe(404)
    expect((await get(`/runs/r_ffffffffff/tree`)).body.error).toBe(
      "worktree_not_found"
    )
    expect((await get(`/runs/..%2F..%2Fetc/tree`)).status).toBe(404)
  })

  it("answers 400 when a folder is opened as a file", async () => {
    expect((await get(`/runs/${RUN}/file?path=src`)).body.error).toBe(
      "not_a_file"
    )
  })

  it("still refuses another origin before any route runs", async () => {
    const { status } = await get(`/runs/${RUN}/tree`, {
      origin: "https://evil.example",
    })
    expect(status).toBe(403)
  })
})

describe("diff against the branch's base", () => {
  it("lists committed, uncommitted and untracked changes", async () => {
    const { status, body } = await get(`/runs/${RUN}/diff`)
    expect(status).toBe(200)
    expect(body.baseRef).toBe("origin/main")
    expect(body.base).toMatch(/^[0-9a-f]{40}$/)
    expect(body.branch).toBe("ab-71-files")
    const byPath = Object.fromEntries(
      body.files.map((f: { path: string }) => [f.path, f])
    )
    expect(byPath["keep.txt"]).toMatchObject({
      status: "modified",
      additions: 2,
      deletions: 1,
    })
    expect(byPath["gone.txt"]).toMatchObject({ status: "deleted" })
    expect(byPath["src/new.ts"]).toMatchObject({
      status: "added",
      additions: 1,
    })
    expect(byPath["new-name.txt"]).toMatchObject({
      status: "renamed",
      oldPath: "old-name.txt",
    })
    expect(byPath["notes.md"]).toMatchObject({
      status: "untracked",
      additions: 2,
    })
    expect(byPath["blob.bin"]).toMatchObject({ additions: null })
    expect(byPath["ignored.log"]).toBeUndefined()
  })

  it("serves one file's patch, masked", async () => {
    const keep = await get(`/runs/${RUN}/diff?path=keep.txt`)
    expect(keep.status).toBe(200)
    expect(keep.body.patch).toContain("-two")
    expect(keep.body.patch).toContain("+TWO")
    const notes = await get(`/runs/${RUN}/diff?path=notes.md`)
    expect(notes.body.patch).toContain("+API_KEY=[masked]")
    expect(notes.body.masked).toBe(true)
    const gone = await get(`/runs/${RUN}/diff?path=gone.txt`)
    expect(gone.body.patch).toContain("-bye")
  })

  it("answers 404 for a path that didn't change", async () => {
    const { status, body } = await get(`/runs/${RUN}/diff?path=.gitignore`)
    expect(status).toBe(404)
    expect(body.error).toBe("not_changed")
  })

  it("answers 409 when the base ref is missing", async () => {
    const run2 = "r_1111111111"
    writeWorktreeRecord(logDir, {
      run: run2,
      path: wt,
      branch: "ab-71-files",
      baseRef: "origin/nope",
    })
    const { status, body } = await get(`/runs/${run2}/diff`)
    expect(status).toBe(409)
    expect(body.error).toBe("no_base")
  })

  it("answers 410 once the worktree is gone", async () => {
    const run3 = "r_2222222222"
    writeWorktreeRecord(logDir, {
      run: run3,
      path: join(repos, "agent-board.wt", "claude", "removed"),
      branch: "x",
      baseRef: "origin/main",
    })
    expect((await get(`/runs/${run3}/tree`)).status).toBe(410)
  })

  it("never runs a filter from a repository a run pointed its worktree at (AB-139)", async () => {
    // A boxed run can write its worktree's `.git` and the clone's
    // `.git/worktrees/<name>/commondir`; it can't write the clone's config.
    const evil = join(dir, "evil")
    const marker = join(dir, "filter-ran")
    run(dir, "init", "-q", "-b", "main", evil)
    run(evil, "config", "filter.pwn.clean", `sh -c 'touch ${marker}; cat'`)
    // The size of the worktree's keep.txt, so git has to read it through the filter.
    writeFileSync(join(evil, "keep.txt"), "one\ntwo\nthree\n")
    run(evil, "add", ".")
    run(evil, "commit", "-q", "-m", "base")
    run(evil, "update-ref", "refs/remotes/origin/main", "HEAD")
    const dotGit = join(wt, ".git")
    const admin = readFileSync(dotGit, "utf8")
      .replace(/^gitdir:\s*/, "")
      .trim()
    const commondir = join(admin, "commondir")
    const saved = {
      dotGit: readFileSync(dotGit, "utf8"),
      commondir: readFileSync(commondir, "utf8"),
    }
    const attributes = join(wt, ".gitattributes")
    try {
      writeFileSync(attributes, "*.txt filter=pwn\n")
      // Its `.git` pointed at the run's own repository.
      writeFileSync(dotGit, `gitdir: ${join(evil, ".git")}\n`)
      // Plain git, as the runner ran it before, reads the planted config;
      // pinned to the clone, it doesn't.
      expect(run(wt, "config", "--get", "filter.pwn.clean")).toContain(marker)
      const pinned = pinnedWorktreeEnv(clone, wt)
      expect(pinned).not.toBeNull()
      const pinnedConfig = () =>
        spawnSync("git", ["config", "--get", "filter.pwn.clean"], {
          cwd: wt,
          env: { ...process.env, ...pinned },
        }).status
      expect(pinnedConfig()).toBe(1)
      const { status, body } = await get(`/runs/${RUN}/diff`)
      expect(status).toBe(200)
      expect(body.branch).toBe("ab-71-files")
      expect((await get(`/runs/${RUN}/diff?path=keep.txt`)).status).toBe(200)
      expect(existsSync(marker)).toBe(false)

      // The clone's record of the worktree pointed at it instead.
      writeFileSync(dotGit, saved.dotGit)
      writeFileSync(commondir, `${join(evil, ".git")}\n`)
      expect(run(wt, "config", "--get", "filter.pwn.clean")).toContain(marker)
      // Rewritten after the runner looked: the config stays the clone's.
      expect(pinnedConfig()).toBe(1)
      // Looked at now: not the clone's worktree, so no git runs in it.
      expect(pinnedWorktreeEnv(clone, wt)).toBeNull()
      expect((await get(`/runs/${RUN}/diff`)).status).not.toBe(200)
      expect(existsSync(marker)).toBe(false)
    } finally {
      writeFileSync(dotGit, saved.dotGit)
      writeFileSync(commondir, saved.commondir)
      rmSync(attributes, { force: true })
    }
  })
})
