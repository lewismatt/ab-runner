import { spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { procTable } from "../src/teardown"
import {
  RUN,
  type World,
  registerRunnerCleanup,
  replies,
  requestRun,
  setup,
  thread,
  until,
} from "./helpers/runner-world"

registerRunnerCleanup()

// Process teardown scans /proc/<pid>/environ and /proc/<pid>/exe (Linux).
// Skip on hosts or containers where /proc isn't readable, the way box.test.ts skips without bwrap.
const canScanProc = procTable()
  .list()
  .some((p) => p.pid === process.pid)

describe.skipIf(!canScanProc)("cleaning up after a run (AB-86)", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
    } catch {
      return false
    }
    // In containers without an init reaper (PID 1), a killed detached grandchild
    // stays as a zombie ('Z') so kill(pid, 0) still succeeds even though it's dead.
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      const state = stat.slice(
        stat.lastIndexOf(")") + 2,
        stat.lastIndexOf(")") + 3
      )
      if (state === "Z" || state === "X") return false
    } catch {
      return false
    }
    return true
  }
  const listening = (port: number) =>
    new Promise<boolean>((resolve) => {
      const socket = connect(port, "127.0.0.1")
      socket.on("connect", () => (socket.destroy(), resolve(true)))
      socket.on("error", () => resolve(false))
    })
  /** A process outside any run, or naming `run`, that lives until killed. */
  const stray = (run?: string) => {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1e3)"],
      {
        detached: true,
        stdio: "ignore",
        env: {
          PATH: process.env.PATH ?? "",
          ...(run ? { AGENT_BOARD_RUN: run } : {}),
        } as unknown as NodeJS.ProcessEnv,
      }
    )
    child.unref()
    strays.push(child.pid!)
    return child.pid!
  }
  const strays: number[] = []
  afterEach(() => {
    for (const pid of strays.splice(0))
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // gone
      }
  })

  async function runLeavingAServer(
    mode: "exit" | "silent",
    env: Record<string, string> = {},
    idleMs?: number
  ) {
    const dirFile = mkdtempSync(join(tmpdir(), "runner-bg-"))
    const bg = join(dirFile, "server.json")
    const w = await setup({
      mode,
      idleMs,
      env: { FAKE_BACKGROUND: bg, ...env },
    })
    await w.runner.handle(await requestRun(w))
    const server = await until(async () =>
      existsSync(bg)
        ? (JSON.parse(readFileSync(bg, "utf8")) as {
            pid: number
            port: number
            listening: boolean
            scratch: string | null
          })
        : undefined
    )
    strays.push(server.pid)
    // The fake CLI connected to it before it went on: probing here would race
    // the run's own teardown.
    expect(server.listening).toBe(true)
    expect(server.scratch).toBe(join(w.dir, "logs", "tmp", RUN, "scratch.txt"))
    return { w, server }
  }

  async function expectCleaned(
    w: World,
    server: { pid: number; port: number },
    status: string
  ) {
    await w.runner.idle()
    expect(alive(server.pid)).toBe(false)
    expect(await listening(server.port)).toBe(false)
    expect(existsSync(join(w.dir, "logs", "tmp", RUN))).toBe(false)
    const [session] = replies(await thread(w), "session")
    expect(session.labels.status).toBe(status)
    expect(session.text).toContain(
      "Cleaned up: stopped 1 process it left running"
    )
  }

  it("stops a server the agent left running, frees its port and removes its scratch when the run finishes", async () => {
    const { w, server } = await runLeavingAServer("exit")
    const env = JSON.parse(readFileSync(join(w.dir, "env.json"), "utf8"))
    expect(env.AGENT_BOARD_RUN).toBe(RUN)
    expect(env.TMPDIR).toBe(join(w.dir, "logs", "tmp", RUN))
    // Its own browser daemon and Chrome state (AB-134).
    expect(env.AGENT_BROWSER_SOCKET_DIR).toBe(`/tmp/agent-board-${RUN}/sockets`)
    expect(env.CHROME_CONFIG_HOME).toBe(`/tmp/agent-board-${RUN}/config`)
    expect(env.AGENT_BROWSER_ARGS).toBe("--no-sandbox")
    expect(env.PATH.split(":")[0]).toBe(join(env.TMPDIR, "bin"))
    await expectCleaned(w, server, "finished")
  })

  it("does the same when the run fails", async () => {
    const { w, server } = await runLeavingAServer("exit", {
      FAKE_EXIT_CODE: "3",
    })
    await expectCleaned(w, server, "failed")
  })

  it("does the same when the run is stopped", async () => {
    const { w, server } = await runLeavingAServer("silent")
    await w.runner.stop("test stop")
    await expectCleaned(w, server, "stopped")
  })

  it("never touches a process of another run, or one outside any run", async () => {
    const other = stray("r_00000000ff")
    const person = stray()
    const { w, server } = await runLeavingAServer("exit")
    await expectCleaned(w, server, "finished")
    await w.runner.tidyWorktrees()
    expect(alive(other)).toBe(true)
    expect(alive(person)).toBe(true)
  })

  it("sweeps what runs it no longer tracks left: their processes and scratch, never a live run's", async () => {
    const w = await setup({ mode: "gate" })
    const logs = join(w.dir, "logs")
    // A run from before a crash: its log is here, its server still up, its TMPDIR left.
    mkdirSync(join(logs, "tmp", "r_00000000aa"), { recursive: true })
    writeFileSync(join(logs, "r_00000000aa.jsonl"), "")
    const crashed = stray("r_00000000aa")
    // A run this runner never made (another runner's, or a person's shell).
    const foreign = stray("r_00000000bb")
    // A run live now.
    await w.runner.handle(await requestRun(w))
    await until(async () => existsSync(join(logs, "tmp", RUN)))
    const live = stray(RUN)

    await w.runner.tidyWorktrees()
    await until(async () => !alive(crashed))
    expect(existsSync(join(logs, "tmp", "r_00000000aa"))).toBe(false)
    expect(alive(foreign)).toBe(true)
    expect(alive(live)).toBe(true)
    expect(existsSync(join(logs, "tmp", RUN))).toBe(true)

    await w.runner.stop()
    await until(async () => !alive(live)) // a test's own child is reaped a moment later
  })
})

describe("pruning the package store (AB-86)", () => {
  it("starts runs again when a prune hangs past its timeout", async () => {
    const logs: string[] = []
    let calls = 0
    const w = await setup({
      mode: "exit",
      runner: {
        pruneStore: () => (calls++, new Promise(() => {})), // never ends
        pruneTimeoutMs: 300,
        log: (line) => void logs.push(line),
      },
    })
    const pruning = w.runner.maintain()
    expect(calls).toBe(1)
    await w.runner.handle(await requestRun(w))
    await new Promise((r) => setTimeout(r, 100))
    // Held while the prune runs…
    expect(existsSync(join(w.dir, "env.json"))).toBe(false)
    await pruning
    // …and started once it gave up on it.
    await until(async () => existsSync(join(w.dir, "env.json")))
    expect(logs.some((l) => l.includes("pnpm store took over"))).toBe(true)
    await w.runner.idle()
  })

  it("prunes at most once a day, restarts included", async () => {
    let now = new Date("2026-12-16T00:00:00Z")
    let calls = 0
    const w = await setup({
      mode: "exit",
      runner: {
        pruneStore: async () => (calls++, { code: 0, output: "" }),
        now: () => now,
        log: () => {},
      },
    })
    await w.runner.maintain()
    await w.runner.maintain()
    expect(calls).toBe(1)
    // A restarted runner reads when the last prune was.
    const again = w.newRunner()
    now = new Date("2026-12-16T12:00:00Z")
    await again.maintain()
    expect(calls).toBe(1)
    now = new Date("2026-12-17T00:00:01Z")
    await again.maintain()
    expect(calls).toBe(2)
  })
})
