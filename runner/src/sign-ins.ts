/**
 * The sign-ins a run needs, checked before it claims its task (ABR-35): the
 * board CLI, GitHub's and the harness's own, with the environment and in the
 * box the run gets. They are the probes of `--check`, which read only exit
 * statuses, so no account or token data reaches a log or the board.
 */
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  checkBoardCli,
  checkGh,
  checkHarness,
  commandSucceeds,
  portableMode,
  probeEnv,
  type CheckDeps,
  type CheckResult,
} from "./check"
import type { Env } from "./exec"
import { boxArgs, SHARED_DIRS } from "./harness/box"
import type { HarnessAdapter } from "./harness/types"

export type SignInCheck = (
  adapter: Pick<HarnessAdapter, "name" | "bwrap" | "env">
) => Promise<{ ok: true } | { ok: false; message: string }>

/** How long a passing check is reused, so a burst of runs asks once. */
export const SIGN_INS_TTL_MS = 5 * 60_000
/** How long one probe may take. */
const PROBE_TIMEOUT_MS = 15_000

/** Where each boxed harness keeps its login, which its own check may refresh. */
const LOGIN_DIRS: Record<string, readonly string[]> = {
  codex: [".codex"],
  grok: [".grok"],
  antigravity: [".gemini/antigravity-cli", ".gemini/config"],
}

/**
 * Checks a harness's runs on this machine. A failed probe is tried once more,
 * since one lost connection shouldn't refuse a run, and a failure is never
 * reused: the next run asks again.
 */
export function signInCheck(options: {
  /** The runner's environment. */
  env: Env
  /** The runner's own folder, hidden from boxed runs. */
  logDir: string
  succeeds?: typeof commandSucceeds
  now?: () => number
  ttlMs?: number
  timeoutMs?: number
}): SignInCheck {
  const { env: base, logDir } = options
  const succeeds = options.succeeds ?? commandSucceeds
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? SIGN_INS_TTL_MS
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS
  const home = base.HOME?.trim() || homedir()
  const passed = new Map<string, { at: number; result: Promise<CheckResult> }>()

  /** One check, shared by the runs that ask while it is under way or fresh. */
  const once = async (key: string, check: () => Promise<CheckResult>) => {
    const hit = passed.get(key)
    if (hit && now() - hit.at < ttlMs) return hit.result
    const entry = { at: now(), result: check() }
    passed.set(key, entry)
    const forget = () => {
      if (passed.get(key) === entry) passed.delete(key)
    }
    try {
      const result = await entry.result
      if (result.status !== "ok") forget()
      return result
    } catch (error) {
      forget()
      throw error
    }
  }

  return async (adapter) => {
    const box = adapter.bwrap
    const writable = [...(LOGIN_DIRS[adapter.name] ?? []), ...SHARED_DIRS]
      .map((dir) => join(home, dir))
      .filter((dir) => existsSync(dir))
    const runner = existsSync(logDir) ? logDir : undefined
    // The check has no worktree, so its commands start in the home, read-only.
    const boxed = box ? boxArgs({ worktree: home, runner, home }, writable) : []
    let timedOut = false
    const probe: NonNullable<CheckDeps["succeeds"]> = async (
      command,
      args,
      env
    ) => {
      const attempt = () =>
        box
          ? succeeds(box, [...boxed, command, ...args], env, timeoutMs)
          : succeeds(command, args, env, timeoutMs)
      if (await attempt()) return true
      const started = now()
      if (await attempt()) return true
      timedOut ||= now() - started >= timeoutMs
      return false
    }
    const env = adapter.env(probeEnv(base))
    const where = box ? "boxed" : "unboxed"
    const results = await Promise.all([
      once(`board ${where}`, () => checkBoardCli(probe, base, env)),
      once(`gh ${where}`, () => checkGh(probe, env, portableMode(base))),
      once(`${adapter.name} ${where}`, () =>
        checkHarness(adapter.name, probe, base, env)
      ),
    ])
    const failed = results.filter((r) => r.status !== "ok")
    if (failed.length === 0) return { ok: true }
    return {
      ok: false,
      message: [
        ...failed.map((r) => `${r.message}${r.fix ? ` ${r.fix}` : ""}`),
        ...(timedOut
          ? ["A check timed out, so this may be the network instead."]
          : []),
      ].join(" "),
    }
  }
}
