/**
 * Squash-merging a pull request at the commit a person approved (ABR-31), by
 * the rules the board app's `pnpm review` merges with: CI's `check` passed on
 * that commit, no conflict with main, and a PR that is only behind main is
 * brought up to date through GitHub, tested again, and merged only if its new
 * head is the approved commit plus that merge of main alone. This is the
 * GitHub half; `merge-requests.ts` is the board's.
 *
 * Only `gh api` REST is used. What git fetches goes into an empty repository
 * of its own, never a clone a run can write to.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { COMMIT_SHA } from "@ab-runner/protocol/runs/records"
import type { Env } from "./exec"
import { sleepAbortable } from "./feed"
import { safeGit } from "./git"
import { reviewGitHubEnv, runCommand, type CommandResult } from "./github"
import { maskText } from "./mask"

const BASE = "main"
/** The CI workflow's job, and so its check run's name. */
const CI_CHECK = "check"
const CI_WORKFLOW = "CI"
const CI_WORKFLOW_PATH = ".github/workflows/ci.yml"

/** Why a PR isn't merged, in words for the task's thread. Nothing was merged. */
export class MergeRefused extends Error {
  override name = "MergeRefused"
}

/** The runner is stopping, before it asked GitHub to merge. */
export class MergeStopped extends Error {
  override name = "MergeStopped"
}

/** A `gh api` call that failed. `http` is GitHub's status, if it answered. */
class GitHubCallError extends Error {
  override name = "GitHubCallError"
  constructor(
    message: string,
    readonly http: number | null
  ) {
    super(message)
  }
}

export type MergeIO = {
  gh: (args: string[]) => Promise<CommandResult>
  git: (args: string[]) => Promise<CommandResult>
  /** Waits; ends early once `signal` aborts. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  /** Where git fetches a repository from. */
  remote: (repo: string) => string
}

/** The agent user's `gh` login, for the API and for git's fetches alike. */
export function mergeIO(base: Env): MergeIO {
  const env: Env = {
    ...reviewGitHubEnv(
      Object.fromEntries(
        Object.entries(base).filter(([key]) => !key.startsWith("RUNNER_"))
      )
    ),
    GIT_TERMINAL_PROMPT: "0",
  }
  return {
    gh: (args) => runCommand("gh", args, env, 30_000),
    git: (args) =>
      runCommand(
        "git",
        [
          "-c",
          "credential.https://github.com.helper=",
          "-c",
          "credential.https://github.com.helper=!gh auth git-credential",
          ...safeGit(args),
        ],
        env,
        5 * 60_000
      ),
    sleep: sleepAbortable,
    remote: (repo) => `https://github.com/${repo}.git`,
  }
}

export type MergeInput = {
  /** `owner/name`. */
  repo: string
  number: number
  /** The approved commit. */
  head: string
  /** The runner asked GitHub to update this head before, so the PR may be past it. */
  updated: boolean
  /** An earlier try asked GitHub to merge and never learned the result. */
  attempted: boolean
}

export type MergeHooks = {
  signal: AbortSignal
  /** Called before GitHub is asked to update the PR's branch. */
  beforeUpdate: () => Promise<void>
  /** Called now and then while CI is waited on. */
  keepAlive: () => Promise<void>
  /** Asked right before the merge: why it shouldn't happen after all, or null. */
  objection: () => Promise<string | null>
  /** Called right before GitHub is asked to merge. */
  beforeMerge: () => void
}

/** The REST pull request fields read here. */
type Pr = {
  head: { sha: string }
  base: { ref: string }
  state: "open" | "closed"
  merged: boolean
  merge_commit_sha: string | null
  /** Null while GitHub is still working it out. */
  mergeable: boolean | null
  mergeable_state: string
}
type CheckRun = {
  id: number
  name: string
  status: string
  conclusion: string | null
  app?: { slug?: string } | null
  details_url?: string | null
}
type Ci = { state: "passed" | "failed" | "pending"; detail: string }

/** How often and how long each thing is waited for. */
const MERGEABLE = { polls: 10, ms: 3_000 }
const UPDATE = { polls: 12, ms: 5_000 }
const CI = { polls: 40, ms: 30_000 }
const SHOWN = { polls: 10, ms: 2_000 }

const short = (sha: string) => sha.slice(0, 7)

/**
 * Merges the PR at `input.head`, or finds it already merged there, and answers
 * the merge commit once GitHub shows it. Throws `MergeRefused` when it can't be
 * merged; any other error means the outcome isn't known, and asking again is
 * safe, because GitHub merges a PR once and only at the SHA it is given.
 */
export async function mergePullRequest(
  input: MergeInput,
  hooks: MergeHooks,
  io: MergeIO
): Promise<{ sha: string }> {
  try {
    return await merge(input, hooks, io)
  } catch (error) {
    // Reading GitHub failed. Unless an earlier try may have merged, nothing was.
    if (error instanceof GitHubCallError && !input.attempted)
      throw new MergeRefused(`GitHub couldn't be read: ${error.message}`)
    throw error
  }
}

async function merge(
  { repo, number, head, updated, attempted }: MergeInput,
  hooks: MergeHooks,
  io: MergeIO
): Promise<{ sha: string }> {
  const { signal } = hooks
  const going = () => {
    if (signal.aborted) throw new MergeStopped("the runner is stopping")
  }
  const pause = async (ms: number) => {
    await io.sleep(ms, signal)
    going()
  }

  async function api(...args: string[]): Promise<string> {
    const { code, stdout, stderr } = await io.gh([
      "api",
      "--hostname",
      "github.com",
      ...args,
    ])
    if (code === 0) return stdout
    // Only gh's own one-line message: its output can hold more than that.
    const said = /^gh: (.+)$/m.exec(stderr)?.[1] ?? "gh gave no answer"
    const http = /\(HTTP (\d{3})\)/.exec(stderr)?.[1]
    throw new GitHubCallError(
      maskText(said).slice(0, 200),
      http ? Number(http) : null
    )
  }
  const read = async <T>(path: string) => {
    const text = await api(path)
    try {
      return JSON.parse(text) as T
    } catch {
      throw new GitHubCallError("its answer wasn't JSON", null)
    }
  }
  const pull = () => read<Pr>(`repos/${repo}/pulls/${number}`)

  /** The merge commit, if GitHub shows `at` merged. */
  const mergedAt = (pr: Pr, at: string) => {
    if (!pr.merged || pr.head.sha !== at) return null
    if (!COMMIT_SHA.test(pr.merge_commit_sha ?? ""))
      throw new Error(`GitHub shows PR #${number} merged, with no merge commit`)
    return { sha: pr.merge_commit_sha! }
  }

  async function git(...args: string[]): Promise<string> {
    const { code, stdout } = await io.git(args)
    if (code !== 0) throw new GitHubCallError(`git ${args[2]} failed`, null)
    return stdout.trim()
  }

  /**
   * Whether `tip` is the approved commit plus one merge of main and nothing
   * else: its parents are that commit and one already on main, and its tree is
   * the one merging those two gives. The parents alone would let a merge
   * commit carry edits nobody reviewed.
   */
  async function isMergeOfMain(tip: string): Promise<boolean> {
    const { parents } = await read<{ parents: { sha: string }[] }>(
      `repos/${repo}/commits/${tip}`
    )
    if (parents.length !== 2 || parents[0].sha !== head) return false
    const theirs = parents[1].sha
    if (!COMMIT_SHA.test(theirs) || !COMMIT_SHA.test(tip)) return false
    const dir = await mkdtemp(join(tmpdir(), "ab-runner-merge-"))
    try {
      await git("--git-dir", dir, "init", "--quiet", "--bare")
      await git(
        "--git-dir",
        dir,
        "fetch",
        "--quiet",
        "--no-tags",
        io.remote(repo),
        `+refs/heads/${BASE}:refs/heads/base`,
        `+${tip}:refs/heads/tip`
      )
      const onMain = await io.git([
        "--git-dir",
        dir,
        "merge-base",
        "--is-ancestor",
        theirs,
        "refs/heads/base",
      ])
      if (onMain.code !== 0) return false
      const merged = await io.git([
        "--git-dir",
        dir,
        "merge-tree",
        "--write-tree",
        head,
        theirs,
      ])
      if (merged.code !== 0) return false
      const tree = await git("--git-dir", dir, "rev-parse", `${tip}^{tree}`)
      return merged.stdout.split("\n", 1)[0].trim() === tree
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /** The check run belongs to the CI workflow's run on this commit, for this PR. */
  async function inCiWorkflow(run: CheckRun, sha: string): Promise<boolean> {
    const id = /\/actions\/runs\/(\d+)(?:\/|$)/.exec(run.details_url ?? "")?.[1]
    if (!id) return false
    const workflow = await read<{
      name?: string
      path?: string
      head_sha?: string
      pull_requests?: { number?: number }[]
    }>(`repos/${repo}/actions/runs/${id}`)
    return (
      workflow.name === CI_WORKFLOW &&
      workflow.path === CI_WORKFLOW_PATH &&
      workflow.head_sha === sha &&
      (workflow.pull_requests ?? []).some((pr) => pr.number === number)
    )
  }

  /** CI's result on `sha`, from the latest run. None yet counts as pending. */
  async function ciOf(sha: string): Promise<Ci> {
    const { check_runs: runs } = await read<{ check_runs: CheckRun[] }>(
      `repos/${repo}/commits/${sha}/check-runs?check_name=${CI_CHECK}&per_page=100`
    )
    let latest: CheckRun | undefined
    for (const run of runs.toSorted((a, b) => b.id - a.id))
      if (
        run.name === CI_CHECK &&
        (run.app?.slug ?? "github-actions") === "github-actions" &&
        (await inCiWorkflow(run, sha))
      ) {
        latest = run
        break
      }
    if (!latest) return { state: "pending", detail: "has not started" }
    if (latest.status !== "completed")
      return { state: "pending", detail: "is still running" }
    return latest.conclusion === "success"
      ? { state: "passed", detail: "passed" }
      : {
          state: "failed",
          detail: `failed (${latest.conclusion ?? "no result"})`,
        }
  }

  /** The PR once GitHub knows whether it can be merged. */
  async function settled(pr: Pr): Promise<Pr> {
    for (let poll = 0; ; poll++) {
      if (pr.mergeable === false || pr.mergeable_state === "dirty") return pr
      if (pr.mergeable !== null && pr.mergeable_state !== "unknown") return pr
      if (poll === MERGEABLE.polls)
        throw new MergeRefused(
          "GitHub is still working out whether the PR can be merged. Approve it again in a minute."
        )
      await pause(MERGEABLE.ms)
      pr = await pull()
    }
  }

  async function isBehind(pr: Pr): Promise<boolean> {
    if (pr.mergeable_state === "behind") return true
    const { behind_by: behind } = await read<{ behind_by: number }>(
      `repos/${repo}/compare/${BASE}...${pr.head.sha}?per_page=1`
    )
    return behind > 0
  }

  /** Has GitHub merge main into the PR's branch, and answers the new head. */
  async function updateBranch(): Promise<string> {
    await hooks.beforeUpdate()
    going()
    await api(
      "--method",
      "PUT",
      `repos/${repo}/pulls/${number}/update-branch`,
      "-f",
      `expected_head_sha=${head}`
    )
    for (let poll = 0; poll < UPDATE.polls; poll++) {
      const tip = (await pull()).head.sha
      if (tip !== head) {
        if (await isMergeOfMain(tip)) return tip
        throw moved(tip)
      }
      await pause(UPDATE.ms)
    }
    throw new MergeRefused(
      "the PR is behind main, and GitHub didn't update it in time. Approve it again in a minute."
    )
  }

  const moved = (tip: string) =>
    new MergeRefused(
      `the PR has new commits: its head is ${short(tip)}, and ${short(head)} was approved. Review the new head first.`
    )

  async function waitForCi(sha: string): Promise<void> {
    const what = `the PR updated with main (${short(sha)})`
    for (let poll = 0; poll < CI.polls; poll++) {
      const ci = await ciOf(sha)
      if (ci.state === "passed") return
      if (ci.state === "failed")
        throw new MergeRefused(`CI ${ci.detail} on ${what}.`)
      await hooks.keepAlive()
      await pause(CI.ms)
    }
    throw new MergeRefused(
      `CI hasn't finished on ${what}. Approve it again once CI passes.`
    )
  }

  going()
  try {
    await api("user", "--silent")
  } catch (error) {
    if (attempted) throw error
    throw new MergeRefused(
      "the runner has no working GitHub sign-in. Check the agent user's `gh` login and network access."
    )
  }

  let pr = await pull()
  let target = head
  if (pr.head.sha !== head) {
    if (!updated || !(await isMergeOfMain(pr.head.sha)))
      throw moved(pr.head.sha)
    target = pr.head.sha
  }
  if (pr.base.ref !== BASE)
    throw new MergeRefused(`the PR targets ${pr.base.ref}, not ${BASE}.`)
  const already = mergedAt(pr, target)
  if (already) return already
  if (pr.state !== "open")
    throw new MergeRefused("the PR was closed without being merged.")

  if (target === head) {
    const ci = await ciOf(head)
    if (ci.state !== "passed")
      throw new MergeRefused(
        `CI ${ci.detail} on ${short(head)}.${ci.state === "pending" ? " Approve it again once CI passes." : ""}`
      )
  }
  pr = await settled(pr)
  if (pr.head.sha !== target) throw moved(pr.head.sha)
  if (pr.mergeable === false || pr.mergeable_state === "dirty")
    throw new MergeRefused(
      "the PR conflicts with main. Merge main into it and resolve the conflicts."
    )
  if (target === head && (await isBehind(pr))) target = await updateBranch()
  if (target !== head) await waitForCi(target)

  const objection = await hooks.objection()
  if (objection) throw new MergeRefused(objection)
  going()

  hooks.beforeMerge()
  let failure: GitHubCallError | null = null
  try {
    await api(
      "--method",
      "PUT",
      `repos/${repo}/pulls/${number}/merge`,
      "-f",
      "merge_method=squash",
      "-f",
      `sha=${target}`
    )
  } catch (error) {
    if (!(error instanceof GitHubCallError)) throw error
    failure = error
  }
  // From here on the PR may be merged: only what GitHub shows now settles it.
  for (let poll = 0; poll < SHOWN.polls; poll++) {
    const now = await pull().catch(() => null)
    const done = now && mergedAt(now, target)
    if (done) return done
    // GitHub answered and refused, and the PR says the same.
    if (now && failure?.http && failure.http >= 400 && failure.http < 500)
      throw new MergeRefused(`GitHub refused the merge: ${failure.message}`)
    await io.sleep(SHOWN.ms, signal)
  }
  throw new Error(
    `GitHub doesn't show PR #${number} merged yet${failure ? `: ${failure.message}` : ""}`
  )
}
