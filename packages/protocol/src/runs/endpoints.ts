import type { Catalog } from "./models.ts"

/**
 * Where an endpoint runs its work (AB-158): on the runner's own machine
 * (`local`, in bubblewrap), in a Vercel Sandbox the runner makes (`sandbox`),
 * on another Linux machine the runner reaches over SSH (`ssh`), or in a
 * container on a Linux server (`docker`).
 */
export const ENDPOINT_TYPES = ["local", "sandbox", "ssh", "docker"] as const
export type EndpointType = (typeof ENDPOINT_TYPES)[number]

export type Endpoint = {
  /** The endpoint's name, unique on its runner: what a request's `environment` names. */
  environment: string
  /**
   * How it runs (AB-158). Absent, the name says: `sandbox` is a Sandbox and
   * any other name the machine itself, as AB-151 and AB-152 declared them.
   */
  type?: EndpointType
  /**
   * Runs at once on this endpoint alone (AB-158). Absent, its runs share the
   * machine's slots, as the machine's own and AB-152's Sandbox runs do.
   */
  slots?: number
  output: "push" | "tailnet"
  claudeCents: number
  /**
   * Codex's budget per CLI invocation in a Vercel Sandbox (AB-152), where it
   * has no subscription sign-in and runs on an API key. Absent elsewhere.
   */
  codexCents?: number
}
/** The environment whose runs happen in a Vercel Sandbox the runner hosts (AB-152). */
export const SANDBOX = "sandbox"
export const HOME: Endpoint = {
  environment: "home",
  output: "tailnet",
  claudeCents: 0,
}
export function validCents(n: unknown): n is number {
  return (
    typeof n === "number" &&
    Number.isSafeInteger(n) &&
    n >= 0 &&
    n <= 100_000_000
  )
}
/** At most this many runs at once on one endpoint of its own. */
export const MAX_ENDPOINT_SLOTS = 16

/** How an endpoint runs: its declared type, or what its name has meant since AB-152. */
export function endpointType(endpoint: Endpoint): EndpointType {
  return (
    endpoint.type ?? (endpoint.environment === SANDBOX ? "sandbox" : "local")
  )
}

/** An endpoint's head: `name`, then `@type` and `*slots` when declared (AB-158). */
const HEAD = /^([a-zA-Z0-9_-]{1,40})(?:@([a-z]+))?(?:\*(\d{1,2}))?$/

/**
 * One endpoint's declaration: `name[@type][*slots]:output:claude[:codex]`
 * (AB-151, AB-152; type and slots AB-158), such as `home:tailnet:0`,
 * `sandbox:tailnet:0:150` or `gpu-box@ssh*2:tailnet:0`.
 */
export function declaration(raw?: string): Endpoint {
  if (raw === undefined) return HOME
  const [head, output, cost, codex, ...extra] = raw.split(":")
  const parts = HEAD.exec(head ?? "")
  const [, environment, type, slotText] = parts ?? []
  const slots = slotText === undefined ? undefined : Number(slotText)
  const claudeCents = Number(cost)
  const codexCents = codex === undefined ? undefined : Number(codex)
  if (
    !parts ||
    extra.length ||
    (type !== undefined &&
      !(ENDPOINT_TYPES as readonly string[]).includes(type)) ||
    (slots !== undefined && (slots < 1 || slots > MAX_ENDPOINT_SLOTS)) ||
    (codex !== undefined &&
      (!/^\d+$/.test(codex) || !validCents(codexCents))) ||
    (output !== "push" && output !== "tailnet") ||
    !/^\d+$/.test(cost) ||
    !validCents(claudeCents)
  )
    throw new Error("Invalid endpoint declaration")
  const endpoint: Endpoint = {
    environment,
    output,
    claudeCents,
    ...(codexCents ? { codexCents } : {}),
  }
  // A type that is what the name already says stays implicit, so labels read as before.
  if (type && type !== endpointType(endpoint))
    endpoint.type = type as EndpointType
  if (slots !== undefined) endpoint.slots = slots
  return endpoint
}
/** The label form of a declaration: `name[@type][*slots]:output:claude[:codex]`. */
export function declarationText(endpoint: Endpoint): string {
  const implicit = endpoint.environment === SANDBOX ? "sandbox" : "local"
  return [
    endpoint.environment +
      (endpointType(endpoint) !== implicit
        ? `@${endpointType(endpoint)}`
        : "") +
      (endpoint.slots ? `*${endpoint.slots}` : ""),
    endpoint.output,
    endpoint.claudeCents,
    ...(endpoint.codexCents ? [endpoint.codexCents] : []),
  ].join(":")
}

/** Endpoints whose box can't hold a subscription sign-in of its own for Codex (AB-152, AB-158). */
function boxed(endpoint: Endpoint): boolean {
  const type = endpointType(endpoint)
  return type === "sandbox" || type === "docker"
}
/**
 * What a run on this endpoint costs. Claude is paid wherever the endpoint
 * declares a Claude budget. Codex in a Sandbox has no subscription sign-in, so
 * it is always paid there (AB-152); with no budget declared it costs 0 cents
 * and the runner refuses it, never running it free.
 */
export function billing(endpoint: Endpoint = HOME, harness: string) {
  if (harness === "claude" && endpoint.claudeCents)
    return { billing: "paid" as const, cents: endpoint.claudeCents }
  if (harness === "codex" && boxed(endpoint))
    return { billing: "paid" as const, cents: endpoint.codexCents ?? 0 }
  return { billing: "subscription" as const, cents: 0 }
}
/** At most this many endpoints on one runner (AB-158: was 4 in AB-152). */
export const MAX_ENDPOINTS = 8

/**
 * A machine's runner can offer several endpoints (AB-152): its own machine
 * and, for example, Vercel Sandboxes it hosts. The `endpoint` label lists
 * them, comma-separated, the machine's own first; each run request names the
 * environment it wants, and one with none goes to the first.
 */
export function declarations(raw?: string): Endpoint[] {
  if (raw === undefined) return [HOME]
  const list = raw.split(",").map((part) => declaration(part))
  const environments = new Set(list.map((e) => e.environment))
  if (list.length > MAX_ENDPOINTS || environments.size !== list.length)
    throw new Error("Invalid endpoint declaration")
  return list
}
export function declarationsText(endpoints: readonly Endpoint[]): string {
  return endpoints.map(declarationText).join(",")
}

/** Only these harnesses can sign in inside a Vercel Sandbox (AB-152). */
export const SANDBOX_HARNESSES = ["claude", "codex"] as const

/**
 * The harnesses an endpoint offers out of those enabled on its machine. In a
 * Sandbox or a container, Claude runs on the owner's login, and Codex only with
 * a budget declared, since it is always paid there. The machine itself and a
 * remote machine over SSH run on their own sign-ins (AB-158).
 */
export function endpointHarnesses(
  endpoint: Endpoint,
  harnesses: readonly string[]
): string[] {
  if (!boxed(endpoint)) return [...harnesses]
  return harnesses.filter(
    (h) => h === "claude" || (h === "codex" && !!endpoint.codexCents)
  )
}

/** A machine's endpoints, its own first; a machine that declares none is home. */
export function machineEndpoints(machine: {
  endpoints?: readonly Endpoint[]
  endpoint?: Endpoint
}): Endpoint[] {
  return machine.endpoints?.length
    ? [...machine.endpoints]
    : [machine.endpoint ?? HOME]
}

/** The endpoint a request's environment names on a machine, or its first; null when it has none such. */
export function findEndpoint(
  machine: { endpoints?: readonly Endpoint[]; endpoint?: Endpoint },
  environment?: string
): Endpoint | null {
  const list = machineEndpoints(machine)
  if (environment === undefined) return list[0]
  return list.find((e) => e.environment === environment) ?? null
}

/**
 * The models an endpoint offers (AB-158): its own catalog where its runner
 * reported one (a remote machine's CLIs are its own), else the machine's.
 */
export function endpointModels(
  machine: { catalog?: Catalog; catalogs?: Readonly<Record<string, Catalog>> },
  endpoint: Endpoint
): Catalog {
  return machine.catalogs?.[endpoint.environment] ?? machine.catalog ?? {}
}

export function endpointCatalog(
  machines: readonly {
    name: string
    endpoint?: Endpoint
    endpoints?: readonly Endpoint[]
    harnesses: string[]
    catalog?: Catalog
    catalogs?: Readonly<Record<string, Catalog>>
  }[]
) {
  return machines.flatMap((machine) =>
    machineEndpoints(machine).flatMap((endpoint) =>
      endpointHarnesses(endpoint, machine.harnesses).flatMap((harness) =>
        Object.entries(endpointModels(machine, endpoint)[harness] ?? {}).map(
          ([model, efforts]) => ({
            machine: machine.name,
            environment: endpoint.environment,
            harness,
            model,
            efforts,
            ...billing(endpoint, harness),
          })
        )
      )
    )
  )
}
export type EndpointFilter = {
  harness: string
  model: string
  environment: string
}
export function matches(row: EndpointFilter, filter: Partial<EndpointFilter>) {
  return (
    (!filter.harness || row.harness === filter.harness) &&
    (!filter.model || row.model === filter.model) &&
    (!filter.environment || row.environment === filter.environment)
  )
}
