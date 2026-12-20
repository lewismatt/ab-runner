/** Permission records use authored text, since anybody with label rights can relabel a message. */
import { validCents } from "./endpoints.ts"
import { profileName } from "../board/profile-name.ts"
import { RUN_HARNESSES, type ReviewSettings } from "./settings.ts"

export const DISPATCH_MODES = ["press", "direct", "direct-home"] as const
export type DispatchMode = (typeof DISPATCH_MODES)[number]
export type Policy = {
  capCents: number
  dispatch: DispatchMode
  reviews: ReviewSettings
}
export type PolicyRecord =
  | { capCents: number }
  | { dispatch: DispatchMode }
  | { reviews: ReviewSettings }
export const DEFAULT_POLICY: Policy = {
  capCents: 0,
  dispatch: "press",
  reviews: { enabled: false, reviewers: [...RUN_HARNESSES], merge: true },
}
const PREFIX = "Agent Board permission policy v1\n"

export function validDispatch(value: unknown): value is DispatchMode {
  return DISPATCH_MODES.some((mode) => mode === value)
}

export function validReviews(value: unknown): value is ReviewSettings {
  const r = value as ReviewSettings | null
  return (
    !!r &&
    typeof r.enabled === "boolean" &&
    typeof r.merge === "boolean" &&
    Array.isArray(r.reviewers) &&
    r.reviewers.length > 0 &&
    r.reviewers.every((h) => RUN_HARNESSES.some((supported) => supported === h))
  )
}

export function policyText(record: PolicyRecord): string {
  return PREFIX + JSON.stringify(record)
}

export type RecordMessage = {
  text: string
  deleted?: boolean
  createdAt?: string
  by?: { principal?: string; profile?: string | null }
}

/** Both served and in-memory boards have local-only identities. */
export function localProfile(by: RecordMessage["by"]): string | null {
  const { principal, profile } = by ?? {}
  if (
    principal === "board:client" ||
    /^local:user:[A-Za-z0-9_-]+$/.test(principal ?? "")
  )
    return profile ?? null
  const match = /^board:client:([A-Za-z][A-Za-z0-9_-]*)$/.exec(principal ?? "")
  return match?.[1] ?? null
}

/**
 * A live record the app's principal posted for an admin (in local development, a local
 * identity with an admin's profile). `allowed`: admin profile names, lower-cased.
 */
export function adminAuthored(
  root: RecordMessage,
  allowed: readonly string[],
  appPrincipal: string
): boolean {
  if (root.deleted) return false
  const { principal, profile } = root.by ?? {}
  const author =
    principal === appPrincipal
      ? profile
      : appPrincipal === "board:client"
        ? localProfile(root.by)
        : null
  return !!author && allowed.includes(author.toLowerCase())
}

/** Admin profile names as `adminAuthored` compares them. */
export const adminProfiles = (admins: readonly string[]) =>
  admins.map((admin) => profileName(admin).toLowerCase())

/** Each setting group has its own history; a dispatch save cannot overwrite reviews. */
export function readPolicy(
  roots: readonly RecordMessage[],
  admins: readonly string[],
  appPrincipal: string
): Policy {
  const result = { ...DEFAULT_POLICY }
  const allowed = adminProfiles(admins)
  let dispatch = false
  let reviews = false
  let cap = false
  for (const root of [...roots].sort((a, b) =>
    (b.createdAt ?? "").localeCompare(a.createdAt ?? "")
  )) {
    if (
      !root.text?.startsWith(PREFIX) ||
      !adminAuthored(root, allowed, appPrincipal)
    )
      continue
    try {
      const value = JSON.parse(root.text.slice(PREFIX.length))
      if (!cap && validCents(value.capCents)) {
        result.capCents = value.capCents
        cap = true
      }
      if (!dispatch && validDispatch(value.dispatch)) {
        result.dispatch = value.dispatch
        dispatch = true
      }
      if (!reviews && validReviews(value.reviews)) {
        result.reviews = value.reviews
        reviews = true
      }
    } catch {
      /* A malformed message is not a policy record. */
    }
    if (dispatch && reviews && cap) break
  }
  return result
}

export function directDispatch(
  mode: DispatchMode,
  endpoint: "home" | "other"
): boolean {
  return mode === "direct" || (mode === "direct-home" && endpoint === "home")
}
