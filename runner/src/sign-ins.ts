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
import { boxArgs, LOGIN_DIRS, SHARED_DIRS } from "./harness/box"
import type { HarnessAdapter } from "./harness/types"

export type SignInCheck = (
  adapter: Pick<HarnessAdapter, "name" | "bwrap" | "env">
) => Promise<{ ok: true } | { ok: false; message: string }>

/** How long a passing check is reused, so a burst of runs asks once. */
export const SIGN_INS_TTL_MS = 5 * 60_000
/** How long one probe may take. */
const PROBE_TIMEOUT_MS = 15_000

/** A check's answer, and whether a probe in it failed by running out of time. */
type Checked = CheckResult & { timedOut: boolean }
type Probe = NonNullable<CheckDeps["succeeds"]>

const loginDirs = (harness: string): readonly string[] =>
  Object.hasOwn(LOGIN_DIRS, harness)
    ? LOGIN_DIRS[harness as keyof typeof LOGIN_DIRS]
    : []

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
  const passed = new Map<string, { at: number; result: Promise<Checked> }>()

  /** One check, shared by the runs that ask while it is under way or fresh. */
  const once = async (key: string, check: () => Promise<Checked>) => {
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
    const writable = [...loginDirs(adapter.name), ...SHARED_DIRS]
      .map((dir) => join(home, dir))
      .filter((dir) => existsSync(dir))
    const runner = existsSync(logDir) ? logDir : undefined
    // The check has no worktree, so its commands start in the home, read-only.
    const boxed = box ? boxArgs({ worktree: home, runner, home }, writable) : []
    // Kept with the answer, so every run that shares it can say so.
    const timed = async (
      check: (probe: Probe) => Promise<CheckResult>
    ): Promise<Checked> => {
      let timedOut = false
      const result = await check(async (command, args, env) => {
        let slow = false
        for (let tries = 0; tries < 2; tries++) {
          const started = now()
          const passed = await (box
            ? succeeds(box, [...boxed, command, ...args], env, timeoutMs)
            : succeeds(command, args, env, timeoutMs))
          if (passed) return true
          slow ||= now() - started >= timeoutMs
        }
        timedOut ||= slow
        return false
      })
      return { ...result, timedOut }
    }
    const env = adapter.env(probeEnv(base))
    const where = box ? "boxed" : "unboxed"
    const results = await Promise.all([
      once(`board ${where}`, () =>
        timed((probe) => checkBoardCli(probe, base, env))
      ),
      once(`gh ${where}`, () =>
        timed((probe) => checkGh(probe, env, portableMode(base)))
      ),
      once(`${adapter.name} ${where}`, () =>
        timed((probe) => checkHarness(adapter.name, probe, base, env))
      ),
    ])
    const failed = results.filter((r) => r.status !== "ok")
    if (failed.length === 0) return { ok: true }
    return {
      ok: false,
      message: [
        ...failed.map((r) => `${r.message}${r.fix ? ` ${r.fix}` : ""}`),
        ...(failed.some((r) => r.timedOut)
          ? ["A check timed out, so this may be the network instead."]
          : []),
      ].join(" "),
    }
  }
}
