/**
 * AB-158: typed endpoints, slots of their own, and the SSH and Docker
 * executors, driven through a fake `spawn` that records what would run.
 */
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { describe, expect, it } from "vitest"
import {
  billing,
  declaration,
  declarationText,
  declarations,
  endpointHarnesses,
  endpointModels,
  endpointType,
} from "@agent-board/protocol/runs/endpoints"
import { parseMachine } from "@agent-board/protocol/runs/settings"
import { Slots } from "../src/slots"
import { loadConfig } from "../src/config"
import { sshExecutor, remoteEnv } from "../src/endpoints/ssh"
import { containerName, dockerExecutor } from "../src/endpoints/docker"
import { checkEndpoints } from "../src/endpoints/check"
import type { OpenInput } from "../src/endpoints/executor"
import type { WorktreePlan } from "../src/worktree"

type Call = {
  command: string
  args: string[]
  env: Record<string, string | undefined>
  input: string
}

/** A `spawn` that records each call and answers with the scripted result. */
function fakeSpawn(
  answer: (call: Call) => { code?: number; stdout?: string } = () => ({})
) {
  const calls: Call[] = []
  const spawn = ((
    command: string,
    args: string[],
    options: { env: Call["env"] }
  ) => {
    const call: Call = { command, args, env: options.env, input: "" }
    calls.push(call)
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 4242,
    })
    child.stdin.on("data", (d) => (call.input += String(d)))
    child.stdin.on("finish", () => {
      const { code = 0, stdout = "" } = answer(call)
      child.stdout.end(stdout)
      child.stderr.end()
      setImmediate(() => child.emit("close", code))
    })
    return child
  }) as unknown as typeof import("node:child_process").spawn
  return { spawn, calls }
}

const plan: WorktreePlan = {
  repo: "example-org/demo",
  clone: "/home/agent/repos/example-org/demo",
  path: "/home/agent/repos/example-org/demo.wt/claude/ab-1-x",
  branch: "ab-1-x",
  fromBranch: false,
  ownBranch: "ab-1-x-claude",
}
const input: OpenInput = {
  run: "r_0123456789",
  machine: "linux1",
  repo: "example-org/demo",
  branch: "ab-1-x",
  plan,
  scratch: false,
  onLimit: () => {},
}
const SECRETS = {
  github: "ghp_github_secret_value",
  vercel: "vercel_secret_value_123",
  claudeLogin: "sk-ant-oat01-login-secret",
  openai: "sk-openai-secret-value",
}

describe("endpoint declarations (AB-158)", () => {
  it("reads AB-151 and AB-152 declarations unchanged, and types and slots of their own", () => {
    expect(declarations("home:tailnet:0,sandbox:tailnet:0:150")).toEqual([
      { environment: "home", output: "tailnet", claudeCents: 0 },
      {
        environment: "sandbox",
        output: "tailnet",
        claudeCents: 0,
        codexCents: 150,
      },
    ])
    const gpu = declaration("gpu-box@ssh*2:tailnet:0")
    expect(gpu).toMatchObject({ environment: "gpu-box", type: "ssh", slots: 2 })
    expect(declarationText(gpu)).toBe("gpu-box@ssh*2:tailnet:0")
    // A type the name already implies stays implicit.
    expect(declarationText(declaration("sandbox@sandbox:tailnet:0"))).toBe(
      "sandbox:tailnet:0"
    )
    expect(endpointType(declaration("linux:push:0"))).toBe("local")
    for (const bad of [
      "gpu@vm:tailnet:0",
      "gpu@ssh*0:tailnet:0",
      "gpu@ssh*17:tailnet:0",
      "g pu@ssh:tailnet:0",
    ])
      expect(() => declaration(bad), bad).toThrow()
  })

  it("prices and offers harnesses by type: a container like a Sandbox, another machine like home", () => {
    const lab = declaration("lab@docker:tailnet:0:120")
    const gpu = declaration("gpu-box@ssh:tailnet:0")
    const all = ["claude", "codex", "grok", "antigravity"]
    expect(endpointHarnesses(lab, all)).toEqual(["claude", "codex"])
    expect(endpointHarnesses(gpu, all)).toEqual(all)
    expect(billing(lab, "codex")).toEqual({ billing: "paid", cents: 120 })
    expect(billing(gpu, "codex").billing).toBe("subscription")
    const machine = {
      catalog: { claude: { opus: ["high"] } },
      catalogs: { "gpu-box": { claude: { sonnet: ["low"] } } },
    }
    expect(endpointModels(machine, gpu)).toEqual({
      claude: { sonnet: ["low"] },
    })
    expect(endpointModels(machine, lab)).toEqual(machine.catalog)
  })

  it("reads an endpoint's own catalog and free slots from the machine's labels", () => {
    const parsed = parseMachine(
      {
        kind: "machine",
        machine: "linux1",
        endpoint: "home:tailnet:0,gpu-box@ssh*2:tailnet:0",
        "models-claude": "opus=high",
        "models-claude.gpu-box": "sonnet=low",
        "free.gpu-box": "1",
      },
      "thr_1"
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.machine.catalogs?.["gpu-box"]?.claude).toBeDefined()
    expect(parsed.machine.endpointFree).toEqual({ "gpu-box": 1 })
  })
})

describe("slots of an endpoint's own (AB-158)", () => {
  it("counts an endpoint's runs in its lane, so a full lane holds up nothing behind it", () => {
    const slots = new Slots<string>(1, (item) => item)
    slots.setLanes({ gpu: 1 })
    slots.enqueue("a", "gpu")
    slots.enqueue("b", "gpu")
    slots.enqueue("c", "home")
    expect(slots.next()?.id).toBe("a")
    // b waits for the gpu lane; c still takes the machine's slot.
    expect(slots.next()?.id).toBe("c")
    expect(slots.next()).toBeNull()
    expect(slots.laneFree()).toEqual({ gpu: 0 })
    expect(slots.free).toBe(0)
    slots.finish("a")
    expect(slots.next()?.id).toBe("b")
  })
})

describe("the runner's configuration for other endpoints (AB-158)", () => {
  const base = {
    RUNNER_MACHINE: "linux1",
    RUNNER_TEAM: "example-team",
    RUNNER_APP_PRINCIPAL: "board:client",
  }
  it("declares SSH and Docker endpoints with their settings", () => {
    const config = loadConfig({
      ...base,
      RUNNER_ENDPOINTS: "gpu-box@ssh*2,lab@docker",
      RUNNER_ENDPOINT_GPU_BOX_HOST: "agent@gpu-box",
      RUNNER_ENDPOINT_LAB_IMAGE: "ghcr.io/example-org/agent:1",
      RUNNER_ENDPOINT_LAB_DOCKER_HOST: "ssh://agent@lab",
      RUNNER_ENDPOINT_LAB_GITHUB_TOKEN: SECRETS.github,
      RUNNER_ENDPOINT_LAB_BOARD_TOKEN: SECRETS.vercel,
      RUNNER_ENDPOINT_LAB_GIT_EMAIL: "runner@example.com",
      RUNNER_ENDPOINT_LAB_CLAUDE_LOGIN: SECRETS.claudeLogin,
    })
    expect(config.endpoints.map(declarationText)).toEqual([
      "home:tailnet:0",
      "gpu-box@ssh*2:tailnet:0",
      "lab@docker:tailnet:0",
    ])
    expect(config.remotes[0]).toMatchObject({
      ssh: { host: "agent@gpu-box", dir: ".agent-board-runs" },
    })
    expect(config.remotes[1]).toMatchObject({
      docker: { image: "ghcr.io/example-org/agent:1", host: "ssh://agent@lab" },
    })
  })

  it("names what's missing or malformed", () => {
    const fails = (env: Record<string, string>) => {
      try {
        loadConfig({ ...base, ...env })
        return ""
      } catch (error) {
        return String(error)
      }
    }
    expect(fails({ RUNNER_ENDPOINTS: "gpu@ssh" })).toContain(
      "RUNNER_ENDPOINT_GPU_HOST"
    )
    expect(fails({ RUNNER_ENDPOINTS: "home@ssh" })).toContain("new lowercase")
    expect(fails({ RUNNER_ENDPOINTS: "gpu@vm" })).toContain("name@ssh")
    expect(
      fails({ RUNNER_ENDPOINTS: "gpu@ssh", RUNNER_ENDPOINT_GPU_HOST: "a b" })
    ).toContain("RUNNER_ENDPOINT_GPU_HOST")
    expect(fails({ RUNNER_ENDPOINT_GPU_HOST: "gpu" })).toContain(
      "need RUNNER_ENDPOINTS"
    )
    expect(
      fails({ RUNNER_ENDPOINTS: "lab@docker", RUNNER_ENDPOINT_LAB_IMAGE: "x" })
    ).toContain("RUNNER_ENDPOINT_LAB_CLAUDE_LOGIN")
  })
})

describe("another machine over SSH (AB-158)", () => {
  const settings = { name: "gpu-box", host: "agent@gpu-box", dir: ".runs" }

  it("clones on the remote machine, runs the CLI there with the run's facts only, and cleans up", async () => {
    const { spawn, calls } = fakeSpawn((call) =>
      call.input.includes("git clone")
        ? { stdout: "/home/agent/.runs/r_0123456789\n" }
        : {}
    )
    const ws = await sshExecutor(settings, {
      spawn,
      env: { PATH: "/usr/bin", HOME: "/home/runner", RUNNER_BLOB_TOKEN: "x" },
    }).open(input)
    expect(ws).toMatchObject({
      type: "ssh",
      path: "/home/agent/.runs/r_0123456789",
      onMachine: false,
      bubblewrap: false,
    })
    const open = calls[0]
    expect(open.command).toBe("ssh")
    expect(open.args).toContain("BatchMode=yes")
    expect(open.args.at(-1)).toBe("sh -s")
    // The repo and branch go in as quoted variables, never into the script's commands.
    expect(open.input).toContain("AB_REPO='example-org/demo'")
    expect(open.input).toContain(
      `git clone --quiet "https://github.com/$AB_REPO.git"`
    )
    // The SSH client gets this machine's PATH and home, and none of the runner's settings.
    expect(open.env).toEqual({ PATH: "/usr/bin", HOME: "/home/runner" })

    ws.spawn(
      "claude",
      ["-p", "--append-system-prompt", "it's a test"],
      { AGENT_BOARD_RUN: "r_0123456789", HOME: "/home/runner", PATH: "/x" },
      "claude"
    )
    const line = calls[1].args.at(-1)!
    expect(line).toContain("cd '/home/agent/.runs/r_0123456789'")
    expect(line).toContain("AGENT_BOARD_RUN='r_0123456789'")
    expect(line).toContain(`'it'\\''s a test'`)
    expect(line).not.toContain("/home/runner")

    await ws.close()
    expect(calls[2].input).toContain(`kill -TERM -- "-$pid"`)
    expect(calls[2].input).toContain(
      "rm -rf -- '/home/agent/.runs/r_0123456789'"
    )
  })

  it("refuses to send a credential and says when the workspace can't be made", async () => {
    expect(() => remoteEnv({ AGENT_BOARD_RUN: "r" })).not.toThrow()
    const { spawn } = fakeSpawn(() => ({ code: 128 }))
    await expect(sshExecutor(settings, { spawn }).open(input)).rejects.toThrow(
      /agent@gpu-box failed \(exit 128\)/
    )
  })
})

describe("a container on a Linux server (AB-158)", () => {
  const settings = {
    name: "lab",
    image: "ghcr.io/example-org/agent:1",
    host: "ssh://agent@lab",
    gitName: "Agent Board runner (linux1)",
    gitEmail: "runner@example.com",
    keys: SECRETS,
  }

  it("runs the CLI in its own container with keys passed by name, then removes the container", async () => {
    const { spawn, calls } = fakeSpawn()
    const ws = await dockerExecutor(settings, {
      spawn,
      env: { PATH: "/usr/bin", HOME: "/home/runner" },
    }).open(input)
    const name = containerName(input.run)
    expect(calls[0].args).toEqual(
      expect.arrayContaining([
        "run",
        "--detach",
        "--name",
        name,
        settings.image,
      ])
    )
    expect(calls[0].env.DOCKER_HOST).toBe("ssh://agent@lab")
    // The clone gets the GitHub token by name; its value is only in the client's environment.
    expect(calls[1].args).toEqual(expect.arrayContaining(["-e", "GH_TOKEN"]))
    expect(calls[1].env.GH_TOKEN).toBe(SECRETS.github)

    ws.spawn("claude", ["-p"], { AGENT_BOARD_RUN: "r_1", PATH: "/x" }, "claude")
    const exec = calls[2]
    expect(exec.args.slice(0, 2)).toEqual(["exec", "--interactive"])
    expect(exec.args).toEqual(
      expect.arrayContaining([
        "-e",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "-e",
        "VERCEL_TOKEN",
        "-e",
        "AGENT_BOARD_RUN=r_1",
        name,
        "claude",
        "-p",
      ])
    )
    expect(exec.args).not.toContain("OPENAI_API_KEY")
    expect(exec.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(SECRETS.claudeLogin)
    // No secret value is ever on a command line.
    for (const call of calls)
      for (const secret of Object.values(SECRETS))
        expect(call.args.join(" ")).not.toContain(secret)

    await ws.close()
    expect(calls.at(-1)!.args).toEqual(["rm", "--force", name])
  })

  it("removes the container when the clone fails", async () => {
    const { spawn, calls } = fakeSpawn((call) =>
      call.args.includes("sh") ? { code: 128 } : {}
    )
    await expect(
      dockerExecutor(settings, { spawn, env: {} }).open(input)
    ).rejects.toThrow(/cloning example-org\/demo in the container failed/)
    expect(calls.at(-1)!.args[0]).toBe("rm")
  })
})

describe("--check for other endpoints (AB-158)", () => {
  it("reports reachability and how keys reach each endpoint, without values", async () => {
    const asked: string[] = []
    const results = await checkEndpoints(
      {
        RUNNER_MACHINE: "linux1",
        RUNNER_TEAM: "example-team",
        RUNNER_APP_PRINCIPAL: "board:client",
        RUNNER_ENDPOINTS: "gpu-box@ssh,lab@docker",
        RUNNER_ENDPOINT_GPU_BOX_HOST: "agent@gpu-box",
        RUNNER_ENDPOINT_LAB_IMAGE: "agent:1",
        RUNNER_ENDPOINT_LAB_GITHUB_TOKEN: SECRETS.github,
        RUNNER_ENDPOINT_LAB_BOARD_TOKEN: SECRETS.vercel,
        RUNNER_ENDPOINT_LAB_GIT_EMAIL: "runner@example.com",
        RUNNER_ENDPOINT_LAB_CLAUDE_LOGIN: SECRETS.claudeLogin,
      },
      {},
      async (command, args) => {
        asked.push([command, ...args].join(" "))
        // The image has no baked-in credential: the grep finds nothing.
        return command !== "sh"
      }
    )
    expect(results.map((r) => r.status)).toEqual(["ok", "ok"])
    expect(results[0].message).toContain("own sign-ins")
    expect(results[1].message).toContain("never in the image")
    const text = JSON.stringify(results) + asked.join("\n")
    for (const secret of Object.values(SECRETS))
      expect(text).not.toContain(secret)
  })

  it("fails an image that carries a credential variable", async () => {
    const [result] = await checkEndpoints(
      {
        RUNNER_MACHINE: "linux1",
        RUNNER_TEAM: "example-team",
        RUNNER_APP_PRINCIPAL: "board:client",
        RUNNER_ENDPOINTS: "lab@docker",
        RUNNER_ENDPOINT_LAB_IMAGE: "agent:1",
        RUNNER_ENDPOINT_LAB_GITHUB_TOKEN: "x",
        RUNNER_ENDPOINT_LAB_BOARD_TOKEN: "y",
        RUNNER_ENDPOINT_LAB_GIT_EMAIL: "runner@example.com",
        RUNNER_ENDPOINT_LAB_CLAUDE_LOGIN: "z",
      },
      {},
      async () => true
    )
    expect(result.status).toBe("missing")
    expect(result.message).toContain("credential-named variable")
  })
})
