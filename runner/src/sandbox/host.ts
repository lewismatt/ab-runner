/**
 * The runner hosting a run in a Vercel Sandbox (AB-152): one Sandbox per run,
 * made from the endpoint's declared snapshot, with the repo cloned in (or an
 * empty folder), the harness CLI run inside it and its output streamed back
 * through the runner, and the Sandbox stopped when the run ends. A run never
 * outlives its Sandbox silently: the runner extends the Sandbox's timeout while
 * the run lives, and once it can't, it stops the run and says why.
 */
import { Sandbox } from "@vercel/sandbox"
import type { Env } from "../exec"
import {
  assertNoSecrets,
  boxEnv,
  brokeredPolicy,
  type Brokered,
} from "./credentials"
import { SandboxChild, type BoxCommand } from "./process"

export type SandboxSettings = {
  /**
   * What every run starts from. Unset, Vercel's managed universal image, which
   * has Node 24, pnpm, git, gh, Claude Code and Codex and doesn't expire. A
   * snapshot (`snap_…`) expires after 30 days; an image is a Vercel Container
   * Registry image in the project. At most one is set.
   */
  snapshot?: string
  image?: string
  /**
   * The Vercel team and project the Sandboxes belong to, and the token that
   * makes them. Without a token the SDK uses the Daemon's own project identity.
   */
  teamId: string
  projectId: string
  token?: string
  vcpus: number
  /** The longest a Sandbox may live; the plan's own maximum may be lower. */
  maxMinutes: number
  /** The commit author for work in the box. */
  gitName: string
  gitEmail: string
  /** Kept with the runner, added to requests by the Sandbox's firewall. */
  brokered: Brokered
  /** the owner's Claude subscription login, passed into the box (decision AB-152). */
  claudeLogin?: string
}

/** What a Sandbox gives the host; `@vercel/sandbox`'s `Sandbox` in production. */
export type Box = {
  readonly name: string
  readonly expiresAt?: Date
  /** Stops the session; Vercel reports the active CPU it used. */
  stop(): Promise<{ activeCpuDurationMs?: number } | unknown>
  /** Removes the Sandbox itself, once stopped; its base snapshot stays. */
  delete(): Promise<void>
  runCommand(params: {
    cmd: string
    args?: string[]
    cwd?: string
    env?: Record<string, string>
    detached: true
    stdin?: boolean
    sudo?: boolean
  }): Promise<BoxCommand>
  extendTimeout(ms: number): Promise<void>
}

export type CreateBox = (params: {
  name: string
  snapshot?: string
  image?: string
  timeoutMs: number
  vcpus: number
  networkPolicy: ReturnType<typeof brokeredPolicy>
  tags: Record<string, string>
}) => Promise<Box>

/** Where every run works in the box: the Sandbox user's own folder. */
export const BOX_ROOT = "/vercel/sandbox"
export const BOX_WORKSPACE = `${BOX_ROOT}/work`

/**
 * What a run's setup puts in the box besides the repo: the Vercel CLI, which
 * the agent's board commands need and the managed image doesn't have.
 */
const TOOLS = `command -v vercel >/dev/null 2>&1 || npm install --global --silent vercel@latest`

/** How long the first lease on a Sandbox is, and how often it is extended. */
const LEASE_MS = 30 * 60_000
const CHECK_MS = 5 * 60_000
/** How long before the limit the run is told to stop, so it can say so before the box ends. */
const LIMIT_NOTICE_MS = 60_000

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![./])$/

/**
 * Clones the repo into the workspace on the task's branch: the remote branch
 * when it exists, else a new one from `origin/main`. The repo and branch come
 * in as variables, never into the script's text. GitHub's token is added by
 * the firewall, so git needs no helper.
 */
const CLONE = `set -eu
git clone --quiet "https://github.com/$AB_REPO.git" "$AB_DIR"
cd "$AB_DIR"
git config user.name "$AB_GIT_NAME"
git config user.email "$AB_GIT_EMAIL"
if git ls-remote --exit-code --heads origin "$AB_BRANCH" >/dev/null 2>&1; then
  git checkout --quiet -B "$AB_BRANCH" "origin/$AB_BRANCH"
else
  git checkout --quiet -B "$AB_BRANCH" origin/main
fi
`

export type SandboxRun = {
  /** The box's name, for the log and a later sweep. */
  readonly name: string
  /** Where the run works inside the box. */
  readonly workspace: string
  /** Starts a CLI in the box; the bubblewrap prefix is dropped, the VM is the box. */
  spawn(
    command: string,
    args: string[],
    env: Env,
    harness: string
  ): SandboxChild
  /** Whether the cloned repo has `pnpm handoff` and `pnpm review`, as `hasHandoffScripts` asks at home. */
  handoffScripts(): Promise<boolean>
  /**
   * Stops and removes the Sandbox, and says how long it ran (memory is billed
   * for that) and how much CPU it actively used (CPU is billed for that).
   */
  close(): Promise<SandboxTime>
}

export type SandboxTime = { seconds: number; activeCpuMs: number }

export function realCreateBox(settings: SandboxSettings): CreateBox {
  return async (params) =>
    (await Sandbox.create({
      name: params.name,
      ...(params.snapshot
        ? { source: { type: "snapshot" as const, snapshotId: params.snapshot } }
        : params.image
          ? { image: params.image }
          : {}),
      // One run, one Sandbox: nothing to resume, so no snapshot on stop.
      persistent: false,
      timeout: params.timeoutMs,
      resources: { vcpus: params.vcpus },
      networkPolicy: params.networkPolicy,
      tags: params.tags,
      // The SDK takes all three or none; with none it reads the rotating
      // project identity that Vercel gives a Daemon.
      ...(settings.token
        ? {
            teamId: settings.teamId,
            projectId: settings.projectId,
            token: settings.token,
          }
        : {}),
    })) as unknown as Box
}

/** A bubblewrap command (`boxArgs`) without its prefix: the CLI after the first `--`. */
export function unbox(
  command: string,
  args: string[],
  bwrap: string | undefined
): { command: string; args: string[] } {
  if (!bwrap || command !== bwrap) return { command, args }
  const at = args.indexOf("--")
  if (at < 0 || at === args.length - 1)
    throw new Error("A boxed command without its CLI")
  return { command: args[at + 1], args: args.slice(at + 2) }
}

export type ListedBox = {
  name: string
  status: string
  tags?: Record<string, string>
}

export type SandboxAdmin = {
  list(tags: { machine: string }): Promise<ListedBox[]>
  /** Rejects when the Sandbox may still be running. */
  stopAndDelete(name: string): Promise<void>
}

const ACTIVE_BOX_STATUSES = new Set([
  "pending",
  "running",
  "stopping",
  "snapshotting",
])

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

function sandboxCreds(settings: SandboxSettings) {
  return settings.token
    ? {
        teamId: settings.teamId,
        projectId: settings.projectId,
        token: settings.token,
      }
    : {}
}

export function realSandboxAdmin(
  settings: SandboxSettings,
  log: (message: string) => void = (message) => console.error(message)
): SandboxAdmin {
  const creds = sandboxCreds(settings)
  return {
    async list(tags) {
      const page = await Sandbox.list({ tags, ...creds })
      const items = await page.toArray()
      return items.map((item) => ({
        name: item.name,
        status: item.status,
        tags: item.tags,
      }))
    },
    async stopAndDelete(name) {
      const box = await Sandbox.get({ name, resume: false, ...creds })
      const stopError = await box.stop().then(
        () => undefined,
        (error: unknown) => error ?? new Error("unknown error")
      )
      await box.delete().catch((error) => {
        // Stopped but not deleted is harmless; if neither worked it may still run.
        if (stopError) throw stopError
        log(`Sandbox ${name}: delete failed: ${messageOf(error)}`)
      })
    },
  }
}

export class SandboxHost {
  private readonly admin: SandboxAdmin

  constructor(
    private readonly settings: SandboxSettings,
    private readonly create: CreateBox = realCreateBox(settings),
    private readonly now: () => number = Date.now,
    /** Where a failed stop or delete is said: a Sandbox left running bills until its lease ends. */
    private readonly log: (message: string) => void = (message) =>
      console.error(message),
    admin?: SandboxAdmin
  ) {
    this.admin = admin ?? realSandboxAdmin(settings, log)
  }

  /**
   * Stops and deletes active Sandboxes tagged with `owner: "ab-runner"` and
   * `machine` whose `run` tag is not in `liveRuns`. Leaves other machines'
   * Sandboxes, untagged Sandboxes, and already-stopped Sandboxes alone. One
   * that can't be stopped is logged and left out of the result.
   */
  async sweepLeftovers(input: {
    machine: string
    liveRuns: ReadonlySet<string>
  }): Promise<string[]> {
    const listed = await this.admin.list({ machine: input.machine })
    const stopped: string[] = []
    for (const box of listed) {
      if (box.tags?.owner !== "ab-runner") continue
      if (box.tags.machine !== input.machine) continue
      const run = box.tags.run
      if (!run || input.liveRuns.has(run)) continue
      if (!ACTIVE_BOX_STATUSES.has(box.status)) continue
      try {
        await this.admin.stopAndDelete(box.name)
        stopped.push(box.name)
      } catch (error) {
        this.log(
          `leftover Sandbox ${box.name}: stop failed: ${messageOf(error)}`
        )
      }
    }
    return stopped
  }

  /**
   * Makes the run's Sandbox and its workspace. `onLimit` is called once the
   * Sandbox can't be kept alive any longer, so the run stops and says so.
   */
  async open(input: {
    run: string
    machine: string
    repo: string | null
    branch: string
    onLimit: (why: string) => void
  }): Promise<SandboxRun> {
    const { settings } = this
    if (input.repo !== null && !REPO.test(input.repo))
      throw new Error(`Invalid repository ${input.repo}`)
    if (!BRANCH.test(input.branch))
      throw new Error(`Invalid branch ${input.branch}`)
    const startedAt = this.now()
    const maxMs = settings.maxMinutes * 60_000
    let box: Box
    try {
      box = await this.create({
        name: `ab-run-${input.run}`
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, "-")
          .slice(0, 60),
        ...(settings.snapshot ? { snapshot: settings.snapshot } : {}),
        ...(settings.image ? { image: settings.image } : {}),
        timeoutMs: Math.min(LEASE_MS, maxMs),
        vcpus: settings.vcpus,
        networkPolicy: brokeredPolicy(settings.brokered),
        tags: {
          owner: "ab-runner",
          machine: input.machine,
          run: input.run,
        },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(
        /snapshot/i.test(message)
          ? `the Sandbox snapshot ${settings.snapshot ?? ""} couldn't be used (it may have expired): ${message}`
          : `the Sandbox couldn't be created: ${message}`
      )
    }
    let closed = false
    const close = async (): Promise<SandboxTime> => {
      if (closed) return { seconds: 0, activeCpuMs: 0 }
      closed = true
      clearInterval(timer)
      if (limitTimer) clearTimeout(limitTimer)
      const failed = (step: string) => (error: unknown) => {
        this.log(
          `Sandbox for run ${input.run}: ${step} failed: ${error instanceof Error ? error.message : String(error)}`
        )
        return null
      }
      const stopped = (await box
        .stop()
        .catch(
          failed("stop (it bills until its lease ends, at most 30 minutes)")
        )) as {
        activeCpuDurationMs?: unknown
        activeCpuUsageMs?: unknown
      } | null
      // Stopped, it bills nothing more; removing it keeps the project's list clean.
      await box.delete().catch(failed("delete"))
      // The stopped session reports `activeCpuDurationMs` (SDK 5.4).
      const cpu = stopped?.activeCpuDurationMs ?? stopped?.activeCpuUsageMs
      return {
        seconds: Math.max(0, Math.round((this.now() - startedAt) / 1000)),
        activeCpuMs:
          typeof cpu === "number" && Number.isFinite(cpu) && cpu > 0
            ? Math.round(cpu)
            : 0,
      }
    }
    // Keep the Sandbox alive while the run lives, up to the declared maximum.
    // A short maximum checks more often, so its last lease isn't cut at the first tick.
    const checkMs = Math.min(CHECK_MS, Math.max(30_000, Math.floor(maxMs / 5)))
    let limited = false
    let limitTimer: ReturnType<typeof setTimeout> | undefined
    const timer = setInterval(() => {
      const expires = box.expiresAt?.getTime()
      if (closed || limited || expires === undefined) return
      if (expires - this.now() > 2 * checkMs) return
      const left = startedAt + maxMs - expires
      const stop = (why: string) => {
        limited = true
        input.onLimit(why)
      }
      if (left <= 0) {
        // The last lease ends at the limit: stop the run a minute before it, not now.
        limited = true
        limitTimer = setTimeout(
          () =>
            input.onLimit(
              `the Sandbox reached its ${settings.maxMinutes}-minute limit`
            ),
          Math.max(0, startedAt + maxMs - this.now() - LIMIT_NOTICE_MS)
        )
        limitTimer.unref?.()
        return
      }
      box
        .extendTimeout(Math.min(LEASE_MS, left))
        .catch((error) =>
          stop(
            `the Sandbox couldn't be kept alive: ${error instanceof Error ? error.message : String(error)}`
          )
        )
    }, checkMs)
    timer.unref?.()

    try {
      const tools = await box.runCommand({
        cmd: "sh",
        args: ["-c", TOOLS],
        sudo: true,
        detached: true,
      })
      if ((await tools.wait()).exitCode !== 0)
        throw new Error("installing the Vercel CLI in the Sandbox failed")
      const command = input.repo
        ? await box.runCommand({
            cmd: "sh",
            args: ["-c", CLONE],
            env: {
              ...boxEnv({}, settings.brokered),
              AB_REPO: input.repo,
              AB_DIR: BOX_WORKSPACE,
              AB_BRANCH: input.branch,
              AB_GIT_NAME: settings.gitName,
              AB_GIT_EMAIL: settings.gitEmail,
            },
            detached: true,
          })
        : await box.runCommand({
            cmd: "mkdir",
            args: ["-p", BOX_WORKSPACE],
            detached: true,
          })
      const { exitCode } = await command.wait()
      if (exitCode !== 0)
        throw new Error(
          input.repo
            ? `cloning ${input.repo} in the Sandbox failed (exit ${exitCode})`
            : `making the Sandbox workspace failed (exit ${exitCode})`
        )
    } catch (error) {
      await close()
      throw error
    }

    return {
      name: box.name,
      workspace: BOX_WORKSPACE,
      spawn: (command, args, env, harness) => {
        const login =
          harness === "claude" && !settings.brokered.anthropic
            ? settings.claudeLogin
            : undefined
        const vars = boxEnv(env, settings.brokered, login)
        assertNoSecrets(vars, settings.brokered, login)
        let started: Promise<BoxCommand> | undefined
        const lazy: BoxCommand = {
          writeStdin: async (data) => (await run()).writeStdin(data),
          closeStdin: async () => (await run()).closeStdin(),
          logs: () => ({
            async *[Symbol.asyncIterator]() {
              yield* (await run()).logs()
            },
          }),
          wait: async () => (await run()).wait(),
          kill: async (signal) => (await run()).kill(signal),
        }
        const run = () =>
          (started ??= box.runCommand({
            cmd: command,
            args,
            cwd: BOX_WORKSPACE,
            env: vars as Record<string, string>,
            detached: true,
            stdin: true,
          }))
        return new SandboxChild(lazy)
      },
      handoffScripts: async () => {
        try {
          const cat = await box.runCommand({
            cmd: "cat",
            args: [`${BOX_WORKSPACE}/package.json`],
            detached: true,
          })
          let text = ""
          for await (const line of cat.logs())
            if (line.stream === "stdout") text += line.data
          if ((await cat.wait()).exitCode !== 0) return false
          const scripts = JSON.parse(text).scripts
          return Boolean(scripts?.handoff && scripts?.review)
        } catch {
          return false
        }
      },
      close,
    }
  }
}
