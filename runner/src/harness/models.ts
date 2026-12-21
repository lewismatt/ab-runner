import { execFile, spawn, type ExecFileException } from "node:child_process"
import { createInterface } from "node:readline"
import { promisify, stripVTControlCharacters } from "node:util"
import {
  decodeModels,
  encodeModels,
  type Models,
} from "@ab-runner/protocol/runs/models"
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

const MODEL_LABEL_LIMIT = 256
const STDERR_LIMIT = 2048
const EXIT_DRAIN_MS = 1000

function probeError(reason: string, stderr: string) {
  const detail = stderr.slice(0, STDERR_LIMIT).trim()
  return new Error(detail ? `${reason}: ${detail}` : reason)
}

function exitReason(code: number | null, signal: string | null) {
  return signal ? `terminated by ${signal}` : `exited with code ${code}`
}

function prefer(models: Models, preferred?: string): Models {
  return preferred && Object.hasOwn(models, preferred)
    ? { [preferred]: models[preferred], ...models }
    : models
}

// Ask the signed-in CLI for metadata only. Never forward CLI diagnostics,
// account data or unrecognised fields to the board.
async function query(
  command: string,
  args: string[],
  env: Env,
  requests: unknown[],
  parse: (line: string) => Models | undefined,
  via?: readonly string[]
): Promise<Models> {
  const [file, argv] = through(via, command, args)
  const child = spawn(file, argv, {
    env: env as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 15000,
    killSignal: "SIGKILL",
  })
  const lines = createInterface({ input: child.stdout })
  let stderr = ""
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    if (stderr.length < STDERR_LIMIT)
      stderr += chunk.slice(0, STDERR_LIMIT - stderr.length)
  })
  let spawnError: Error | undefined
  let inputError: Error | undefined
  child.on("error", (error) => (spawnError = error))
  child.stdin.on("error", (error) => (inputError = error))
  const { promise: closed, resolve: close } = Promise.withResolvers<{
    code: number | null
    signal: NodeJS.Signals | null
  }>()
  let drain: NodeJS.Timeout | undefined
  // A descendant can keep stdio pipes open after the probe exits; bound the
  // drain so discovery cannot stall heartbeats past its timeout.
  const onExit = () => {
    drain = setTimeout(() => {
      lines.close()
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }, EXIT_DRAIN_MS)
    drain.unref()
  }
  child.once("exit", onExit)
  // On failure, wait until stderr has drained as well as stdout.
  child.once("close", (code, signal) => {
    clearTimeout(drain)
    lines.close()
    close({ code, signal })
  })
  try {
    for (const request of requests)
      child.stdin.write(JSON.stringify(request) + "\n")
    for await (const line of lines) {
      const models = parse(line)
      if (models) return models
    }
    const { code, signal } = await closed
    if (spawnError) throw spawnError
    const reason =
      signal || code !== 0
        ? `Model probe ${exitReason(code, signal)}`
        : (inputError?.message ?? "No model list")
    throw probeError(reason, stderr)
  } catch (error) {
    // JSON.parse errors can quote stdout, which is not a diagnostic channel.
    if (error instanceof SyntaxError)
      throw new Error("Invalid JSON in model discovery output")
    throw error
  } finally {
    child.off("exit", onExit)
    clearTimeout(drain)
    lines.close()
    child.stdin.end()
    child.stdout.destroy()
    child.stderr.destroy()
    child.kill()
  }
}

export async function codexModels(
  command: string,
  env: Env,
  preferred?: string,
  via?: readonly string[]
) {
  const models = await query(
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
    via
  )
  const label = encodeModels(prefer(models, preferred))
  if (label.length > MODEL_LABEL_LIMIT)
    throw new Error("Model list exceeds board label limit")
  return decodeModels(label)
}

export async function claudeModels(
  command: string,
  env: Env,
  preferred?: string,
  via?: readonly string[]
) {
  const models = await query(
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
    via
  )

  const ordered = prefer(models, preferred)
  const label = encodeModels(ordered)
  if (label.length <= MODEL_LABEL_LIMIT) return decodeModels(label)

  // Keep the configured model first, then as many complete models as fit.
  const catalog: Models = {}
  let fitted = ""
  for (const [model, efforts] of Object.entries(ordered)) {
    catalog[model] = efforts
    const candidate = encodeModels(catalog)
    if (candidate.length <= MODEL_LABEL_LIMIT) fitted = candidate
    else delete catalog[model]
  }
  return decodeModels(fitted)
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
  }).catch((error: ExecFileException & { stderr?: string }) => {
    const { code, signal, stderr } = error
    if (typeof code !== "number" && !signal) throw error
    throw probeError(
      `Model probe ${exitReason(typeof code === "number" ? code : null, signal ?? null)}`,
      stderr ?? ""
    )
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
    if (encodeModels(candidate).length <= MODEL_LABEL_LIMIT) catalog = candidate
  }
  return catalog
}
