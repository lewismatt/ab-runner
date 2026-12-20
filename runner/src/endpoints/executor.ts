/**
 * Where a run's work happens (AB-158): every run starts through one executor,
 * chosen by the endpoint its request names. An executor opens the run's
 * workspace, starts the harness CLI there with its input and output bridged
 * through the runner, and closes it when the run ends. The machine itself
 * (bubblewrap), a Vercel Sandbox (AB-152), another Linux machine over SSH and
 * a container on a Linux server are its four implementations.
 */
import type { ChildProcess } from "node:child_process"
import type { EndpointType } from "@agent-board/protocol/runs/endpoints"
import type { Env } from "../exec"
import type { WorktreePlan } from "../worktree"

export type OpenInput = {
  run: string
  machine: string
  /** The repo to work in, or null for an empty folder (a scratch chat). */
  repo: string | null
  /** The task's branch, checked out from origin or made from origin/main. */
  branch: string
  /** The local worktree plan; only the machine itself uses its paths. */
  plan: WorktreePlan
  scratch: boolean
  /** Called once the workspace can't be kept any longer, so the run stops and says why. */
  onLimit: (why: string) => void
}

/** What closing a workspace reports: a Sandbox's billed time, when it was one. */
export type Closed = {
  sandbox?: { seconds: number; activeCpuMs: number }
}

export type Workspace = {
  /** How it runs, for logs and run replies. */
  readonly type: EndpointType
  /** Where the CLI works, in the workspace's own file system. */
  readonly path: string
  /** Whether that path is on this machine (worktree records, Files view, artifacts). */
  readonly onMachine: boolean
  /** The local branch checked out, when not the task's own (AB-85). */
  readonly localBranch?: string
  /**
   * Whether the CLI runs in this machine's bubblewrap. Elsewhere the VM, the
   * container or the other machine is the box, and the bubblewrap prefix is dropped.
   */
  readonly bubblewrap: boolean
  /** Words for the run's log: " in Vercel Sandbox ab-run-…", " on gpu-box over SSH". */
  readonly where: string
  /** Starts a CLI in the workspace. */
  spawn(
    command: string,
    args: string[],
    env: Env,
    harness: string
  ): ChildProcess
  /** Whether the repo there has `pnpm handoff` and `pnpm review`. */
  handoffScripts(): Promise<boolean>
  /** Ends everything the run started there and removes what isn't the record. */
  close(): Promise<Closed>
}

export type Executor = {
  readonly type: EndpointType
  open(input: OpenInput): Promise<Workspace>
}

/** A value for a POSIX shell, in single quotes. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** A command line for a POSIX shell, every word quoted. */
export function shellLine(words: readonly string[]): string {
  return words.map(shellQuote).join(" ")
}
