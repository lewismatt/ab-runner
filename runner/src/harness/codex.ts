import { limitsProblem } from "@agent-board/protocol/runs/profiles"
/**
 * The Codex adapter (DESIGN §14.5, AB-65).
 *
 * Runs the unmodified `codex` CLI, signed in through Codex's own login
 * (`codex login`) as the agent user, non-interactively with JSONL events out,
 * inside a bubblewrap box of its own for each run (D50):
 *
 *   bwrap --ro-bind / / … --bind <worktree> <worktree> --bind <clone>/.git …
 *     --ro-bind <clone>/.git/hooks … (hooks, config and info, AB-139) …
 *     -- codex exec --json --color never --dangerously-bypass-approvals-and-sandbox -
 *
 * `-` reads the prompt from stdin until it closes, so the runner closes stdin
 * after the prompt (`input: "once"`), and `codex exec` exits after its one
 * turn. A follow-up (AB-70) is `codex exec resume <thread id> --json`, a new
 * process on the same thread.
 *
 * Why the box, from OMP's review of AB-65: every run shares the agent user, so
 * the agent user alone (D43) keeps the owner's home out of reach but not a
 * sibling run's worktree or the agent user's other logins. Codex's own
 * `workspace-write` sandbox can't be the boundary: it keeps every git
 * directory read-only, wherever it is, so an agent can't commit (tried on
 * linux1 with Codex 0.177.4, Dec 15). So the runner contains the run itself:
 * the whole file system is read-only except the run's worktree, the clone's
 * git directory (a worktree's commits go there), Codex's own folder and the
 * few places a run has to write (box.ts), with its own PID
 * namespace and /tmp. Inside the box, Codex runs with approvals and its own
 * sandbox off, which is what that flag is for ("environments that are
 * externally sandboxed"): nobody is there to approve, and the agent needs the
 * network for pnpm, git push and the board CLI. Reads are not limited.
 *
 * Codex's app server (JSON-RPC over stdio) was the other option the design
 * named; `codex exec --json` was chosen because it is the CLI's documented
 * non-interactive mode, needs no handshake or request ids, and the app server
 * is still marked experimental. Flags were checked against `codex exec --help`
 * 0.177.4 on Dec 15, 2026; the tests run this parser on output recorded from
 * that version (`runner/test/fixtures/codex-*.jsonl`).
 *
 * Never uses an API key in place of the ChatGPT sign-in (§14.11), and never
 * reads or copies the token Codex keeps for its login.
 */
import { writableDirs } from "./box"
import { boxed, BWRAP, firstLine, str, USAGE_LIMIT } from "./shared"
import {
  codexRollouts,
  type PatchSource,
  type PendingPatch,
} from "./codex-rollout"
import { homedir } from "node:os"
import { isAbsolute, join, relative } from "node:path"
import {
  capEdit,
  capOutput,
  type FileEdit,
  type PlanStep,
  type SessionEventBody,
  type ToolKind,
} from "@agent-board/protocol/runs/session-events"
import type { AdapterOutput, HarnessAdapter, RunPaths } from "./types"

/** Variables that would make the CLI use a key or token instead of its own login. */
export const CODEX_KEY_VARS = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
] as const

type Item = Record<string, unknown> & { id?: string; type?: string }

/** Codex's `file_change` kinds, as session-event changes. */
const CHANGE: Record<string, "create" | "edit" | "delete"> = {
  add: "create",
  update: "edit",
  delete: "delete",
}

/**
 * A command line split into words the way a POSIX shell would: single
 * quotes, double quotes (with their backslash escapes) and backslashes.
 * Null when it uses anything this doesn't read, such as an unclosed quote.
 */
export function shellWords(line: string): string[] | null {
  const words: string[] = []
  let word: string | null = null
  let i = 0
  while (i < line.length) {
    const c = line[i]
    if (/\s/.test(c)) {
      if (word !== null) words.push(word)
      word = null
      i++
    } else if (c === "'") {
      const close = line.indexOf("'", i + 1)
      if (close < 0) return null
      word = (word ?? "") + line.slice(i + 1, close)
      i = close + 1
    } else if (c === '"') {
      word ??= ""
      i++
      for (;;) {
        if (i >= line.length) return null
        const d = line[i]
        if (d === '"') break
        if (d === "\\" && '"\\$`\n'.includes(line[i + 1] ?? "")) {
          word += line[i + 1]
          i += 2
        } else {
          word += d
          i++
        }
      }
      i++
    } else if (c === "\\") {
      word = (word ?? "") + (line[i + 1] ?? "")
      i += 2
    } else {
      word = (word ?? "") + c
      i++
    }
  }
  if (word !== null) words.push(word)
  return words
}

/**
 * The command as the agent wrote it: Codex runs each through a login shell
 * (`/bin/bash -lc 'git status'`), which says nothing to a person reading it.
 */
export function unwrapShell(command: string): string {
  const words = shellWords(command.trim())
  if (
    words?.length === 3 &&
    /^(?:\S*\/)?(?:ba|z)?sh$/.test(words[0]) &&
    /^-l?c$/.test(words[1])
  )
    return words[2]
  return command
}

/** A todo_list item's steps; Codex marks each step only done or not. */
export function codexPlan(item: Item): PlanStep[] {
  const items = Array.isArray(item.items) ? item.items : []
  const steps = items
    .map((t: { text?: unknown; completed?: unknown }) => ({
      text: str(t?.text) ?? "",
      done: t?.completed === true,
    }))
    .filter((t) => t.text)
  const next = steps.findIndex((t) => !t.done)
  return steps.map((t, i) => ({
    text: t.text,
    status: t.done ? "completed" : i === next ? "in_progress" : "pending",
  }))
}

/** Items that are text, not tool calls. */
const TEXT_ITEMS = new Set(["agent_message", "reasoning", "error"])

export type CodexOptions = {
  /** The CLI to run; `codex` on PATH by default. */
  command?: string
  /** `--model`, when set. */
  model?: string
  /**
   * Bubblewrap, by absolute path: Ubuntu lets only `/usr/bin/bwrap` make the
   * user namespace (its AppArmor profile), and a run can't swap a file there.
   */
  bwrap?: string
  /** Whether a path exists; the file system by default (tests stub it). */
  exists?: (path: string) => boolean
  /**
   * Codex's own session records, where a patch's diff is (codex-rollout.ts):
   * `$CODEX_HOME/sessions`, `~/.codex/sessions` by default.
   */
  sessions?: string
}

export function codexWritable(
  run: RunPaths,
  exists?: (path: string) => boolean
) {
  return writableDirs(".codex", run, exists)
}

export function codexAdapter(options: CodexOptions = {}): HarnessAdapter {
  const bwrap = options.bwrap ?? BWRAP
  return {
    bwrap,
    name: "codex",
    input: "once",
    command(run, resume) {
      const problem = run.limits && limitsProblem("codex", run.limits)
      if (problem) throw new Error(problem)
      return boxed(
        run,
        codexWritable(run, options.exists),
        [
          options.command ?? "codex",
          "exec",
          ...(resume ? ["resume", "--json"] : ["--json", "--color", "never"]),
          ...(run.limits?.kind === "codex"
            ? [
                ...(resume
                  ? ["-c", `sandbox_mode=${JSON.stringify(run.limits.sandbox)}`]
                  : ["--sandbox", run.limits.sandbox]),
                "-c",
                'approval_policy="never"',
              ]
            : ["--dangerously-bypass-approvals-and-sandbox"]),
          ...(run.scratch ? ["--skip-git-repo-check"] : []),
          ...(run.choice
            ? [
                "--model",
                run.choice.model,
                "-c",
                "model_reasoning_effort=" + JSON.stringify(run.choice.effort),
              ]
            : options.model
              ? ["--model", options.model]
              : []),
          ...(resume ? [resume] : []),
          "-",
        ],
        { bwrap, exists: options.exists }
      )
    },
    env(base) {
      const env = { ...base }
      for (const name of CODEX_KEY_VARS) delete env[name]
      return env
    },
    encodeInput(text) {
      return text
    },
    parser(cwd) {
      return codexParser(
        cwd,
        codexRollouts({
          sessions:
            options.sessions ??
            join(
              process.env.CODEX_HOME ??
                join(process.env.HOME ?? homedir(), ".codex"),
              "sessions"
            ),
          since: Date.now(),
        })
      )
    },
  }
}

/**
 * The stateful line parser. Codex reports each tool as an item that starts and
 * completes (`item.started`, `item.completed`); some complete without a start.
 * It remembers which calls it announced, so every result has its call, and the
 * last thing the agent said, for the turn's closing line.
 *
 * `patches` gives completed patches' edits, which Codex's events leave out
 * (codex-rollout.ts). A patch whose edits weren't found yet waits, in the
 * order it completed, and is looked up again when the next patch completes and
 * at the turn's end; when found, it gets a second result with them. `now` is
 * the clock (tests set it).
 */
export function codexParser(
  cwd: string,
  patches?: PatchSource,
  now: () => number = Date.now
): (line: string) => AdapterOutput {
  const announced = new Set<string>()
  let lastMessage = ""
  let thread: string | undefined
  /** Patches still without their edits, in the order they completed. */
  let unmatched: (PendingPatch & {
    id: string
    ok: boolean
    output: string
  })[] = []
  const shortPath = (path: string) => {
    if (!isAbsolute(path)) return path
    const rel = relative(cwd, path)
    return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path
  }

  /** A `file_change` item's files as Codex wrote them, absolute, with their kinds. */
  const rawChanges = (item: Item) =>
    (Array.isArray(item.changes) ? item.changes : [])
      .map((c: { path?: unknown; kind?: unknown }) => ({
        path: str(c?.path),
        kind: str(c?.kind) ?? "update",
      }))
      .filter((c): c is { path: string; kind: string } => !!c.path)

  /**
   * Looks up every waiting patch, in order. Returns the edits found, by item
   * id, and keeps the rest waiting (or, at the turn's end, drops them).
   */
  const match = (final: boolean) => {
    const edits = new Map<string, FileEdit[]>()
    if (!thread || !patches || !unmatched.length) {
      if (final) unmatched = []
      return edits
    }
    const found = patches(thread, unmatched, final)
    unmatched = unmatched.filter((p, i) => {
      const e = found[i]
      if (e?.length)
        edits.set(
          p.id,
          e.map((x) => capEdit({ ...x, path: shortPath(x.path) }))
        )
      return !e && !final
    })
    return edits
  }

  /** Second results for waiting patches whose edits turned up only now. */
  const lateResults = (
    waiting: typeof unmatched,
    edits: Map<string, FileEdit[]>
  ): SessionEventBody[] =>
    waiting.flatMap((p) => {
      const e = edits.get(p.id)
      return e
        ? [
            {
              type: "tool_result" as const,
              id: p.id,
              ok: p.ok,
              ...capOutput(p.output),
              edits: e,
            },
          ]
        : []
    })

  const changesOf = (item: Item) =>
    rawChanges(item).map((c) => ({ path: shortPath(c.path), kind: c.kind }))

  /** The tool call an item is: its name, input, kind and subject (AB-93). */
  const call = (
    item: Item
  ): { name: string; input: unknown; kind: ToolKind; subject?: string } => {
    switch (item.type) {
      case "command_execution": {
        const command = str(item.command)
        return {
          name: "command_execution",
          input: { command: item.command },
          kind: "command",
          ...(command ? { subject: firstLine(unwrapShell(command), 300) } : {}),
        }
      }
      case "file_change": {
        const changes = changesOf(item)
        return {
          name: "file_change",
          input: { changes },
          kind:
            changes.length > 0 && changes.every((c) => c.kind === "add")
              ? "write"
              : "edit",
          ...(changes.length
            ? {
                subject:
                  changes.length === 1
                    ? changes[0].path
                    : `${changes[0].path} and ${changes.length - 1} more`,
              }
            : {}),
        }
      }
      case "mcp_tool_call": {
        const name = `${str(item.server) ?? "server"}.${str(item.tool) ?? "tool"}`
        return {
          name: `mcp__${str(item.server) ?? "server"}__${str(item.tool) ?? "tool"}`,
          input: item.arguments ?? {},
          kind: "other",
          subject: name,
        }
      }
      case "web_search": {
        const query = str(item.query)
        return {
          name: "web_search",
          input: { query: item.query },
          kind: "web",
          ...(query ? { subject: firstLine(query, 300) } : {}),
        }
      }
      default: {
        // todo_list and anything newer: the item itself, minus its bookkeeping
        const input = Object.fromEntries(
          Object.entries(item).filter(
            ([k]) => k !== "id" && k !== "type" && k !== "status"
          )
        )
        return { name: str(item.type) ?? "tool", input, kind: "other" }
      }
    }
  }

  /** What a completed item answered. */
  const result = (item: Item): { ok: boolean; output: string } => {
    const failed = item.status === "failed" || item.status === "declined"
    switch (item.type) {
      case "command_execution": {
        const code = typeof item.exit_code === "number" ? item.exit_code : 0
        return {
          ok: !failed && code === 0,
          output: str(item.aggregated_output) ?? "",
        }
      }
      case "file_change":
        return {
          ok: !failed,
          output: changesOf(item)
            .map((c) => `${c.kind} ${c.path}`)
            .join("\n"),
        }
      case "mcp_tool_call": {
        const error = (item.error as { message?: unknown } | null)?.message
        if (str(error)) return { ok: false, output: error as string }
        const content = (item.result as { content?: unknown } | null)?.content
        const text = Array.isArray(content)
          ? content
              .map((b: { type?: unknown; text?: unknown }) =>
                b?.type === "text"
                  ? (str(b.text) ?? "")
                  : `[${str(b?.type) ?? "content"}]`
              )
              .join("\n")
          : item.result === undefined || item.result === null
            ? ""
            : JSON.stringify(item.result)
        return { ok: !failed, output: text }
      }
      default:
        return { ok: !failed, output: "" }
    }
  }

  const announce = (item: Item, events: SessionEventBody[]) => {
    const id = item.id as string
    if (announced.has(id)) return
    announced.add(id)
    events.push({ type: "tool_call", id, ...call(item) })
  }

  const turnEnd = (ok: boolean, text: string, session?: string) => {
    const waiting = unmatched
    const late = lateResults(waiting, match(true))
    const usageLimit = !ok && USAGE_LIMIT.test(text)
    return {
      ...(session ? { session } : {}),
      turnEnd: { ok, text, usageLimit },
      events: [
        ...late,
        {
          type: "status" as const,
          state: usageLimit ? ("usage_limit" as const) : ("turn_end" as const),
          ok,
          text:
            firstLine(text) ||
            (ok ? "The turn ended" : "The turn ended in an error"),
        },
      ],
    }
  }

  return (line) => {
    const trimmed = line.trim()
    if (!trimmed) return { events: [] }
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(trimmed)
    } catch {
      // Not JSON: the CLI printed something of its own. Keep it, as the harness's words.
      return { events: [{ type: "message", role: "system", text: trimmed }] }
    }
    if (!msg || typeof msg !== "object") return { events: [] }

    switch (msg.type) {
      case "thread.started": {
        const session = str(msg.thread_id)
        if (session) thread = session
        return {
          ...(session ? { session } : {}),
          events: [
            {
              type: "status",
              state: "session",
              text: session ? `Codex thread ${session}` : "Codex",
              ...(session ? { session } : {}),
            },
          ],
        }
      }

      case "item.started":
      case "item.completed": {
        const item = msg.item as Item | undefined
        if (!item || typeof item !== "object" || !str(item.id))
          return { events: [] }
        const done = msg.type === "item.completed"

        if (TEXT_ITEMS.has(item.type ?? "")) {
          if (!done) return { events: [] }
          if (item.type === "agent_message" && str(item.text)) {
            lastMessage = item.text as string
            return {
              events: [
                { type: "message", role: "assistant", text: lastMessage },
              ],
            }
          }
          if (item.type === "error" && str(item.message))
            return {
              events: [
                {
                  type: "message",
                  role: "system",
                  text: item.message as string,
                },
              ],
            }
          if (item.type === "reasoning" && str(item.text)?.trim())
            return {
              events: [{ type: "thinking", text: item.text as string }],
            }
          return { events: [] }
        }

        if (item.type === "todo_list")
          return { events: [{ type: "plan", steps: codexPlan(item) }] }

        const events: SessionEventBody[] = []
        announce(item, events)
        if (!done) return { events }
        const id = item.id as string
        const { ok, output } = result(item)
        let edits: FileEdit[] | undefined
        if (item.type === "file_change") {
          const waiting = unmatched
          unmatched = [
            ...waiting,
            { id, changes: rawChanges(item), at: now(), ok, output },
          ]
          const found = match(false)
          edits = found.get(id)
          // Earlier patches whose records were late, now told apart.
          events.push(...lateResults(waiting, found))
        }
        events.push({
          type: "tool_result",
          id,
          ok,
          ...capOutput(output),
          ...(edits?.length ? { edits } : {}),
        })
        if (ok && item.type === "file_change")
          for (const c of changesOf(item))
            events.push({
              type: "file_change",
              path: c.path,
              change: CHANGE[c.kind] ?? "edit",
              id,
            })
        return { events }
      }

      case "error": {
        // A stream error or a retry notice; the turn's own end says whether it failed.
        const text = str(msg.message)
        return text
          ? { events: [{ type: "message", role: "system", text }] }
          : { events: [] }
      }

      case "turn.started":
        lastMessage = ""
        return { events: [] }

      case "turn.completed":
        return turnEnd(true, lastMessage)

      case "turn.failed": {
        const text =
          str((msg.error as { message?: unknown } | undefined)?.message) ?? ""
        return turnEnd(false, text)
      }

      case "item.updated": {
        // The plan's progress; streaming text waits for its item to complete.
        const item = msg.item as Item | undefined
        return item?.type === "todo_list"
          ? { events: [{ type: "plan", steps: codexPlan(item) }] }
          : { events: [] }
      }

      default:
        // anything newer: nothing to record
        return { events: [] }
    }
  }
}
