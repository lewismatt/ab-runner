/**
 * What a Vercel Sandbox run is given to sign in with (AB-152, amending D43).
 *
 * Keys and tokens stay with the runner: the Sandbox's firewall adds them to
 * the requests that need them (credentials brokering), so the box sees only a
 * placeholder and code in it can't read or send the real value. The one
 * exception is the owner's Claude subscription login (`claude setup-token`),
 * which goes into the box as `CLAUDE_CODE_OAUTH_TOKEN`: Anthropic documents
 * that way for a hosted, unmodified Claude Code, and keeping it outside would
 * mean the runner storing and passing on the login (decision AB-152).
 */
import type { Env } from "../exec"

/** What a brokered variable reads inside the box. */
export const PLACEHOLDER = "brokered-by-ab-runner"

/**
 * The Vercel CLI checks a token's shape before it sends it, so its
 * placeholder looks like one: 24 letters and digits.
 */
export const VERCEL_PLACEHOLDER = "brokeredByAgentBoardRnnr"

type Header = {
  domain: string
  header: string
  value: (secret: string) => string
}

/** Which header carries each brokered secret, and to which host. */
const HEADERS = {
  anthropic: [
    { domain: "api.anthropic.com", header: "x-api-key", value: (k) => k },
  ],
  openai: [
    {
      domain: "api.openai.com",
      header: "authorization",
      value: (k) => `Bearer ${k}`,
    },
  ],
  github: [
    {
      // git over HTTPS takes Basic with the token as the password.
      domain: "github.com",
      header: "authorization",
      value: (k) =>
        `Basic ${Buffer.from(`x-access-token:${k}`).toString("base64")}`,
    },
    {
      domain: "api.github.com",
      header: "authorization",
      value: (k) => `Bearer ${k}`,
    },
  ],
  vercel: [
    {
      domain: "api.vercel.com",
      header: "authorization",
      value: (k) => `Bearer ${k}`,
    },
  ],
} satisfies Record<string, Header[]>

export type Brokered = {
  /** A Console API key for paid Claude (AB-151). */
  anthropic?: string
  /** An OpenAI API key for Codex, which is always paid in a Sandbox. */
  openai?: string
  /** A repo-scoped GitHub token, for git and `gh`. */
  github?: string
  /** A Vercel token for the board CLI the agent uses. */
  vercel?: string
}

/** The variables a CLI in the box reads for each brokered secret. */
const VARS: Record<keyof Brokered, Record<string, string>> = {
  anthropic: { ANTHROPIC_API_KEY: PLACEHOLDER },
  openai: { OPENAI_API_KEY: PLACEHOLDER, CODEX_API_KEY: PLACEHOLDER },
  github: { GH_TOKEN: PLACEHOLDER },
  vercel: { VERCEL_TOKEN: VERCEL_PLACEHOLDER },
}

type Rule = { transform: { headers: Record<string, string> }[] }
export type BrokeredPolicy = { allow: Record<string, Rule[]> }

/**
 * The Sandbox's network policy: every host reachable, as at home, and the
 * brokered hosts with their header added by the firewall. Two secrets for one
 * host share a rule. The firewall terminates TLS only for these hosts.
 */
export function brokeredPolicy(secrets: Brokered): BrokeredPolicy {
  const allow: Record<string, Rule[]> = { "*": [] }
  for (const [name, headers] of Object.entries(HEADERS)) {
    const secret = secrets[name as keyof Brokered]?.trim()
    if (!secret) continue
    for (const { domain, header, value } of headers as Header[]) {
      const rule = (allow[domain] ??= [{ transform: [{ headers: {} }] }])
      rule[0].transform[0].headers[header] = value(secret)
    }
  }
  return { allow }
}

/** Names that hold a key, token or login anywhere a harness might look. */
export const SECRET_NAME =
  /(?:^|_)(?:API_KEY|TOKEN|SECRET|PASSWORD|ACCESS_KEY|OAUTH|CREDENTIALS?)(?:_|$)/i

/** Variables the box's commands get from the runner's environment. */
export const PASSED = /^AGENT_BOARD_(?:RUN|TASK|DEV_PORT|BOARD_PORT)$/

/**
 * The environment a CLI runs with in the box. Nothing is inherited from the
 * runner's own environment but the run's AGENT_BOARD_* facts (its PATH and
 * home are the host's, not the box's); every brokered secret becomes its
 * placeholder, and a Claude subscription login, when given, is passed as is.
 */
export function boxEnv(
  host: Env,
  secrets: Brokered,
  claudeLogin?: string
): Env {
  const env: Env = {}
  for (const [key, value] of Object.entries(host))
    if (PASSED.test(key) && value !== undefined) env[key] = value
  for (const [name, vars] of Object.entries(VARS))
    if (secrets[name as keyof Brokered]?.trim()) Object.assign(env, vars)
  if (claudeLogin?.trim()) env.CLAUDE_CODE_OAUTH_TOKEN = claudeLogin.trim()
  env.GIT_TERMINAL_PROMPT = "0"
  return env
}

/**
 * Refuses a box environment that would carry a brokered secret: no value may
 * contain one, and a variable named like a credential holds a placeholder,
 * apart from the Claude login the owner chose to put in the box.
 */
export function assertNoSecrets(
  env: Env,
  secrets: Brokered,
  claudeLogin?: string
): void {
  const values = Object.values(secrets)
    .map((s) => s?.trim())
    .filter((s): s is string => !!s && s.length >= 8)
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (values.some((secret) => value.includes(secret)))
      throw new Error(`The Sandbox environment would carry a secret in ${key}`)
    if (
      SECRET_NAME.test(key) &&
      value !== PLACEHOLDER &&
      value !== VERCEL_PLACEHOLDER &&
      !(key === "CLAUDE_CODE_OAUTH_TOKEN" && value === claudeLogin?.trim())
    )
      throw new Error(`The Sandbox environment would carry ${key}`)
  }
}
