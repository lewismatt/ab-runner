/**
 * The commands a handoff prompt gives for one task. They follow the board
 * app's harness table in AGENTS.md, skills/agent-board/SKILL.md and its
 * references/{claim,worktrees,heartbeat,manual}.md.
 * The board app's tests/handoff-protocol.test.ts checks that these commands
 * stay in sync with those files.
 *
 * Board values go into shell commands only after they match a strict pattern.
 * Titles, notes, and message text never do.
 */
import type { ReviewPolicy } from "../tasks/index.ts"
import { TEAM_SLUG } from "../runs/profiles.ts"

/** Harness names, as in the board app's AGENTS.md table. */
export const HARNESSES = [
  "claude",
  "codex",
  "omp",
  "antigravity",
  "grok",
  "pi",
  "gemini",
  "larry",
]

const ID = /^[A-Za-z0-9_-]+$/
const CHANNEL = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/
const BRANCH = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]*$/
const PR = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/
const KEY = /^[A-Za-z][A-Za-z0-9]*-\d+$/

export type CommandRole = "implement" | "review"

export type CommandBlock = {
  id: string
  title: string
  script: string
}

export type CommandInput = {
  id: string
  /** The board's Vercel team, for \`vercel --scope\` (decision AB-153). */
  team: string
  channel: string
  key: string | null
  title: string
  branch: string | null
  pr: string | null
  reviewPolicy: ReviewPolicy
  /** Acceptance criteria on the task, used for opt-in verification comments. */
  criteria: readonly { index: number; done: boolean }[]
  /** Old per-item `ac.<n>` labels on the task, removed when `ac` is written (D37). */
  oldAcLabels?: readonly string[]
}

function required(value: string, pattern: RegExp, name: string): string {
  if (!pattern.test(value))
    throw new Error(`Unsafe task ${name} for a shell command: ${value}`)
  return value
}

const optional = (value: string | null, pattern: RegExp) =>
  value && pattern.test(value) ? value : null

/** `ab-41-handoff-prompt-generator`, from the key and title. */
export function branchName(key: string | null, title: string): string {
  const words = title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, 4)
  const prefix = optional(key, KEY)?.toLowerCase() ?? "task"
  return [prefix, ...words].join("-")
}

/**
 * The task ID is pinned, never taken from the shell: a stale `ID` left over
 * from another task would otherwise send these writes to that task.
 */
const setup = (
  id: string,
  team: string
) => `ME="\${ME:?Set ME to your harness name}"   # one of: ${HARNESSES.join(", ")}
B="\${B:-vercel --scope ${required(team, TEAM_SLUG, "team")} board}"
ID="${id}"`

/** A known PR is pinned too; only a task without one asks for `PR_URL`. */
/**
 * The catch-me-up summary (D38): written at handoff and with a verdict, as
 * its own `kind=summary` reply, so the drawer Overview can show where the
 * task stands. Three parts, at most 120 words; no task-root label.
 */
const summarySetup = [
  'SUMMARY_FILE="${SUMMARY_FILE:-summary.md}"',
  "# Write $SUMMARY_FILE first: the catch-me-up summary (D38), at most 120 words,",
  "# three parts: **Stands:** where the task stands **Waiting on:** what it waits",
  "# on **Next:** the next step. It posts as its own kind=summary reply.",
].join("\n")

const summaryReply =
  '  $B reply "$ID" --file "$SUMMARY_FILE" --label kind=summary --as "$ME" &&'

const prUrlLine = (pr: string | null) => {
  const valid = optional(pr, PR)
  return valid
    ? `PR_URL="${valid}"`
    : `PR_URL="\${PR_URL:?Set PR_URL to the PR URL}"`
}

/** The PR's REST path, from `$PR_URL`: gh api only, as gh pr uses GraphQL (AB-143). */
const prApi = `PR_API=$(printf '%s' "$PR_URL" | sed -E 's#^https://github\\.com/([^/]+/[^/]+)/pull/([0-9]+).*#repos/\\1/pulls/\\2#')`

const cliCheck = `# Latest CLI (D18): at session start and again right before claiming
[ "$(vercel --version 2>/dev/null | tail -1)" = "$(npm view vercel version)" ] ||
  vercel upgrade 2>/dev/null || npm i -g vercel@latest &&`

const claim = `# Claim for 1h. On task_claimed, stop: someone else has it.
  $B tasks claim "$ID" --lease 1h --as "$ME" &&
  WIP_UNTIL=$(node -p 'new Date(Date.now() + 7200000).toISOString()') &&
  $B label "$ID" "wip=$ME" "wip-until=$WIP_UNTIL" --as "$ME" &&`

/** How long a worktree may sit untouched before the heartbeat lets the claim lapse (D31). */
export const HEARTBEAT_IDLE_MINUTES = 45

/**
 * The heartbeat (D15, D31). It renews only while the worktree shows work: an
 * agent that stops (out of credits, crashed, or forgot to stop it) leaves its
 * files untouched, so the loop exits and the claim lapses instead of being
 * renewed forever. Runs from inside the worktree, after `cd "$WT"`.
 */
export const heartbeat = `# Heartbeat, in the background (D31). It renews only while files in this worktree keep
  # changing: after ${HEARTBEAT_IDLE_MINUTES} min with none changed (you stopped or ran out of credits),
  # it exits and the claim lapses. If background jobs don't survive your turns, renew at
  # least every 45 min instead. On claim_lost or claim_not_held, stop and re-read the thread.
  { ( while [ -n "$(find "$WT" \\( -name node_modules -o -name .next -o -name .git \\) -prune -o -type f -mmin -${HEARTBEAT_IDLE_MINUTES} -print 2>/dev/null | head -n 1)" ] &&
      $B tasks renew "$ID" --lease 1h --as "$ME" >/dev/null; do sleep 900; done ) & }`

function worktree(input: CommandInput, trailAnd = false): string {
  const existing = optional(input.branch, BRANCH)
  const branch = existing ?? branchName(input.key, input.title)
  const add = existing
    ? `# continue the branch\n  git -C "$MAIN" worktree add -b ${branch}-$ME "$WT" origin/${branch}`
    : `git -C "$MAIN" worktree add -b ${branch} "$WT" origin/main`
  const pushNote = existing
    ? `\n# push your changes with: git push origin HEAD:${branch}`
    : ""
  return `# Your own worktree (D17), from inside a clone of the repo
  MAIN=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)") &&
  WT="$MAIN.wt/$ME/${branch}" &&
  git -C "$MAIN" fetch origin &&
  ${add} &&
  cd "$WT" &&
  pnpm install --frozen-lockfile${trailAnd ? " &&" : ""}${pushNote}`
}

/** The question file's shape (`parseQuestion`), as the ask block shows it. */
const QUESTION_EXAMPLE = `**Question:** <the decision, as one question>

<what they need to know to decide, if anything>

1. **<Option>** (recommended): <one line on what it leads to>
2. **<Option>**: <one line on what it leads to>`

function askBlock(id: string, team: string, from: CommandRole): CommandBlock {
  return {
    id: "ask",
    title: "If only a person can decide",
    script: `${setup(id, team)}
QUESTION_FILE="\${QUESTION_FILE:-question.md}"
# Write $QUESTION_FILE first, with 2 to 4 options, or none for a written answer:
#
${QUESTION_EXAMPLE.split("\n")
  .map((line) => `# ${line}`.trimEnd())
  .join("\n")}

# Ask, then stop: the answer returns the task to Ready at stage=${from}.
$B tasks renew "$ID" --lease 1h --as "$ME" &&
  $B reply "$ID" --file "$QUESTION_FILE" --label kind=question --label from=${from} --as "$ME" &&
  $B label "$ID" stage=question --unset wip --unset wip-until --as "$ME" &&
  $B tasks release "$ID" --as "$ME"`,
  }
}

function acSection(
  criteria: CommandInput["criteria"],
  oldAcLabels: readonly string[] = []
): string[] {
  if (criteria.length === 0) return []
  // Only `ac.<n>` keys reach the shell, sorted by item number.
  const old = oldAcLabels
    .filter((key) => /^ac\.\d+$/.test(key))
    .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)))
  const pending = criteria.filter((c) => !c.done).map((c) => c.index)
  const done = criteria.filter((c) => c.done).map((c) => c.index)
  const example = pending[0] ?? criteria[0].index
  return [
    "# Tick only the criteria you verified; never pre-tick unverified items.",
    ...(pending.length > 0
      ? [`# Pending criteria: ${pending.join(", ")}`]
      : []),
    ...(done.length > 0 ? [`# Already marked done: ${done.join(", ")}`] : []),
    `# Example: VERIFIED_AC=(${example}). One ac label lists every done item (D37).`,
    "VERIFIED_AC=()",
    `AC_DONE="${done.join(",")}"`,
    ...(old.length > 0
      ? [
          "# Old per-item labels, folded into ac and removed with it:",
          `OLD_AC=(${old.join(" ")})`,
        ]
      : []),
    "AC_LABELS=()",
    'if [ ${#VERIFIED_AC[@]} -gt 0 ]; then AC_LABELS=("ac=$(IFS=,; echo "${AC_DONE:+$AC_DONE,}${VERIFIED_AC[*]}")"); fi',
    ...(old.length > 0
      ? [
          'if [ ${#VERIFIED_AC[@]} -gt 0 ]; then for k in "${OLD_AC[@]}"; do AC_LABELS+=(--unset "$k"); done; fi',
        ]
      : []),
  ]
}

function readBlock(id: string, team: string, checks: string): CommandBlock {
  return {
    id: "read",
    title: "Set up and read the thread (no writes)",
    script: `${setup(id, team)}

${cliCheck}
  $B read "$ID"
# Before claiming, check the thread:
${checks}`,
  }
}

function implementCommands(input: CommandInput): CommandBlock[] {
  const id = required(input.id, ID, "id")
  const branch =
    optional(input.branch, BRANCH) ?? branchName(input.key, input.title)
  const hasCriteria = input.criteria.length > 0
  const labelArgs = [
    '"pr=$PR_URL"',
    `branch=${branch}`,
    ...(hasCriteria ? ['${AC_LABELS[@]+"${AC_LABELS[@]}"}'] : []),
  ].join(" ")
  const route =
    input.reviewPolicy === "none"
      ? `  # review=none: complete it
  $B tasks complete "$ID" "$RESULT" --as "$ME"`
      : `  # review=${input.reviewPolicy}: send it to review${input.reviewPolicy === "human" ? " (a person signs off)" : ""}
  $B label "$ID" stage=review --as "$ME" &&
  $B tasks release "$ID" --as "$ME"`

  const handoffSetup = [
    setup(id, input.team),
    'HANDOFF_FILE="${HANDOFF_FILE:-handoff.md}"',
    summarySetup,
    prUrlLine(input.pr),
    ...(input.reviewPolicy === "none"
      ? ['RESULT="${RESULT:?Set RESULT to a one-line result + PR}"']
      : []),
    ...acSection(input.criteria, input.oldAcLabels),
  ].join("\n")

  return [
    readBlock(
      id,
      input.team,
      `# - Address the latest kind=review reply, if there is one, before handing back.
# - A wip-until in the future means someone's lapsed claim is held for them: skip it.
# - Still ready and unclaimed? Only then run the next block.`
    ),
    {
      id: "claim",
      title: "Claim and create a worktree",
      script: `${setup(id, input.team)}

${cliCheck}
  ${claim}
  ${worktree(input, true)}
  ${heartbeat}`,
    },
    {
      id: "progress",
      title: "Log progress while working",
      script: `${setup(id, input.team)}
PROGRESS="\${PROGRESS:?Set PROGRESS to a short status update}"

# While you work: open a PR, and post short progress replies
$B reply "$ID" "$PROGRESS" --as "$ME"`,
    },
    {
      id: "handoff",
      title: "Hand off",
      script: `${handoffSetup}

# Hand off, once everything is pushed: head is the commit an approval in the app merges (AB-199).
# Renew first: replies and labels aren't claim-fenced.
${prApi} &&
  HEAD_SHA=$(gh api "$PR_API" --jq .head.sha) &&
  { printf '%s\\n' "$HEAD_SHA" | grep -Eqx '[0-9a-f]{40}' || { echo "$PR_URL has no head commit; check it is the pull request's address." >&2; false; }; } &&
  $B tasks renew "$ID" --lease 1h --as "$ME" &&
  $B reply "$ID" --file "$HANDOFF_FILE" --label kind=handoff --as "$ME" --label "head=$HEAD_SHA" &&   # --attach screenshots
${summaryReply}
  $B label "$ID" ${labelArgs} --as "$ME" &&
  $B label "$ID" --unset wip --unset wip-until --as "$ME" &&
${route}
# Then stop your heartbeat and any servers you started.`,
    },
    askBlock(id, input.team, "implement"),
  ]
}

export const REVIEW_COMMAND =
  'pnpm review --id "$ID" --as "$ME" --head "$HEAD_SHA" --verdict "$VERDICT" --findings "@$FINDINGS_FILE" --summary "@$SUMMARY_FILE"'

function reviewCommands(input: CommandInput): CommandBlock[] {
  const id = required(input.id, ID, "id")
  const prLine = prUrlLine(input.pr)
  return [
    readBlock(
      id,
      input.team,
      `# - If you wrote the latest handoff (you're its last implementer), don't review it.
# - Still waiting for review (stage=review) and unclaimed? Only then run the next block.`
    ),
    {
      id: "claim",
      title: "Claim and inspect the PR",
      script: `${setup(id, input.team)}
${prLine}

${cliCheck}
  ${claim}
  ${worktree(input, true)}
  ${heartbeat} &&
  # Record the head before inspecting the diff and exercising the acceptance criteria.
  HEAD_SHA=$(git rev-parse HEAD) &&
  # GitHub through gh api REST only (AB-143): gh pr uses GraphQL, which some environments refuse.
  ${prApi} &&
  gh api "$PR_API" -H "Accept: application/vnd.github.diff" &&
  gh api "$PR_API" --jq .head.sha`,
    },
    {
      id: "review",
      title: "Publish the verdict and route the task",
      script: `ME="\${ME:?Set ME to your harness name}"
ID="${id}"
HEAD_SHA="\${HEAD_SHA:?Set HEAD_SHA to the full SHA you reviewed}"
VERDICT="\${VERDICT:?Set VERDICT to approve or changes}"
FINDINGS_FILE="\${FINDINGS_FILE:?Set FINDINGS_FILE to your findings file}"
${summarySetup}

# Use the template below. Put the numbered findings (or None) in the findings file.
# From an Agent Board checkout, log each deferred nit (see skill §7):
# pnpm nit --team --as "$ME" --project ${input.channel.split("/")[0]} -- "file:line — issue and fix"
# Pass --ac with the criteria you independently verified and --not-verified with what you skipped and why.
# The command reads Merge after approving from Settings and settles the claim.
${REVIEW_COMMAND} --post
# Then stop your heartbeat and any servers you started.`,
    },
    {
      ...askBlock(id, input.team, "review"),
      title: "Route C: If only a person can decide",
    },
  ]
}

/** Command blocks for a task someone can pick up, as implementer or reviewer. */
export function taskCommands(
  role: CommandRole,
  input: CommandInput
): CommandBlock[] {
  required(input.channel, CHANNEL, "channel")
  return role === "review" ? reviewCommands(input) : implementCommands(input)
}

/** For a thread with nothing to claim: just how to read it. */
export function readCommands(id: string, team: string): CommandBlock[] {
  return [
    {
      id: "read",
      title: "Read the thread",
      script: `B="\${B:-vercel --scope ${required(team, TEAM_SLUG, "team")} board}"
$B read ${required(id, ID, "id")}`,
    },
  ]
}
