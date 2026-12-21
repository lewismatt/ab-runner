import { expect, it } from "vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  decodeModels,
  encodeModels,
  preferred,
  supported,
} from "@ab-runner/protocol/runs/models"
import { claudeAdapter } from "../src/harness/claude"
import { codexAdapter } from "../src/harness/codex"
import {
  antigravityModels,
  claudeModels,
  codexModels,
} from "../src/harness/models"

async function withModelCli(
  script: string,
  test: (command: string) => Promise<void>
) {
  const dir = mkdtempSync(join(tmpdir(), "discover-models-"))
  try {
    const command = join(dir, "models")
    writeFileSync(command, `#!/bin/sh\n${script}\n`, { mode: 0o700 })
    await test(command)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const models = {
  alpha: ["low", "medium"],
  beta: ["high"],
  gamma: ["low", "medium"],
}
const choice = { model: "beta", effort: "high" }
it("groups matching levels and refuses stale or malformed choices", () => {
  expect(decodeModels(encodeModels(models))).toEqual(models)
  expect(decodeModels("alpha:low;bad")).toEqual({})
  expect(preferred(models)).toEqual({ model: "alpha", effort: "medium" })
  expect(preferred(models, choice)).toEqual(choice)
  expect(supported(models, choice)).toBe(true)
  expect(supported(models, { ...choice, model: "alpha" })).toBe(false)
  expect(supported(models, { ...choice, model: "constructor" })).toBe(false)
  expect(supported({}, preferred({}, choice))).toBe(false)
})
it.each([undefined, "session"])(
  "passes the exact pair even on resume (%s)",
  (resume) => {
    const paths = {
      home: "/home/test",
      worktree: "/work",
      gitDir: "/git",
      choice,
    }
    const claude = claudeAdapter({ model: "old" }).command(paths, resume)
    const codex = codexAdapter({ model: "old" }).command(paths, resume)
    expect(claude.args.join(" ")).toContain("--model beta --effort high")
    expect(codex.args.join(" ")).toContain(
      '--model beta -c model_reasoning_effort="high"'
    )
    for (const cli of [claude, codex]) expect(cli.args).not.toContain("old")
  }
)

it.each([256, 257])(
  "advertises a Claude catalog of %i characters only as far as it fits",
  async (size) => {
    const first = "primary-" + "a".repeat(72)
    const second = "secondary-" + "b".repeat(70)
    const preferred = "preferred-" + "p".repeat(size - 188)
    const efforts = ["low", "medium", "high"]
    const catalog = {
      [first]: efforts,
      [second]: efforts,
      [preferred]: efforts,
    }
    expect(encodeModels(catalog)).toHaveLength(size)

    const response = JSON.stringify({
      type: "control_response",
      response: {
        response: {
          models: Object.keys(catalog).map((resolvedModel) => ({
            resolvedModel,
            supportsEffort: true,
            supportedEffortLevels: efforts,
          })),
        },
      },
    })
    await withModelCli(
      "read -r request; printf '%s\\n' \"$RESPONSE\"",
      async (command) => {
        const advertised = await claudeModels(
          command,
          { RESPONSE: response },
          preferred
        )
        expect(Object.keys(advertised)).toEqual(
          size === 256 ? [preferred, first, second] : [preferred, first]
        )
        expect(advertised[preferred]).toEqual(efforts)
        expect(encodeModels(advertised).length).toBeLessThanOrEqual(256)
      }
    )
  }
)

it.each([
  ["Claude", claudeModels],
  ["Codex", codexModels],
  ["Antigravity", antigravityModels],
] as const)(
  "%s surfaces an early process exit and its stderr",
  async (_harness, discover) => {
    await withModelCli(
      "echo 'Could not load model inventory' >&2; exit 7",
      async (command) => {
        await expect(discover(command, {})).rejects.toThrow(
          "Model probe exited with code 7: Could not load model inventory"
        )
      }
    )
  }
)

it("distinguishes a missing Claude executable from a response without models", async () => {
  await withModelCli("read -r request; exit 0", async (command) => {
    await expect(claudeModels(`${command}-missing`, {})).rejects.toThrow(
      "ENOENT"
    )
    await expect(claudeModels(command, {})).rejects.toThrow("No model list")
  })
})

it.each([
  ["stderr", "sleep 25 </dev/null >/dev/null &"],
  ["all stdio", "sleep 25 &"],
] as const)(
  "does not wait for a descendant holding %s after the probe exits",
  async (_held, background) => {
    const dir = mkdtempSync(join(tmpdir(), "discover-models-linger-"))
    const pidFile = join(dir, "sleep.pid")
    try {
      await withModelCli(
        `${background}\necho $! > "$PID_FILE"\necho 'boom' >&2\nexit 7`,
        async (command) => {
          const started = Date.now()
          await expect(
            claudeModels(command, { PID_FILE: pidFile })
          ).rejects.toThrow("Model probe exited with code 7: boom")
          expect(Date.now() - started).toBeLessThan(5_000)
        }
      )
    } finally {
      try {
        const pid = Number(readFileSync(pidFile, "utf8").trim())
        if (pid > 0) process.kill(pid, "SIGKILL")
      } catch {
        // Already gone.
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

it("discovers agy model families, retaining the preferred family within the board limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-models-"))
  try {
    const command = join(dir, "agy")
    writeFileSync(
      command,
      `#!/bin/sh\n[ "$1" = models ] || exit 1\nprintf '%s' "$FIXTURE_MODELS"\n`,
      { mode: 0o700 }
    )
    const observed = readFileSync(
      new URL("./fixtures/antigravity-models.txt", import.meta.url),
      "utf8"
    )
    const future = Array.from(
      { length: 24 },
      (_, i) => `large-future-model-${i}-high\tFuture model\n`
    ).join("")
    const models = await antigravityModels(
      command,
      {
        FIXTURE_MODELS: `\x1b[32mFetching available models…\x1b[0m\r${observed}${future}\x1b[36mgemini-pro-orchestrator-neon\x1b[0m\tOrchestrator\n`,
      },
      "gemini-pro-orchestrator-neon"
    )
    expect(Object.keys(models)[0]).toBe("gemini-pro-orchestrator-neon")
    expect(models["gemini-pro-orchestrator-neon"]).toEqual(["default"])
    expect(models["gemini-4-neon"]).toEqual(["low", "medium", "high", "xhigh"])
    expect(encodeModels(models).length).toBeLessThanOrEqual(256)
    expect(Object.keys(models)).not.toContain("gemini-4-neon-high")
    const preferredVariant = await antigravityModels(
      command,
      { FIXTURE_MODELS: observed },
      "gemini-4-hydrogen-high"
    )
    expect(Object.keys(preferredVariant)[0]).toBe("gemini-4-hydrogen")
    await expect(
      antigravityModels(command, {
        FIXTURE_MODELS: "Please sign in to view available models.",
      })
    ).rejects.toThrow("No Antigravity models reported")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
