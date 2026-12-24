import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCommand, type CommandResult } from "../../src/github"
import type { MergeIO } from "../../src/merge"

export const REPO = "example-org/demo"
export const PR = `https://github.com/${REPO}/pull/12`

type Check = { conclusion: string | null; workflow?: string; pr?: number }

/**
 * One pull request on a GitHub that answers `gh api`, over a real git
 * repository, so that what git verifies about an updated branch is real too.
 */
export class FakeGitHub {
  readonly dir = mkdtempSync(join(tmpdir(), "fake-github-"))
  readonly head: string
  /** CI on each commit; none means it hasn't started. */
  readonly ci = new Map<string, Check>()
  /** Every write, as `<method> <path> <fields>`. */
  readonly writes: string[] = []
  signedIn = true
  behind = false
  state: "open" | "closed" = "open"
  merged = false
  mergeCommit: string | null = null
  mergeable: boolean | null = true
  tip: string
  /** What an update adds to the merge of main, as a push racing it would. */
  smuggle = false
  /** Runs on each wait. */
  onSleep: (ms: number) => void | Promise<void> = () => {}
  /** Answers the merge call instead of merging; `merge()` first if it should count. */
  onMerge: (() => CommandResult) | null = null

  constructor() {
    this.git("init", "--quiet", "--initial-branch=main")
    this.commit("base.txt", "base")
    this.git("checkout", "--quiet", "-b", "topic")
    this.head = this.tip = this.commit("topic.txt", "topic")
    this.ci.set(this.head, { conclusion: "success" })
  }

  git(...args: string[]): string {
    return execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd: this.dir, stdio: ["ignore", "pipe", "ignore"] }
    )
      .toString()
      .trim()
  }

  commit(file: string, text: string): string {
    writeFileSync(join(this.dir, file), text)
    this.git("add", ".")
    this.git("commit", "--quiet", "-m", text)
    return this.git("rev-parse", "HEAD")
  }

  /** Someone pushes to the PR. */
  push(): string {
    this.git("checkout", "--quiet", "topic")
    return (this.tip = this.commit("topic.txt", `more ${Math.random()}`))
  }

  /** Main moves on, so the PR is behind it. */
  advanceMain() {
    this.git("checkout", "--quiet", "main")
    this.commit("main.txt", "main moved")
    this.behind = true
  }

  update() {
    this.git("checkout", "--quiet", "topic")
    this.git("merge", "--quiet", "--no-ff", "--no-commit", "main")
    if (this.smuggle) {
      writeFileSync(join(this.dir, "extra.txt"), "not reviewed")
      this.git("add", ".")
    }
    this.git("commit", "--quiet", "-m", "Merge main")
    this.tip = this.git("rev-parse", "HEAD")
    this.behind = false
  }

  merge() {
    this.merged = true
    this.state = "closed"
    this.mergeCommit = "c".repeat(40)
  }

  get merges() {
    return this.writes.filter((w) => w.includes("/merge "))
  }

  close() {
    rmSync(this.dir, { recursive: true, force: true })
  }

  io(): MergeIO {
    return {
      gh: async (args) => this.answer(args),
      git: (args) => runCommand("git", args, process.env, 20_000),
      sleep: async (ms) => {
        await this.onSleep(ms)
        await new Promise((r) => setImmediate(r))
      },
      remote: () => this.dir,
    }
  }

  private answer(args: string[]): CommandResult {
    const ok = (value: unknown) => ({
      code: 0,
      stdout: JSON.stringify(value),
      stderr: "",
    })
    const fail = (message: string) => ({
      code: 1,
      stdout: "{}",
      stderr: `gh: ${message}\n`,
    })
    const rest = args.slice(3) // api --hostname github.com
    const write = rest[0] === "--method"
    const path = write ? rest[2] : rest[0]
    if (!this.signedIn) return fail("Bad credentials (HTTP 401)")
    if (path === "user") return ok({})
    if (write) {
      const fields = rest.slice(3).filter((a) => a !== "-f")
      this.writes.push([rest[1], path, ...fields].join(" "))
      if (path === `repos/${REPO}/pulls/12/update-branch`) {
        this.update()
        return ok({})
      }
      if (path === `repos/${REPO}/pulls/12/merge`) {
        if (this.onMerge) return this.onMerge()
        if (!fields.includes(`sha=${this.tip}`))
          return fail("Head branch was modified (HTTP 409)")
        this.merge()
        return ok({ merged: true, sha: this.mergeCommit })
      }
    }
    if (path === `repos/${REPO}/pulls/12`)
      return ok({
        head: { sha: this.tip },
        base: { ref: "main" },
        state: this.state,
        merged: this.merged,
        merge_commit_sha: this.mergeCommit,
        mergeable: this.mergeable,
        mergeable_state:
          this.mergeable === null
            ? "unknown"
            : this.mergeable
              ? "clean"
              : "dirty",
      })
    const checks = /\/commits\/([0-9a-f]{40})\/check-runs/.exec(path)
    if (checks) {
      const check = this.ci.get(checks[1])
      return ok({
        check_runs: check
          ? [
              {
                id: 1,
                name: "check",
                status: check.conclusion ? "completed" : "in_progress",
                conclusion: check.conclusion,
                app: { slug: "github-actions" },
                details_url: `https://github.com/${REPO}/actions/runs/${[...this.ci.keys()].indexOf(checks[1])}/job/1`,
              },
            ]
          : [],
      })
    }
    const run = /\/actions\/runs\/(\d+)$/.exec(path)
    if (run) {
      const [sha, check] = [...this.ci][Number(run[1])]
      return ok({
        name: check.workflow ?? "CI",
        path: ".github/workflows/ci.yml",
        head_sha: sha,
        pull_requests: [{ number: check.pr ?? 12 }],
      })
    }
    const commit = /\/commits\/([0-9a-f]{40})$/.exec(path)
    if (commit)
      return ok({
        parents: this.git("rev-list", "--parents", "-n1", commit[1])
          .split(" ")
          .slice(1)
          .map((sha) => ({ sha })),
      })
    if (path.includes("/compare/")) return ok({ behind_by: +this.behind })
    return fail("Not Found (HTTP 404)")
  }
}
