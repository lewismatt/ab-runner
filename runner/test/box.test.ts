import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { boxArgs, writableDirs } from "../src/harness/box"
import { bwrapPath } from "../src/harness/shared"
import { codexAdapter } from "../src/harness/codex"
import { signInCheck } from "../src/sign-ins"

const HOME = "/home/agent"
const LOGS = `${HOME}/.local/state/ab-runner/runs`
const RUN = {
  worktree: `${HOME}/repos/demo.wt/codex/ab-1-demo`,
  gitDir: `${HOME}/repos/demo/.git`,
  home: HOME,
  tmp: `${LOGS}/tmp/r_0123456789`,
  runner: LOGS,
}

describe("what a boxed run may write (AB-101)", () => {
  it("lists only the harness's folders, never all of ~/.local/state", () => {
    for (const login of [".codex", ".grok"] as const)
      expect(writableDirs(login, RUN, () => true)).toEqual([
        RUN.worktree,
        RUN.gitDir,
        RUN.tmp,
        `${HOME}/${login}`,
        `${HOME}/.config/board`,
        `${HOME}/.local/share/com.vercel.cli`,
        `${HOME}/.local/share/pnpm`,
        `${HOME}/.local/state/pnpm`,
        `${HOME}/.cache`,
      ])
    expect(writableDirs(".codex", RUN, () => true)).not.toContain(
      `${HOME}/.local/state`
    )
    // Antigravity also writes its project config under ~/.gemini/config
    // (AB-124), but never all of ~/.gemini.
    const antigravity = writableDirs(
      [".gemini/antigravity-cli", ".gemini/config"],
      RUN,
      () => true
    )
    expect(antigravity).toContain(`${HOME}/.gemini/antigravity-cli`)
    expect(antigravity).toContain(`${HOME}/.gemini/config`)
    expect(antigravity).not.toContain(`${HOME}/.gemini`)
  })

  it("hides the runner's logs and ledgers behind a read-only tmpfs, with only the run's TMPDIR bound back", () => {
    const config = `${HOME}/.config/ab-runner`
    const args = boxArgs(
      RUN,
      writableDirs(".codex", RUN, () => true),
      () => true
    )
    const configAt = args.indexOf(config)
    expect(args.slice(configAt - 1, configAt + 3)).toEqual([
      "--tmpfs",
      config,
      "--remount-ro",
      config,
    ])
    const logsAt = args.indexOf(LOGS)
    expect(args.slice(logsAt - 1)).toEqual([
      "--tmpfs",
      LOGS,
      "--bind",
      RUN.tmp,
      RUN.tmp,
      "--remount-ro",
      LOGS,
      "--chdir",
      RUN.worktree,
      "--",
    ])
    // The TMPDIR is bound only after the tmpfs that would cover it.
    expect(args.filter((a) => a === RUN.tmp)).toHaveLength(2)
  })

  it("hides the runner's folder even inside a writable one", () => {
    const run = { ...RUN, runner: `${HOME}/.cache/runner`, tmp: undefined }
    const exists = (p: string) => p !== `${HOME}/.config/ab-runner`
    const args = boxArgs(run, writableDirs(".codex", run, exists), exists)
    const tmpfsAt = args.indexOf(run.runner) - 1
    expect(args[tmpfsAt]).toBe("--tmpfs")
    expect(tmpfsAt).toBeGreaterThan(args.indexOf(`${HOME}/.cache`))
    expect(args).toContain("--remount-ro")
  })

  it("keeps the clone's hooks, config and info read-only, and hides the runner's configuration (AB-139)", () => {
    const args = boxArgs(
      RUN,
      writableDirs(".codex", RUN, () => true),
      () => true
    )
    const gitBind = args.lastIndexOf(RUN.gitDir)
    for (const part of ["hooks", "config", "info"]) {
      const path = `${RUN.gitDir}/${part}`
      const at = args.indexOf(path)
      // Bound read-only after, so over, the writable git directory.
      expect(args.slice(at - 1, at + 2)).toEqual(["--ro-bind", path, path])
      expect(at).toBeGreaterThan(gitBind)
    }
    const config = `${HOME}/.config/ab-runner`
    const at = args.indexOf(config)
    expect(args.slice(at - 1, at + 3)).toEqual([
      "--tmpfs",
      config,
      "--remount-ro",
      config,
    ])
  })

  it("locks only what exists, and nothing when the git directory isn't writable", () => {
    const missing = (p: string) =>
      !p.endsWith("/info") && !p.endsWith("ab-runner")
    const args = boxArgs(RUN, [RUN.worktree, RUN.gitDir], missing)
    expect(args).toContain(`${RUN.gitDir}/hooks`)
    expect(args).not.toContain(`${RUN.gitDir}/info`)
    expect(args).not.toContain(`${HOME}/.config/ab-runner`)
    const readOnly = boxArgs(RUN, [RUN.worktree], () => true)
    expect(readOnly).not.toContain(`${RUN.gitDir}/hooks`)
  })

  it("hides nothing when no runner folder is named (the usage probe)", () => {
    const run = { worktree: HOME, gitDir: `${HOME}/.codex`, home: HOME }
    const missingConfig = (p: string) => p !== `${HOME}/.config/ab-runner`
    const args = boxArgs(run, [`${HOME}/.codex`], missingConfig)
    expect(args).not.toContain("--remount-ro")
    expect(args.filter((a) => a === "--tmpfs")).toEqual(["--tmpfs"])

    // When the runner config exists on the host, the probe still hides it.
    const withConfig = boxArgs(run, [`${HOME}/.codex`], () => true)
    const config = `${HOME}/.config/ab-runner`
    const at = withConfig.indexOf(config)
    expect(withConfig.slice(at - 1, at + 3)).toEqual([
      "--tmpfs",
      config,
      "--remount-ro",
      config,
    ])
  })
})

// The same box, run by the real bubblewrap where it can run (linux1, most
// Linux desktops). Folders live under the home, not /tmp: the box has its own /tmp.
const bwrap =
  spawnSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", "true"]).status === 0

describe.skipIf(!bwrap)("the box under bubblewrap (AB-101)", () => {
  const root = bwrap
    ? mkdtempSync(join(homedir(), ".ab-101-box-"))
    : "/nonexistent"
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const logs = join(home, ".local/state/ab-runner/runs")
  const run = {
    worktree: join(root, "wt"),
    gitDir: join(root, "git"),
    home,
    tmp: join(logs, "tmp/r_0123456789"),
    runner: logs,
  }
  if (bwrap) {
    for (const dir of [
      run.worktree,
      run.gitDir,
      run.tmp,
      join(home, ".codex"),
      join(home, ".local/state/pnpm"),
    ])
      mkdirSync(dir, { recursive: true })
    writeFileSync(join(logs, "r_0000000000.jsonl"), "{}\n")
    for (const dir of ["hooks", "info"])
      mkdirSync(join(run.gitDir, dir), { recursive: true })
    writeFileSync(join(run.gitDir, "config"), "[core]\n")
    mkdirSync(join(home, ".config/ab-runner"), { recursive: true })
    writeFileSync(join(home, ".config/ab-runner/env"), "RUNNER_BLOB_TOKEN=x\n")
  }
  const sh = (script: string) =>
    spawnSync(
      "/usr/bin/bwrap",
      [...boxArgs(run, writableDirs(".codex", run)), "sh", "-c", script],
      { encoding: "utf8" }
    ).status

  it("writes the worktree, the run's TMPDIR, the harness folder and pnpm's state", () => {
    for (const dir of [
      run.worktree,
      run.tmp,
      join(home, ".codex"),
      join(home, ".local/state/pnpm"),
    ])
      expect(sh(`touch '${dir}/ok'`), dir).toBe(0)
    expect(existsSync(join(run.tmp, "ok"))).toBe(true)
  })

  it("can commit into the git directory but can't plant hooks or change its config (AB-139)", () => {
    expect(
      sh(
        `mkdir -p '${run.gitDir}/objects/ab' && touch '${run.gitDir}/objects/ab/ok'`
      )
    ).toBe(0)
    expect(sh(`touch '${run.gitDir}/hooks/post-checkout'`)).not.toBe(0)
    expect(sh(`echo x >> '${run.gitDir}/config'`)).not.toBe(0)
    expect(sh(`cat '${home}/.config/ab-runner/env'`)).not.toBe(0)
    expect(existsSync(join(run.gitDir, "hooks/post-checkout"))).toBe(false)
  })

  it("can't read or change the runner's logs and ledgers, or write the rest of ~/.local/state", () => {
    expect(sh(`cat '${logs}/r_0000000000.jsonl'`)).not.toBe(0)
    expect(sh(`touch '${logs}/r_0000000000.jsonl'`)).not.toBe(0)
    expect(sh(`mkdir '${logs}/worktrees'`)).not.toBe(0)
    expect(sh(`touch '${home}/.local/state/x'`)).not.toBe(0)
    expect(existsSync(join(logs, "worktrees"))).toBe(false)
  })

  it("checks sign-ins as the run has them: read-only logins, no runner logs, a board sign-in it can refresh (ABR-35)", async () => {
    const bin = join(home, "bin")
    const cli = join(home, ".local/share/com.vercel.cli")
    for (const dir of [bin, cli, join(home, ".config/gh")])
      mkdirSync(dir, { recursive: true })
    writeFileSync(join(home, ".config/gh/hosts.yml"), "fake login")
    const tool = (name: string, script: string) =>
      writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 })
    tool(
      "gh",
      `[ "$1" = --version ] && exit 0
[ -r "$HOME/.config/gh/hosts.yml" ] || exit 1
[ ! -w "$HOME/.config/gh/hosts.yml" ] || exit 1
[ ! -e "$HOME/.local/state/ab-runner/runs/r_0000000000.jsonl" ]`
    )
    tool("vercel", `echo x > "$HOME/.local/share/com.vercel.cli/auth"`)
    tool("codex", `echo x > "$HOME/.codex/refreshed"`)
    const check = signInCheck({
      env: {
        HOME: home,
        PATH: `${bin}:/usr/bin:/bin`,
        RUNNER_TEAM: "example-team",
      },
      logDir: logs,
    })
    expect(await check({ ...codexAdapter(), bwrap: "/usr/bin/bwrap" })).toEqual(
      { ok: true }
    )
  })
})

describe("portable mode is always unboxed (ABR-10)", () => {
  it("skips bubblewrap when RUNNER_PORTABLE=on, even if it is installed", () => {
    // The image installs bubblewrap, but Docker's default seccomp/AppArmor
    // profiles refuse its user namespace; portable mode must not invoke it.
    expect(bwrapPath({ RUNNER_PORTABLE: "on" }, () => true)).toBe("")
    expect(bwrapPath({ RUNNER_PORTABLE: "on" }, () => false)).toBe("")
  })

  it("uses bubblewrap outside portable mode", () => {
    expect(bwrapPath({ RUNNER_PORTABLE: "off" }, () => true)).toBe(
      "/usr/bin/bwrap"
    )
    expect(bwrapPath({}, () => true)).toBe("/usr/bin/bwrap")
  })
})
