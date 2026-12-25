/**
 * Notices a run that keeps failing its tool calls (ABR-36), such as one whose
 * CLI is signed out: it would go on spending tokens with no way forward. Only
 * an unbroken row of failures counts, and any success ends the row, so failing
 * tests between edits and searches with no match don't add up.
 */
import type { SessionEventBody } from "@ab-runner/protocol/runs/session-events"
import { maskText } from "./mask"

export type FailedCallLimits = {
  /** Failed calls in a row, whatever they are; 0 turns it off. */
  inARow: number
  /** The same call, with the same input, failing within such a row; 0 turns it off. */
  same: number
}

export const FAILED_CALL_LIMITS: FailedCallLimits = { inARow: 20, same: 6 }

/** How many calls the reason names, and how much of each. */
const NAMED = 3
const MAX_SUBJECT = 80

/**
 * What a command that failed without a word prints: a search with no match,
 * or `test`. It says nothing is wrong, so it neither counts nor ends a row.
 */
const SILENT =
  /^\s*(?:(?:error:\s*|command\s+)?exit(?:ed with)?(?: code)?:?\s*1\.?\s*(?:command output:|no output from the command\.?)?\s*)?$/i

export class FailedCalls {
  private readonly calls = new Map<string, { key: string; words: string }>()
  /** Calls whose result has come. Codex can send a file change's result again, with its edits. */
  private readonly settled = new Set<string>()
  private row = new Map<string, { words: string; times: number }>()
  private failed = 0

  constructor(private readonly limits: FailedCallLimits = FAILED_CALL_LIMITS) {}

  /** Takes one event; answers why the run should stop, once it should. */
  record(event: SessionEventBody): string | null {
    if (event.type === "tool_call") {
      const subject = event.subject || JSON.stringify(event.input ?? "")
      this.calls.set(event.id, {
        key: `${event.name}\u0000${JSON.stringify(event.input ?? "")}`,
        words: callWords(event.name, subject),
      })
      this.settled.delete(event.id)
      return null
    }
    if (event.type !== "tool_result" || this.settled.has(event.id)) return null
    const call = this.calls.get(event.id)
    if (this.calls.delete(event.id)) this.settled.add(event.id)
    if (event.ok) {
      this.row = new Map()
      this.failed = 0
      return null
    }
    if (SILENT.test(event.output)) return null
    const { key, words } = call ?? { key: "", words: "an unnamed call" }
    const times = (this.row.get(key)?.times ?? 0) + 1
    this.row.set(key, { words, times })
    this.failed++
    const { same, inARow } = this.limits
    if (same > 0 && times >= same)
      return times === 1
        ? `a tool call failed: ${words}`
        : `the same tool call failed ${times} times with none succeeding in between: ${words}`
    if (inARow > 0 && this.failed >= inARow)
      return this.failed === 1
        ? `a tool call failed: ${words}`
        : `${this.failed} tool calls failed in a row: ${this.summary()}`
    return null
  }

  /** The row's most frequent calls, and how often each failed. */
  private summary(): string {
    const calls = [...this.row.values()].sort((a, b) => b.times - a.times)
    const named = calls
      .slice(0, NAMED)
      .map((c) => `${c.words} (${c.times === 1 ? "once" : `${c.times} times`})`)
    const more = calls.length - named.length
    return `${named.join(", ")}${more > 0 ? `, and ${more} other${more === 1 ? "" : "s"}` : ""}`
  }
}

/** A call in one line for the board: masked like the transcript, cut, and safe in backticks. */
function callWords(name: string, subject: string): string {
  const line = maskText(subject)
    .replace(/[`\s]+/g, " ")
    .trim()
  const cut =
    line.length > MAX_SUBJECT ? `${line.slice(0, MAX_SUBJECT - 1)}…` : line
  return cut ? `${name} \`${cut}\`` : name
}
