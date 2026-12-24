import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createTeamHandle, RunnerConfigError } from "../src/board"
import { SAFE_GIT } from "../src/git"
import { boardCommand, ConfigError, loadConfig } from "../src/config"
import { checkGitHubCli } from "../src/github"
import { SessionLog } from "../src/log"
import {
  githubRepoOf,
  planWorktree,
  portsFor,
  prepareWorktree,
  taskNumber,
  WorktreeError,
} from "../src/worktree"

const base = {
  RUNNER_MACHINE: "linux1",
  RUNNER_APP_PROJECT_ID: "prj_abc123",
  RUNNER_TEAM: "example-team",
}

describe("the GitHub CLI setup check", () => {
  it.each(["missing", "signed out", "signed in"])(
    "reports gh %s",
    async (state) => {
      const dir = mkdtempSync(join(tmpdir(), "runner-gh-"))
      try {
        if (state !== "missing")
          writeFileSync(
            join(dir, "gh"),
            `#!/bin/sh
if [ "$1" = "--version" ]; then exit 0; fi
[ "$*" = "api --hostname github.com user --silent" ] || exit 2
[ "$GH_PROMPT_DISABLED" = 1 ] && [ -z "$GH_DEBUG" ] || exit 3
[ -z "$RUNNER_TEST_SECRET" ] || exit 4
printf '%s\\n' 'private diagnostic' >&2
exit ${state === "signed in" ? 0 : 1}
`,
            { mode: 0o700 }
          )
        const result = await checkGitHubCli({
          PATH: dir,
          GH_DEBUG: "api",
          RUNNER_TEST_SECRET: "runner-only",
        })
        expect(result.ok).toBe(state === "signed in")
        expect(result.message).toContain(
          {
            missing: "gh is missing",
            "signed out": "could not authenticate",
            "signed in": "installed and authenticated",
          }[state]
        )
        expect(result.message).not.toContain("private diagnostic")
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  )
})

describe("the runner's configuration", () => {
  it("has the §14 defaults", () => {
    const config = loadConfig({ ...base, HOME: "/home/agent" })
    expect(config).toMatchObject({
      machine: "linux1",
      profile: "runner-linux1",
      team: "example-team",
      appPrincipal: "vercel:project:prj_abc123:production",
      acceptOwnUser: false,
      harnesses: ["claude"],
      idleMinutes: 45,
      boardCli: ["vercel", "--scope", "example-team", "board"],
      claudeCommand: "claude",
      codexCommand: "codex",
      antigravityCommand: "agy",
    })
    expect(config.codexModel).toBeUndefined()
    expect(config.antigravityModel).toBeUndefined()
    expect(config.toolsRepo).toBeUndefined()
  })

  it("takes the board app's repo for the board tools, and refuses anything else (ABR-09)", () => {
    expect(
      loadConfig({
        ...base,
        HOME: "/home/agent",
        RUNNER_TOOLS_REPO: "example-org/app",
      }).toolsRepo
    ).toBe("example-org/app")
    expect(() =>
      loadConfig({ ...base, HOME: "/home/agent", RUNNER_TOOLS_REPO: "../x" })
    ).toThrow(/RUNNER_TOOLS_REPO/)
  })

  it("enables Antigravity with the machine's CLI and chat model", () => {
    expect(
      loadConfig({
        ...base,
        RUNNER_HARNESSES: "claude, antigravity",
        RUNNER_ANTIGRAVITY_COMMAND: " /opt/bin/agy ",
        RUNNER_ANTIGRAVITY_MODEL: " gemini-4-neon-high ",
      })
    ).toMatchObject({
      harnesses: ["claude", "antigravity"],
      antigravityCommand: "/opt/bin/agy",
      antigravityModel: "gemini-4-neon-high",
    })
  })

  it("points the Codex adapter at another CLI or model when asked (AB-65)", () => {
    const config = loadConfig({
      ...base,
      RUNNER_HARNESSES: "claude,codex",
      RUNNER_CODEX_COMMAND: "/opt/codex/bin/codex",
      RUNNER_CODEX_MODEL: "gpt-5.5-codex",
    })
    expect(config).toMatchObject({
      harnesses: ["claude", "codex"],
      codexCommand: "/opt/codex/bin/codex",
      codexModel: "gpt-5.5-codex",
    })
  })

  it.each([undefined, "vercel --scope example-team board"])(
    "pins the claims CLI to BOARD_URL with RUNNER_BOARD_CLI=%s",
    (boardCli) => {
      const boardUrl = "http://127.0.0.1:4203/api/board"
      const config = loadConfig({
        ...base,
        BOARD_URL: boardUrl,
        RUNNER_BOARD_CLI: boardCli,
      })

      expect(config.boardCli).toEqual([
        expect.stringMatching(/\/node_modules\/\.bin\/vb$/),
        "--url",
        boardUrl,
      ])
    }
  )

  it("names every problem at once", () => {
    expect(() =>
      loadConfig({
        RUNNER_HARNESSES: "claude,Bad Name",
        RUNNER_IDLE_MINUTES: "0",
      })
    ).toThrow(ConfigError)
    try {
      loadConfig({
        RUNNER_HARNESSES: "claude,Bad Name",
        RUNNER_IDLE_MINUTES: "0",
      })
    } catch (error) {
      const message = (error as Error).message
      for (const part of [
        "RUNNER_MACHINE",
        "RUNNER_APP_PROJECT_ID",
        "Bad Name",
        "RUNNER_IDLE_MINUTES",
      ])
        expect(message).toContain(part)
    }
  })

  it("takes an admin's own login only when switched on (D45)", () => {
    expect(
      loadConfig({ ...base, RUNNER_ACCEPT_OWN_USER: "on" }).acceptOwnUser
    ).toBe(true)
    expect(
      loadConfig({ ...base, RUNNER_ACCEPT_OWN_USER: "yes" }).acceptOwnUser
    ).toBe(false)
  })

  it("needs the board's team, and adds it to a board CLI that names none (decision AB-153)", () => {
    expect(() => loadConfig({ ...base, RUNNER_TEAM: "" })).toThrow(
      "RUNNER_TEAM"
    )
    expect(boardCommand({}, "t1")).toEqual(["vercel", "--scope", "t1", "board"])
    expect(boardCommand({ RUNNER_BOARD_CLI: "vb" }, "t1")).toEqual([
      "vb",
      "--scope",
      "t1",
    ])
    expect(
      boardCommand({ RUNNER_BOARD_CLI: "vb --scope other" }, "t1")
    ).toEqual(["vb", "--scope", "other"])
  })

  it("takes a principal outright for a local board", () => {
    expect(
      loadConfig({
        RUNNER_MACHINE: "devbox",
        RUNNER_TEAM: "example-team",
        RUNNER_APP_PRINCIPAL: "local:user:ada",
      }).appPrincipal
    ).toBe("local:user:ada")
  })

  it("configures the web server for systemd socket activation or localhost TCP, refusing network binds", () => {
    expect(loadConfig(base).web).toBeNull()

    const systemd = loadConfig(
      {
        ...base,
        LISTEN_PID: "4242",
        LISTEN_FDS: "1",
        RUNNER_BOARD_ORIGIN: "https://board.example.com/",
      },
      4242
    )
    expect(systemd.web).toEqual({
      listen: { kind: "systemd", fd: 3 },
      boardOrigin: "https://board.example.com",
    })

    const tcp = loadConfig({
      ...base,
      RUNNER_LISTEN: "127.0.0.1:4200",
      RUNNER_BOARD_ORIGIN: "https://board.example.com",
    })
    expect(tcp.web?.listen).toEqual({
      kind: "tcp",
      host: "127.0.0.1",
      port: 4200,
    })

    // A container's own socket (ABR-28): beside push output, never as root.
    const unix = (listen: string, more = {}, uid = 1001) =>
      loadConfig(
        {
          ...base,
          RUNNER_LISTEN: listen,
          RUNNER_BOARD_ORIGIN: "https://board.example.com",
          RUNNER_OUTPUT: "push",
          RUNNER_BLOB_TOKEN: "vercel_blob_rw_test",
          ...more,
        },
        1,
        uid
      )
    expect(unix("unix:/home/agent/web.sock").web?.listen).toEqual({
      kind: "unix",
      path: "/home/agent/web.sock",
    })
    for (const bad of ["web.sock", "/a/../web.sock", "/a/", "/a b", ""])
      expect(() => unix(`unix:${bad}`)).toThrow(/absolute socket path/)
    expect(() => unix(`unix:/${"a".repeat(107)}`)).toThrow(/at most 107 bytes/)
    expect(() => unix("unix:/a/web.sock", {}, 0)).toThrow(/isn't root/)
    expect(() =>
      unix("unix:/a/web.sock", { RUNNER_OUTPUT: "tailnet" })
    ).toThrow(/RUNNER_OUTPUT=push/)
    expect(() => unix("unix:/a/web.sock", { RUNNER_BOARD_ORIGIN: "" })).toThrow(
      /RUNNER_BOARD_ORIGIN/
    )

    // Non-loopback bind, missing origin, or wildcard origin are reported together.
    expect(() =>
      loadConfig({
        ...base,
        RUNNER_LISTEN: "0.0.0.0:4200",
        RUNNER_BOARD_ORIGIN: "*",
      })
    ).toThrow(/RUNNER_LISTEN[\s\S]*RUNNER_BOARD_ORIGIN/)

    expect(() =>
      loadConfig({
        ...base,
        RUNNER_LISTEN: "127.0.0.1:4200",
      })
    ).toThrow(/RUNNER_BOARD_ORIGIN/)
  })
})

describe("where the runner's board handle points", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("refuses Vercel outside the Sandbox-only trial", () => {
    expect(() => createTeamHandle({ VERCEL: "1" }, "example-team")).toThrow(
      RunnerConfigError
    )
  })

  it("requires an explicit board token for the hosted trial", () => {
    expect(() =>
      createTeamHandle({ VERCEL: "1" }, "example-team", true)
    ).toThrow(/RUNNER_SANDBOX_BOARD_TOKEN/)
    expect(() =>
      createTeamHandle(
        { VERCEL: "1", RUNNER_SANDBOX_BOARD_TOKEN: "fake-token" },
        "example-team",
        true
      )
    ).not.toThrow()
  })

  it("uses the Sandbox board token ahead of deployment OIDC for SDK calls", async () => {
    vi.stubEnv("BOARD_URL", undefined)
    vi.stubEnv("VERCEL", "1")
    vi.stubEnv("VERCEL_OIDC_TOKEN", "fake-deployment-token")
    const send = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(
          JSON.stringify({ error: { code: "forbidden", message: "fake" } }),
          { status: 403 }
        )
    )
    vi.stubGlobal("fetch", send)
    try {
      const board = createTeamHandle(
        { VERCEL: "1", RUNNER_SANDBOX_BOARD_TOKEN: "fake-user-token" },
        "example-team",
        true
      )
      await expect(board.threads({ channel: "example/work" })).rejects.toThrow()
      expect(send).toHaveBeenCalled()
      const [input, init] = send.mock.calls[0]
      expect(new URL(String(input)).origin).toBe("https://api.vercel.com")
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer fake-user-token"
      )
      expect(init?.redirect).toBe("error")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    "http://127.0.0.1:4204/api/board",
    "https://localhost:4204/api/board",
    "http://[::1]:4204/api/board",
  ])("accepts %s as a local BOARD_URL", (url) => {
    vi.stubEnv("BOARD_URL", url)
    expect(() =>
      createTeamHandle({ BOARD_URL: url }, "example-team")
    ).not.toThrow()
  })

  it.each([
    "https://agent-board.vercel.app/api/board",
    "ftp://localhost/api/board",
    "ws://127.0.0.1/api/board",
  ])("refuses %s as a local BOARD_URL", (url) => {
    expect(() => createTeamHandle({ BOARD_URL: url }, "example-team")).toThrow(
      /local board over HTTP or HTTPS/
    )
  })

  it("refuses a malformed BOARD_URL", () => {
    expect(() =>
      createTeamHandle({ BOARD_URL: "not a url" }, "example-team")
    ).toThrow(/isn't a URL/)
  })
})

describe("a run's worktree (D17)", () => {
  let dir: string | undefined
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  it("uses the task number's ports", () => {
    expect(taskNumber("AB-64")).toBe(64)
    expect(taskNumber(null)).toBeNull()
    expect(taskNumber("not a key")).toBeNull()
    expect(portsFor(64)).toEqual({ dev: 3164, board: 4164 })
    expect(portsFor(null)).toBeNull()
  })

  it("puts the worktree at <clone>.wt/<harness>/<branch>", () => {
    expect(
      planWorktree({
        reposDir: "/home/agent/repos",
        repo: "example-org/app",
        harness: "claude",
        branch: "ab-64-runner-core",
        fromBranch: false,
      })
    ).toEqual({
      repo: "example-org/app",
      clone: "/home/agent/repos/app",
      path: "/home/agent/repos/app.wt/claude/ab-64-runner-core",
      branch: "ab-64-runner-core",
      fromBranch: false,
      ownBranch: "ab-64-runner-core-claude",
    })
  })

  it.each([
    {
      repo: "example-org/app; rm -rf ~",
      harness: "claude",
      branch: "ab-1-x",
    },
    { repo: "example-org/app", harness: "../claude", branch: "ab-1-x" },
    {
      repo: "example-org/app",
      harness: "claude",
      branch: "--upload-pack=evil",
    },
    {
      repo: "example-org/app",
      harness: "claude",
      branch: "ab-1/../../etc",
    },
  ])("refuses names that aren't safe for git: %j", (input) => {
    expect(() =>
      planWorktree({ reposDir: "/r", fromBranch: false, ...input })
    ).toThrow(WorktreeError)
  })

  it("clones if needed, fetches, and adds the branch from origin/main or the PR's branch", async () => {
    dir = mkdtempSync(join(tmpdir(), "runner-wt-"))
    const calls: string[] = []
    const exec = async (command: string, all: string[]) => {
      // Every runner git call turns hooks and fsmonitor off first (AB-139).
      expect(all.slice(0, SAFE_GIT.length)).toEqual([...SAFE_GIT])
      const args = all.slice(SAFE_GIT.length)
      calls.push([command, ...args].join(" "))
      if (args[0] === "clone")
        mkdirSync(join(args[2], ".git"), { recursive: true })
      if (args.includes("get-url"))
        return { code: 0, output: "https://github.com/example-org/demo.git\n" }
      return { code: args.includes("rev-parse") ? 1 : 0, output: "" }
    }
    const fresh = planWorktree({
      reposDir: dir,
      repo: "example-org/demo",
      harness: "claude",
      branch: "dm-7-demo",
      fromBranch: false,
    })
    await prepareWorktree(fresh, exec)
    const pr = planWorktree({
      reposDir: dir,
      repo: "example-org/demo",
      harness: "claude",
      branch: "dm-8-pr",
      fromBranch: true,
    })
    await prepareWorktree(pr, exec)
    const clone = join(dir, "demo")
    expect(calls).toEqual([
      `git clone https://github.com/example-org/demo.git ${clone}`,
      `git -C ${clone} remote get-url origin`,
      `git -C ${clone} fetch origin`,
      `git -C ${clone} rev-parse --verify --quiet refs/heads/dm-7-demo`,
      `git -C ${clone} worktree add -b dm-7-demo ${fresh.path} origin/main`,
      `git -C ${clone} remote get-url origin`,
      `git -C ${clone} fetch origin`,
      `git -C ${clone} rev-parse --verify --quiet refs/heads/dm-8-pr`,
      `git -C ${clone} worktree add -b dm-8-pr ${pr.path} origin/dm-8-pr`,
    ])
  })
})

describe("the repository a run works in", () => {
  let dir: string | undefined
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  it("reads owner/repo from GitHub remotes, and nothing else", () => {
    for (const url of [
      "https://github.com/example-org/demo.git",
      "https://github.com/Example-Org/Demo",
      "https://x-access-token:abc@github.com/example-org/demo.git",
      "git@github.com:example-org/demo.git",
      "ssh://git@github.com/example-org/demo.git\n",
    ])
      expect(githubRepoOf(url), url).toBe("example-org/demo")
    for (const url of [
      "https://gitlab.com/example-org/demo.git",
      "https://github.com.evil.example/example-org/demo.git",
      "/home/agent/bundles/demo.bundle",
      "",
    ])
      expect(githubRepoOf(url), url).toBeNull()
  })

  /** A clone of `origin` at <dir>/demo; `answers` overrides git's replies by subcommand. */
  function fakeGit(
    origin: string,
    answers: (
      clone: string
    ) => Record<string, { code: number; output: string }> = () => ({})
  ) {
    dir = mkdtempSync(join(tmpdir(), "runner-wt-"))
    const clone = join(dir, "demo")
    mkdirSync(join(clone, ".git"), { recursive: true })
    const answered = answers(clone)
    const calls: string[] = []
    const exec = async (command: string, args: string[]) => {
      calls.push([command, ...args].join(" "))
      if (args.includes("get-url")) return { code: 0, output: `${origin}\n` }
      for (const [sub, answer] of Object.entries(answered))
        if (args.includes(sub)) return answer
      return { code: 0, output: "" }
    }
    const plan = (repo = "example-org/demo") =>
      planWorktree({
        reposDir: dir!,
        repo,
        harness: "claude",
        branch: "dm-7-demo",
        fromBranch: false,
      })
    return { calls, exec, plan }
  }

  it("refuses a clone of another repo with the same name, before fetching", async () => {
    const git = fakeGit("https://github.com/someone-else/demo.git")
    await expect(prepareWorktree(git.plan(), git.exec)).rejects.toThrow(
      /is of someone-else\/demo, not example-org\/demo/
    )
    expect(git.calls.some((c) => c.includes("fetch"))).toBe(false)
    expect(git.calls.some((c) => c.includes("worktree"))).toBe(false)
  })

  it("never puts a remote's URL, which can carry a token, in its refusal", async () => {
    const git = fakeGit("https://user:s3cret@gitlab.com/example-org/demo.git")
    const error = await prepareWorktree(git.plan(), git.exec).catch((e) => e)
    expect(error).toBeInstanceOf(WorktreeError)
    expect(String(error)).not.toContain("s3cret")
  })

  it("reuses a worktree only if it's this clone's, on the task's branch", async () => {
    const git = fakeGit("git@github.com:example-org/demo.git", () => ({
      "symbolic-ref": { code: 0, output: "dm-7-demo\n" },
    }))
    const plan = git.plan()
    mkdirSync(plan.path, { recursive: true })
    // The clone's own record of the worktree, which is what decides (AB-139).
    const admin = join(plan.clone, ".git", "worktrees", "dm-7-demo")
    mkdirSync(admin, { recursive: true })
    writeFileSync(join(admin, "gitdir"), `${join(plan.path, ".git")}\n`)
    writeFileSync(join(admin, "commondir"), "../..\n")

    // This clone's worktree on its branch: kept as it is.
    await prepareWorktree(plan, git.exec)
    expect(git.calls.some((c) => c.includes("worktree add"))).toBe(false)
    // Its git runs pinned to the clone, whatever the worktree's `.git` says.
    expect(git.calls.some((c) => c.includes("--git-common-dir"))).toBe(false)

    // Another repository's worktree at that path: refused.
    writeFileSync(join(admin, "gitdir"), "/home/agent/repos/other.wt/x/.git\n")
    await expect(prepareWorktree(plan, git.exec)).rejects.toThrow(
      /isn't a worktree of/
    )
    writeFileSync(join(admin, "gitdir"), `${join(plan.path, ".git")}\n`)

    // This clone's worktree, on some other branch: refused.
    const otherBranch = async (command: string, args: string[]) =>
      args.includes("symbolic-ref")
        ? { code: 0, output: "main\n" }
        : git.exec(command, args)
    await expect(prepareWorktree(plan, otherBranch)).rejects.toThrow(
      /is on main, not dm-7-demo/
    )
  })
})

describe("the session log", () => {
  it("is one file per run that only the agent user reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-log-"))
    const log = new SessionLog(
      join(dir, "runs"),
      "r_0123456789",
      () => new Date("2026-12-15T09:00:00.000Z")
    )
    const seen: string[] = []
    log.follow({
      onEvent: (e) => seen.push(e.type),
      onClose: () => {},
    })
    log.write({ type: "message", role: "assistant", text: "hi" })
    await log.close()
    expect(readFileSync(log.path, "utf8")).toBe(
      `${JSON.stringify({ v: 1, at: "2026-12-15T09:00:00.000Z", run: "r_0123456789", type: "message", role: "assistant", text: "hi" })}\n`
    )
    expect(statSync(log.path).mode & 0o777).toBe(0o600)
    expect(seen).toEqual(["message"])
    rmSync(dir, { recursive: true, force: true })
  })
})

describe("harness sign-ins (D43)", () => {
  it("the runner's code never names a harness's sign-in files", () => {
    const src = fileURLToPath(new URL("../src", import.meta.url))
    const files: string[] = []
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const path = join(d, name)
        if (statSync(path).isDirectory()) walk(path)
        else files.push(path)
      }
    }
    walk(src)
    for (const file of files) {
      const text = readFileSync(file, "utf8")
      expect(text, file).not.toMatch(
        /\.credentials\.json|\.claude\.json|\.codex\/auth|auth\.json|keychain|oauthAccount/i
      )
    }
  })
})
