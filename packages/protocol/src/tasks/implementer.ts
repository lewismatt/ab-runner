/**
 * Who handed a task off last, as the review rule compares them (D19: the
 * reviewer is never the last implementer). One rule for the Run dialog
 * (the board app's `lib/runs/request.ts`), its review actions
 * (`lib/review/actions.ts`) and `pnpm review` (`lib/handoff/review-cli.ts`),
 * so they never disagree (AB-143). Client-safe.
 */

/**
 * A handoff's author in any of the shapes the app reads: the SDK's actor
 * (`handle` as `<owner>/<profile>`, or `name`), or the CLI's `by` (`profile`,
 * or a `board:client:<profile>` principal).
 */
type HandoffAuthor = {
  handle?: string | null
  name?: string | null
  profile?: string | null
  principal?: string | null
}

const CLIENT_PRINCIPAL = /^board:client:(.+)$/

/** The author's profile name, lower case, or null when the handoff names nobody. */
export function implementerName(
  author: HandoffAuthor | null | undefined
): string | null {
  if (!author) return null
  const candidates = [
    author.profile,
    CLIENT_PRINCIPAL.exec(author.principal ?? "")?.[1],
    author.handle?.split("/").pop(),
    author.name,
  ]
  for (const candidate of candidates) {
    const name = candidate?.trim().toLowerCase()
    if (name) return name
  }
  return null
}

/** Whether `who` (a harness or profile name) wrote the handoff `author` names. */
export function isLastImplementer(
  author: HandoffAuthor | null | undefined,
  who: string
): boolean {
  const last = implementerName(author)
  return last !== null && last === who.trim().toLowerCase()
}
