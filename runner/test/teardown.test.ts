import { spawnSync } from "node:child_process"
import { dockerEnvironment } from "../src/docker"
import {
  readFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import { recordWorktree } from "../src/cleanup"
import { execWithTimeout, type Exec } from "../src/exec"
import { writableDirs } from "../src/harness/box"
import {
  teardown,
  makeRunTmp,
  runProcesses,
  stopRunProcesses,
  sweepLeftovers,
  teardownWords,
  type ProcessTable,
} from "../src/teardown"

/** A process table in memory: `kill` with SIGTERM ends a process unless it's stubborn. */
function fakeTable(
  procs: { pid: number; run?: string; stubborn?: boolean }[]
): ProcessTable & { signals: string[] } {
  const live = new Map(procs.map((p) => [p.pid, p]))
  const signals: string[] = []
  return {
    signals,
    list: () =>
      [...live.values()].map((p) => ({
        pid: p.pid,
        environ: `PATH=/bin\0${p.run ? `AGENT_BOARD_RUN=${p.run}\0` : ""}`,
        cmdline: `node\0server-${p.pid}.js\0`,
      })),
    kill(pid, signal) {
      const p = live.get(pid)
      if (!p) throw new Error("ESRCH")
      if (signal === 0) return
      signals.push(`${pid}:${signal}`)
      if (signal === "SIGKILL" || !p.stubborn) live.delete(pid)
    },
  }
}

describe("finding and stopping a run's processes (AB-86)", () => {
  it("finds processes by AGENT_BOARD_RUN, never the runner itself or a malformed id", () => {
    const table = fakeTable([
      { pid: 10, run: "r_0123456789" },
      { pid: 11, run: "not-a-run" },
      { pid: 12 },
      { pid: 13, run: "r_0123456789" },
    ])
    expect(runProcesses(table, 13).map((p) => p.pid)).toEqual([10])
  })

  it("sends SIGTERM, then SIGKILL to what's still there after the grace", async () => {
    const table = fakeTable([
      { pid: 20, run: "r_00000000aa" },
      { pid: 21, run: "r_00000000aa", stubborn: true },
      { pid: 22, run: "r_00000000bb" },
    ])
    const stopped = await stopRunProcesses((run) => run === "r_00000000aa", {
      table,
      graceMs: 50,
    })
    expect(stopped.map((p) => p.pid)).toEqual([20, 21])
    expect(table.signals).toEqual(["20:SIGTERM", "21:SIGTERM", "21:SIGKILL"])
    expect(table.list().map((p) => p.pid)).toEqual([22])
  })

  it("rescans after TERM and KILL and never logs a sensitive argument", async () => {
    let pid = 123
    const table: ProcessTable = {
      list: () =>
        pid
          ? [
              {
                pid,
                environ: "AGENT_BOARD_RUN=r_00000000aa",
                cmdline: "/usr/bin/node\0--token=dummy-secret",
              },
            ]
          : [],
      kill: (_, signal) => {
        pid = signal === "SIGTERM" ? 456 : pid === 456 ? 789 : 0
      },
    }
    const stopped = await stopRunProcesses(() => true, { table, graceMs: 1 })
    expect(stopped.map((p) => p.pid)).toEqual([123, 456, 789])
    expect(stopped.every((p) => p.command === "node")).toBe(true)
    expect(table.list()).toEqual([])
  })

  it("says what it cleaned up in a line, or nothing", () => {
    expect(teardownWords({ processes: [], tmp: true, containers: [] })).toBe("")
    expect(
      teardownWords({
        processes: [
          { pid: 1, run: "r_0123456789", command: "/usr/bin/node next dev" },
          { pid: 2, run: "r_0123456789", command: "/usr/bin/node board" },
        ],
        tmp: true,
        containers: ["container db"],
      })
    ).toBe(
      "Cleaned up: stopped 2 processes it left running (node); removed container db."
    )
  })

  it("lets a boxed harness write the run's TMPDIR", () => {
    const run = { worktree: "/w", gitDir: "/g", home: "/h", tmp: "/t" }
    expect(writableDirs(".codex", run, () => true)).toContain("/t")
  })
})

describe("containers (AB-86)", () => {
  const id = "r_00000000ab"
  const setup = () => {
    const logDir = mkdtempSync(join(tmpdir(), "ownership-"))
    onTestFinished(() => rmSync(logDir, { recursive: true, force: true }))
    const tmp = makeRunTmp(logDir, id)
    const host = join(logDir, "host")
    mkdirSync(host)
    writeFileSync(join(host, "docker"), '#!/bin/sh\necho "$@"\n', {
      mode: 0o700,
    })
    const env = {
      ...process.env,
      ...dockerEnvironment(tmp, host + ":" + process.env.PATH),
    }
    const docker = (...args: string[]) =>
      spawnSync("docker", args, { env, encoding: "utf8" })
    const owner = readFileSync(join(tmp, "docker-owner"), "utf8")
    const calls: string[][] = []
    const exec: Exec = async (_, args) => {
      calls.push(args)
      const [kind, action] = args
      if (action === "ls")
        return {
          code: 0,
          output:
            kind === "container" ? "mountless\nexisting" : "owned\nmanual",
        }
      if (action === "inspect")
        return {
          code: 0,
          output: ["owned", "mountless"].includes(args.at(-1)!)
            ? owner
            : "foreign",
        }
      return { code: 0, output: "" }
    }
    return { logDir, tmp, docker, owner, calls, exec }
  }

  it("never queries Docker after failed preparation without a run receipt", async () => {
    const { logDir, exec, calls } = setup()
    await teardown({ exec, table: fakeTable([]) })({
      id: "r_00000000ff",
      logDir,
    })
    expect(calls).toEqual([])
  })

  it("allows listing and inspecting volumes without recording cleanup", () => {
    const { docker, tmp } = setup()
    for (const args of [["ls"], ["inspect", "existing"]]) {
      const result = docker("volume", ...args)
      expect(result.status).toBe(0)
      expect(result.stdout.trim()).toBe(["volume", ...args].join(" "))
    }
    expect(existsSync(join(tmp, "docker-pending"))).toBe(false)
  })

  it("refuses volume creation, mounts and cache growth", () => {
    const { docker, tmp } = setup()
    for (const args of [
      ["volume", "create"],
      ["volume", "create", "scratch"],
      ["run", "--mount", "type=volume,src=scratch,dst=/data", "db"],
      ["create", "--volume=scratch:/data", "db"],
      ["run", "-v", "/host:/data", "db"],
      ["container", "run", "-dv", "/host:/data", "db"],
      ["pull", "db"],
      ["build", "."],
      ["run", "--pull=always", "db"],
      ["compose", "up"],
    ]) {
      const result = docker(...args)
      expect(result.status, args.join(" ")).toBe(2)
      expect(result.stdout).toBe("")
    }
    expect(existsSync(join(tmp, "docker-pending"))).toBe(false)
  })

  it("labels mountless runs and cleans up owned resources, including older volumes", async () => {
    const { logDir, docker, owner, calls, exec } = setup()
    const run = docker("run", "-d", "db")
    expect(run.status).toBe(0)
    expect(run.stdout.trim()).toBe(
      `run --pull=never --label agent-board.owner=${owner} -d db`
    )
    const result = await teardown({ exec, table: fakeTable([]) })({
      id,
      logDir,
    })
    expect(result.containers).toEqual(["container mountless", "volume owned"])
    expect(calls.filter((c) => c[1] === "rm")).toEqual([
      ["container", "rm", "-f", "-v", "mountless"],
      ["volume", "rm", "owned"],
    ])
  })

  it("retries after daemon failure even when a dirty checkout is retained and reused by a live run", async () => {
    const { logDir, tmp, docker, exec } = setup()
    docker("create", "db")
    const wt = join(logDir, "demo.wt", "codex", "ab-86")
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wt, "dirty"), "keep")
    const sweep = (client: Exec) =>
      sweepLeftovers({
        exec: client,
        logDir,
        reposDir: logDir,
        table: fakeTable([]),
        liveRuns: () => new Set(["r_00000000ff"]),
        liveWorktrees: () => [wt],
      })
    expect(
      (await sweep(async () => ({ code: 1, output: "" }))).pending
    ).toEqual([id])
    expect(existsSync(tmp)).toBe(true)
    expect((await sweep(exec)).containers).toEqual([
      "container mountless",
      "volume owned",
    ])
    expect(existsSync(tmp)).toBe(false)
    expect(readFileSync(join(wt, "dirty"), "utf8")).toBe("keep")
  })
  it("gives up on a hung Docker client and keeps the receipt for the sweep", async () => {
    const { logDir, tmp, docker } = setup()
    docker("create", "db")
    // A `docker` that never answers, as a hung daemon's client does.
    const hung = join(logDir, "hung")
    mkdirSync(hung)
    writeFileSync(join(hung, "docker"), "#!/bin/sh\nexec sleep 30\n", {
      mode: 0o700,
    })
    const path = process.env.PATH
    process.env.PATH = hung + ":" + path
    const started = Date.now()
    try {
      await expect(
        teardown({ exec: execWithTimeout(200), table: fakeTable([]) })({
          id,
          logDir,
        })
      ).rejects.toThrow("Docker cleanup incomplete")
    } finally {
      process.env.PATH = path
    }
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(existsSync(join(tmp, "docker-pending"))).toBe(true)
  })
})

describe("the sweep (AB-86)", () => {
  it("reports worktrees in the D17 layout the runner didn't make, and leaves them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teardown-"))
    const repos = join(dir, "repos")
    const logDir = join(dir, "logs")
    const clone = join(repos, "demo")
    const mine = join(`${clone}.wt`, "claude", "dm-7-mine")
    const byHand = join(`${clone}.wt`, "codex", "dm-8-by-hand")
    for (const p of [join(clone, ".git"), mine, byHand])
      mkdirSync(p, { recursive: true })
    recordWorktree(logDir, {
      path: mine,
      clone,
      branch: "dm-7-mine",
      harness: "claude",
      taskId: "t1",
    })
    writeFileSync(join(byHand, "file"), "")
    const result = await sweepLeftovers({
      logDir,
      reposDir: repos,
      liveRuns: () => new Set(),
      liveWorktrees: () => [],
      table: fakeTable([]),
    })
    expect(result.untracked).toEqual([byHand])
    expect(result.processes).toEqual([])
  })
})
