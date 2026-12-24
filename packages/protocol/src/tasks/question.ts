/**
 * Asking a person to decide (DESIGN §6.2, decision AB-198). The agent posts a
 * `kind=question` reply, sets the task's `stage=question` and releases its
 * claim, so the task stays Ready on the board but is no agent's to pick up. A
 * person's `kind=answer` reply names the question, and the stage goes back to
 * the one the question came `from`. Unlike `tasks block`, this needs no owner
 * rights to undo, so the board app can do it on any task. Pure.
 */
import type { MessageView } from "../board/types.ts"
import type { Task, TaskReply } from "./types.ts"

export const QUESTION_STAGE = "question"
export const MIN_OPTIONS = 2
export const MAX_OPTIONS = 4

/** The stages a question can come from, and so go back to. */
export type AskingStage = "implement" | "review"

export type QuestionOption = {
  /** One-based, as the question numbers it. */
  number: number
  name: string
  /** One line on what choosing it leads to; empty when the asker gave none. */
  detail: string
  recommended: boolean
}

export type Question = {
  /** The question itself: its first paragraph, on one line. */
  question: string
  /** The rest of the text around the options, as Markdown; may be empty. */
  context: string
  /** Two to four options, or none: then only a written answer fits. */
  options: QuestionOption[]
}

export type QuestionInput = {
  question: string
  context?: string
  options?: readonly { name: string; detail: string }[]
  /** The option the asker would choose, one-based. */
  recommend?: number
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()
const kindOf = (labels: Record<string, string>) =>
  labels.kind?.trim().toLowerCase()

/** The question's text (`parseQuestion` reads it back). Throws when it doesn't fit the format. */
export function formatQuestion(input: QuestionInput): string {
  const question = oneLine(input.question)
  if (!question) throw new Error("Write the question.")
  const options = (input.options ?? []).map(({ name, detail }) => ({
    name: oneLine(name),
    detail: oneLine(detail),
  }))
  if (
    options.length &&
    (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS)
  )
    throw new Error(
      `Give ${MIN_OPTIONS} to ${MAX_OPTIONS} options, or none for a written answer.`
    )
  for (const { name, detail } of options) {
    if (!name || !detail)
      throw new Error(
        "Each option needs a name and one line on what it leads to."
      )
    if (/[*:]/.test(name))
      throw new Error(`Leave * and : out of the option name "${name}".`)
  }
  if (new Set(options.map((o) => o.name.toLowerCase())).size < options.length)
    throw new Error("Give each option its own name.")
  const { recommend } = input
  if (
    recommend !== undefined &&
    (!Number.isInteger(recommend) ||
      recommend < 1 ||
      recommend > options.length)
  )
    throw new Error("Recommend one of the options by its number.")
  const text = [
    `**Question:** ${question}`,
    input.context?.trim(),
    options
      .map(
        ({ name, detail }, i) =>
          `${i + 1}. **${name}**${i + 1 === recommend ? " (recommended)" : ""}: ${detail}`
      )
      .join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n")
  // A context with its own numbered bold list would be read as options.
  const read = parseQuestion(text)
  if (
    read.options.length !== options.length ||
    read.options.some((o, i) => o.name !== options[i].name)
  )
    throw new Error("Leave numbered lists with bold names out of the context.")
  return text
}

const OPTION = /^ {0,3}(\d{1,2})[.)]\s+\*\*(.+?)\*\*(.*)$/
const RECOMMENDED = /\(\s*recommended\s*\)/i
const FENCE = /^ {0,3}(```|~~~)/

/**
 * Reads a question back. Options are numbered lines that open with a bold
 * name, 1 to at most 4. Text in any other shape still gives its question and
 * context, with no options, so it can be shown and answered in words.
 */
export function parseQuestion(text: string): Question {
  const options: QuestionOption[] = []
  const rest: string[] = []
  let fenced = false
  let open: QuestionOption | null = null
  let ordered = true
  for (const line of text.split(/\r?\n/)) {
    if (FENCE.test(line)) fenced = !fenced
    const match = fenced ? null : OPTION.exec(line)
    if (match) {
      const [, number, bold, after] = match
      open = {
        number: Number(number),
        name: oneLine(bold.replace(RECOMMENDED, "")).replace(/\s*:$/, ""),
        detail: oneLine(after.replace(RECOMMENDED, "")).replace(
          /^[:–—-]\s*/,
          ""
        ),
        recommended: RECOMMENDED.test(bold) || RECOMMENDED.test(after),
      }
      if (open.number !== options.length + 1 || !open.name) ordered = false
      options.push(open)
    } else if (open && /^\s+\S/.test(line)) {
      // An option's wrapped line.
      open.detail = oneLine(`${open.detail} ${line}`)
    } else {
      open = null
      rest.push(line)
    }
  }
  const fits =
    ordered && options.length >= MIN_OPTIONS && options.length <= MAX_OPTIONS
  const [first, ...others] = (fits ? rest.join("\n") : text)
    .trim()
    .split(/\n\s*\n/)
  const marked = options.filter((o) => o.recommended).length
  return {
    question: oneLine(first.replace(/^\s*\*\*Question:?\*\*:?\s*/i, "")),
    context: others.join("\n\n").trim(),
    // Two marks recommend nothing.
    options: !fits
      ? []
      : marked > 1
        ? options.map((o) => ({ ...o, recommended: false }))
        : options,
  }
}

/** The labels a question reply carries: where the task goes back to when it's answered. */
export function questionLabels(from: AskingStage): Record<string, string> {
  return { kind: "question", from }
}

/** The stage an answer returns the task to; `implement` when the question doesn't say. */
export function askedFrom(question: Pick<TaskReply, "labels"> | null) {
  const from = question?.labels.from?.trim().toLowerCase()
  return from === "review" ? "review" : "implement"
}

/** A person's answer: one of the options, their own words, or both. */
export function answerReply(answer: {
  /** The question's message id; null for a task blocked with no question reply. */
  question: string | null
  option?: Pick<QuestionOption, "number" | "name">
  text?: string
}): { text: string; labels: Record<string, string> } {
  const words = answer.text?.trim()
  if (!answer.option && !words) throw new Error("Write the answer first.")
  return {
    text: [
      answer.option &&
        `Option ${answer.option.number}: **${answer.option.name}**`,
      words,
    ]
      .filter(Boolean)
      .join("\n\n"),
    labels: {
      kind: "answer",
      ...(answer.question ? { question: answer.question } : {}),
      ...(answer.option ? { option: String(answer.option.number) } : {}),
    },
  }
}

/** Whether a task waits for a person's answer and for nothing else: nobody should pick it up. */
export function waitsForAnswer(
  task: Pick<Task, "nativeState" | "stage">
): boolean {
  return (
    (task.nativeState === "ready" || task.nativeState === "claimed") &&
    task.stage === QUESTION_STAGE
  )
}

/** Whether an answer settles this question: it names it, or names none and came later. */
function answers(answer: MessageView, question: MessageView): boolean {
  const named = answer.labels.question?.trim()
  return named
    ? named === question.id
    : Date.parse(answer.createdAt) >= Date.parse(question.createdAt)
}

/** The replies to a thread as questions: the open one, and every answer with what it answered. */
export function readQuestions(replies: readonly MessageView[]): {
  open: MessageView | null
  answered: { question: MessageView | null; answer: MessageView }[]
} {
  const live = replies
    .filter((reply) => !reply.deleted)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
  const questions = live.filter((r) => kindOf(r.labels) === "question")
  const given = live.filter((r) => kindOf(r.labels) === "answer")
  const newestFirst = [...questions].reverse()
  const latest = newestFirst.at(0)
  return {
    // Only the newest question counts: asking again replaces the one before.
    open: latest && !given.some((a) => answers(a, latest)) ? latest : null,
    answered: given.map((answer) => ({
      question: newestFirst.find((q) => answers(answer, q)) ?? null,
      answer,
    })),
  }
}

/** The latest answered questions a brief carries. */
export const BRIEF_ANSWERS = 3
