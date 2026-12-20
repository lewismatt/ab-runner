/**
 * Acceptance-criteria progress and the board's label budget (AB-59, D37).
 *
 * The board takes at most {@link LABEL_LIMIT} labels on a message; labels the
 * board owns (`board.*`, such as `board.task`) don't count. One `ac.<n>=done`
 * label per criterion used that room up, so a task with many criteria could
 * no longer be claimed or handed off. Progress now lives in one `ac` label
 * whose value lists the done items (`ac=1-3,5`). The old `ac.<n>=done` labels
 * are still read, and every write folds them into `ac` and removes them.
 *
 * No imports: the handoff CLI, the review actions and the task mapper share it.
 */

/** Labels a message can carry, not counting the board's own `board.*` labels. */
export const LABEL_LIMIT = 16

/** The label that lists the done acceptance criteria. */
export const AC_LABEL = "ac"

/** Criteria past this are ignored: a stray `1-99999` can't build a huge set. */
const MAX_INDEX = 999

const LEGACY_AC = /^ac\.(\d+)$/

/** Whether a label counts toward {@link LABEL_LIMIT}. */
const countsTowardLimit = (key: string) => !key.startsWith("board.")

/** The labels that count toward {@link LABEL_LIMIT}. */
export function countedLabels(
  labels: Readonly<Record<string, string>>
): string[] {
  return Object.keys(labels).filter(countsTowardLimit)
}

/**
 * The item numbers an `ac` value lists: comma-separated numbers and ranges
 * (`1-3,5`). Anything else in the list is skipped.
 */
export function parseAcValue(value: string | undefined): Set<number> {
  const done = new Set<number>()
  for (const part of (value ?? "").split(",")) {
    const match = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part)
    if (!match) continue
    const from = Number(match[1])
    const to = match[2] === undefined ? from : Number(match[2])
    for (let n = Math.max(from, 1); n <= Math.min(to, MAX_INDEX); n++) {
      done.add(n)
    }
  }
  return done
}

/** The shortest `ac` value for a set of item numbers: sorted, runs of three or more as ranges. */
export function formatAcValue(indices: Iterable<number>): string {
  const sorted = [...new Set(indices)]
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= MAX_INDEX)
    .sort((a, b) => a - b)
  const parts: string[] = []
  for (let i = 0; i < sorted.length;) {
    let j = i
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++
    if (j - i >= 2) parts.push(`${sorted[i]}-${sorted[j]}`)
    else for (let k = i; k <= j; k++) parts.push(String(sorted[k]))
    i = j + 1
  }
  return parts.join(",")
}

/** The old per-item labels (`ac.<n>`) a message carries, done or not. */
export function legacyAcKeys(
  labels: Readonly<Record<string, string>>
): string[] {
  return Object.keys(labels).filter((key) => LEGACY_AC.test(key))
}

/** The items the labels mark done: the `ac` label and any old `ac.<n>=done` labels. */
export function acDoneFromLabels(
  labels: Readonly<Record<string, string>>
): Set<number> {
  const done = parseAcValue(labels[AC_LABEL])
  for (const key of legacyAcKeys(labels)) {
    if (labels[key]?.trim().toLowerCase() === "done") {
      done.add(Number(LEGACY_AC.exec(key)![1]))
    }
  }
  return done
}

type LabelChange = {
  set: Record<string, string>
  unset: string[]
}

/**
 * The label write that marks items done or not done: one `ac` label holding
 * every done item, with the old `ac.<n>` labels folded in and removed. An
 * empty list unsets `ac`.
 */
export function acLabelChange(
  labels: Readonly<Record<string, string>>,
  changes: readonly { index: number; done: boolean }[]
): LabelChange {
  const done = acDoneFromLabels(labels)
  for (const { index, done: isDone } of changes) {
    if (isDone) done.add(index)
    else done.delete(index)
  }
  const value = formatAcValue(done)
  const legacy = legacyAcKeys(labels)
  return value
    ? { set: { [AC_LABEL]: value }, unset: legacy }
    : {
        set: {},
        unset: [
          ...(labels[AC_LABEL] !== undefined ? [AC_LABEL] : []),
          ...legacy,
        ],
      }
}

/** The labels a message would carry after a write. */
function labelsAfter(
  labels: Readonly<Record<string, string>>,
  change: LabelChange
): Record<string, string> {
  const next: Record<string, string> = { ...labels }
  for (const key of change.unset) delete next[key]
  Object.assign(next, change.set)
  return next
}

/**
 * Why a write would take a message over {@link LABEL_LIMIT}, or null when it
 * fits. `then` adds keys a later step will set (the handoff's `stage`).
 */
export function labelBudgetError(
  labels: Readonly<Record<string, string>>,
  change: LabelChange,
  then: readonly string[] = []
): string | null {
  const after = labelsAfter(labels, change)
  for (const key of then) after[key] ??= ""
  const counted = countedLabels(after)
  if (counted.length <= LABEL_LIMIT) return null
  return `the task would carry ${counted.length} labels and the board takes ${LABEL_LIMIT} (board.* labels don't count): ${counted.sort().join(", ")}. Unset ones it no longer needs, then run this again.`
}
