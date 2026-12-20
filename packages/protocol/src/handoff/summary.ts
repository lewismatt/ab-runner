/**
 * The catch-me-up summary (D38, DESIGN §6.6): at every handoff the agent
 * that last worked on a task writes one, as its own `kind=summary` reply,
 * so anyone opening the task reads where it stands without a model call
 * from the app. Three labeled parts, at most 120 words. The drawer's
 * Overview shows the latest one; no task-root label is involved, so the
 * 16-label budget (D37) is untouched.
 */

export const SUMMARY_MAX_WORDS = 120

/** The three parts, in order, as bold labels in the reply. */
export const SUMMARY_PARTS = ["Stands", "Waiting on", "Next"] as const

/** The blank summary an agent fills in. */
export const SUMMARY_TEMPLATE = SUMMARY_PARTS.map(
  (part) => `**${part}:** <…>`
).join("\n")

const PART_RE = new RegExp(
  "^" +
    SUMMARY_PARTS.map((part) => `\\*\\*${part}:\\*\\*\\s*([\\s\\S]*?)`).join(
      "\\n?\\s*"
    ) +
    "$"
)

/** Words in a summary: whitespace-separated tokens. */
export const summaryWordCount = (text: string): number =>
  text.trim().split(/\s+/).filter(Boolean).length

/**
 * A summary ready to post, or a throw saying what to fix: the three parts
 * in order, each with something in it, 120 words at most.
 */
export function validateSummary(text: string | null | undefined): string {
  const summary = text?.trim() ?? ""
  if (!summary)
    throw new Error(
      `--summary is required: write the catch-me-up summary (at most ${SUMMARY_MAX_WORDS} words, three parts) and pass it as --summary "<text>" or --summary @<file>:\n${SUMMARY_TEMPLATE}`
    )
  const match = PART_RE.exec(summary)
  if (!match || match.slice(1).some((part) => !part.trim()))
    throw new Error(
      `--summary needs its three parts, in order, each with something in it:\n${SUMMARY_TEMPLATE}`
    )
  const words = summaryWordCount(summary)
  if (words > SUMMARY_MAX_WORDS)
    throw new Error(
      `--summary is ${words} words; the catch-me-up summary is at most ${SUMMARY_MAX_WORDS}. Cut it down: where the task stands, what it's waiting on, the next step.`
    )
  return summary
}
