/**
 * What a Codex patch changed, line by line (AB-93).
 *
 * `codex exec --json` reports a `file_change` with only paths and kinds. Codex
 * keeps its own record of the thread, the rollout
 * (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`), and
 * there each completed `FileChange` item carries the patch: a new file's
 * `content`, an updated file's `unified_diff` (and `move_path` when it moved),
 * a deleted file's `content`. Codex writes it before it prints the item's
 * completion (checked on linux1 with 0.177.4, Dec 16, 2026), so the runner
 * reads it when the item completes, and again when the next patch completes
 * and at the turn's end for any it missed.
 *
 * The rollout is the agent user's own Codex data, in the folder the run's box
 * already lets Codex write (D50); it holds the conversation, not the login.
 * Only `FileChange` items are read from it, and only those written after this
 * parser started, so a resumed thread's earlier patches never match.
 */
import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  type Dirent,
} from "node:fs"
import { join } from "node:path"

/** One change to one file, before capping: what the session event's `edits` hold. */
export type PatchEdit = { path: string; old: string; new: string }

/** A completed `file_change` still waiting for its edits. */
export type PendingPatch = {
  /** Each file as `codex exec` named it, absolute, with its kind (`add`, `delete`, `update`). */
  changes: { path: string; kind: string }[]
  /** When the parser read the completion (ms since the epoch). */
  at: number
}

/**
 * Where completed patches' edits come from. Given the patches still waiting, in
 * the order they completed, it answers each one's edits, or null while its
 * record isn't found or can't be told apart. `final` (the turn's end) gives up
 * on the ones still waiting, so their records can't match a later patch.
 */
export type PatchSource = (
  thread: string,
  pending: PendingPatch[],
  final: boolean
) => (PatchEdit[] | null)[]

type Change = {
  type?: unknown
  content?: unknown
  unified_diff?: unknown
  move_path?: unknown
}

/**
 * A unified diff's hunks as before-and-after snippets, one edit per hunk.
 * `\ No newline at end of file` takes the newline off the line before it.
 */
export function hunks(path: string, diff: string): PatchEdit[] {
  const edits: PatchEdit[] = []
  let edit: PatchEdit | null = null
  let last = " "
  const lines = diff.split("\n")
  if (lines.at(-1) === "") lines.pop()
  for (const line of lines) {
    if (line.startsWith("@@")) {
      edit = { path, old: "", new: "" }
      edits.push(edit)
      continue
    }
    if (!edit) continue // a header (`---`, `+++`) before the first hunk
    const mark = line[0] ?? " "
    const text = line.slice(1)
    if (mark === "\\") {
      if (last !== "+" && edit.old.endsWith("\n"))
        edit.old = edit.old.slice(0, -1)
      if (last !== "-" && edit.new.endsWith("\n"))
        edit.new = edit.new.slice(0, -1)
      continue
    }
    if (mark !== "+") edit.old += `${text}\n`
    if (mark !== "-") edit.new += `${text}\n`
    last = mark === "+" || mark === "-" ? mark : " "
  }
  return edits
}

/** A `FileChange` item's changes as edits, in its order. */
export function patchEdits(changes: Record<string, Change>): PatchEdit[] {
  return Object.entries(changes).flatMap(([path, c]): PatchEdit[] => {
    const content = typeof c?.content === "string" ? c.content : null
    switch (c?.type) {
      case "add":
        return [{ path, old: "", new: content ?? "" }]
      case "delete":
        return content === null ? [] : [{ path, old: content, new: "" }]
      case "update": {
        const to = typeof c.move_path === "string" ? c.move_path : path
        return typeof c.unified_diff === "string"
          ? hunks(to, c.unified_diff)
          : []
      }
      default:
        return []
    }
  })
}

/** A patch's files and kinds as one key, whatever their order. */
const keyOf = (changes: { path: string; kind: string }[]) =>
  changes
    .map((c) => `${c.kind}:${c.path}`)
    .sort()
    .join("\0")

type Patch = {
  key: string
  edits: PatchEdit[]
  /** When Codex completed it, if the record says. */
  done?: number
}

/** The newest first, so today's folder is searched before last month's. */
const entries = (dir: string): Dirent[] => {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      b.name.localeCompare(a.name)
    )
  } catch {
    return []
  }
}

function findRollout(dir: string, thread: string): string | null {
  for (const e of entries(dir)) {
    const path = join(dir, e.name)
    if (e.isDirectory()) {
      const found = findRollout(path, thread)
      if (found) return found
    } else if (
      e.name.startsWith("rollout-") &&
      e.name.endsWith(`-${thread}.jsonl`)
    )
      return path
  }
  return null
}

/**
 * Patches from the rollouts under `sessions`, matched to `codex exec`'s items.
 * Reads each rollout from where it last stopped.
 *
 * Neither side's ids match the other's (`item_5` against `exec-<uuid>`), so a
 * patch matches by its files and their kinds, and among patches to the same
 * files, by order: Codex writes them to the rollout in the order it completes
 * them. A record can turn up after its completion, so the waiting patches to
 * the same files match together, only once there are exactly as many records
 * as patches, none completed after the patch it would go to was read. Anything
 * else is ambiguous and stays paths only.
 */
export function codexRollouts(options: {
  /** `$CODEX_HOME/sessions`. */
  sessions: string
  /** Patches written before this (ms since the epoch) belong to earlier runs. */
  since: number
}): PatchSource {
  const threads = new Map<
    string,
    {
      file: string
      offset: number
      rest: Buffer
      patches: Patch[]
    }
  >()

  const read = (thread: string) => {
    let state = threads.get(thread)
    if (!state) {
      const file = findRollout(options.sessions, thread)
      if (!file) return null
      state = { file, offset: 0, rest: Buffer.alloc(0), patches: [] }
      threads.set(thread, state)
    }
    let fd: number
    try {
      fd = openSync(state.file, "r")
    } catch {
      return state
    }
    try {
      const size = fstatSync(fd).size
      if (size > state.offset) {
        const chunk = Buffer.alloc(size - state.offset)
        const n = readSync(fd, chunk, 0, chunk.length, state.offset)
        state.offset += n
        // Split on newline bytes, keeping a half-written line for next time.
        let buf = Buffer.concat([state.rest, chunk.subarray(0, n)])
        let nl: number
        while ((nl = buf.indexOf(0x0a)) >= 0) {
          take(state.patches, buf.subarray(0, nl).toString("utf8"))
          buf = buf.subarray(nl + 1)
        }
        state.rest = Buffer.from(buf)
      }
    } finally {
      closeSync(fd)
    }
    return state
  }

  const take = (patches: Patch[], line: string) => {
    if (!line.includes('"FileChange"')) return
    let record: {
      timestamp?: unknown
      payload?: {
        type?: unknown
        item?: { type?: unknown; changes?: unknown }
        completed_at_ms?: unknown
      }
    }
    try {
      record = JSON.parse(line)
    } catch {
      return
    }
    const item = record?.payload?.item
    if (
      record?.payload?.type !== "item_completed" ||
      item?.type !== "FileChange" ||
      !item.changes ||
      typeof item.changes !== "object"
    )
      return
    const at = Date.parse(String(record.timestamp))
    if (!(at >= options.since)) return
    const changes = item.changes as Record<string, Change>
    const done = record.payload.completed_at_ms
    patches.push({
      key: keyOf(
        Object.entries(changes).map(([path, c]) => ({
          path,
          kind: String(c?.type),
        }))
      ),
      edits: patchEdits(changes),
      ...(typeof done === "number" ? { done } : {}),
    })
  }

  return (thread, pending, final) => {
    const found: (PatchEdit[] | null)[] = pending.map(() => null)
    const state = read(thread)
    if (!state) return found
    // The waiting patches to the same files, in the order they completed.
    const groups = new Map<string, number[]>()
    pending.forEach((p, i) => {
      const key = keyOf(p.changes)
      groups.set(key, [...(groups.get(key) ?? []), i])
    })
    for (const [key, group] of groups) {
      const last = pending[group.at(-1)!].at
      // Records completed after the last of them was read belong to later patches.
      const records = state.patches.filter(
        (p) => p.key === key && !(p.done !== undefined && p.done > last)
      )
      const fits =
        records.length === group.length &&
        records.every(
          (r, j) => r.done === undefined || r.done <= pending[group[j]].at
        )
      if (fits) group.forEach((i, j) => (found[i] = records[j].edits))
      if (fits || final)
        state.patches = state.patches.filter((p) => !records.includes(p))
    }
    return found
  }
}
