/**
 * Control-plane settings (DESIGN §14.9, D44): one typed module the app's
 * Settings page and the runner share. Plain shapes and checks with no board
 * import: the board app reads and writes through its `lib/board/settings.ts`,
 * the runner (lewismatt/ab-runner) through its `runner/src/board/`.
 *
 * Each machine is a `kind=machine` thread in the `agent-board/projects`
 * registry channel. Settings writes `machine`, `address`, `slots` and
 * `harnesses`; the machine's runner writes its heartbeat, `seen`, `free` and
 * `runner` (AB-66). The runner also writes `models-<harness>` and `files`
 * (ABR-28), and
 * Settings writes `default-<harness>` (AB-87).
 */
import { REVIEW_POLICIES } from "../tasks/choices.ts"
import {
  CATCH_UP_PROVIDERS,
  isCatchUpProvider,
  PROVIDER_FACTS,
  type CatchUpProvider,
} from "../ai/catch-up/providers.ts"
import { declarations, type Endpoint } from "./endpoints.ts"
import { decodeModels, type Catalog, type Defaults } from "./models.ts"
import { HARNESS_NAME, MACHINE_NAME } from "./records.ts"

export const MACHINE_KIND = "machine"

/** Runs at once when Settings says nothing (§14.9). */
export const DEFAULT_SLOTS = 2
export const MAX_SLOTS = 8

/** A machine whose heartbeat is older than this shows as offline (§14.9). */
export const OFFLINE_AFTER_MS = 15 * 60_000

/** Harnesses a machine can enable (§14.5). */
export const RUN_HARNESSES = ["claude", "codex", "grok", "antigravity"] as const

const HARNESS_LABEL: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok Build",
  antigravity: "Antigravity",
}

export function harnessLabel(name: string): string {
  return Object.hasOwn(HARNESS_LABEL, name) ? HARNESS_LABEL[name] : name
}

/** A tailnet machine host (`linux1`, `linux1.tail1234.ts.net`), with an optional HTTPS port (`:8443`). */
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i

function isValidAddress(value: string): boolean {
  const match = /^([^:]+)(?::(\d+))?$/.exec(value)
  if (!match) return false
  const [, host, portText] = match
  if (!HOSTNAME.test(host)) return false
  if (portText === undefined) return true
  if (portText.startsWith("0")) return false
  const port = Number(portText)
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

function normalizeAddress(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  const match = /^([^:]+?)\.?(:\d+)?$/.exec(trimmed)
  if (!match) return trimmed.replace(/\.$/, "")
  return `${match[1]}${match[2] ?? ""}`
}

export type Heartbeat = {
  /** ISO time the runner last said it was up. */
  seen: string
  /** Free slots then. */
  free: number | null
  /** The runner's version. */
  runner: string | null
}

export type Machine = {
  /** The runner's first endpoint: its own machine (AB-151). */
  endpoint?: Endpoint
  /** Every endpoint its runner offers, the first included (AB-152). */
  endpoints?: Endpoint[]
  catalog?: Catalog
  /** Catalogs of endpoints whose CLIs are their own, by endpoint name (AB-158). */
  catalogs?: Record<string, Catalog>
  /** Free slots of endpoints with slots of their own, at the last heartbeat (AB-158). */
  endpointFree?: Record<string, number>
  defaults?: Defaults
  name: string
  /** The machine's tailnet name, for the live view (AB-66); null until set. */
  address: string | null
  /**
   * The runner answers its file, diff and artifact routes at `address` though
   * its output is `push` (`files=on`, ABR-28). Absent, only a machine whose
   * output is `tailnet` serves them.
   */
  files?: true
  slots: number
  /**
   * Harnesses enabled here. Null when the thread names none (no
   * `harnesses` label): the runner then uses the list in its own config.
   */
  harnesses: string[] | null
  heartbeat: Heartbeat | null
  /** The machine thread's root id. */
  threadId: string
}

/** What Settings edits about a machine. */
export type MachineInput = {
  defaults?: Defaults
  name: string
  address: string
  slots: number
  /**
   * Harnesses enabled here, or null to leave the runner on its own
   * config's list (no `harnesses` label). Null is distinct from an
   * explicit empty list, which runs nothing.
   */
  harnesses: string[] | null
}

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

/** Problems with what Settings is about to write, worded for the form. */
export function validateMachineInput(input: MachineInput): string[] {
  const problems: string[] = []
  if (!MACHINE_NAME.test(input.name))
    problems.push(
      "Name: letters, digits and hyphens, starting with a letter or digit."
    )
  if (input.address && !isValidAddress(input.address))
    problems.push(
      "Tailnet address: a machine name such as linux1.tail1234.ts.net (with optional :port)."
    )
  if (
    !Number.isInteger(input.slots) ||
    input.slots < 1 ||
    input.slots > MAX_SLOTS
  )
    problems.push(`Runs at once: a whole number from 1 to ${MAX_SLOTS}.`)
  if (input.harnesses !== null) {
    const unknown = input.harnesses.filter(
      (h) => !(RUN_HARNESSES as readonly string[]).includes(h)
    )
    if (unknown.length > 0)
      problems.push(`Harnesses: ${unknown.join(", ")} can't run here yet.`)
    if (new Set(input.harnesses).size !== input.harnesses.length)
      problems.push("Harnesses: each one once.")
  }
  return problems
}

/** Trims and lowercases the form's values the way they're stored. */
export function normalizeMachineInput(input: MachineInput): MachineInput {
  return {
    name: input.name.trim(),
    defaults: input.defaults,
    address: normalizeAddress(input.address),
    slots: Number(input.slots),
    harnesses:
      input.harnesses === null
        ? null
        : RUN_HARNESSES.filter((h) => input.harnesses?.includes(h)),
  }
}

/**
 * The labels Settings writes for a machine: `set`, and `unset` for an
 * address that was cleared or harnesses left to the runner's own list.
 * Never the heartbeat, which is the runner's.
 */
export function machineLabels(input: MachineInput): {
  set: Record<string, string>
  unset: string[]
} {
  return {
    set: {
      kind: MACHINE_KIND,
      ...Object.fromEntries(
        Object.entries(input.defaults ?? {}).map(([h, c]) => [
          "default-" + h,
          c.model + ":" + c.effort,
        ])
      ),
      machine: input.name,
      slots: String(input.slots),
      ...(input.harnesses === null
        ? {}
        : { harnesses: input.harnesses.join(",") }),
      ...(input.address ? { address: input.address } : {}),
    },
    unset: [
      ...(input.address ? [] : ["address"]),
      ...(input.harnesses === null ? ["harnesses"] : []),
    ],
  }
}

/**
 * A machine thread's root labels, checked. A bad thread is reported with
 * every problem, never half-read; the project registry reader skips machine
 * threads entirely, so one can't break the project list.
 */
export function parseMachine(
  labels: Record<string, string> | undefined,
  threadId: string
): { ok: true; machine: Machine } | { ok: false; problems: string[] } {
  const l = labels ?? {}
  const at = `machine ${l.machine ? `"${l.machine}" ` : ""}(${threadId})`
  const problems: string[] = []
  let endpoints: Endpoint[] | undefined
  try {
    if (l.endpoint !== undefined) endpoints = declarations(l.endpoint)
  } catch {
    problems.push(`${at}: invalid endpoint declaration`)
  }
  if (l.kind !== MACHINE_KIND) problems.push(`${at}: not a machine thread`)
  if (!MACHINE_NAME.test(l.machine ?? ""))
    problems.push(`${at}: machine="${l.machine ?? ""}" is malformed`)
  if (l.address !== undefined && !isValidAddress(l.address))
    problems.push(`${at}: address="${l.address}" is malformed`)

  let slots = DEFAULT_SLOTS
  if (l.slots !== undefined) {
    const n = Number(l.slots)
    if (Number.isInteger(n) && n >= 1 && n <= MAX_SLOTS) slots = n
    else problems.push(`${at}: slots="${l.slots}" isn't 1 to ${MAX_SLOTS}`)
  }
  const harnesses = l.harnesses === undefined ? null : list(l.harnesses)
  const badHarness = (harnesses ?? []).filter((h) => !HARNESS_NAME.test(h))
  if (badHarness.length > 0)
    problems.push(`${at}: harnesses="${l.harnesses}" is malformed`)

  let heartbeat: Heartbeat | null = null
  if (l.seen !== undefined) {
    if (Number.isNaN(Date.parse(l.seen)))
      problems.push(`${at}: seen="${l.seen}" isn't a time`)
    else {
      const free = l.free === undefined ? null : Number(l.free)
      heartbeat = {
        seen: l.seen,
        free:
          free !== null && Number.isInteger(free) && free >= 0 ? free : null,
        runner: l.runner ?? null,
      }
    }
  }

  if (problems.length > 0) return { ok: false, problems }
  return {
    ok: true,
    machine: {
      name: l.machine,
      ...(endpoints ? { endpoint: endpoints[0], endpoints } : {}),
      catalog: Object.fromEntries(
        RUN_HARNESSES.filter((h) => l["models-" + h] !== undefined).map((h) => [
          h,
          decodeModels(l["models-" + h]),
        ])
      ),
      ...endpointLabels(l),
      defaults: Object.fromEntries(
        RUN_HARNESSES.filter((h) => l["default-" + h] !== undefined).map(
          (h) => {
            const [model, effort, ...extra] = l["default-" + h].split(":")
            return [h, { model, effort: extra.length ? "" : (effort ?? "") }]
          }
        )
      ),
      address: l.address ?? null,
      ...(l.files === "on" ? { files: true as const } : {}),
      slots,
      harnesses,
      heartbeat,
      threadId,
    },
  }
}

/**
 * Whether a machine's runner answers its file, diff and artifact routes over
 * the tailnet: with `tailnet` output it always does, and with `push` output
 * only when its heartbeat says so (ABR-28).
 */
export function servesFiles(
  machine: Pick<Machine, "address" | "endpoint" | "files">
): boolean {
  if (!machine.address) return false
  return machine.files === true || machine.endpoint?.output !== "push"
}

export type MachineStatus = "online" | "offline" | "never"

/** Online when the runner's heartbeat is under 15 minutes old (§14.9). */
export function machineStatus(
  heartbeat: Heartbeat | null,
  now: number = Date.now()
): MachineStatus {
  if (!heartbeat) return "never"
  return now - Date.parse(heartbeat.seen) <= OFFLINE_AFTER_MS
    ? "online"
    : "offline"
}

/** Machine threads among registry roots, parsed; duplicates of a name are problems too. */
export function readMachines(
  roots: readonly {
    id: string
    labels?: Record<string, string>
    deleted?: boolean
  }[]
): {
  machines: Machine[]
  problems: { threadId: string; problems: string[] }[]
} {
  const machines: Machine[] = []
  const problems: { threadId: string; problems: string[] }[] = []
  for (const root of roots) {
    if (root.deleted || root.labels?.kind !== MACHINE_KIND) continue
    const parsed = parseMachine(root.labels, root.id)
    if (!parsed.ok) {
      problems.push({ threadId: root.id, problems: parsed.problems })
      continue
    }
    const twin = machines.find(
      (m) => m.name.toLowerCase() === parsed.machine.name.toLowerCase()
    )
    if (twin) {
      problems.push({
        threadId: root.id,
        problems: [
          `machine "${parsed.machine.name}" (${root.id}): another thread (${twin.threadId}) already names this machine`,
        ],
      })
      continue
    }
    machines.push(parsed.machine)
  }
  machines.sort((a, b) => a.name.localeCompare(b.name))
  return { machines, problems }
}

/** The one-line change note a save posts on the machine's thread, so its history reads in words. */
export function describeChange(
  before: Pick<Machine, "address" | "slots" | "harnesses" | "defaults"> | null,
  after: MachineInput
): string {
  const harnessWords = (h: string[] | null) =>
    h === null ? "the runner's own list" : h.join(", ") || "none"
  if (!before)
    return `Added ${after.name}: runs at once ${after.slots}, harnesses ${harnessWords(after.harnesses)}${after.address ? `, address ${after.address}` : ""}.`
  const parts: string[] = []
  for (const [h, c] of Object.entries(after.defaults ?? {})) {
    const old = before.defaults?.[h]
    if (old?.model !== c.model || old.effort !== c.effort)
      parts.push(h + " default " + c.model + " / " + c.effort)
  }
  if ((before.address ?? "") !== after.address)
    parts.push(after.address ? `address ${after.address}` : "address cleared")
  if (before.slots !== after.slots) parts.push(`runs at once ${after.slots}`)
  const sameHarnesses =
    before.harnesses === null || after.harnesses === null
      ? before.harnesses === after.harnesses
      : before.harnesses.join(",") === after.harnesses.join(",")
  if (!sameHarnesses) parts.push(`harnesses ${harnessWords(after.harnesses)}`)
  return parts.length > 0 ? `Changed: ${parts.join(", ")}.` : "No change."
}

/**
 * Transcript retention (DESIGN §14.8, §14.9, AB-69): the config thread's
 * `retention` label, `keep` or `<n>d`. Unset means keep. A value that doesn't
 * parse also keeps (deleting on a typo would lose transcripts) and is
 * reported, never fatal.
 */
export type Retention = { keep: true } | { keep: false; days: number }

export const KEEP: Retention = { keep: true }
const MIN_RETENTION_DAYS = 1
const MAX_RETENTION_DAYS = 3650

/** The choices the Settings page offers besides keep, in days. */
export const RETENTION_CHOICES = [7, 30, 90, 180, 365] as const

export function parseRetention(
  value: string | undefined
): { ok: true; retention: Retention } | { ok: false; problem: string } {
  const raw = value?.trim() ?? ""
  if (raw === "" || raw === "keep") return { ok: true, retention: KEEP }
  const match = /^([1-9][0-9]{0,3})d$/.exec(raw)
  const days = match ? Number(match[1]) : NaN
  if (
    !Number.isInteger(days) ||
    days < MIN_RETENTION_DAYS ||
    days > MAX_RETENTION_DAYS
  )
    return {
      ok: false,
      problem: `retention="${raw}" isn't keep or a number of days from ${MIN_RETENTION_DAYS} to ${MAX_RETENTION_DAYS} (such as 90d); keeping transcripts`,
    }
  return { ok: true, retention: { keep: false, days } }
}

/** The label value: `keep` or `<n>d`. */
export function formatRetention(retention: Retention): string {
  return retention.keep ? "keep" : `${retention.days}d`
}

/** The retention in words, for Settings and its change notes. */
export function describeRetention(retention: Retention): string {
  if (retention.keep) return "keep transcripts"
  return `delete transcripts after ${retention.days} day${retention.days === 1 ? "" : "s"}`
}

/** Problems with a retention Settings is about to save, worded for the form. */
export function validateRetention(retention: Retention): string[] {
  if (retention.keep) return []
  return Number.isInteger(retention.days) &&
    retention.days >= MIN_RETENTION_DAYS &&
    retention.days <= MAX_RETENTION_DAYS
    ? []
    : [
        `Transcripts: a whole number of days from ${MIN_RETENTION_DAYS} to ${MAX_RETENTION_DAYS}.`,
      ]
}

/** Is a transcript uploaded at `uploadedAt` past its retention at `now`? */
export function isExpired(
  retention: Retention,
  uploadedAt: Date,
  now: Date
): boolean {
  if (retention.keep) return false
  return now.getTime() - uploadedAt.getTime() > retention.days * 86_400_000
}

/** Review permissions (decision AB-150), read from the app's policy records. */
export type ReviewSettings = {
  enabled: boolean
  reviewers: string[]
  merge: boolean
}

/**
 * "Catch me up" on the config thread (AB-88): `catch-up-provider` and
 * `catch-up-model`, both optional. Unset, the app uses its environment
 * (`CATCH_UP_PROVIDER`, `CATCH_UP_MODEL`) as before, so nothing changes
 * until an admin saves a choice. The provider keys stay environment
 * secrets and never come near the board (D49, D62).
 */
export type CatchUpChoice = {
  /** Null: use the environment's provider (or the default). */
  provider: CatchUpProvider | null
  /** Null: the provider's default model. Only with a provider. */
  model: string | null
}

export const NO_CATCH_UP_CHOICE: CatchUpChoice = { provider: null, model: null }

/** A provider's model id: letters, digits and `.`, `-`, `_`, `:`, `/`. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/

/** The config thread's choice; a label that doesn't read is reported and ignored. */
export function parseCatchUpChoice(labels?: Record<string, string>): {
  choice: CatchUpChoice
  problems: string[]
} {
  const problems: string[] = []
  const rawProvider = labels?.["catch-up-provider"]?.trim()
  const rawModel = labels?.["catch-up-model"]?.trim()
  let provider: CatchUpProvider | null = null
  if (rawProvider) {
    if (isCatchUpProvider(rawProvider)) provider = rawProvider
    else
      problems.push(
        `catch-up-provider="${rawProvider}" isn't one of ${CATCH_UP_PROVIDERS.join(", ")}; using the environment's`
      )
  }
  let model: string | null = null
  if (rawModel) {
    if (!MODEL_ID.test(rawModel))
      problems.push(`catch-up-model="${rawModel}" isn't a model id; ignored`)
    else if (!provider)
      problems.push(
        `catch-up-model="${rawModel}" is set without catch-up-provider; ignored`
      )
    else model = rawModel
  }
  return { choice: { provider, model }, problems }
}

/** Problems with a choice Settings is about to save, worded for the form. */
export function validateCatchUpChoice(choice: CatchUpChoice): string[] {
  const problems: string[] = []
  if (choice.provider !== null && !isCatchUpProvider(choice.provider))
    problems.push(
      `Provider: one of ${CATCH_UP_PROVIDERS.map((p) => PROVIDER_FACTS[p].label).join(", ")}.`
    )
  if (choice.model !== null) {
    if (choice.provider === null)
      problems.push("Model: choose a provider first, or leave the model empty.")
    else if (!MODEL_ID.test(choice.model))
      problems.push(
        "Model: a model id such as gemini-flash-latest (letters, digits, . - _ : /)."
      )
  }
  return problems
}

/** Takes only the shape from a form, trimmed; an empty model is the default. */
export function normalizeCatchUpChoice(raw: unknown): CatchUpChoice {
  const r = (raw ?? {}) as { provider?: unknown; model?: unknown }
  const provider =
    typeof r.provider === "string" && r.provider.trim()
      ? (r.provider.trim().toLowerCase() as CatchUpProvider)
      : null
  const model =
    typeof r.model === "string" && r.model.trim() ? r.model.trim() : null
  return { provider, model }
}

/** The labels a choice writes and unsets on the config thread. */
export function catchUpLabels(choice: CatchUpChoice): {
  set: Record<string, string>
  unset: string[]
} {
  const set: Record<string, string> = {}
  const unset: string[] = []
  if (choice.provider) set["catch-up-provider"] = choice.provider
  else unset.push("catch-up-provider")
  if (choice.provider && choice.model) set["catch-up-model"] = choice.model
  else unset.push("catch-up-model")
  return { set, unset }
}

/** The choice in words, for the change note on the config thread. */
export function describeCatchUpChoice(choice: CatchUpChoice): string {
  if (!choice.provider) return "Catch me up uses the environment's provider"
  const facts = PROVIDER_FACTS[choice.provider]
  return `Catch me up uses ${facts.label}, model ${choice.model ?? `${facts.defaultModel} (default)`}`
}

/** The config thread's default review policy for new projects and tasks (§8, D19). */
export const REVIEW_POLICY_CHOICES = REVIEW_POLICIES
export type DefaultReview = (typeof REVIEW_POLICY_CHOICES)[number]

export const isDefaultReview = (value: unknown): value is DefaultReview =>
  typeof value === "string" &&
  (REVIEW_POLICY_CHOICES as readonly string[]).includes(value)

/**
 * An endpoint's own catalog and free slots, as the runner's heartbeat labels
 * them (AB-158): `models-<harness>.<endpoint>` and `free.<endpoint>`.
 */
function endpointLabels(
  labels: Record<string, string>
): Pick<Machine, "catalogs" | "endpointFree"> {
  const catalogs: Record<string, Catalog> = {}
  const endpointFree: Record<string, number> = {}
  for (const [key, value] of Object.entries(labels)) {
    const model = /^models-([a-z0-9-]+)\.([a-z0-9-]{1,40})$/.exec(key)
    if (model && (RUN_HARNESSES as readonly string[]).includes(model[1]))
      (catalogs[model[2]] ??= {})[model[1]] = decodeModels(value)
    const free = /^free\.([a-z0-9-]{1,40})$/.exec(key)
    const n = Number(value)
    if (free && Number.isInteger(n) && n >= 0) endpointFree[free[1]] = n
  }
  return {
    ...(Object.keys(catalogs).length ? { catalogs } : {}),
    ...(Object.keys(endpointFree).length ? { endpointFree } : {}),
  }
}
