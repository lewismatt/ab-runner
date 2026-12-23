import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  checkEnvironment,
  formatEnvironmentReport,
  harnessesArg,
  sandboxTimeWarning,
  socketHealth,
} from "../src/check"

function allOk() {
  return async () => true
}

const okDeps = {
  succeeds: allOk(),
  exists: () => true,
  hasDirEntries: () => true,
  checkout: "/home/agent/ab-runner",
}

describe("checkEnvironment (AB-137)", () => {
  it("reports every standard tool ok when installed and signed in", async () => {
    const report = await checkEnvironment(
      { HOME: "/home/agent", RUNNER_TEAM: "example-team" },
      okDeps
    )
    expect(report.ok).toBe(true)
    const names = report.results.map((r) => r.name)
    for (const expected of [
      "node",
      "pnpm",
      "git",
      "board",
      "gh",
      "agent-browser",
      "bwrap",
      "claude",
      "codex",
      "antigravity",
      "docker",
      "d20-bypass",
    ]) {
      expect(names).toContain(expected)
    }
    expect(names).not.toContain("grok")
    expect(report.results.every((r) => r.status === "ok")).toBe(true)
    expect(formatEnvironmentReport(report)).toContain(
      "All required tools and sign-ins are ready."
    )
  })

  it("checks grok only when RUNNER_HARNESSES enables it", async () => {
    const report = await checkEnvironment(
      {
        HOME: "/home/agent",
        RUNNER_TEAM: "example-team",
        RUNNER_HARNESSES: "claude,grok",
      },
      okDeps
    )
    expect(report.ok).toBe(true)
    const names = report.results.map((r) => r.name)
    expect(names).toContain("grok")
    expect(names).toContain("claude")
    expect(names).not.toContain("gemini")
  })

  it("requires only claude by default, like the runner, and reports the rest as optional", async () => {
    const onlyClaude = {
      ...okDeps,
      succeeds: async (cmd: string) =>
        !["codex", "agy", "/usr/bin/bwrap"].includes(cmd),
    }
    const report = await checkEnvironment(
      { HOME: "/home/agent", RUNNER_TEAM: "example-team" },
      onlyClaude
    )
    expect(report.ok).toBe(true)
    const byName = Object.fromEntries(report.results.map((r) => [r.name, r]))
    expect(byName.claude?.required).toBe(true)
    for (const name of ["codex", "antigravity", "bwrap"])
      expect(byName[name]).toMatchObject({
        status: "optional",
        required: false,
      })
  })

  it("requires the harnesses it is given over RUNNER_HARNESSES", async () => {
    const report = await checkEnvironment(
      {
        HOME: "/home/agent",
        RUNNER_TEAM: "example-team",
        RUNNER_HARNESSES: "claude",
      },
      {
        ...okDeps,
        harnesses: ["codex"],
        succeeds: async (cmd) => !["codex", "claude"].includes(cmd),
      }
    )
    expect(report.ok).toBe(false)
    const byName = Object.fromEntries(report.results.map((r) => [r.name, r]))
    expect(byName.codex?.status).toBe("missing")
    expect(byName.claude?.status).toBe("optional")
  })

  it("reads --harnesses and refuses it without names", () => {
    expect(harnessesArg(["--check"])).toBeUndefined()
    expect(harnessesArg(["--check", "--harnesses", "claude, codex"])).toEqual([
      "claude",
      "codex",
    ])
    expect(harnessesArg(["--harnesses=grok", "--check"])).toEqual(["grok"])
    expect(() => harnessesArg(["--check", "--harnesses"])).toThrow(/names/)
    expect(() => harnessesArg(["--harnesses", "--check"])).toThrow(/names/)
    expect(() => harnessesArg(["--harnesses="])).toThrow(/names/)
  })

  it.each([
    ["v22.22.1", "missing"],
    ["v24.11.0", "ok"],
    ["v25.0.0", "missing"],
  ])("checks the Node major on PATH: %s is %s", async (version, status) => {
    // Runs the real probe script against a made-up process.versions.node.
    const succeeds = async (cmd: string, args: string[]) => {
      if (cmd !== "node" || args[0] !== "-e") return true
      let code = 1
      new Function("process", args[1]!)({
        versions: { node: version.slice(1) },
        exit: (c: number) => {
          code = c
        },
      })
      return code === 0
    }
    const report = await checkEnvironment(
      { HOME: "/home/agent", RUNNER_TEAM: "example-team" },
      { ...okDeps, succeeds }
    )
    const node = report.results.find((r) => r.name === "node")
    expect(node?.status).toBe(status)
    expect(report.ok).toBe(status === "ok")
    if (status === "missing") expect(node?.fix).toContain("Install Node 24")
  })

  it("keeps bwrap optional when only unboxed claude is enabled", async () => {
    const report = await checkEnvironment(
      {
        HOME: "/home/agent",
        RUNNER_TEAM: "example-team",
        RUNNER_HARNESSES: "claude",
      },
      {
        ...okDeps,
        succeeds: async (cmd) => cmd !== "/usr/bin/bwrap",
      }
    )
    expect(report.ok).toBe(true)
    const bwrap = report.results.find((r) => r.name === "bwrap")
    expect(bwrap?.status).toBe("optional")
    expect(bwrap?.required).toBe(false)
  })

  it("fails when bwrap is missing for boxed harnesses", async () => {
    const report = await checkEnvironment(
      {
        HOME: "/home/agent",
        RUNNER_TEAM: "example-team",
        RUNNER_HARNESSES: "codex",
      },
      {
        ...okDeps,
        succeeds: async (cmd) => cmd !== "/usr/bin/bwrap",
      }
    )
    expect(report.ok).toBe(false)
    const bwrap = report.results.find((r) => r.name === "bwrap")
    expect(bwrap?.status).toBe("missing")
    expect(bwrap?.fix).toContain("bubblewrap")
  })

  it("keeps docker optional when the daemon is unavailable (D43)", async () => {
    const report = await checkEnvironment(
      { HOME: "/home/agent", RUNNER_TEAM: "example-team" },
      {
        ...okDeps,
        succeeds: async (cmd, args) =>
          !(cmd === "docker" && args[0] === "info"),
      }
    )
    expect(report.ok).toBe(true)
    const docker = report.results.find((r) => r.name === "docker")
    expect(docker?.status).toBe("optional")
    expect(docker?.message).toContain("D43")
  })

  it("reports missing global git identity with the exact fix", async () => {
    const report = await checkEnvironment(
      { HOME: "/home/agent", RUNNER_TEAM: "example-team" },
      {
        ...okDeps,
        succeeds: async (cmd, args) =>
          !(cmd === "git" && args.includes("user.email")),
      }
    )
    expect(report.ok).toBe(false)
    const git = report.results.find((r) => r.name === "git")
    expect(git?.status).toBe("missing")
    expect(git?.fix).toContain("git config --global user.email")
  })

  it("reports missing Chrome when agent-browser binary exists alone", async () => {
    const report = await checkEnvironment(
      { HOME: "/home/agent", RUNNER_TEAM: "example-team" },
      {
        ...okDeps,
        exists: () => false,
        hasDirEntries: () => false,
      }
    )
    expect(report.ok).toBe(false)
    const browser = report.results.find((r) => r.name === "agent-browser")
    expect(browser?.status).toBe("missing")
    expect(browser?.fix).toContain("agent-browser install")
  })

  it("fails if a deployment bypass secret is stored in env without printing it", async () => {
    const secret = "super-secret-bypass-value-123"
    const report = await checkEnvironment(
      {
        HOME: "/home/agent",
        RUNNER_TEAM: "example-team",
        VERCEL_AUTOMATION_BYPASS_SECRET: secret,
      },
      okDeps
    )
    expect(report.ok).toBe(false)
    const text = formatEnvironmentReport(report)
    expect(text).toContain("d20-bypass")
    expect(text).toContain("VERCEL_AUTOMATION_BYPASS_SECRET")
    expect(text).not.toContain(secret)
  })

  it("says the team is missing, not the sign-in, when RUNNER_TEAM is unset (ABR-29)", async () => {
    const calls: string[] = []
    const deps = {
      ...okDeps,
      succeeds: async (bin: string, args: string[]) => {
        calls.push([bin, ...args].join(" "))
        return true
      },
    }
    const at = async (env: Record<string, string>) =>
      (
        await checkEnvironment({ HOME: "/home/agent", ...env }, deps)
      ).results.find((r) => r.name === "board")!
    const unset = await at({})
    expect(unset.status).toBe("missing")
    expect(unset.message).toContain("RUNNER_TEAM is not set")
    expect(`${unset.message} ${unset.fix}`).not.toMatch(
      /signed in|vercel login/
    )
    expect(calls.join("\n")).not.toContain("<team>")

    expect((await at({ RUNNER_TEAM: "example-team" })).status).toBe("ok")
    expect(calls).toContain("vercel --scope example-team board whoami")
    // A local board has no team, and a CLI can name its own scope.
    expect((await at({ BOARD_URL: "http://127.0.0.1:4100" })).status).toBe("ok")
    expect(
      (await at({ RUNNER_BOARD_CLI: "vb --scope example-team" })).status
    ).toBe("ok")
  })

  it("reports the right fix on broken PATH and signed-out auth without leaking output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-check-"))
    try {
      // Signed-out vercel and gh scripts that print fake secrets to stdout/stderr.
      writeFileSync(
        join(dir, "vercel"),
        `#!/bin/sh
echo "leak-vercel-secret" >&2
if [ "$1" = "--version" ]; then exit 0; fi
exit 1
`,
        { mode: 0o700 }
      )
      writeFileSync(
        join(dir, "gh"),
        `#!/bin/sh
echo "leak-gh-secret" >&2
if [ "$1" = "--version" ]; then exit 0; fi
exit 1
`,
        { mode: 0o700 }
      )
      const report = await checkEnvironment({
        PATH: dir,
        HOME: dir,
        RUNNER_TEAM: "example-team",
        GH_DEBUG: "api",
        RUNNER_BLOB_TOKEN: "vercel_blob_rw_secret",
        RUNNER_HARNESSES: "claude,codex,antigravity",
      })
      expect(report.ok).toBe(false)
      const text = formatEnvironmentReport(report)
      expect(text).not.toContain("leak-vercel-secret")
      expect(text).not.toContain("leak-gh-secret")
      expect(text).not.toContain("vercel_blob_rw_secret")

      const byName = Object.fromEntries(report.results.map((r) => [r.name, r]))
      expect(byName.board?.status).toBe("missing")
      expect(byName.board?.fix).toContain("vercel login")
      expect(byName.gh?.status).toBe("missing")
      expect(byName.gh?.fix).toContain("gh auth login")
      expect(byName.node?.status).toBe("missing")
      expect(byName.pnpm?.status).toBe("missing")
      expect(byName.git?.status).toBe("missing")
      expect(byName.claude?.status).toBe("missing")
      expect(byName.codex?.status).toBe("missing")
      expect(byName.antigravity?.status).toBe("missing")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("the runner's own checkout (decision AB-139)", () => {
  it("passes outside RUNNER_REPOS_DIR and fails, with the fix, inside it", async () => {
    const at = (checkout: string, env: Record<string, string> = {}) =>
      checkEnvironment(
        { HOME: "/home/agent", RUNNER_TEAM: "example-team", ...env },
        { ...okDeps, checkout }
      )
    const outside = await at("/home/agent/ab-runner")
    expect(outside.ok).toBe(true)
    expect(outside.results.find((r) => r.name === "checkout")?.status).toBe(
      "ok"
    )

    const inside = await at("/home/agent/repos/agent-board")
    expect(inside.ok).toBe(false)
    const result = inside.results.find((r) => r.name === "checkout")!
    expect(result.status).toBe("missing")
    expect(result.fix).toContain("Install the release")
    expect(result.fix).toContain("docs/install.md")
    expect(result.fix).toContain("outside RUNNER_REPOS_DIR")
    expect(result.fix).not.toContain("Clone agent-board")

    // RUNNER_REPOS_DIR decides, and a sibling with a shared prefix is outside.
    expect(
      (await at("/srv/repos/agent-board", { RUNNER_REPOS_DIR: "/srv/repos" }))
        .ok
    ).toBe(false)
    expect((await at("/home/agent/repos-runner/agent-board")).ok).toBe(true)
  })
})

describe("Sandbox time recording (ABR-03)", () => {
  it("warns only when Sandboxes are on without a Blob token", () => {
    expect(sandboxTimeWarning({})).toBeNull()
    expect(sandboxTimeWarning({ RUNNER_SANDBOX: "off" })).toBeNull()
    expect(
      sandboxTimeWarning({
        RUNNER_SANDBOX: "on",
        RUNNER_BLOB_TOKEN: "vercel_blob_rw_x",
      })
    ).toBeNull()
    expect(sandboxTimeWarning({ RUNNER_SANDBOX: "on" })).toContain(
      "Sandbox time won't be recorded for Settings"
    )
    expect(
      sandboxTimeWarning({ RUNNER_SANDBOX: "on", RUNNER_BLOB_TOKEN: "  " })
    ).toContain("RUNNER_BLOB_TOKEN")
  })

  it("--check reports the warning without failing, and stays quiet otherwise", async () => {
    const warned = await checkEnvironment(
      {
        HOME: "/home/agent",
        RUNNER_TEAM: "example-team",
        RUNNER_SANDBOX: "on",
      },
      okDeps
    )
    expect(warned.ok).toBe(true)
    const result = warned.results.find((r) => r.name === "sandbox-time")!
    expect(result).toMatchObject({ status: "optional", required: false })
    expect(result.message).toContain("won't be recorded for Settings")
    expect(result.fix).toContain("RUNNER_BLOB_TOKEN")
    expect(formatEnvironmentReport(warned)).toContain("sandbox-time")

    const recorded = await checkEnvironment(
      {
        HOME: "/home/agent",
        RUNNER_TEAM: "example-team",
        RUNNER_SANDBOX: "on",
        RUNNER_BLOB_TOKEN: "vercel_blob_rw_secret",
      },
      okDeps
    )
    expect(
      recorded.results.find((r) => r.name === "sandbox-time")?.status
    ).toBe("ok")
    expect(formatEnvironmentReport(recorded)).not.toContain(
      "vercel_blob_rw_secret"
    )

    const off = await checkEnvironment(
      { HOME: "/home/agent", RUNNER_TEAM: "example-team" },
      okDeps
    )
    expect(off.results.map((r) => r.name)).not.toContain("sandbox-time")
  })
})

describe("portable (container) fix text (ABR-10)", () => {
  it("points at the image and compose run sign-ins, never sudo apt", async () => {
    const report = await checkEnvironment(
      {
        HOME: "/home/agent",
        RUNNER_TEAM: "example-team",
        RUNNER_PORTABLE: "on",
        RUNNER_HARNESSES: "claude,codex,grok,antigravity",
      },
      {
        ...okDeps,
        // Tools present (as the image ships them), nothing signed in.
        succeeds: async (cmd: string, args: string[]) =>
          cmd !== "/usr/bin/bwrap" && args.includes("--version"),
        exists: () => false,
      }
    )
    const fixes = report.results.map((r) => r.fix ?? "").join("\n")
    expect(fixes).not.toContain("sudo apt")
    expect(fixes).not.toContain("as this user")
    expect(fixes).toContain("docker compose pull")
    // No trailing space inside the backticks when the login has no args.
    expect(fixes).toContain(
      "`docker compose run --rm --entrypoint claude ab-runner`."
    )
    expect(fixes).toContain(
      "docker compose run --rm --entrypoint codex ab-runner login --device-auth"
    )
    expect(fixes).toContain(
      "docker compose run --rm --entrypoint vercel ab-runner login"
    )
    expect(fixes).toContain("GIT_AUTHOR_NAME")
    // Portable mode never requires bubblewrap: the container is the box.
    const bwrap = report.results.find((r) => r.name === "bwrap")!
    expect(bwrap).toMatchObject({ status: "optional", required: false })
    expect(bwrap.fix).toContain("unconfined seccomp/AppArmor")
  })

  it("keeps the host fixes outside portable mode", async () => {
    const report = await checkEnvironment(
      { HOME: "/home/agent", RUNNER_TEAM: "example-team" },
      { ...okDeps, succeeds: async () => false, exists: () => false }
    )
    const fixes = report.results.map((r) => r.fix ?? "").join("\n")
    expect(fixes).toContain("sudo apt install git")
    expect(fixes).not.toContain("docker compose run")
  })
})

describe("whether files are served (ABR-28)", () => {
  const unset = {
    HOME: "/home/agent",
    RUNNER_MACHINE: "linux1",
    RUNNER_TEAM: "your-team",
    RUNNER_PORTABLE: "on",
  }
  const container = {
    ...unset,
    RUNNER_LISTEN: "unix:/home/agent/web.sock",
    RUNNER_BOARD_ORIGIN: "https://board.example.com",
  }
  const files = async (env: Record<string, string>, deps = {}) => {
    const report = await checkEnvironment(env, {
      ...okDeps,
      exists: (path) => path !== "/run/ab-runner/runner.sock",
      ...deps,
    })
    return {
      ok: report.ok,
      ...report.results.find((r) => r.name === "files")!,
    }
  }

  it("says they aren't, without failing, when nothing is configured", async () => {
    const off = await files(unset)
    expect(off).toMatchObject({ ok: true, status: "optional" })
    expect(off.message).toContain("aren't served")
    expect(off.fix).toContain("docs/install.md")
  })

  it("says they are when the running runner refuses the check", async () => {
    const asked: string[] = []
    const on = await files(container, {
      askSocket: async (path: string) => {
        asked.push(path)
        return 403
      },
    })
    expect(on).toMatchObject({ ok: true, status: "ok" })
    expect(on.message).toContain("tailscale serve status")
    expect(asked).toEqual(["/home/agent/web.sock"])
  })

  it("says what to fix when it is set up and not working", async () => {
    const answers = (status: number | null) => ({
      askSocket: async () => status,
    })
    expect(await files(container, answers(null))).toMatchObject({
      ok: true,
      status: "optional",
      message: expect.stringContaining("no runner answers"),
    })
    expect(await files(container, answers(200))).toMatchObject({
      ok: false,
      status: "missing",
    })
    expect(
      await files({ ...container, RUNNER_BOARD_ORIGIN: "" })
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining("RUNNER_BOARD_ORIGIN"),
    })
    expect(
      await files(container, {
        succeeds: async (command: string) => command !== "/usr/bin/python3",
      })
    ).toMatchObject({ ok: false, message: expect.stringContaining("python3") })
  })

  it("says nothing in a run, which can't see the runner's settings", async () => {
    const report = await checkEnvironment(
      { HOME: "/home/agent", RUNNER_TEAM: "your-team" },
      okDeps
    )
    expect(report.results.map((r) => r.name)).not.toContain("files")
  })

  it("asks a real socket for its status only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "check-files-"))
    const path = join(dir, "web.sock")
    expect(await socketHealth(path)).toBeNull()
    const server = createServer((_, res) => res.writeHead(403).end("no"))
    await new Promise<void>((done) => server.listen(path, done))
    expect(await socketHealth(path)).toBe(403)
    await new Promise((done) => server.close(done))
    rmSync(dir, { recursive: true, force: true })
  })
})
