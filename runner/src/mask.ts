/**
 * Masks values that look like tokens or keys before a transcript leaves the
 * machine (DESIGN §14.8, D41): an agent may have printed one, in a command's
 * output, a file it read, or its own words. Best effort by shape, so it errs
 * towards masking: a masked commit hash costs less than a leaked key.
 *
 * Works on each session event's strings, not the raw line, so the JSON stays
 * valid and an escaped quote can't hide a value from the patterns.
 */

export const MASK = "[masked]"

/** Tokens recognisable by their prefix alone. */
const PREFIXED: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\bsk-(?:ant-|proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, // Anthropic, OpenAI
  /\bxai-[A-Za-z0-9]{20,}/g, // xAI
  /\bAIza[0-9A-Za-z_-]{35}/g, // Google
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key ids
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bvercel_blob_rw_[A-Za-z0-9_]{16,}/g, // Vercel Blob
  /\b(?:vck|vcp|vci|vca|vcr)_[A-Za-z0-9]{20,}/g, // Vercel tokens
  /\bhf_[A-Za-z0-9]{30,}/g, // Hugging Face
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, // SendGrid
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs
]

/** A PEM private key, whole. */
const PEM =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g

/** `Authorization: Bearer <token>`, `Basic <token>`. */
const AUTH_HEADER = /\b(Bearer|Basic|token)(\s+)([A-Za-z0-9._~+/=-]{16,})/gi

/** Credentials in a URL: `https://user:secret@host`. */
const URL_CREDENTIALS =
  /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:)([^\s@/"']+)(@)/gi

/**
 * A secret-sounding name assigned a value: `API_KEY=…`, `"client_secret": "…"`,
 * `password: …`. The name stays; the value goes.
 */
const ASSIGNMENT =
  /((?:[A-Za-z0-9_.-]*?)(?:api[_-]?key|apikey|secret|token|passw(?:or)?d|pwd|private[_-]?key|access[_-]?key|credentials?|auth)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?)([^\s"',;}{)\]]{8,})/gi

/** Words an assignment's value can be without being a secret. */
const NOT_SECRET =
  /^(?:true|false|null|undefined|none|required|optional|string|number|boolean|process\.env\.[A-Z0-9_]+|\$\{?[A-Z0-9_]+\}?|<[^>]*>|\*+|x+|\[masked\]|[A-Za-z_$][\w$]*(?:\.[\w$]+)*\()$/i

/** Masks every token- or key-shaped value in `text`. */
export function maskText(text: string): string {
  if (!text) return text
  let out = text.replace(PEM, MASK)
  for (const pattern of PREFIXED) out = out.replace(pattern, MASK)
  out = out.replace(
    AUTH_HEADER,
    (_m, scheme, space) => `${scheme}${space}${MASK}`
  )
  out = out.replace(
    URL_CREDENTIALS,
    (_m, head, _secret, at) => `${head}${MASK}${at}`
  )
  out = out.replace(ASSIGNMENT, (match, name: string, value: string) =>
    NOT_SECRET.test(value) || value.includes(MASK) ? match : `${name}${MASK}`
  )
  return out
}

/** Masks every string in a JSON value (keys stay as they are). */
export function maskValue(value: unknown): unknown {
  if (typeof value === "string") return maskText(value)
  if (Array.isArray(value)) return value.map(maskValue)
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, maskValue(v)])
    )
  return value
}

/**
 * Masks one line of a run's log: a session event's strings when it parses as
 * JSON, the whole line as text when it doesn't.
 */
export function maskLine(line: string): string {
  if (!line.trim()) return line
  try {
    return JSON.stringify(maskValue(JSON.parse(line)))
  } catch {
    return maskText(line)
  }
}

/** Masks a whole log, line by line. */
export function maskLog(text: string): string {
  return text.split("\n").map(maskLine).join("\n")
}

/**
 * Masks a live partial reply (AB-139): `text` is the raw reply so far, and
 * the answer is the part that is safe to send now, masked. A token, a
 * credential in a URL, a secret-sounding name's value and a `Bearer` token
 * never hold whitespace, so the reply's last word is held back until text
 * after it shows it has ended; what comes before is masked as it stands.
 * Judged on the raw text: masking first could turn the end of a URL's
 * password into `[masked]` and let its start out. A PEM key spans lines,
 * and its header alone masks everything after it. The last word shows once
 * the next one starts, or in the final message.
 */
export function maskPartialText(text: string): string {
  if (!text) return text
  const settled = text.slice(0, text.search(/\S*$/))
  return maskText(settled)
}
