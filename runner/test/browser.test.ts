import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import {
  browserDir,
  browserEnvironment,
  removeBrowserDir,
} from "../src/browser"
import { makeRunTmp, removeRunTmp } from "../src/teardown"

const A = "r_00000000aa"
const B = "r_00000000bb"

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "browser-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, "root")
  const host = join(dir, "host")
  mkdirSync(root)
  mkdirSync(host)
  // The real agent-browser, as far as the shim can tell.
  writeFileSync(join(host, "agent-browser"), '#!/bin/sh\necho "$TMPDIR|$*"\n', {
    mode: 0o700,
  })
  const logDir = join(dir, "logs")
  const run = (id: string) => {
    const tmp = makeRunTmp(logDir, id)
    const vars = browserEnvironment(tmp, id, root)
    const agentBrowser = (...args: string[]) =>
      spawnSync(join(tmp, "bin", "agent-browser"), args, {
        env: {
          ...process.env,
          ...vars,
          AGENT_BOARD_HOST_PATH: host + ":" + process.env.PATH,
        },
        encoding: "utf8",
      })
    return { tmp, vars, agentBrowser }
  }
  return { root, logDir, run }
}

describe("browser state per run (AB-134)", () => {
  it("keeps the daemon, Chrome's config and Chrome's temp files in the run's own short folder", () => {
    const { root, run } = setup()
    const { vars, agentBrowser } = run(A)
    const dir = browserDir(A, root)
    expect(vars).toEqual({
      AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
      CHROME_CONFIG_HOME: join(dir, "config"),
      AGENT_BROWSER_ARGS: "--no-sandbox",
    })
    const result = agentBrowser("open", "http://127.0.0.1:3134")
    expect(result.stderr).toBe("")
    expect(result.stdout).toBe(`${dir}|open http://127.0.0.1:3134\n`)
    expect(existsSync(dir)).toBe(true)
  })

  it("leaves room for Chrome's singleton socket under the real folder", () => {
    // Chrome: <TMPDIR>/org.chromium.Chromium.XXXXXX/SingletonSocket, < 108 bytes.
    const socket = join(
      browserDir(A),
      "org.chromium.Chromium.XXXXXX",
      "SingletonSocket"
    )
    expect(socket.length).toBeLessThan(108)
  })

  it("gives two runs different daemons and sessions", () => {
    const { run } = setup()
    const a = run(A).vars
    const b = run(B).vars
    expect(a.AGENT_BROWSER_SOCKET_DIR).not.toBe(b.AGENT_BROWSER_SOCKET_DIR)
    expect(a.CHROME_CONFIG_HOME).not.toBe(b.CHROME_CONFIG_HOME)
  })

  it("refuses a folder that is a link it didn't make", () => {
    const { root, run } = setup()
    const { agentBrowser } = run(A)
    const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"))
    onTestFinished(() => rmSync(elsewhere, { recursive: true, force: true }))
    symlinkSync(elsewhere, browserDir(A, root))
    const result = agentBrowser("open", "about:blank")
    expect(result.status).toBe(2)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("not this run's own folder")
  })

  it("sets nothing for an id that isn't a run's", () => {
    const { root, logDir } = setup()
    const tmp = makeRunTmp(logDir, "r_0123456789")
    expect(browserEnvironment(tmp, "x'; rm -rf ~; '", root)).toEqual({})
    expect(existsSync(join(tmp, "bin", "agent-browser"))).toBe(false)
  })

  it("goes with the run's TMPDIR at teardown, without following a link", () => {
    const { root, logDir, run } = setup()
    run(A).agentBrowser("open", "about:blank")
    writeFileSync(join(browserDir(A, root), "state"), "x")
    expect(removeRunTmp(logDir, A, root)).toBe(true)
    expect(existsSync(browserDir(A, root))).toBe(false)

    const kept = mkdtempSync(join(tmpdir(), "kept-"))
    onTestFinished(() => rmSync(kept, { recursive: true, force: true }))
    writeFileSync(join(kept, "file"), "x")
    symlinkSync(kept, browserDir(B, root))
    expect(removeBrowserDir(B, root)).toBe(false)
    expect(existsSync(join(kept, "file"))).toBe(true)
  })
})
