import { spawn } from "node:child_process"
import type { Env } from "./exec"

export function reviewGitHubEnv(base: Env): Env {
  const env: Env = {
    ...base,
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
  }
  delete env.GH_DEBUG
  return env
}

export type CommandResult = {
  /** Null when it never started or was killed. */
  code: number | null
  stdout: string
  stderr: string
}

/** Runs a command with its two streams apart, bounded by `timeoutMs`. Never throws. */
export function runCommand(
  command: string,
  args: readonly string[],
  env: Env,
  timeoutMs: number
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env: env as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on("data", (d: Buffer) => out.push(d))
    child.stderr.on("data", (d: Buffer) => err.push(d))
    child.on("error", (error) =>
      resolve({ code: null, stdout: "", stderr: error.message })
    )
    child.on("close", (code) =>
      resolve({
        code,
        stdout: Buffer.concat(out).toString(),
        stderr: Buffer.concat(err).toString(),
      })
    )
  })
}

const PR_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/

/** A GitHub PR link's repository and number, or null. */
export function parsePrUrl(
  url: string
): { owner: string; repo: string; number: number } | null {
  const m = PR_URL.exec(url.trim())
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : null
}

/** `gh api` printing only `.state`, so no account data reaches the runner's log. */
function prState(path: string, env: Env): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn("gh", ["api", path, "--jq", ".state"], {
      env: env as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
      killSignal: "SIGKILL",
    })
    let out = ""
    child.stdout.on("data", (d: Buffer) => (out += d.toString()))
    child.on("error", () => resolve(null))
    child.on("close", (code) => resolve(code === 0 ? out.trim() : null))
  })
}

/**
 * Whether a PR is still open, for the WIP limit (AB-116): asks GitHub with
 * the agent user's `gh` login, and answers null when it can't say (not a
 * GitHub PR link, `gh` missing or signed out). Each answer is kept for
 * `ttlMs`, so a check of several queued runs asks once per PR.
 */
export function ghPrOpen(
  base: Env,
  ttlMs = 60_000,
  now: () => number = Date.now,
  state: (path: string, env: Env) => Promise<string | null> = prState
): (url: string) => Promise<boolean | null> {
  const env = reviewGitHubEnv(
    Object.fromEntries(
      Object.entries(base).filter(([key]) => !key.startsWith("RUNNER_"))
    )
  )
  const cache = new Map<string, { at: number; open: boolean | null }>()
  return async (url) => {
    const pr = parsePrUrl(url)
    if (!pr) return null
    const key = `${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase()
    const hit = cache.get(key)
    if (hit && now() - hit.at < ttlMs) return hit.open
    const answer = await state(
      `repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`,
      env
    )
    const open = answer === "open" ? true : answer === "closed" ? false : null
    cache.set(key, { at: now(), open })
    return open
  }
}
