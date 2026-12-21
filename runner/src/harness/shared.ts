/**
 * What the harness adapters share (AB-140): reading their JSON, telling a
 * spent subscription from a failure, and starting a CLI in the box.
 */
import { existsSync } from "node:fs"
import { boxArgs } from "./box"
import type { RunPaths } from "./types"

/**
 * Bubblewrap, by absolute path: Ubuntu lets only `/usr/bin/bwrap` make the
 * user namespace (its AppArmor profile), and a run can't swap a file there.
 * Portable mode (`RUNNER_PORTABLE=on`, the container default) always means
 * unboxed — the container is the isolation boundary — even when bubblewrap
 * is installed, because Docker's default seccomp/AppArmor profiles refuse
 * its user namespace. Restoring the boxes is the documented opt-in:
 * unconfined seccomp/AppArmor plus `RUNNER_PORTABLE=off`.
 */
export function bwrapPath(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync
): string {
  void exists
  return env.RUNNER_PORTABLE === "on" ? "" : "/usr/bin/bwrap"
}

export const BWRAP = bwrapPath()

/** A JSON value as a string, or undefined when it isn't one. */
export const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined

/** The first line of `text`, trimmed and cut at `max` characters. */
export function firstLine(text: string, max = 200): string {
  const line = text.trim().split("\n")[0] ?? ""
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/**
 * What a harness says, in a failed turn's result, when the subscription's
 * usage ran out (§14.3: the run waits for usage, it hasn't failed). One
 * pattern for every harness: Claude Code's "usage limit" and "limit reached",
 * Codex's `usage_limit_reached` and "credits depleted", Grok's and
 * Antigravity's rate limits, quotas and exhausted resources.
 */
export const USAGE_LIMIT =
  /usage limit|usage_limit_reached|limit reached|out of (?:ai )?(?:usage|credits)|credits depleted|rate[ _-]?limit|quota|resource[ _]exhausted|too many requests/i

/** A CLI started inside the box (`box.ts`): bubblewrap, its binds, then the CLI. */
export function boxed(
  run: RunPaths,
  writable: string[],
  cli: string[],
  options: { bwrap?: string; exists?: (path: string) => boolean } = {}
): { command: string; args: string[] } {
  if (BWRAP === "" && !options.bwrap)
    return { command: cli[0], args: cli.slice(1) }
  return {
    command: options.bwrap ?? BWRAP,
    args: [...boxArgs(run, writable, options.exists), ...cli],
  }
}
