/**
 * The handoff template (DESIGN §9.4, D35, decision AB-109): the one place its fields are
 * written. The handoff prompt, the agent-board skill, the onboarding snippet,
 * the PR template and `pnpm handoff` all render from (or are tested against)
 * this list, so a change here is the only change to make. Not server-only:
 * scripts and the drawer read it too.
 */

export type HandoffFieldKey =
  "summary" | "links" | "files" | "tests" | "checks" | "ac" | "risks" | "next"

type HandoffField = {
  key: HandoffFieldKey
  /** The bold label in a handoff reply, and the `##` heading in a PR. */
  label: string
  /** What goes in the field, shown in the blank template. */
  hint: string
}

export const HANDOFF_FIELDS: readonly HandoffField[] = [
  {
    key: "summary",
    label: "Summary",
    hint: "the catch-me-up (D38), at most 120 words: **Stands:** where the task stands **Waiting on:** what it waits on **Next:** the next step",
  },
  { key: "links", label: "PR / branch", hint: "PR link and branch" },
  {
    key: "files",
    label: "Files",
    hint: "key changed files, each with a few words on why, at most 8",
  },
  {
    key: "tests",
    label: "Tests",
    hint: "focused commands that cover the change (CI runs the full suite)",
  },
  {
    key: "checks",
    label: "Checks",
    hint: "one line: what ran and its result (format/lint on changed files, typecheck, related tests; `--full` for all) and the Vercel CLI version",
  },
  {
    key: "ac",
    label: "AC",
    hint: "criterion numbers only, e.g. `1-4 verified; 5 not verified: <why>`",
  },
  { key: "risks", label: "Risks", hint: "at most 5 bullets" },
  { key: "next", label: "Next", hint: "at most 5 numbered steps" },
]

/** The labels a handoff reply carries besides `kind=handoff` (D35). */
export const HANDOFF_LABELS = {
  kind: "kind",
  checks: "checks",
  cli: "cli",
  /** The full SHA of the PR's head: what an approval in the app merges (AB-199). */
  head: "head",
} as const

export type HandoffChecks = "pass" | "fail" | "skipped"

/** The heading line of a handoff reply. */
const handoffHeading = (name: string) => `## Handoff — ${name}`

/** The blank template, with each field's hint as its value. */
export function handoffTemplate(name: string): string {
  return [
    handoffHeading(name),
    "",
    ...HANDOFF_FIELDS.map((field) => `**${field.label}:** ${field.hint}`),
  ].join("\n")
}

/**
 * A filled-in handoff. A field with no value keeps its hint in angle
 * brackets, so a gap is visible to the reviewer instead of silently dropped.
 * Multi-line values start on the line after their label.
 */
export function renderHandoff(
  name: string,
  values: Partial<Record<HandoffFieldKey, string>>
): string {
  const lines = [handoffHeading(name), ""]
  for (const field of HANDOFF_FIELDS) {
    const value = values[field.key]?.trim()
    if (!value) lines.push(`**${field.label}:** <${field.hint}>`)
    else if (value.includes("\n"))
      lines.push(`**${field.label}:**`, "", value, "")
    else lines.push(`**${field.label}:** ${value}`)
  }
  return `${lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()}\n`
}

/**
 * A posted handoff's fields, by key (the inverse of `renderHandoff`): each
 * `**Label:**` line starts a field, which runs to the next one. Hints left
 * in angle brackets count as empty. Fields the text doesn't have are absent.
 */
export function handoffFields(
  text: string
): Partial<Record<HandoffFieldKey, string>> {
  const byLabel = new Map(HANDOFF_FIELDS.map((f) => [f.label, f.key]))
  const fields: Partial<Record<HandoffFieldKey, string[]>> = {}
  let current: string[] | null = null
  for (const line of text.split("\n")) {
    const match = /^\*\*([^*]+):\*\*\s*(.*)$/.exec(line)
    const key = match && byLabel.get(match[1].trim())
    if (key) {
      current = fields[key] = match[2] ? [match[2]] : []
    } else if (/^#{1,6} /.test(line)) {
      current = null
    } else current?.push(line)
  }
  const out: Partial<Record<HandoffFieldKey, string>> = {}
  for (const [key, lines] of Object.entries(fields)) {
    const value = lines.join("\n").trim()
    if (value && !/^<[^>]*>$/.test(value)) out[key as HandoffFieldKey] = value
  }
  return out
}
