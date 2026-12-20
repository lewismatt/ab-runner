import { HARNESS_NAME, MACHINE_NAME } from "./records.ts"
import { RUN_HARNESSES, type Machine } from "./settings.ts"
import { preferred, supported, type Choice } from "./models.ts"
import { adminAuthored, adminProfiles, type RecordMessage } from "./policy.ts"

export type ToolLimits =
  | { kind: "unrestricted" }
  | { kind: "claude"; allowed: string[]; disallowed: string[] }
  | { kind: "codex"; sandbox: "read-only" | "workspace-write" }

export type AgentProfile = {
  name: string
  harness: string
  choice: Choice
  instructions: { kind: "prompt" | "skill"; text: string }
  workspace: "repo" | "none"
  endpoint: string
  limits: ToolLimits
}
export const PROFILE_KIND = "profile"
export const ORCHESTRATOR = "orchestrator"
/** A Vercel team slug, as `vercel --scope` takes it. */
export const TEAM_SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/

/** The orchestrator's tools: the board CLI on one team, reads, and a run id. */
export function orchestratorLimits(
  team: string
): Extract<ToolLimits, { kind: "claude" }> {
  if (!TEAM_SLUG.test(team)) throw new Error(`"${team}" isn't a team slug`)
  return {
    kind: "claude",
    allowed: [
      `Bash(vercel --scope ${team} board *)`,
      "Bash(openssl rand -hex 5)",
      "Read",
      "Glob",
      "Grep",
    ],
    disallowed: ["Edit", "Write", "NotebookEdit", "Agent"],
  }
}

/** The team an orchestrator's limits name, or null when they name none. */
function limitsTeam(limits: ToolLimits | undefined): string | null {
  if (limits?.kind !== "claude") return null
  for (const rule of limits.allowed ?? []) {
    const team = /^Bash\(vercel --scope (\S+) board \*\)$/.exec(rule)?.[1]
    if (team && TEAM_SLUG.test(team)) return team
  }
  return null
}

/**
 * The built-in orchestrator (decision AB-150) for a team, on an endpoint. The
 * app and the runner each pass their own team (decision AB-153).
 */
export function defaultOrchestrator(team: string, endpoint = ""): AgentProfile {
  return {
    name: ORCHESTRATOR,
    harness: "claude",
    choice: { model: "claude-sonnet-5-5", effort: "high" },
    instructions: { kind: "skill", text: "board-orchestrator" },
    workspace: "none",
    endpoint,
    limits: orchestratorLimits(team),
  }
}

export const SKILLS = [
  "agent-board",
  "agent-board-ui",
  "board-orchestrator",
] as const

const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const rules = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= 40 &&
  value.every(
    (rule) =>
      typeof rule === "string" &&
      rule.trim() === rule &&
      rule.length > 0 &&
      rule.length <= 200 &&
      /^[A-Za-z][A-Za-z0-9_]*(?:\([^\r\n\0]*\))?$/.test(rule)
  )

const sameRules = (actual: string[], expected: string[]) =>
  actual.length === expected.length &&
  expected.every((rule, index) => actual[index] === rule)

/** Exact supported limit kinds. Adapters check this again before constructing flags. */
export function limitsProblem(harness: string, limits: unknown): string | null {
  const l = limits as ToolLimits | null
  if (l?.kind === "unrestricted" && Object.keys(l).length === 1) return null
  if (
    harness === "claude" &&
    l?.kind === "claude" &&
    rules(l.allowed) &&
    rules(l.disallowed) &&
    Object.keys(l).length === 3
  )
    return null
  if (
    harness === "codex" &&
    l?.kind === "codex" &&
    (l.sandbox === "read-only" || l.sandbox === "workspace-write") &&
    Object.keys(l).length === 2
  )
    return null
  return `${harness} cannot enforce these tool limits.`
}

/** True when the limits are exactly the orchestrator's, for the team they name. */
function orchestratorRules(limits: ToolLimits): boolean {
  const team = limitsTeam(limits)
  if (!team || limits.kind !== "claude") return false
  const want = orchestratorLimits(team)
  return (
    sameRules(limits.allowed, want.allowed) &&
    sameRules(limits.disallowed, want.disallowed)
  )
}

/** Validates board text and form data on both sides of the request boundary. */
export function validateProfile(
  raw: unknown,
  machines: readonly Pick<Machine, "name" | "harnesses">[]
): string[] {
  const p = raw as AgentProfile | null
  if (!p || typeof p !== "object") return ["Enter a profile."]
  const problems: string[] = []
  if (typeof p.name !== "string" || !HARNESS_NAME.test(p.name))
    problems.push(
      "Name: use lowercase letters, digits and hyphens (32 characters maximum)."
    )
  if (!RUN_HARNESSES.some((h) => h === p.harness))
    problems.push("Choose a supported harness.")
  if (
    typeof p.choice?.model !== "string" ||
    !identifier.test(p.choice.model) ||
    typeof p.choice.effort !== "string" ||
    !identifier.test(p.choice.effort)
  )
    problems.push("Enter a model and effort.")
  if (p.workspace !== "repo" && p.workspace !== "none")
    problems.push("Choose a repository or empty workspace.")
  if (
    typeof p.instructions?.text !== "string" ||
    !p.instructions.text.trim() ||
    p.instructions.text.length > 5000 ||
    (p.instructions.kind !== "prompt" &&
      !(
        p.instructions.kind === "skill" &&
        SKILLS.some((skill) => skill === p.instructions.text)
      ))
  )
    problems.push("Enter a prompt or select an installed skill.")
  const endpoint = machines.find((m) => m.name === p.endpoint)
  if (
    typeof p.endpoint !== "string" ||
    !MACHINE_NAME.test(p.endpoint) ||
    !endpoint
  )
    problems.push("Choose a registered home machine.")
  else if (endpoint.harnesses && !endpoint.harnesses.includes(p.harness))
    problems.push("Enable the harness on the selected machine.")
  const limit = limitsProblem(p.harness, p.limits)
  if (limit) problems.push(limit)
  // The built-in role keeps the same capability restrictions when its model or endpoint changes.
  if (
    (p.name === ORCHESTRATOR ||
      (p.instructions?.kind === "skill" &&
        p.instructions.text === "board-orchestrator")) &&
    (p.name !== ORCHESTRATOR ||
      p.harness !== "claude" ||
      p.workspace !== "none" ||
      p.instructions?.kind !== "skill" ||
      p.instructions.text !== "board-orchestrator" ||
      limit !== null ||
      p.limits.kind !== "claude" ||
      !orchestratorRules(p.limits))
  )
    problems.push(
      "Orchestrator requires Claude Code, an empty workspace, its skill and its board-only tools."
    )
  return problems
}

export type ProfileView = AgentProfile & { threadId: string | null }
/** Who may define profiles: the app's principal for an admin (`readPolicy`'s rule). */
export type ProfileTrust = { admins: readonly string[]; appPrincipal: string }
type ProfileRoot = RecordMessage & { id: string }

const PROFILE_PREFIX = "Agent Board agent profile v1\n"
/** A profile record's text: authored, so a label edit can't rename, hide or forge one. */
export function profileText(profile: AgentProfile): string {
  const { name, endpoint, harness, choice, instructions, limits, workspace } =
    profile
  return (
    PROFILE_PREFIX +
    JSON.stringify({
      name,
      endpoint,
      harness,
      choice,
      instructions,
      limits,
      workspace,
    })
  )
}

/**
 * The trusted profile records, newest first, with the name each one's text gives (null
 * when the text doesn't parse). Labels play no part: anybody with label rights can relabel
 * a message, and any board writer (an agent too) can post one, so only live records the
 * app posted for an admin count.
 */
export function profileRecords<T extends ProfileRoot>(
  roots: readonly T[],
  trust: ProfileTrust
): { root: T; name: string | null; value: unknown }[] {
  const allowed = adminProfiles(trust.admins)
  return roots
    .filter(
      (r) =>
        r.text?.startsWith(PROFILE_PREFIX) &&
        adminAuthored(r, allowed, trust.appPrincipal)
    )
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))
    .map((root) => {
      try {
        const value: unknown = JSON.parse(
          root.text.slice(PROFILE_PREFIX.length)
        )
        const name = (value as { name?: unknown } | null)?.name
        return { root, name: typeof name === "string" ? name : null, value }
      } catch {
        return { root, name: null, value: null }
      }
    })
}

export function readProfiles<T extends ProfileRoot>(
  roots: readonly T[],
  machines: readonly Pick<
    Machine,
    "name" | "harnesses" | "catalog" | "defaults"
  >[],
  trust: ProfileTrust,
  /** The board's team, for the built-in orchestrator's limits (decision AB-153). */
  team: string
) {
  const profiles: ProfileView[] = []
  const problems: string[] = []
  const seen = new Set<string>()
  for (const { root, name, value } of profileRecords(roots, trust)) {
    if (name === null) {
      problems.push(`${root.id}: not a profile record.`)
      continue
    }
    if (seen.has(name)) continue // newest trusted record wins
    seen.add(name)
    const errors = validateProfile(value, machines)
    if (errors.length) problems.push(`${name}: ${errors.join(" ")}`)
    else {
      const p = value as AgentProfile
      profiles.push({
        name: p.name,
        harness: p.harness,
        choice: { model: p.choice.model, effort: p.choice.effort },
        instructions: p.instructions,
        workspace: p.workspace,
        endpoint: p.endpoint,
        limits: p.limits,
        threadId: root.id,
      })
    }
  }
  // Unsaved, the orchestrator runs on the first machine that can run Claude Code.
  const home = machines.find(
    (m) => !validateProfile(defaultOrchestrator(team, m.name), machines).length
  )
  if (!seen.has(ORCHESTRATOR) && home && TEAM_SLUG.test(team)) {
    const fallback = defaultOrchestrator(team, home.name)
    const models = home.catalog?.claude
    const choice = supported(models, fallback.choice)
      ? fallback.choice
      : (preferred(models, home.defaults?.claude) ?? fallback.choice)
    profiles.unshift({ ...fallback, choice, threadId: null })
  }
  profiles.sort((a, b) =>
    a.name === ORCHESTRATOR
      ? -1
      : b.name === ORCHESTRATOR
        ? 1
        : a.name.localeCompare(b.name)
  )
  return { profiles, profileProblems: problems }
}

export function profileMatches(
  profile: AgentProfile | undefined,
  request: { machine: string; harness: string; choice?: Choice }
): profile is AgentProfile {
  return (
    !!profile &&
    profile.endpoint === request.machine &&
    profile.harness === request.harness &&
    profile.choice.model === request.choice?.model &&
    profile.choice.effort === request.choice?.effort
  )
}
