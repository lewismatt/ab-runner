/** A registered project, as the app and the runner read it (decision AB-153). */
import type { ReviewPolicy } from "../tasks/types.ts"

/**
 * Where an agent's unrelated idea lands (DESIGN §6.9, D30): `backlog` (a
 * `stage=backlog` thread a person promotes) or `ready` (a keyed Ready task
 * any agent can pick up). Optional on the registry thread; unset means
 * `backlog`.
 */
export const INTAKE_MODES = ["backlog", "ready"] as const
export type IntakeMode = (typeof INTAKE_MODES)[number]
/** What an unset `intake` label means. */
export const DEFAULT_INTAKE: IntakeMode = "backlog"

export type Project = {
  slug: string
  /** Display name, e.g. "Starcast". */
  name: string
  /** Task key prefix: tasks are keyed `<prefix>-NN`. */
  prefix: string
  /** GitHub `owner/name`. */
  repo: string
  /** `#rrggbb`. */
  accent: string
  /** The project's default review policy (D6, D19). */
  review: ReviewPolicy
  /** Where agents' unrelated ideas land (D30); `backlog` when unset. */
  intake: IntakeMode
  /** The Vercel project on the board's team, when it has one. */
  vercelProject?: string
  /** Agent notes: the root text, injected into handoff prompts. */
  notes: string
  /** The registry thread's root id. */
  threadId: string
}
