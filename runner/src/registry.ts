/**
 * What the runner needs from the registry channel (DESIGN §8, §14.9): the
 * `admins` list, each project's repo and work channel, and its own machine's
 * settings. Pure: it reads roots the board adapter fetched.
 *
 * The machine thread is read with the Settings module the app shares
 * (`lib/runs/settings.ts`, AB-68). A machine thread that doesn't parse falls
 * back to the §14.9 defaults and is logged, never fatal.
 */
import {
  type ReviewSettings,
  DEFAULT_SLOTS,
  KEEP,
  parseRetention,
  readMachines,
  type Retention,
} from "@agent-board/protocol/runs/settings"
import {
  readPolicy,
  type DispatchMode,
} from "@agent-board/protocol/runs/policy"
import {
  readProfiles,
  type ProfileView,
} from "@agent-board/protocol/runs/profiles"
import type { MessageView } from "./board"

export type RegistryProject = {
  slug: string
  name: string
  prefix: string
  /** GitHub `owner/name`. */
  repo: string
  review: "agent" | "human" | "none"
  notes: string
  /** `<slug>/work`. */
  channel: string
}

export type MachineSettings = {
  defaults?: import("@agent-board/protocol/runs/models").Defaults
  /** Runs at once (§14.9, default 2). */
  slots: number
  /** Harnesses enabled on this machine; null when Settings names none. */
  harnesses: string[] | null
}

export type RunnerRegistry = {
  capCents: number
  profiles: ProfileView[]
  dispatch: DispatchMode
  reviews: ReviewSettings
  admins: string[]
  projects: RegistryProject[]
  machine: MachineSettings
  /** The machine's `kind=machine` thread in `agent-board/projects`, if Settings has one (AB-66). */
  machineThread: { id: string; name: string } | null
  /** How long transcripts are kept in the store (§14.9); keep when unset or malformed. */
  retention: Retention
  /** Problems worth logging; none of them stop the runner. */
  problems: string[]
}

export { DEFAULT_SLOTS }

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/
const PREFIX = /^[A-Z][A-Z0-9]{1,5}$/
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/
const REVIEW = new Set(["agent", "human", "none"])

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

export function readRegistry(
  roots: readonly MessageView[],
  machine: string,
  appPrincipal: string,
  /** The board's Vercel team, for the built-in orchestrator (decision AB-153). */
  team: string
): RunnerRegistry {
  const problems: string[] = []
  const configs = roots.filter((r) => r.labels?.kind === "config")
  if (configs.length !== 1)
    problems.push(
      `${configs.length} config threads (kind=config); runs need exactly one, for its admins`
    )
  // With no single config thread, nobody is an admin: requests are refused (fail closed).
  const admins = configs.length === 1 ? list(configs[0].labels.admins) : []
  let retention = KEEP
  if (configs.length === 1) {
    const parsed = parseRetention(configs[0].labels.retention)
    if (parsed.ok) retention = parsed.retention
    else problems.push(`config ${configs[0].id}: ${parsed.problem}`)
  }

  const projects: RegistryProject[] = []
  for (const root of roots) {
    const l = root.labels ?? {}
    if (l.kind) continue // config, machine, and later kinds aren't projects (§14.9)
    if (
      !SLUG.test(l.slug ?? "") ||
      !PREFIX.test(l.prefix ?? "") ||
      !REPO.test(l.repo ?? "")
    ) {
      problems.push(`project thread ${root.id} has a bad slug, prefix or repo`)
      continue
    }
    projects.push({
      slug: l.slug,
      name: l.name || l.slug,
      prefix: l.prefix,
      repo: l.repo,
      review: (REVIEW.has(l.review)
        ? l.review
        : "agent") as RegistryProject["review"],
      notes: root.text,
      channel: `${l.slug}/work`,
    })
  }

  const read = readMachines(roots)
  const lower = machine.toLowerCase()
  for (const bad of read.problems)
    if (bad.problems.some((p) => p.toLowerCase().includes(`"${lower}"`)))
      problems.push(...bad.problems.map((p) => `${p}; using the defaults`))
  const settings = read.machines.find((m) => m.name.toLowerCase() === lower)
  const machineThread = settings
    ? { id: settings.threadId, name: settings.name }
    : null
  const slots = settings?.slots ?? DEFAULT_SLOTS
  // Null (no `harnesses` label): the runner's own list holds.
  const harnesses = settings?.harnesses ?? null

  const { profiles, profileProblems } = readProfiles(
    roots,
    read.machines,
    { admins, appPrincipal },
    team
  )
  return {
    profiles,
    ...readPolicy(roots, admins, appPrincipal),
    admins,
    projects,
    machine: {
      slots,
      harnesses,
      ...(settings?.defaults ? { defaults: settings.defaults } : {}),
    },
    machineThread,
    retention,
    problems: [...problems, ...profileProblems],
  }
}

/** The project whose work channel a task is in. */
export function projectFor(
  registry: RunnerRegistry,
  channel: string
): RegistryProject | undefined {
  return registry.projects.find((p) => p.channel === channel)
}
