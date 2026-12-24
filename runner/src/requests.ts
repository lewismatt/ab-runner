/**
 * Which run requests the runner accepts (DESIGN §14.4, §9.5). Pure.
 *
 * A run starts only on a `kind=run` reply naming this machine, written by an
 * admin from the registry's `admins` list, either:
 * - through the board app's production deployment, with the admin's profile
 *   (`<admin> via agent-board`), or
 * - as the admin's own Vercel user, with no profile, when `acceptOwnUser` is
 *   on (off by default, D45: the agent user is signed in as the owner, so a
 *   process in a run could otherwise write a request as him).
 * Automatic reviews additionally allow replies posted by this process while enabled.
 * The verified admin’s orchestrator profile is accepted only under the current direct policy.
 * A request written with a harness profile (`--as claude`), by another app,
 * or by anyone else is refused. The `run` label alone never starts a run: the
 * board doesn't say who set it.
 */
import {
  endpointHarnesses,
  findEndpoint,
  type Endpoint,
} from "@ab-runner/protocol/runs/endpoints"
import {
  directDispatch,
  localProfile,
  type DispatchMode,
} from "@ab-runner/protocol/runs/policy"
import type { ReviewSettings } from "@ab-runner/protocol/runs/settings"
import { profileName } from "@ab-runner/protocol/board/profile-name"
import {
  parseCancelRequest,
  parseMergeRequest,
  parseRunRequest,
  type CancelRequest,
  type MergeRequest,
  type RunRequest,
} from "@ab-runner/protocol/runs/records"
import { authorOf, type MessageView } from "./board"

export type Trust = {
  admins: readonly string[]
  /** The board app's production principal: `vercel:project:<project id>:production`. */
  appPrincipal: string
  /** Accept an admin's own login with no profile (§14.4). */
  acceptOwnUser: boolean
  /** What a person's own login looks like as a principal. */
  personPrincipal: RegExp
}

export const VERCEL_PERSON = /^vercel:user:[A-Za-z0-9_-]+$/

export type Verdict =
  | { kind: "accept"; request: RunRequest; admin: string }
  /** Not for this runner, or not a request at all: say nothing. */
  | { kind: "ignore"; reason: string }
  /** For this runner but not allowed: one `refused` status reply. */
  | { kind: "refuse"; request: RunRequest; reason: string }

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** The admin a request's author is, or null. */
export function adminAuthor(
  message: Pick<MessageView, "by" | "author">,
  trust: Trust
): string | null {
  const { principal, profile } = authorOf(message)
  if (principal === trust.appPrincipal && profile) {
    return (
      trust.admins.find((admin) => same(profileName(admin), profile)) ?? null
    )
  }
  if (
    trust.acceptOwnUser &&
    !profile &&
    trust.personPrincipal.test(principal) &&
    message.author?.kind === "person" &&
    message.author.verified === true
  ) {
    const handle = message.author.handle
    return trust.admins.find((admin) => same(admin, handle)) ?? null
  }
  return null
}

/**
 * The run an admin asks this machine to cancel (ABR-30), or null when the
 * reply isn't a cancel request for it or an admin didn't write it. Only an
 * admin's own request counts, through the app or (`acceptOwnUser`) their own
 * login: never the orchestrator's or a harness's.
 */
export function cancelRequested(
  message: MessageView,
  context: { machine: string; trust: Trust }
): CancelRequest | null {
  if (message.deleted || message.re === null) return null
  const parsed = parseCancelRequest(message.labels)
  if (!parsed.ok || parsed.request.machine !== context.machine) return null
  return adminAuthor(message, context.trust) ? parsed.request : null
}

/**
 * The merge an admin asks for (ABR-31), on any machine, or null when the reply
 * isn't a merge request or an admin didn't write it through the app. Their own
 * login doesn't count here, even with `acceptOwnUser`: a merge can't be undone.
 */
export function mergeRequested(
  message: MessageView,
  trust: Trust
): { request: MergeRequest; admin: string } | null {
  if (message.deleted || message.re === null) return null
  const parsed = parseMergeRequest(message.labels)
  if (!parsed.ok) return null
  const admin = adminAuthor(message, { ...trust, acceptOwnUser: false })
  return admin ? { request: parsed.request, admin } : null
}

export function evaluateRequest(
  message: MessageView,
  context: {
    automaticReplyId?: string
    reviews?: ReviewSettings
    /** The runner's endpoints, its own first (AB-152); unset, home alone. */
    endpoints?: readonly Endpoint[]
    dispatch?: DispatchMode
    machine: string
    harnesses: readonly string[]
    trust: Trust
  }
): Verdict {
  if (message.deleted) return { kind: "ignore", reason: "deleted" }
  if (message.re === null)
    return { kind: "ignore", reason: "a thread root, not a reply" }
  const parsed = parseRunRequest(message.labels)
  if (!parsed.ok) return { kind: "ignore", reason: parsed.problem }
  const { request } = parsed
  if (request.machine !== context.machine)
    return { kind: "ignore", reason: `for machine ${request.machine}` }
  const endpoint = findEndpoint(
    { endpoints: context.endpoints },
    request.environment
  )

  const { profile, principal } = authorOf(message)
  const automatic =
    context.automaticReplyId === message.id &&
    request.mode === "review" &&
    (principal === "board:client" ||
      context.trust.personPrincipal.test(principal)) &&
    profile === `runner-${context.machine}` &&
    context.reviews?.enabled &&
    context.reviews.reviewers.includes(request.harness)
  const orchestrator =
    profile === "orchestrator" &&
    (((context.trust.appPrincipal === "board:client" ||
      context.trust.appPrincipal === principal) &&
      localProfile(message.by) === "orchestrator") ||
      (context.trust.personPrincipal.test(principal) &&
        message.author?.verified === true &&
        context.trust.admins.some((admin) =>
          same(`${admin}/orchestrator`, message.author!.handle)
        ))) &&
    directDispatch(
      context.dispatch ?? "press",
      endpoint?.environment === "home" ? "home" : "other"
    ) &&
    !request.override &&
    message.channel !== "agent-board/sessions"
  const admin =
    automatic || orchestrator ? profile : adminAuthor(message, context.trust)
  if (!admin)
    return {
      kind: "refuse",
      request,
      reason:
        profile === "orchestrator"
          ? "Not started: direct dispatch is disabled or this orchestrator request is not authorized."
          : "Not started: run requests are taken only from an admin, through the board app or their own login.",
    }
  if (!context.harnesses.includes(request.harness))
    return {
      kind: "refuse",
      request,
      reason: `Not started: ${request.harness} isn't enabled on ${context.machine}.`,
    }
  if (!endpoint)
    return {
      kind: "refuse",
      request,
      reason: `Not started: ${context.machine} offers no ${request.environment} endpoint.`,
    }
  if (!endpointHarnesses(endpoint, [request.harness]).length)
    return {
      kind: "refuse",
      request,
      reason: `Not started: ${request.harness} can't run in ${context.machine}'s ${endpoint.environment} endpoint.`,
    }
  return {
    kind: "accept",
    request:
      request.environment === undefined && endpoint.environment === "sandbox"
        ? { ...request, environment: endpoint.environment }
        : request,
    admin,
  }
}
