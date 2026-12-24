import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  billing,
  declaration,
  declarations,
  declarationsText,
  declarationText,
  endpointCatalog,
  endpointHarnesses,
  findEndpoint,
  HOME,
} from "@ab-runner/protocol/runs/endpoints"
import { parseRunRequest } from "@ab-runner/protocol/runs/records"
import { runRequestReply } from "@ab-runner/protocol/runs/request"
import { loadConfig } from "../src/config"
import { claudeAdapter } from "../src/harness/claude"
import { codexAdapter } from "../src/harness/codex"
import { sandboxAdapters } from "../src/sandbox/adapters"
import {
  assertNoSecrets,
  boxEnv,
  brokeredPolicy,
  PLACEHOLDER,
  VERCEL_PLACEHOLDER,
} from "../src/sandbox/credentials"
import {
  BOX_WORKSPACE,
  SandboxHost,
  unbox,
  type Box,
  type CreateBox,
  type ListedBox,
  type SandboxRun,
  type SandboxSettings,
} from "../src/sandbox/host"
import { SandboxChild, type BoxCommand } from "../src/sandbox/process"
import { addSandboxTime, type MonthStore } from "../src/sandbox/usage"
import {
  ADMIN,
  fixture,
  MACHINE,
  registerRunnerCleanup,
  replies,
  requestRun,
  RUN,
  setup,
  thread,
  until,
} from "./helpers/runner-world"

registerRunnerCleanup()

const SECRETS = {
  anthropic: "sk-ant-api-real-key-0001",
  openai: "sk-openai-real-key-0002",
  github: "ghp_realGithubToken0003",
  vercel: "vercelRealToken000000004",
}

describe("credentials stay with the runner (AB-152)", () => {
  it("brokers each secret as a header on its own host, and allows the rest of the internet", () => {
    const { allow } = brokeredPolicy(SECRETS)
    expect(allow["*"]).toEqual([])
    expect(allow["api.anthropic.com"]).toEqual([
      { transform: [{ headers: { "x-api-key": SECRETS.anthropic } }] },
    ])
    expect(allow["api.openai.com"][0].transform[0].headers.authorization).toBe(
      `Bearer ${SECRETS.openai}`
    )
    const basic = allow["github.com"][0].transform[0].headers.authorization
    expect(Buffer.from(basic.slice(6), "base64").toString()).toBe(
      `x-access-token:${SECRETS.github}`
    )
    expect(allow["api.vercel.com"][0].transform[0].headers.authorization).toBe(
      `Bearer ${SECRETS.vercel}`
    )
    expect(Object.keys(brokeredPolicy({}).allow)).toEqual(["*"])
  })

  it("gives the box placeholders, never the host's own secrets or paths", () => {
    const env = boxEnv(
      {
        PATH: "/home/agent/bin",
        HOME: "/home/agent",
        ANTHROPIC_API_KEY: SECRETS.anthropic,
        RUNNER_BLOB_TOKEN: "vercel_blob_rw_secret",
        AGENT_BOARD_RUN: "r_1",
        AGENT_BOARD_TASK: "msg_1",
      },
      SECRETS
    )
    expect(env).toEqual({
      AGENT_BOARD_RUN: "r_1",
      AGENT_BOARD_TASK: "msg_1",
      ANTHROPIC_API_KEY: PLACEHOLDER,
      OPENAI_API_KEY: PLACEHOLDER,
      CODEX_API_KEY: PLACEHOLDER,
      GH_TOKEN: PLACEHOLDER,
      VERCEL_TOKEN: VERCEL_PLACEHOLDER,
      GIT_TERMINAL_PROMPT: "0",
    })
    expect(() => assertNoSecrets(env, SECRETS)).not.toThrow()
  })

  it("passes the owner's Claude login into the box, and only that one", () => {
    const login = "sk-ant-oat01-subscription-login"
    const env = boxEnv({}, { github: SECRETS.github }, login)
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(login)
    expect(() => assertNoSecrets(env, SECRETS, login)).not.toThrow()
    expect(() => assertNoSecrets(env, SECRETS)).toThrow(
      /CLAUDE_CODE_OAUTH_TOKEN/
    )
  })

  it("refuses an environment that would carry a brokered secret", () => {
    expect(() =>
      assertNoSecrets({ NOTE: `key ${SECRETS.github}` }, SECRETS)
    ).toThrow(/NOTE/)
    expect(() => assertNoSecrets({ MY_API_KEY: "anything" }, SECRETS)).toThrow(
      /MY_API_KEY/
    )
  })
})

describe("endpoint declarations and billing (AB-152)", () => {
  it("adds Codex's Sandbox budget as a fourth part, and round-trips it", () => {
    const endpoint = declaration("sandbox:push:0:150")
    expect(endpoint).toEqual({
      environment: "sandbox",
      output: "push",
      claudeCents: 0,
      codexCents: 150,
    })
    expect(declarationText(endpoint)).toBe("sandbox:push:0:150")
    expect(declarationText(declaration("home:tailnet:0"))).toBe(
      "home:tailnet:0"
    )
    expect(() => declaration("sandbox:push:0:x")).toThrow()
  })

  it("makes Codex paid in a Sandbox, and Claude on the owner's login there a subscription", () => {
    const box = declaration("sandbox:push:0:150")
    expect(billing(box, "codex")).toEqual({ billing: "paid", cents: 150 })
    expect(billing(box, "claude")).toEqual({
      billing: "subscription",
      cents: 0,
    })
    // No budget declared: still paid, at 0 cents, which the runner refuses.
    expect(billing(declaration("sandbox:push:0"), "codex")).toEqual({
      billing: "paid",
      cents: 0,
    })
    expect(billing(declaration("home:tailnet:0"), "codex").billing).toBe(
      "subscription"
    )
  })
})

const settings: SandboxSettings = {
  teamId: "team_x",
  projectId: "prj_x",
  token: "sdk-token",
  vcpus: 2,
  maxMinutes: 60,
  gitName: "Agent Board runner (testpc)",
  gitEmail: "runner@example.com",
  brokered: { github: SECRETS.github, vercel: SECRETS.vercel },
  claudeLogin: "sk-ant-oat01-subscription-login",
}

/** A command that exits at once with `code`, printing `out`. */
function done(code = 0, out = ""): BoxCommand {
  return {
    writeStdin: async () => {},
    closeStdin: async () => {},
    async *logs() {
      if (out) yield { stream: "stdout" as const, data: out }
    },
    wait: async () => ({ exitCode: code }),
    kill: async () => {},
  }
}

function fakeBox(overrides: Partial<Box> = {}) {
  const calls: Parameters<Box["runCommand"]>[0][] = []
  const box: Box & { stopped: boolean; deleted: boolean } = {
    name: "ab-run-r_1",
    expiresAt: new Date(Date.now() + 30 * 60_000),
    stopped: false,
    deleted: false,
    async runCommand(params) {
      calls.push(params)
      return params.cmd === "cat"
        ? done(0, JSON.stringify({ scripts: { handoff: "x", review: "y" } }))
        : done(0)
    },
    async extendTimeout() {},
    async stop() {
      box.stopped = true
      return { activeCpuDurationMs: 42_000 }
    },
    async delete() {
      box.deleted = true
    },
    ...overrides,
  }
  return { box, calls }
}

describe("the Sandbox host (AB-152)", () => {
  afterEach(() => vi.useRealTimers())

  it("makes a non-persistent Sandbox from the managed image, clones the branch, and stops and removes it", async () => {
    const { box, calls } = fakeBox()
    const create = vi.fn<CreateBox>(async () => box)
    const host = new SandboxHost(settings, create)
    const run = await host.open({
      run: "r_1",
      machine: MACHINE,
      repo: "example-org/demo",
      branch: "dm-7-make-the-demo-work",
      onLimit: () => {},
    })
    const made = create.mock.calls[0][0]
    expect(made.snapshot).toBeUndefined()
    expect(made.image).toBeUndefined()
    expect(made.tags).toEqual({
      owner: "ab-runner",
      machine: MACHINE,
      run: "r_1",
    })
    expect(made.networkPolicy.allow["github.com"]).toBeDefined()
    expect(calls[0]).toMatchObject({ cmd: "sh", sudo: true })
    const clone = calls[1]
    expect(clone.env).toMatchObject({
      AB_REPO: "example-org/demo",
      AB_BRANCH: "dm-7-make-the-demo-work",
      AB_DIR: BOX_WORKSPACE,
      GH_TOKEN: PLACEHOLDER,
    })
    // The repo and branch never reach the script's text.
    expect(clone.args?.[1]).not.toContain("example-org/demo")
    expect(JSON.stringify(clone.env)).not.toContain(SECRETS.github)
    expect(run.workspace).toBe(BOX_WORKSPACE)
    expect(await run.handoffScripts()).toBe(true)
    const time = await run.close()
    expect(time.activeCpuMs).toBe(42_000)
    expect(box.stopped && box.deleted).toBe(true)
  })

  it("refuses a malformed repo or branch before making anything", async () => {
    const create = vi.fn<CreateBox>()
    const host = new SandboxHost(settings, create)
    const open = (repo: string | null, branch: string) =>
      host.open({ run: "r", machine: MACHINE, repo, branch, onLimit() {} })
    await expect(open("a/b;rm -rf", "main")).rejects.toThrow(/repository/)
    await expect(open(null, "-x")).rejects.toThrow(/branch/)
    expect(create).not.toHaveBeenCalled()
  })

  it("names an expired snapshot when the Sandbox can't be made from it", async () => {
    const host = new SandboxHost({ ...settings, snapshot: "snap_old" }, () =>
      Promise.reject(new Error("snapshot not found"))
    )
    await expect(
      host.open({
        run: "r",
        machine: MACHINE,
        repo: null,
        branch: "chat-r",
        onLimit() {},
      })
    ).rejects.toThrow(/snap_old.*expired/)
  })

  it("stops and removes the Sandbox when the clone fails", async () => {
    const { box } = fakeBox({
      async runCommand(params) {
        return params.cmd === "sh" && params.env?.AB_REPO ? done(128) : done(0)
      },
    })
    const host = new SandboxHost(settings, async () => box)
    await expect(
      host.open({
        run: "r",
        machine: MACHINE,
        repo: "example-org/demo",
        branch: "main",
        onLimit() {},
      })
    ).rejects.toThrow(/cloning/)
    expect(box.stopped && box.deleted).toBe(true)
  })

  it("keeps the Sandbox alive while the run lives, then stops the run at the limit", async () => {
    vi.useFakeTimers()
    let expires = Date.now() + 30 * 60_000
    const extend = vi.fn(async (ms: number) => {
      expires += ms
    })
    const { box } = fakeBox({ extendTimeout: extend })
    Object.defineProperty(box, "expiresAt", { get: () => new Date(expires) })
    const onLimit = vi.fn()
    const host = new SandboxHost(settings, async () => box)
    const run = await host.open({
      run: "r",
      machine: MACHINE,
      repo: null,
      branch: "chat-r",
      onLimit,
    })
    await vi.advanceTimersByTimeAsync(25 * 60_000)
    expect(extend).toHaveBeenCalledWith(30 * 60_000)
    // The last lease runs to the limit: the run isn't stopped at the check that sees it.
    await vi.advanceTimersByTimeAsync(33 * 60_000)
    expect(onLimit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(7 * 60_000)
    expect(onLimit).toHaveBeenCalledWith(
      "the Sandbox reached its 60-minute limit"
    )
    await run.close()
  })

  it("lets a short maximum run its course before stopping the run", async () => {
    vi.useFakeTimers()
    const start = Date.now()
    const { box } = fakeBox()
    Object.defineProperty(box, "expiresAt", {
      get: () => new Date(start + 8 * 60_000),
    })
    const onLimit = vi.fn()
    const host = new SandboxHost(
      { ...settings, maxMinutes: 8 },
      async () => box
    )
    const run = await host.open({
      run: "r",
      machine: MACHINE,
      repo: null,
      branch: "chat-r",
      onLimit,
    })
    await vi.advanceTimersByTimeAsync(6 * 60_000)
    expect(onLimit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60_000 + 1)
    expect(onLimit).toHaveBeenCalledTimes(1)
    await run.close()
  })

  it("says when the Sandbox couldn't be stopped or removed", async () => {
    const { box } = fakeBox({
      stop: async () => {
        throw new Error("network down")
      },
      delete: async () => {
        throw new Error("gone")
      },
    })
    const log = vi.fn()
    const host = new SandboxHost(settings, async () => box, Date.now, log)
    const run = await host.open({
      run: "r",
      machine: MACHINE,
      repo: null,
      branch: "chat-r",
      onLimit() {},
    })
    await run.close()
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/r: stop .*network down/)
    )
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/r: delete failed: gone/)
    )
  })

  it("starts the CLI in the workspace with the owner's login for Claude and placeholders for the rest", async () => {
    const { box, calls } = fakeBox()
    const host = new SandboxHost(settings, async () => box)
    const run = await host.open({
      run: "r",
      machine: MACHINE,
      repo: null,
      branch: "chat-r",
      onLimit() {},
    })
    const child = run.spawn(
      "claude",
      ["-p"],
      { HOME: "/home/agent", AGENT_BOARD_RUN: "r" },
      "claude"
    )
    await new Promise((r) => child.on("close", r))
    const cli = calls.at(-1)!
    expect(cli).toMatchObject({
      cmd: "claude",
      args: ["-p"],
      cwd: BOX_WORKSPACE,
      stdin: true,
    })
    expect(cli.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe(settings.claudeLogin)
    expect(cli.env?.HOME).toBeUndefined()
    run.spawn("codex", [], {}, "codex")
    await new Promise((r) => setTimeout(r, 0))
    expect(calls.at(-1)?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    await run.close()
  })

  it("drops the bubblewrap prefix: the VM is the box", () => {
    expect(
      unbox(
        "/usr/bin/bwrap",
        ["--ro-bind", "/", "/", "--", "codex", "exec"],
        "/usr/bin/bwrap"
      )
    ).toEqual({ command: "codex", args: ["exec"] })
    expect(unbox("claude", ["-p"], "/usr/bin/bwrap")).toEqual({
      command: "claude",
      args: ["-p"],
    })
    expect(() => unbox("/usr/bin/bwrap", ["--"], "/usr/bin/bwrap")).toThrow()
  })
})

describe("a command in the box as a child process (AB-152)", () => {
  it("writes stdin through, streams output, and closes with the exit code", async () => {
    const written: string[] = []
    let closedStdin = false
    const out = new PassThrough({ objectMode: true })
    let exit!: (code: number) => void
    const exited = new Promise<{ exitCode: number }>((r) => {
      exit = (exitCode) => r({ exitCode })
    })
    const child = new SandboxChild({
      writeStdin: async (data) => void written.push(data),
      closeStdin: async () => void (closedStdin = true),
      logs: () => out,
      wait: () => exited,
      kill: async () => {},
    })
    const lines: string[] = []
    child.stdout.on("data", (d) => lines.push(String(d)))
    child.stdin.write("hello\n")
    child.stdin.end()
    out.write({ stream: "stdout", data: "hi\n" })
    out.end()
    exit(3)
    const [code, signal] = await new Promise<unknown[]>((r) =>
      child.on("close", (...a) => r(a))
    )
    expect(code).toBe(3)
    expect(signal).toBeNull()
    expect(lines.join("")).toBe("hi\n")
    expect(written).toEqual(["hello\n"])
    expect(closedStdin).toBe(true)
  })

  it("keeps a character whole when its bytes arrive in two stdin chunks", async () => {
    const written: string[] = []
    const child = new SandboxChild({
      ...done(0),
      writeStdin: async (data) => void written.push(data),
    })
    const bytes = Buffer.from("é✓", "utf8")
    child.stdin.write(bytes.subarray(0, 1))
    child.stdin.write(bytes.subarray(1, 3))
    child.stdin.end(bytes.subarray(3))
    await new Promise((r) => child.stdin.on("finish", r))
    expect(written.join("")).toBe("é✓")
    expect(written.join("")).not.toContain("\uFFFD")
  })

  it("reports a kill as a signal, as a local process would", async () => {
    let exit!: () => void
    const exited = new Promise<{ exitCode: null }>((r) => {
      exit = () => r({ exitCode: null })
    })
    const kill = vi.fn(async () => exit())
    const child = new SandboxChild({
      writeStdin: async () => {},
      closeStdin: async () => {},
      async *logs() {},
      wait: () => exited,
      kill,
    })
    expect(child.kill("SIGTERM")).toBe(true)
    const [code, signal] = await new Promise<unknown[]>((r) =>
      child.on("close", (...a) => r(a))
    )
    expect(kill).toHaveBeenCalledWith("SIGTERM")
    expect([code, signal]).toEqual([null, "SIGTERM"])
  })
})

describe("the month's Sandbox ledger (AB-152)", () => {
  it("adds a run's time with a conditional write, retrying a lost race", async () => {
    let stored = { seconds: 60, activeCpuMs: 1000, runs: 1 }
    let raced = false
    const store: MonthStore = {
      read: async () => ({ month: stored, etag: "e" }),
      write: async (_key, month) => {
        if (!raced) {
          raced = true
          throw new Error("etag moved")
        }
        stored = month
      },
    }
    expect(
      await addSandboxTime(store, { seconds: 120, activeCpuMs: 500 })
    ).toBe(true)
    expect(stored).toEqual({ seconds: 180, activeCpuMs: 1500, runs: 2 })
    expect(await addSandboxTime(store, { seconds: 0, activeCpuMs: 0 })).toBe(
      false
    )
  })
})

describe("a Sandbox run's adapters", () => {
  it("answer with the runner's model lists, so a request naming a model passes preflight (ABR-02)", async () => {
    const claude = claudeAdapter()
    const codex = codexAdapter()
    claude.models = async () => ({ "claude-x": ["low"] })
    codex.models = async () => ({ "gpt-x": ["high"] })
    const [boxClaude, boxCodex] = sandboxAdapters({ claude, codex }, {})
    expect(await boxClaude.models?.()).toEqual({ "claude-x": ["low"] })
    expect(await boxCodex.models?.()).toEqual({ "gpt-x": ["high"] })
  })
})

describe("a runner's Sandbox endpoint configuration (AB-152)", () => {
  const base = {
    RUNNER_MACHINE: "linux1",
    RUNNER_TEAM: "example-team",
    RUNNER_APP_PRINCIPAL: "vercel:project:prj_app:production",
    RUNNER_OUTPUT: "push",
    RUNNER_BLOB_TOKEN: "vercel_blob_rw_abc",
    RUNNER_HARNESSES: "claude,codex,antigravity",
    RUNNER_SANDBOX: "on",
    RUNNER_SANDBOX_TEAM_ID: "team_abc",
    RUNNER_SANDBOX_PROJECT_ID: "prj_abc",
    RUNNER_SANDBOX_TOKEN: "sdk",
    RUNNER_SANDBOX_GITHUB_TOKEN: "ghp",
    RUNNER_SANDBOX_BOARD_TOKEN: "vt",
    RUNNER_SANDBOX_GIT_EMAIL: "runner@example.com",
    RUNNER_SANDBOX_CLAUDE_LOGIN: "sk-ant-oat01-x",
    RUNNER_SANDBOX_CODEX_CENTS: "150",
    RUNNER_SANDBOX_OPENAI_API_KEY: "sk-openai",
  }

  it("offers the machine's own endpoint first and the Sandbox second, from one runner", () => {
    const config = loadConfig(base)
    expect(config.endpoint).toEqual({
      environment: "home",
      output: "push",
      claudeCents: 0,
    })
    expect(config.endpoints).toEqual([
      config.endpoint,
      {
        environment: "sandbox",
        output: "push",
        claudeCents: 0,
        codexCents: 150,
      },
    ])
    expect(config.sandbox).toMatchObject({
      vcpus: 2,
      maxMinutes: 120,
      claudeLogin: "sk-ant-oat01-x",
      brokered: { github: "ghp", vercel: "vt", openai: "sk-openai" },
    })
    expect(config.sandbox?.snapshot).toBeUndefined()
    // Without the switch, the runner offers its own endpoint alone.
    const home = loadConfig(
      Object.fromEntries(
        Object.entries(base).filter(([k]) => !k.startsWith("RUNNER_SANDBOX"))
      )
    )
    expect(home.endpoints).toEqual([home.endpoint])
    expect(home.sandbox).toBeNull()
  })

  it("offers only Sandbox in hosted mode and refuses incompatible settings", () => {
    const env = { ...base, RUNNER_SANDBOX_ONLY: "on" }
    const config = loadConfig(env)
    expect(config.endpoints.map(declarationText)).toEqual([
      "sandbox:push:0:150",
    ])
    expect(config.endpoint).toEqual(config.endpoints[0])
    expect(config.boardCli).toEqual(["vb", "--scope", "example-team"])
    for (const override of [
      { RUNNER_OUTPUT: "tailnet" },
      { RUNNER_SANDBOX: "off" },
      { RUNNER_LISTEN: "8081", RUNNER_BOARD_ORIGIN: "https://example.com" },
      { RUNNER_ENDPOINTS: "host@ssh", RUNNER_ENDPOINT_HOST_HOST: "agent@host" },
    ]) {
      expect(() => loadConfig({ ...env, ...override })).toThrow(
        /RUNNER_SANDBOX_ONLY/
      )
    }
  })

  it("takes a hosted Daemon's connected Blob store and own identity in place of tokens (ABR-02)", () => {
    const {
      RUNNER_BLOB_TOKEN: _blob,
      RUNNER_SANDBOX_TOKEN: _sdk,
      ...rest
    } = base
    const hosted = {
      ...rest,
      RUNNER_SANDBOX_ONLY: "on",
      BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_connected",
      VERCEL_OIDC_TOKEN_FILE: "/run/oidc",
      VERCEL_PROJECT_ID: "prj_abc",
    }
    const config = loadConfig(hosted)
    expect(config.transcripts).toEqual({
      kind: "blob",
      token: "vercel_blob_rw_connected",
    })
    expect(config.sandbox).not.toHaveProperty("token")
    // An explicit token still wins.
    expect(
      loadConfig({ ...hosted, RUNNER_SANDBOX_TOKEN: "sdk" }).sandbox?.token
    ).toBe("sdk")
    // Its identity only reaches its own project.
    expect(() =>
      loadConfig({ ...hosted, VERCEL_PROJECT_ID: "prj_other" })
    ).toThrow(/Daemon's own project/)
    // Neither stands in on a runner that isn't Sandbox-only, or with no identity.
    expect(() => loadConfig({ ...hosted, RUNNER_SANDBOX_ONLY: "" })).toThrow(
      /RUNNER_SANDBOX_TOKEN/
    )
    expect(() => loadConfig({ ...hosted, VERCEL_OIDC_TOKEN_FILE: "" })).toThrow(
      /RUNNER_SANDBOX_TOKEN/
    )
  })

  it("refuses half a Codex budget, two bases, Sandbox settings without the switch, and sandbox as the machine's own", () => {
    const problems = (env: Record<string, string>) => {
      try {
        loadConfig(env)
        return ""
      } catch (error) {
        return String(error)
      }
    }
    expect(problems({ ...base, RUNNER_SANDBOX_CODEX_CENTS: "" })).toMatch(
      /RUNNER_SANDBOX_CODEX_CENTS and RUNNER_SANDBOX_OPENAI_API_KEY together/
    )
    expect(problems({ ...base, RUNNER_SANDBOX_CLAUDE_LOGIN: "" })).toMatch(
      /RUNNER_SANDBOX_CLAUDE_LOGIN/
    )
    expect(
      problems({
        ...base,
        RUNNER_SANDBOX_SNAPSHOT: "snap_a",
        RUNNER_SANDBOX_IMAGE: "repo:v1",
      })
    ).toMatch(/not both/)
    expect(problems({ ...base, RUNNER_SANDBOX: "" })).toMatch(
      /need RUNNER_SANDBOX=on/
    )
    expect(problems({ ...base, RUNNER_ENVIRONMENT: "sandbox" })).toMatch(
      /RUNNER_SANDBOX=on/
    )
  })
})

describe("a request names its endpoint (AB-152)", () => {
  const machine = {
    endpoints: declarations("home:tailnet:0,sandbox:tailnet:0:150"),
  }
  it("lists a machine's endpoints in one label, its own first", () => {
    expect(declarationsText(machine.endpoints)).toBe(
      "home:tailnet:0,sandbox:tailnet:0:150"
    )
    expect(() => declarations("home:tailnet:0,home:push:0")).toThrow()
    expect(findEndpoint(machine)?.environment).toBe("home")
    expect(findEndpoint(machine, "sandbox")?.codexCents).toBe(150)
    expect(findEndpoint(machine, "gpu")).toBeNull()
    expect(findEndpoint({}, undefined)).toEqual(HOME)
  })

  it("offers only the harnesses that can sign in inside a Sandbox", () => {
    const [home, box] = machine.endpoints
    expect(endpointHarnesses(home, ["claude", "codex", "antigravity"])).toEqual(
      ["claude", "codex", "antigravity"]
    )
    expect(endpointHarnesses(box, ["claude", "codex", "antigravity"])).toEqual([
      "claude",
      "codex",
    ])
    expect(
      endpointHarnesses(declaration("sandbox:tailnet:0"), ["claude", "codex"])
    ).toEqual(["claude"])
    const rows = endpointCatalog([
      {
        name: "linux1",
        ...machine,
        harnesses: ["claude", "antigravity"],
        catalog: {
          claude: { "sonnet-5.5": ["high"] },
          antigravity: { "gemini-4": ["high"] },
        },
      },
    ])
    expect(rows.map((r) => `${r.environment}/${r.harness}`)).toEqual([
      "home/claude",
      "home/antigravity",
      "sandbox/claude",
    ])
  })

  it("carries the environment on the request reply and reads it back", () => {
    const reply = runRequestReply({
      run: "r_0123456789",
      machine: "linux1",
      environment: "sandbox",
      harness: "claude",
      mode: "implement",
    })
    expect(reply.text).toContain("linux1 (sandbox)")
    const parsed = parseRunRequest(reply.labels)
    expect(parsed.ok && parsed.request.environment).toBe("sandbox")
    expect(
      parseRunRequest({ ...reply.labels, environment: "bad name!" }).ok
    ).toBe(false)
  })
})

/** A request for the machine's Sandbox endpoint, as the Run dialog writes it. */
async function requestSandboxRun(
  w: Awaited<ReturnType<typeof setup>>,
  environment = "sandbox"
) {
  await w.memory.team.label(w.taskId, {
    set: { run: `requested:${MACHINE}/${w.harness}:${RUN}` },
  })
  return w.memory.team.as(ADMIN).reply(w.taskId, {
    text: `Run requested on ${MACHINE} (sandbox) with ${w.harness}`,
    labels: {
      kind: "run",
      run: RUN,
      machine: MACHINE,
      environment,
      harness: w.harness,
      mode: "implement",
    },
  })
}

describe("one runner, two endpoints (AB-152)", () => {
  it("runs a request with no environment on the machine itself, even when it offers a Sandbox", async () => {
    const open = vi.fn()
    const prepare = vi.fn(async (plan: { path: string }) => {
      const { mkdirSync } = await import("node:fs")
      mkdirSync(plan.path, { recursive: true })
    })
    const w = await setup({
      mode: "exit",
      runner: {
        prepareWorktree: prepare,
        endpoints: declarations("home:tailnet:0,sandbox:tailnet:0"),
        sandbox: { host: { open } },
      },
    })
    expect(await w.runner.handle(await requestRun(w))).toBe("queued")
    await w.runner.idle()
    expect(open).not.toHaveBeenCalled()
    expect(prepare).toHaveBeenCalled()
    const [session] = replies(await thread(w), "session")
    expect(session.labels.status).toBe("finished")
  })

  it("refuses a local request when the runner offers only Sandbox", async () => {
    const w = await setup({
      mode: "exit",
      runner: { endpoints: declarations("sandbox:push:0") },
    })
    expect(await w.runner.handle(await requestSandboxRun(w, "home"))).toBe(
      "refused"
    )
    expect(replies(await thread(w), "run-status")[0].text).toContain(
      "offers no home endpoint"
    )
  })

  it("refuses a Sandbox request on a runner that offers no Sandbox", async () => {
    const w = await setup({ mode: "exit" })
    expect(await w.runner.handle(await requestSandboxRun(w))).toBe("refused")
    const [refused] = replies(await thread(w), "run-status")
    expect(refused.text).toContain("offers no sandbox endpoint")
  })
})

describe("a run in a Sandbox, start to finish (AB-152)", () => {
  it.each([false, true])(
    "runs the Sandbox CLI and skips the local worktree (Sandbox-only: %s)",
    async (only) => {
      const opened: Parameters<SandboxHost["open"]>[0][] = []
      let closed = 0
      const recorded: unknown[] = []
      const prepare = vi.fn()
      const w = await setup({
        mode: "exit",
        runner: {
          prepareWorktree: prepare,
          endpoints: declarations(
            only ? "sandbox:push:0" : "home:tailnet:0,sandbox:tailnet:0"
          ),
          sandbox: {
            host: {
              open: async (input) => {
                opened.push(input)
                const workspace = join(w.dir, "box")
                const run: SandboxRun = {
                  name: "ab-run-test",
                  workspace,
                  handoffScripts: async () => false,
                  // Runs the fake CLI here, with what the real host would give the box.
                  spawn: (command, args, env) =>
                    spawn(command, args, {
                      env: {
                        ...boxEnv(env, settings.brokered, settings.claudeLogin),
                        PATH: process.env.PATH,
                        FAKE_MODE: "exit",
                        FAKE_STREAM: fixture("claude-stream.jsonl"),
                        FAKE_PROMPT_OUT: join(w.dir, "prompt.json"),
                        FAKE_ENV_OUT: join(w.dir, "env.json"),
                      } as unknown as NodeJS.ProcessEnv,
                      stdio: ["pipe", "pipe", "pipe"],
                    }) as unknown as SandboxChild,
                  close: async () => {
                    closed++
                    return { seconds: 90, activeCpuMs: 30_000 }
                  },
                }
                return run
              },
            },
            recordTime: async (time) => void recorded.push(time),
          },
        },
      })
      expect(
        await w.runner.handle(
          await (only ? requestRun(w) : requestSandboxRun(w))
        )
      ).toBe("queued")
      await w.runner.idle()

      expect(opened[0]).toMatchObject({
        run: RUN,
        machine: MACHINE,
        repo: "example-org/demo",
        branch: "dm-7-make-the-demo-work",
      })
      expect(prepare).not.toHaveBeenCalled()
      expect(closed).toBe(1)
      expect(recorded).toEqual([{ seconds: 90, activeCpuMs: 30_000 }])

      const env = JSON.parse(readFileSync(join(w.dir, "env.json"), "utf8"))
      expect(env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(env.OPENAI_API_KEY).toBeUndefined()
      expect(env.RUNNER_SECRET).toBeUndefined()
      expect(env.GH_TOKEN).toBe(PLACEHOLDER)
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(settings.claudeLogin)

      const t = await thread(w)
      const [started] = replies(t, "run-status")
      expect(started.text).toContain("in a Vercel Sandbox")
      const [session] = replies(t, "session")
      expect(session.labels.status).toBe("finished")
      expect(session.text).toContain("Vercel Sandbox: ran 1m, 30s active CPU.")
    }
  )
})

describe("a run on another endpoint through its executor (AB-158)", () => {
  it("opens the named endpoint's workspace, runs the CLI there without bubblewrap, and closes it", async () => {
    const opened: unknown[] = []
    let closed = 0
    const prepare = vi.fn()
    const checkSignIns = vi.fn()
    const w = await setup({
      mode: "exit",
      runner: {
        prepareWorktree: prepare,
        checkSignIns,
        endpoints: declarations("home:tailnet:0,gpu-box@ssh*1:tailnet:0"),
        executors: {
          "gpu-box": {
            type: "ssh",
            open: async (input) => {
              opened.push(input)
              const path = join(w.dir, "remote")
              return {
                type: "ssh",
                path,
                onMachine: false,
                bubblewrap: false,
                where: " on gpu-box (agent@gpu-box) over SSH",
                spawn: (command, args) =>
                  spawn(command, args, {
                    env: {
                      PATH: process.env.PATH,
                      FAKE_MODE: "exit",
                      FAKE_STREAM: fixture("claude-stream.jsonl"),
                    } as unknown as NodeJS.ProcessEnv,
                    stdio: ["pipe", "pipe", "pipe"],
                  }),
                handoffScripts: async () => false,
                close: async () => {
                  closed++
                  return {}
                },
              }
            },
          },
        },
      },
    })
    expect(await w.runner.handle(await requestSandboxRun(w, "gpu-box"))).toBe(
      "queued"
    )
    await w.runner.idle()
    expect(opened[0]).toMatchObject({
      run: RUN,
      repo: "example-org/demo",
      branch: "dm-7-make-the-demo-work",
    })
    expect(prepare).not.toHaveBeenCalled()
    expect(closed).toBe(1)
    const t = await thread(w)
    const [started] = replies(t, "run-status")
    expect(started.text).toContain("on gpu-box (agent@gpu-box) over SSH")
    // This machine's sign-ins say nothing about that one's (ABR-35).
    expect(checkSignIns).not.toHaveBeenCalled()
    expect(started.text).toContain("Sign-ins on gpu-box weren't checked first.")
    const [session] = replies(t, "session")
    expect(session.labels.status).toBe("finished")
  })
})

describe("stopping and recovering Sandbox runs (ABR-26)", () => {
  it.each(["silent", "replay"] as const)(
    "stops a Sandbox-only runner mid-run (%s), settles the run, releases the claim, clears wip, and closes the Sandbox",
    async (mode) => {
      let closed = 0
      const w = await setup({
        mode: "silent",
        runner: {
          endpoints: declarations("sandbox:push:0"),
          sandbox: {
            host: {
              open: async () => ({
                name: "ab-run-stop-test",
                workspace: join(w.dir, "box"),
                handoffScripts: async () => false,
                spawn: (command, args, env) =>
                  spawn(command, args, {
                    env: {
                      ...boxEnv(env, settings.brokered, settings.claudeLogin),
                      PATH: process.env.PATH,
                      FAKE_MODE: mode,
                      ...(mode === "replay"
                        ? { FAKE_STREAM: fixture("claude-stream.jsonl") }
                        : {}),
                    } as unknown as NodeJS.ProcessEnv,
                    stdio: ["pipe", "pipe", "pipe"],
                  }) as unknown as SandboxChild,
                close: async () => {
                  closed++
                  return { seconds: 12, activeCpuMs: 1_000 }
                },
              }),
            },
          },
        },
      })
      expect(await w.runner.handle(await requestRun(w))).toBe("queued")
      const wantStatus = mode === "replay" ? "waiting" : "started"
      await until(async () =>
        replies(await thread(w), "run-status").some(
          (r) => r.labels.status === wantStatus
        )
      )

      await w.runner.stop("drain deadline")

      expect(closed).toBe(1)
      const t = await thread(w)
      expect(t.message.task?.state).toBe("ready")
      expect(t.message.labels.wip).toBeUndefined()
      expect(t.message.labels["wip-until"]).toBeUndefined()
      expect(t.message.labels.run).toBe(`stopped:${MACHINE}/claude:${RUN}`)
      const [session] = replies(t, "session")
      expect(session.labels.status).toBe("stopped")
      expect(session.text).toContain("drain deadline")
      expect(session.text).toContain("released the task")
    }
  )

  it("sweeps only active Sandboxes tagged with owner=ab-runner and this machine whose run is not live", async () => {
    const stoppedNames: string[] = []
    const host = new SandboxHost(
      settings,
      async () => {
        throw new Error("not used")
      },
      Date.now,
      () => {},
      {
        list: async ({ machine }): Promise<ListedBox[]> => {
          expect(machine).toBe(MACHINE)
          return [
            {
              name: "stale-running",
              status: "running",
              tags: { owner: "ab-runner", machine: MACHINE, run: "r_stale" },
            },
            {
              name: "live-running",
              status: "running",
              tags: { owner: "ab-runner", machine: MACHINE, run: "r_live" },
            },
            {
              name: "other-machine",
              status: "running",
              tags: {
                owner: "ab-runner",
                machine: "other-machine",
                run: "r_other",
              },
            },
            {
              name: "other-owner",
              status: "running",
              tags: { owner: "someone-else", machine: MACHINE, run: "r_ext" },
            },
            {
              name: "already-stopped",
              status: "stopped",
              tags: { owner: "ab-runner", machine: MACHINE, run: "r_done" },
            },
            {
              name: "missing-run-tag",
              status: "running",
              tags: { owner: "ab-runner", machine: MACHINE },
            },
          ]
        },
        stopAndDelete: async (name) => {
          stoppedNames.push(name)
        },
      }
    )

    const stopped = await host.sweepLeftovers({
      machine: MACHINE,
      liveRuns: new Set(["r_live"]),
    })

    expect(stopped).toEqual(["stale-running"])
    expect(stoppedNames).toEqual(["stale-running"])
  })

  it("keeps sweeping when one Sandbox can't be stopped, and doesn't report it as stopped", async () => {
    const logged: string[] = []
    const box = (name: string): ListedBox => ({
      name,
      status: "running",
      tags: { owner: "ab-runner", machine: MACHINE, run: `r_${name}` },
    })
    const host = new SandboxHost(
      settings,
      async () => {
        throw new Error("not used")
      },
      Date.now,
      (line) => logged.push(line),
      {
        list: async () => [box("stuck"), box("next")],
        stopAndDelete: async (name) => {
          if (name === "stuck") throw new Error("API unavailable")
        },
      }
    )

    expect(
      await host.sweepLeftovers({ machine: MACHINE, liveRuns: new Set() })
    ).toEqual(["next"])
    expect(logged).toEqual([
      "leftover Sandbox stuck: stop failed: API unavailable",
    ])
  })

  it("calls sweepLeftovers during recovery on a replacement runner", async () => {
    const calls: { machine: string; liveRuns: string[] }[] = []
    const w = await setup({
      mode: "exit",
      runner: {
        endpoints: declarations("sandbox:push:0"),
        sandbox: {
          host: {
            open: async () => {
              throw new Error("not used")
            },
            sweepLeftovers: async (input) => {
              calls.push({
                machine: input.machine,
                liveRuns: [...input.liveRuns],
              })
              return ["ab-run-leftover"]
            },
          },
        },
      },
    })
    await w.runner.recover()
    expect(calls).toEqual([{ machine: MACHINE, liveRuns: [] }])
  })
})
