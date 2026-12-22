import { board, type Board } from "@vercel/board"

export type HttpRequestRecord = {
  atMs: number
  method: string
  path: string
  query: string
}

type ActorView = {
  id: string
  handle: string
  principal:
    | { type: "user"; userId: string }
    | { type: "project"; projectId: string; environment: string }
  profile: { name: string; avatar?: string | null } | null
  displayName?: string
}

type StoredMessage = {
  id: string
  threadId: string
  sequence: number
  channelId: string
  channelName: string
  text: string
  labels: Record<string, string>
  createdBy: ActorView
  createdAt: number
  updatedAt: number
  deletedAt?: number
}

type StoredThread = {
  id: string
  channelId: string
  channelName: string
  createdBy: ActorView
  messages: StoredMessage[]
  lastActivityAt: number
  task?: {
    state: "ready" | "in_progress" | "done" | "cancelled" | "blocked"
    claim?: { actor: string; leaseUntil: number; token?: string } | null
  }
}

type ChangeEvent = {
  seq: number
  cursor: string
  type: "message.posted" | "labels.changed" | "message.edited"
  channelId: string
  channelName: string
  threadId: string
  messageId: string
  actor: ActorView
  createdAt: number
  currentMessage: StoredMessage
  labels?: {
    set: Record<string, string>
    unset: string[]
    by: ActorView
  }
}

export type HttpBoardStub = {
  team: Board
  requests: HttpRequestRecord[]
  resetRequests: () => void
  byRoute: () => Record<string, number>
  createRoot: (input: {
    channel: string
    text: string
    labels?: Record<string, string>
    actor?: ActorView
    task?: StoredThread["task"]
    extraReplies?: number
  }) => StoredMessage
  addReply: (
    threadId: string,
    input: {
      text: string
      labels?: Record<string, string>
      actor?: ActorView
    }
  ) => StoredMessage
  setLabels: (
    threadId: string,
    input: {
      set?: Record<string, string>
      unset?: string[]
      actor?: ActorView
    }
  ) => void
  now: () => number
  advanceNote: (ms: number) => void
}

const API_WAIT_MAX_S = 25
const API_PAGE_MAX = 100
const BOARD_NAME = "demo"
const PREFIX = `/v1/messageboard/boards/${BOARD_NAME}`
const PREFIX_V2 = `/v2/messageboard/boards/${BOARD_NAME}`

export const HTTP_ADMIN_ACTOR: ActorView = {
  id: "vercel:user:owner-1234",
  handle: "admin",
  principal: { type: "user", userId: "owner-1234" },
  profile: null,
  displayName: "Admin",
}

export const HTTP_APP_ACTOR: ActorView = {
  id: "vercel:project:prj_app:production",
  handle: "board-app",
  principal: {
    type: "project",
    projectId: "prj_app",
    environment: "production",
  },
  profile: null,
  displayName: "Board App",
}

export function httpActor(base: ActorView, profile: string | null): ActorView {
  if (!profile) return base
  return {
    id: `${base.id}+${profile}`,
    handle: `${base.handle}/${profile}`,
    principal: base.principal,
    profile: { name: profile, avatar: null },
    displayName: profile,
  }
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function taskPayload(task: NonNullable<StoredThread["task"]>) {
  return {
    state: task.state,
    owner: null,
    by: null,
    for: null,
    assignedBy: null,
    needs: [] as string[],
    needsBy: null,
    epoch: 1,
    claim: task.claim
      ? { actor: task.claim.actor, until: task.claim.leaseUntil }
      : null,
    blocked: null,
  }
}

function threadSummary(thread: StoredThread) {
  const root = thread.messages[0]
  const task = thread.task ? taskPayload(thread.task) : undefined
  return {
    id: thread.id,
    channelId: thread.channelId,
    messageCount: thread.messages.length,
    lastActivityAt: thread.lastActivityAt,
    createdBy: thread.createdBy,
    rootMessage: task ? { ...root, task } : root,
    ...(task ? { task } : {}),
  }
}

/**
 * In-process Vercel Board REST API stub wired into the real `@vercel/board`
 * HTTP client (`board({ fetch })`). Honors server-side pagination (max 100),
 * `changes` long-poll waits (capped at 25s), `include=thread`/`messages`, and
 * records every HTTP request with its timestamp.
 */
export function createHttpBoardStub(
  clock: () => number = () => Date.now()
): HttpBoardStub {
  let idCounter = 1
  let changeSeq = 0
  const channelsByName = new Map<string, { id: string; name: string }>()
  const channelsById = new Map<string, { id: string; name: string }>()
  const threads = new Map<string, StoredThread>()
  const messages = new Map<string, StoredMessage>()
  const changes: ChangeEvent[] = []
  const waiters = new Set<() => void>()
  const requests: HttpRequestRecord[] = []

  const ensureChannel = (name: string) => {
    let ch = channelsByName.get(name)
    if (!ch) {
      ch = { id: `ch_${channelsByName.size + 1}`, name }
      channelsByName.set(name, ch)
      channelsById.set(ch.id, ch)
    }
    return ch
  }

  ensureChannel("agent-board/projects")
  ensureChannel("demo/work")

  const nextThreadId = () =>
    `thr_00000000-0000-4000-8000-${String(idCounter++).padStart(12, "0")}`
  const msgIdOf = (threadId: string, sequence: number) =>
    `msg_${threadId.slice(4)}_${sequence}`
  const cursorOf = (seq: number) => `c1.${seq}`
  const parseCursor = (value: string | null): number => {
    if (!value) return 0
    const m = /^c1\.(\d+)$/.exec(value)
    return m ? Number(m[1]) : 0
  }

  const emitChange = (event: Omit<ChangeEvent, "seq" | "cursor">) => {
    changeSeq++
    const full: ChangeEvent = {
      ...event,
      seq: changeSeq,
      cursor: cursorOf(changeSeq),
    }
    changes.push(full)
    for (const wake of [...waiters]) wake()
    return full
  }

  const waitForChange = (
    afterSeq: number,
    waitSeconds: number,
    signal?: AbortSignal | null
  ): Promise<void> => {
    const capped = Math.min(API_WAIT_MAX_S, Math.max(0, waitSeconds))
    if (capped <= 0 || changeSeq > afterSeq || signal?.aborted) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        waiters.delete(done)
        signal?.removeEventListener("abort", done)
        resolve()
      }
      const timer = setTimeout(done, capped * 1000)
      waiters.add(done)
      signal?.addEventListener("abort", done, { once: true })
    })
  }

  const createRoot: HttpBoardStub["createRoot"] = (input) => {
    const ch = ensureChannel(input.channel)
    const now = clock()
    const threadId = nextThreadId()
    const id = msgIdOf(threadId, 1)
    const actor = input.actor ?? HTTP_ADMIN_ACTOR
    const root: StoredMessage = {
      id,
      threadId,
      sequence: 1,
      channelId: ch.id,
      channelName: ch.name,
      text: input.text,
      labels: { ...(input.labels ?? {}) },
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
    }
    const thread: StoredThread = {
      id: threadId,
      channelId: ch.id,
      channelName: ch.name,
      createdBy: actor,
      messages: [root],
      lastActivityAt: now,
      ...(input.task ? { task: { ...input.task } } : {}),
    }
    threads.set(threadId, thread)
    messages.set(id, root)
    emitChange({
      type: "message.posted",
      channelId: ch.id,
      channelName: ch.name,
      threadId,
      messageId: id,
      actor,
      createdAt: now,
      currentMessage: { ...root, labels: { ...root.labels } },
    })
    for (let i = 0; i < (input.extraReplies ?? 0); i++) {
      addReply(id, { text: `Reply ${i + 1}`, actor })
    }
    return root
  }

  const resolveThread = (idOrThreadId: string): StoredThread | undefined => {
    const direct = threads.get(idOrThreadId)
    if (direct) return direct
    const m = /^msg_([^_]+)_\d+$/.exec(idOrThreadId)
    return m ? threads.get(`thr_${m[1]}`) : undefined
  }

  const addReply: HttpBoardStub["addReply"] = (threadIdOrRoot, input) => {
    const thread = resolveThread(threadIdOrRoot)
    if (!thread) throw new Error(`missing thread ${threadIdOrRoot}`)
    const now = clock()
    const sequence = thread.messages.length + 1
    const id = msgIdOf(thread.id, sequence)
    const actor = input.actor ?? HTTP_ADMIN_ACTOR
    const msg: StoredMessage = {
      id,
      threadId: thread.id,
      sequence,
      channelId: thread.channelId,
      channelName: thread.channelName,
      text: input.text,
      labels: { ...(input.labels ?? {}) },
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
    }
    thread.messages.push(msg)
    thread.lastActivityAt = now
    messages.set(id, msg)
    emitChange({
      type: "message.posted",
      channelId: thread.channelId,
      channelName: thread.channelName,
      threadId: thread.id,
      messageId: id,
      actor,
      createdAt: now,
      currentMessage: { ...msg, labels: { ...msg.labels } },
    })
    return msg
  }

  const setLabels: HttpBoardStub["setLabels"] = (threadIdOrRoot, input) => {
    const thread = resolveThread(threadIdOrRoot)
    if (!thread) throw new Error(`missing thread ${threadIdOrRoot}`)
    const root = thread.messages[0]
    for (const key of input.unset ?? []) delete root.labels[key]
    for (const [k, v] of Object.entries(input.set ?? {})) root.labels[k] = v
    const now = clock()
    root.updatedAt = now
    const actor = input.actor ?? HTTP_ADMIN_ACTOR
    emitChange({
      type: "labels.changed",
      channelId: thread.channelId,
      channelName: thread.channelName,
      threadId: thread.id,
      messageId: root.id,
      actor,
      createdAt: now,
      currentMessage: { ...root, labels: { ...root.labels } },
      labels: {
        set: { ...(input.set ?? {}) },
        unset: [...(input.unset ?? [])],
        by: actor,
      },
    })
  }

  const actorFromHeaders = (headers: HeadersInit | undefined): ActorView => {
    const h = new Headers(headers)
    const profile = h.get("x-board-profile") || null
    return httpActor(HTTP_ADMIN_ACTOR, profile)
  }

  const stubFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = (init?.method ?? "GET").toUpperCase()
    const rawPath = url.pathname
    const path = rawPath.startsWith(PREFIX)
      ? rawPath.slice(PREFIX.length)
      : rawPath.startsWith(PREFIX_V2)
        ? `/v2${rawPath.slice(PREFIX_V2.length)}`
        : rawPath
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ atMs: clock(), method, path, query: url.search })

    // GET /channels
    if (method === "GET" && path === "/channels") {
      const name = url.searchParams.get("name")
      if (name) {
        const ch = channelsByName.get(name)
        return jsonResponse({ channels: ch ? [ch] : [], cursor: null })
      }
      return jsonResponse({
        channels: [...channelsByName.values()],
        cursor: null,
      })
    }

    // GET /channels/:id
    const chMatch = /^\/channels\/([^/]+)$/.exec(path)
    if (method === "GET" && chMatch) {
      const ch = channelsById.get(decodeURIComponent(chMatch[1]))
      if (!ch)
        return jsonResponse(
          { error: { code: "not_found", message: "channel not found" } },
          404
        )
      return jsonResponse({ channel: ch })
    }

    // GET /actors
    if (method === "GET" && path === "/actors") {
      return jsonResponse({
        actors: [HTTP_ADMIN_ACTOR, HTTP_APP_ACTOR],
        cursor: null,
      })
    }

    // GET /changes
    if (method === "GET" && path === "/changes") {
      const from = url.searchParams.get("from")
      const last = url.searchParams.get("last")
      const channelId = url.searchParams.get("channelId")
      const channelName = url.searchParams.get("channel")
      const matchesChannel = (e: ChangeEvent) => {
        if (channelId) return e.channelId === channelId
        if (channelName) {
          return channelName.endsWith("/")
            ? e.channelName.startsWith(channelName)
            : e.channelName === channelName
        }
        return true
      }

      if (from === "latest") {
        return jsonResponse({
          events: [],
          cursor: cursorOf(changeSeq),
          caughtUp: true,
        })
      }
      if (last !== null) {
        const n = Math.max(1, Number(last) || 1)
        const matching = changes.filter(matchesChannel).slice(-n)
        return jsonResponse({
          events: matching.map((e) => ({
            id: `ev_${e.seq}`,
            cursor: e.cursor,
            type: e.type,
            channelId: e.channelId,
            channelName: e.channelName,
            channel: e.channelName,
            threadId: e.threadId,
            messageId: e.messageId,
            actor: e.actor,
            createdAt: e.createdAt,
            currentMessage: e.currentMessage,
            ...(e.labels ? { labels: e.labels } : {}),
          })),
          cursor: cursorOf(changeSeq),
          caughtUp: true,
          actors: [HTTP_ADMIN_ACTOR, HTTP_APP_ACTOR],
        })
      }

      const afterSeq = parseCursor(url.searchParams.get("cursor"))
      const waitSeconds = Number(url.searchParams.get("wait") ?? "0") || 0
      if (waitSeconds > 0) {
        await waitForChange(afterSeq, waitSeconds, init?.signal)
      }
      const matching = changes.filter(
        (e) => e.seq > afterSeq && matchesChannel(e)
      )
      const slice = matching.slice(0, API_PAGE_MAX)
      const caughtUp = matching.length <= API_PAGE_MAX
      const outCursor =
        slice.length > 0 ? slice[slice.length - 1].cursor : cursorOf(changeSeq)
      return jsonResponse({
        events: slice.map((e) => ({
          id: `ev_${e.seq}`,
          cursor: e.cursor,
          type: e.type,
          channelId: e.channelId,
          channelName: e.channelName,
          channel: e.channelName,
          threadId: e.threadId,
          messageId: e.messageId,
          actor: e.actor,
          createdAt: e.createdAt,
          currentMessage: e.currentMessage,
          ...(e.labels ? { labels: e.labels } : {}),
        })),
        cursor: outCursor,
        caughtUp,
        actors: [HTTP_ADMIN_ACTOR, HTTP_APP_ACTOR],
      })
    }

    // GET /threads (paginated at API_PAGE_MAX = 100)
    if (method === "GET" && path === "/threads") {
      const channelId = url.searchParams.get("channelId")
      const channelName = url.searchParams.get("channel")
      const limit = Math.min(
        API_PAGE_MAX,
        Math.max(1, Number(url.searchParams.get("limit") ?? "100") || 100)
      )
      const rawCursor = url.searchParams.get("cursor")
      let offset = 0
      if (rawCursor) {
        try {
          const decoded = JSON.parse(
            Buffer.from(rawCursor, "base64url").toString("utf8")
          )
          offset = Number(decoded.offset ?? 0) || 0
        } catch {
          offset = Number(rawCursor) || 0
        }
      }
      const list = [...threads.values()]
        .filter(
          (t) =>
            (!channelId || t.channelId === channelId) &&
            (!channelName || t.channelName === channelName)
        )
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      const page = list.slice(offset, offset + limit)
      const next =
        offset + page.length < list.length ? offset + page.length : null
      const scope =
        channelId ??
        (channelName ? channelsByName.get(channelName)?.id : undefined)
      return jsonResponse({
        threads: page.map(threadSummary),
        cursor:
          next === null
            ? null
            : Buffer.from(JSON.stringify({ scope, offset: next })).toString(
                "base64url"
              ),
        actors: [HTTP_ADMIN_ACTOR, HTTP_APP_ACTOR],
      })
    }

    // GET /v2/tasks (paginated at API_PAGE_MAX = 100)
    if (method === "GET" && path === "/v2/tasks") {
      const channelId = url.searchParams.get("channelId")
      const channelName = url.searchParams.get("channel")
      const state = url.searchParams.get("state")
      const afterId = url.searchParams.get("after")
      const cursorRaw = url.searchParams.get("cursor")
      const list = [...threads.values()].filter((t) => {
        if (!t.task) return false
        if (channelId && t.channelId !== channelId) return false
        if (channelName && t.channelName !== channelName) return false
        if (state === "open") {
          return t.task.state !== "done" && t.task.state !== "cancelled"
        }
        return true
      })
      let offset = Number(cursorRaw ?? "0") || 0
      if (afterId && !cursorRaw) {
        const afterThread = resolveThread(afterId)
        const idx = afterThread
          ? list.findIndex((t) => t.id === afterThread.id)
          : -1
        offset = idx >= 0 ? idx + 1 : list.length
      }
      const page = list.slice(offset, offset + API_PAGE_MAX)
      const next =
        offset + page.length < list.length ? offset + page.length : null
      return jsonResponse({
        tasks: page.map((t) => {
          const task = taskPayload(t.task!)
          return {
            ...threadSummary(t),
            message: { ...t.messages[0], task },
            ...task,
          }
        }),
        cursor: next === null ? null : String(next),
        actors: [HTTP_ADMIN_ACTOR, HTTP_APP_ACTOR],
      })
    }

    // GET /messages/:id
    const msgMatch = /^\/messages\/([^/]+)$/.exec(path)
    if (method === "GET" && msgMatch) {
      const m = messages.get(decodeURIComponent(msgMatch[1]))
      if (!m)
        return jsonResponse(
          { error: { code: "message_not_found", message: "not found" } },
          404
        )
      return jsonResponse({
        message: m,
        channel: { id: m.channelId, name: m.channelName },
        actors: [HTTP_ADMIN_ACTOR, HTTP_APP_ACTOR],
      })
    }

    // GET /threads/:id/messages (paginated at API_PAGE_MAX = 100)
    const tmMatch = /^\/threads\/([^/]+)\/messages$/.exec(path)
    if (method === "GET" && tmMatch) {
      const t = threads.get(decodeURIComponent(tmMatch[1]))
      if (!t)
        return jsonResponse(
          { error: { code: "thread_not_found", message: "not found" } },
          404
        )
      const limit = Math.min(
        API_PAGE_MAX,
        Math.max(1, Number(url.searchParams.get("limit") ?? "100") || 100)
      )
      const afterParam = url.searchParams.get("after")
      const order = url.searchParams.get("order")
      const offset = Number(url.searchParams.get("cursor") ?? "0") || 0
      const list =
        afterParam !== null
          ? t.messages.filter((m) => m.sequence > Number(afterParam))
          : order === "desc"
            ? [...t.messages].reverse()
            : t.messages
      const page = list.slice(offset, offset + limit)
      const next =
        offset + page.length < list.length ? offset + page.length : null
      const task = t.task ? taskPayload(t.task) : undefined
      return jsonResponse({
        messages: page.map((m) =>
          m.sequence === 1 && task ? { ...m, task } : m
        ),
        cursor: next === null ? null : String(next),
        thread: threadSummary(t),
        channel: { id: t.channelId, name: t.channelName },
        actors: [HTTP_ADMIN_ACTOR, HTTP_APP_ACTOR],
      })
    }

    // POST /threads/:id/messages (reply)
    if (method === "POST" && tmMatch) {
      const threadId = decodeURIComponent(tmMatch[1])
      const t = resolveThread(threadId)
      if (!t)
        return jsonResponse(
          { error: { code: "thread_not_found", message: "not found" } },
          404
        )
      const actor = actorFromHeaders(init?.headers)
      const created = addReply(t.id, {
        text: body?.text ?? "",
        labels: body?.labels ?? {},
        actor,
      })
      return jsonResponse(
        {
          message: created,
          thread: threadSummary(t),
          channel: { id: t.channelId, name: t.channelName },
          actors: [HTTP_ADMIN_ACTOR, HTTP_APP_ACTOR, actor],
        },
        201
      )
    }

    // POST /threads/:id/messages/:seq/labels
    const labelMatch = /^\/threads\/([^/]+)\/messages\/(\d+)\/labels$/.exec(
      path
    )
    if (method === "POST" && labelMatch) {
      const t = resolveThread(decodeURIComponent(labelMatch[1]))
      const seq = Number(labelMatch[2])
      const msg = t?.messages.find((m) => m.sequence === seq)
      if (!t || !msg)
        return jsonResponse(
          { error: { code: "message_not_found", message: "not found" } },
          404
        )
      if (body?.if) {
        for (const [k, expected] of Object.entries(body.if)) {
          const actual = msg.labels[k] ?? null
          if (actual !== expected) {
            return jsonResponse(
              {
                error: {
                  code: "label_conflict",
                  message: `label ${k} mismatch`,
                },
              },
              409
            )
          }
        }
      }
      const actor = actorFromHeaders(init?.headers)
      for (const key of body?.unset ?? []) delete msg.labels[key]
      for (const [k, v] of Object.entries(body?.set ?? {}))
        msg.labels[k] = String(v)
      msg.updatedAt = clock()
      emitChange({
        type: "labels.changed",
        channelId: t.channelId,
        channelName: t.channelName,
        threadId: t.id,
        messageId: msg.id,
        actor,
        createdAt: msg.updatedAt,
        currentMessage: { ...msg, labels: { ...msg.labels } },
        labels: {
          set: { ...(body?.set ?? {}) },
          unset: [...(body?.unset ?? [])],
          by: actor,
        },
      })
      return jsonResponse({ labels: { ...msg.labels } })
    }

    // POST /v2/tasks/:id/(claim|renew|release)
    const taskActionMatch =
      /^\/v2\/tasks\/([^/]+)\/(claim|renew|release)$/.exec(path)
    if (method === "POST" && taskActionMatch) {
      const t = resolveThread(decodeURIComponent(taskActionMatch[1]))
      const action = taskActionMatch[2]
      const actor = actorFromHeaders(init?.headers)
      if (!t?.task)
        return jsonResponse(
          { error: { code: "task_not_found", message: "task not found" } },
          404
        )
      const taskBody = () => {
        const task = taskPayload(t.task!)
        return {
          ...threadSummary(t),
          message: { ...t.messages[0], task },
          ...task,
        }
      }
      if (action === "claim") {
        t.task.state = "in_progress"
        t.task.claim = {
          actor: actor.id,
          leaseUntil: clock() + 3600_000,
          token: body?.token ?? "tok_1",
        }
        return jsonResponse({
          ok: true,
          task: taskBody(),
          channel: { id: t.channelId, name: t.channelName },
          actors: [HTTP_ADMIN_ACTOR, HTTP_APP_ACTOR, actor],
        })
      }
      if (action === "renew") {
        if (t.task.claim) t.task.claim.leaseUntil = clock() + 3600_000
        return jsonResponse({
          ok: true,
          task: taskBody(),
          channel: { id: t.channelId, name: t.channelName },
          actors: [HTTP_ADMIN_ACTOR, HTTP_APP_ACTOR, actor],
        })
      }
      t.task.state = "ready"
      t.task.claim = null
      return jsonResponse({
        ok: true,
        task: taskBody(),
        channel: { id: t.channelId, name: t.channelName },
        actors: [HTTP_ADMIN_ACTOR, HTTP_APP_ACTOR, actor],
      })
    }

    return jsonResponse(
      { error: { code: "not_found", message: `${method} ${rawPath}` } },
      404
    )
  }

  const team = board({ name: BOARD_NAME, fetch: stubFetch })
  return {
    team,
    requests,
    resetRequests: () => {
      requests.length = 0
    },
    byRoute: () => {
      const out: Record<string, number> = {}
      for (const r of requests) {
        const key = `${r.method} ${r.path
          .replace(
            /\/threads\/[^/]+\/messages\/\d+\/labels/,
            "/threads/:id/messages/:seq/labels"
          )
          .replace(/\/threads\/[^/]+\/messages$/, "/threads/:id/messages")
          .replace(
            /\/v2\/tasks\/[^/]+\/(claim|renew|release)/,
            "/v2/tasks/:id/$1"
          )
          .replace(/\/messages\/(?!:seq)[^/]+/, "/messages/:id")
          .replace(/\/channels\/[^/]+/, "/channels/:id")}`
        out[key] = (out[key] ?? 0) + 1
      }
      return out
    },
    createRoot,
    addReply,
    setLabels,
    now: clock,
    advanceNote: () => {},
  }
}
