import { expect, it } from "vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  decodeModels,
  encodeModels,
  preferred,
  supported,
} from "@agent-board/protocol/runs/models"
import { claudeAdapter } from "../src/harness/claude"
import { codexAdapter } from "../src/harness/codex"
import { antigravityModels } from "../src/harness/models"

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
