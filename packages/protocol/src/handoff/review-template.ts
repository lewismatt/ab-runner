import { SUMMARY_TEMPLATE } from "./summary.ts"

export type Verdict = "approve" | "changes"

export type Finding = {
  severity: "blocking" | "nit"
  location: string
  text: string
}

const fields = [
  ["verdict", "Verdict"],
  ["head", "Reviewed head"],
  ["ci", "CI"],
  ["findings", "Findings"],
  ["ac", "AC verified"],
  ["notVerified", "Not verified"],
  ["summary", "Summary"],
] as const

function formatReview(
  name: string,
  values: Record<(typeof fields)[number][0], string>
): string {
  return (
    [
      `## Review — ${name}`,
      "",
      fields
        .map(([key, label]) =>
          key === "findings" || key === "summary"
            ? `**${label}:**\n\n${values[key]}`
            : `**${label}:** ${values[key]}`
        )
        .join("\n\n"),
    ].join("\n") + "\n"
  )
}

export function reviewTemplate(name: string) {
  return formatReview(name, {
    verdict: "<approve | changes>",
    head: "<full commit SHA>",
    ci: "<the CI check's result for the reviewed head>",
    findings:
      "1. blocking `path/to/file.ts:12` — <what needs to change>\n2. nit `path/to/file.ts:24` — <suggestion>",
    ac: "<criterion numbers, or None>",
    notVerified: "<what you didn't check and why, or None>",
    summary: SUMMARY_TEMPLATE,
  })
}

export function renderReview(
  name: string,
  input: {
    verdict: Verdict
    head: string
    ci: string
    findings: readonly Finding[]
    ac: readonly number[]
    notVerified: string
    summary: string
  }
) {
  return formatReview(name, {
    ...input,
    head: `\`${input.head}\``,
    findings: input.findings.length
      ? input.findings
          .map(
            ({ severity, location, text }, i) =>
              `${i + 1}. ${severity} \`${location}\` — ${text}`
          )
          .join("\n")
      : "None",
    ac: input.ac.join(", ") || "None",
  })
}
