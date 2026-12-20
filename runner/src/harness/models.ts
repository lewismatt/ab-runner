import { execFile, spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { promisify, stripVTControlCharacters } from "node:util"
import {
  decodeModels,
  encodeModels,
  type Models,
} from "@agent-board/protocol/runs/models"
import type { Env } from "../exec"
import { shellLine } from "../endpoints/executor"

/**
 * A command run on this machine, or through `via` (AB-158): an SSH client and
 * its destination, which runs the command line on another machine.
 */
function through(
  via: readonly string[] | undefined,
  command: string,
  args: string[]
): [string, string[]] {
  return via?.length
    ? [via[0], [...via.slice(1), shellLine([command, ...args])]]
    : [command, args]
}

// Ask the signed-in CLI for metadata only. Never forward CLI diagnostics,
// account data or unrecognised fields to the board.
async function query(
  command: string,
  args: string[],
  env: Env,
  requests: unknown[],
  parse: (line: string) => Models | undefined,
  preferred?: string,
  via?: readonly string[]
) {
  const [file, argv] = through(via, command, args)
  const child = spawn(file, argv, {
    env: env as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 15000,
    killSignal: "SIGKILL",
  })
  const lines = createInterface({ input: child.stdout })
  child.on("error", () => lines.close())
  child.stdin.on("error", () => lines.close())
  try {
    for (const request of requests)
      child.stdin.write(JSON.stringify(request) + "\n")
    for await (const line of lines) {
      const models = parse(line)
      if (!models) continue
      const ordered =
        preferred && Object.hasOwn(models, preferred)
          ? { [preferred]: models[preferred], ...models }
          : models
      const label = encodeModels(ordered)
      if (label.length > 256)
        throw new Error("Model list exceeds board label limit")
      return decodeModels(label)
    }
    throw new Error("No model list")
  } finally {
    child.stdin.end()
    child.kill()
  }
}

export function codexModels(
  command: string,
  env: Env,
  preferred?: string,
  via?: readonly string[]
) {
  return query(
    command,
    ["app-server"],
    env,
    [
      {
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "agent-board", version: "1" } },
      },
      { id: 2, method: "model/list", params: {} },
    ],
    (line) => {
      const msg = JSON.parse(line)
      if (msg.id !== 2) return
      const models: Models = {}
      for (const m of msg.result.data)
        if (!m.hidden)
          models[m.model] = m.supportedReasoningEfforts.map(
            (e: { reasoningEffort: string }) => e.reasoningEffort
          )
      return models
    },
    preferred,
    via
  )
}
export function claudeModels(
  command: string,
  env: Env,
  preferred?: string,
  via?: readonly string[]
) {
  return query(
    command,
    [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
    ],
    env,
    [
      {
        type: "control_request",
        request_id: "models",
        request: { subtype: "initialize" },
      },
    ],
    (line) => {
      const list = JSON.parse(line).response?.response?.models
      if (!list) return
      const models: Models = {}
      for (const m of list)
        if (
          m.resolvedModel &&
          m.supportsEffort &&
          Array.isArray(m.supportedEffortLevels)
        )
          models[m.resolvedModel] ??= m.supportedEffortLevels
      return models
    },
    preferred,
    via
  )
}

const listModels = promisify(execFile)
const AGY_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"]
const AGY_VARIANT = /^(.+)-(none|low|medium|high|xhigh|max)$/

/** `agy models` emits tab-separated slugs and display names. */
export async function antigravityModels(
  command: string,
  env: Env,
  preferred?: string,
  via?: readonly string[]
): Promise<Models> {
  const [file, argv] = through(via, command, ["models"])
  const { stdout } = await listModels(file, argv, {
    env: env as NodeJS.ProcessEnv,
    timeout: 15_000,
    killSignal: "SIGKILL",
  })
  const slugs = stripVTControlCharacters(stdout)
    .split(/[\r\n]+/)
    .flatMap((line) => {
      const match = /^\s*([a-zA-Z0-9][a-zA-Z0-9._-]{0,79})\t\S/.exec(line)
      return match ? [match[1]] : []
    })

  const groups = new Map<string, Set<string>>()
  for (const slug of slugs) {
    const variant = AGY_VARIANT.exec(slug)
    const model = variant?.[1] ?? slug
    const effort = variant?.[2] ?? "default"
    const levels = groups.get(model) ?? new Set<string>()
    levels.add(effort)
    groups.set(model, levels)
  }
  if (!groups.size) throw new Error("No Antigravity models reported")

  // Keep the configured model first, even if it names an effort variant.
  const preferredGroup =
    preferred && slugs.includes(preferred)
      ? (AGY_VARIANT.exec(preferred)?.[1] ?? preferred)
      : preferred
  const ordered = new Map<string, Set<string>>()
  if (preferredGroup && groups.has(preferredGroup))
    ordered.set(preferredGroup, groups.get(preferredGroup)!)
  for (const [model, levels] of groups) ordered.set(model, levels)

  let catalog: Models = {}
  for (const [model, levels] of ordered) {
    const efforts = AGY_EFFORTS.filter((effort) => levels.has(effort))
    const candidate = {
      ...catalog,
      [model]: efforts.length ? efforts : ["default"],
    }
    if (encodeModels(candidate).length <= 256) catalog = candidate
  }
  return catalog
}
