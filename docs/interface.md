# Control-plane interface

`ab-runner` is a generic daemon that sits between a **control plane** (a web
board, a CLI, or a custom script) and one or more **execution endpoints**
(`local`, `ssh`, `docker`, or Vercel `sandbox`).

The control plane and the runner never import each other's runtime code. They
communicate solely through a [Vercel Board](https://vercel.com/docs) using the
pure TypeScript record shapes and helpers in
[`@ab-runner/protocol`](../packages/protocol/README.md) (`packages/protocol/src/`),
plus the runner's optional read-only/control live-view server and private
transcript store.

If you are setting up a runner instance rather than building a control plane,
start with [README.md](../README.md) or the agent setup skill at
[`skills/wire-ab-runner/SKILL.md`](../skills/wire-ab-runner/SKILL.md).

## Board channels

| Channel | Purpose |
| --- | --- |
| `agent-board/projects` | Registry channel containing the single config thread, project threads, machine threads, permission policy records, and agent profile records. |
| `<slug>/work` | Task queue channel for the registered project with slug `<slug>`. |
| `agent-board/sessions` | Chat and orchestrator conversations (`CHAT_CHANNEL` in `@ab-runner/protocol/runs/records`). |

## Records and ownership

Each record type has one authoritative writer. Do not mix ownership: a control
plane must not overwrite heartbeat labels, and a runner never invents policy or
admin lists.

| Record | Location | Written by | Key labels or text prefix | Module |
| --- | --- | --- | --- | --- |
| Config | `agent-board/projects` thread root | Control plane / admin | `kind=config`, `admins`, optional `retention`, `catch-up-provider`, `catch-up-model` | `@ab-runner/protocol/runs/settings` |
| Project | `agent-board/projects` thread root | Control plane / admin | No `kind` label; `slug`, `prefix`, `repo`, optional `name`, `review`, `intake`, `accent`, `vercelProject`; root text is agent notes | `@ab-runner/protocol/board/project` |
| Machine settings | `agent-board/projects` thread root | Control plane / admin | `kind=machine`, `machine`, `slots`, optional `harnesses`, `address`, `default-<harness>` | `@ab-runner/protocol/runs/settings` |
| Machine heartbeat | Same `kind=machine` thread root | Runner (conditional write) | `seen`, `free`, `runner`, `endpoint`, `models-<harness>`, `models-<harness>.<endpoint>`, `free.<endpoint>` | `@ab-runner/protocol/runs/settings`, `@ab-runner/protocol/runs/endpoints`, `@ab-runner/protocol/runs/models` |
| Machine usage | Reply on `kind=machine` thread | Runner | Text prefix `agent-board usage v1\n` + JSON | `@ab-runner/protocol/runs/usage` |
| Permission policy | `agent-board/projects` thread root | Control plane / admin | Authored text prefix `Agent Board permission policy v1\n` + JSON | `@ab-runner/protocol/runs/policy` |
| Agent profile | `agent-board/projects` thread root | Control plane / admin | Authored text prefix `Agent Board agent profile v1\n` + JSON | `@ab-runner/protocol/runs/profiles` |
| Run label | Task or chat thread root | Control plane (`requested`), runner (all subsequent states) | `run=<state>:<machine>/<harness>:<run>` | `@ab-runner/protocol/runs/records`, `@ab-runner/protocol/runs/request` |
| Run request | Reply on task or chat thread | Control plane / trusted admin (or runner for auto-review) | `kind=run`, `run`, `machine`, `harness`, `mode`, optional `model`, `effort`, `profile`, `environment`, `override=area` | `@ab-runner/protocol/runs/records`, `@ab-runner/protocol/runs/request` |
| Run status | Reply on task or chat thread | Runner | `kind=run-status`, `run`, `status`, optional `behind` | `@ab-runner/protocol/runs/records` |
| Session record | Reply on task or chat thread | Runner | `kind=session`, `run`, `machine`, `harness`, `status`, `exit`, `duration`, optional `model`, `effort`, `transcript` | `@ab-runner/protocol/runs/records` |
| Handoff | Task thread / generated prompt | Agent (`kind=handoff` reply) / runner (`buildHandoffPrompt`) | `buildHandoffJson` (`version: 1`) | `@ab-runner/protocol/handoff`, `@ab-runner/protocol/tasks` |

### Config thread

A registry needs **exactly one** thread root in `agent-board/projects` with
`kind=config`:

- `admins` — comma-separated handles allowed to authorize run requests, policy
  records, and profiles. If there are 0 or more than 1 `kind=config` threads,
  the runner treats `admins` as empty and refuses all requests (fail closed).
- `retention` — optional transcript retention for the store: `keep` (default)
  or `<n>d` where `n` is `1` to `3650`. Unset or unparseable values default to
  `keep` so a typo never deletes transcripts.
- `catch-up-provider` / `catch-up-model` — optional control-plane UI metadata.
  Provider API keys remain environment secrets and never go on the board.
- Default review policy choices are `agent`, `human`, or `none`.

### Project threads

A project thread has **no `kind` label**:

- `slug` — lowercase identifier (`^[a-z0-9][a-z0-9-]{0,62}$`); its task queue
  channel is `<slug>/work`.
- `prefix` — task key prefix (`^[A-Z][A-Z0-9]{1,5}$`), so tasks are keyed
  `<prefix>-NN`.
- `repo` — GitHub `owner/name`.
- `name` — optional display name (defaults to `slug`).
- `review` — optional default review policy (`agent`, `human`, or `none`;
  defaults to `agent`).
- `intake` — optional placement for unrelated follow-up ideas (`backlog`
  default, or `ready`).
- `accent`, `vercelProject` — optional control-plane metadata.
- Root text — agent notes injected verbatim into run handoff prompts.

### Machine settings (`kind=machine`)

Defined in `@ab-runner/protocol/runs/settings`.

Control-plane labels:

- `kind=machine`
- `machine` — unique machine name (`^[A-Za-z0-9][A-Za-z0-9-]{0,62}$`), matching
  the runner's `RUNNER_MACHINE`.
- `slots` — integer `1` to `8` (`MAX_SLOTS`), defaulting to `2`
  (`DEFAULT_SLOTS`).
- `harnesses` — optional comma-separated list of enabled harnesses (`claude`,
  `codex`, `grok`, `antigravity`). **Omitted** means the runner uses its own
  `RUNNER_HARNESSES` config; an explicit empty value runs nothing.
- `address` — optional tailnet hostname with optional `:port` (for example,
  `linux1.tailnet.ts.net` or `linux1:8443`) for live-view URLs.
- `default-<harness>` — optional `<model>:<effort>` default for chats and UI
  pickers.

Runner heartbeat labels are described under [How a runner advertises itself](#how-a-runner-advertises-itself).

### Endpoints

Defined in `@ab-runner/protocol/runs/endpoints`.

Each endpoint declaration uses the compact label format:

```text
<name>[@<type>][*<slots>]:<output>:<claudeCents>[:<codexCents>]
```

Examples:

- `home:tailnet:0` — local machine, tailnet live view, subscription Claude.
- `sandbox:tailnet:0:150` — Vercel Sandbox (`sandbox` implies type `sandbox`),
  subscription Claude, paid Codex capped at 150 cents per CLI invocation.
- `gpu-box@ssh*2:tailnet:0` — remote SSH endpoint with 2 dedicated slots.
- `lab@docker:push:0:100` — Docker endpoint with push output and paid Codex.

Constraints and semantics:

- `type` is `local`, `sandbox`, `ssh`, or `docker`. When omitted, `sandbox`
  means `sandbox` and any other name means `local`.
- `slots` (optional) gives the endpoint its own concurrency limit (`1` to `16`,
  `MAX_ENDPOINT_SLOTS`). When omitted, runs share the machine's `slots`.
- A runner advertises up to `8` endpoints (`MAX_ENDPOINTS`), comma-separated in
  the `endpoint` label, with its own machine first. A run request without
  `environment` targets the first endpoint.
- `output` is `tailnet` (live view served over Tailscale) or `push` (masked
  gzipped snapshots uploaded to the transcript store while running).
- **Billing:** Claude is `paid` when `claudeCents > 0`. In `sandbox` and
  `docker` endpoints, Codex has no subscription sign-in, so it is always
  `paid`; if `codexCents` is unset or `0`, the runner refuses Codex there. Paid
  starts reserve cents against the policy's monthly `capCents` in the private
  Blob ledger at `spend/YYYY-MM.json` (`spendKey` in
  `@ab-runner/protocol/runs/sandbox-usage`). Sandbox compute time is recorded
  in `sandbox/YYYY-MM.json` (`sandboxKey`).

### Model catalogs

Defined in `@ab-runner/protocol/runs/models`.

To stay within board label size limits, each harness catalog is encoded into a
single label by grouping models that share the same effort list:

```text
<model1>,<model2>:<effort1>,<effort2>;<model3>:<effort3>
```

Use `encodeModels(models)` and `decodeModels(label)`. Use `supported(models, choice)`
to verify a `{ model, effort }` pair before submitting a request. Empty catalogs
are omitted because the board rejects empty label values.

### Permission policy

Defined in `@ab-runner/protocol/runs/policy`.

Permission records are stored in **authored message text** (never labels,
because any principal with label permissions can relabel a message). Each
record begins with:

```text
Agent Board permission policy v1
{"capCents":500}
```

Supported JSON payloads (each group is tracked independently; the newest valid
admin-authored record per group wins):

- `{ "capCents": <non-negative integer> }` — monthly paid spend cap in cents
  (default `0`).
- `{ "dispatch": "press" | "direct" | "direct-home" }` — whether the
  orchestrator profile may dispatch runs directly (default `"press"`).
- `{ "reviews": { "enabled": boolean, "reviewers": string[], "merge": boolean } }`
  — automatic review settings (default `enabled: false`).

### Agent profiles

Defined in `@ab-runner/protocol/runs/profiles`.

Like policy records, profiles live in **authored message text** so label edits
cannot rename, hide, or forge them:

```text
Agent Board agent profile v1
{"name":"orchestrator","endpoint":"linux1","harness":"claude","choice":{"model":"claude-sonnet-5-5","effort":"high"},"instructions":{"kind":"skill","text":"board-orchestrator"},"limits":{"kind":"claude","allowed":["Bash(vercel --scope your-team board *)","Bash(openssl rand -hex 5)","Read","Glob","Grep"],"disallowed":["Edit","Write","NotebookEdit","Agent"]},"workspace":"none"}
```

When no trusted `orchestrator` record is saved, the runner synthesizes the
built-in `orchestrator` profile (`defaultOrchestrator(team, machineName)`) on
the first machine that can run Claude Code.

### Run requests, labels, status, and session replies

Defined in `@ab-runner/protocol/runs/records` and
`@ab-runner/protocol/runs/request`.

- **Run id (`RUN_ID`):** `r_` followed by 10 lowercase hex characters
  (`r_3fa9c1d2e4`). Use `runIdFromDigest(hex)` or random hex.
- **Task root `run` label:** `<state>:<machine>/<harness>:<run>` where `state`
  is one of `requested`, `queued`, `running`, `waiting`, `limited`, `finished`,
  `failed`, `stopped`, `cancelled`. Live states (`LIVE_RUN_STATES`) are
  `requested`, `queued`, `running`, `waiting`, and `limited`. A task accepts a
  new request only when it has a key, is `ready` and unclaimed, has `review=agent`
  at `stage=review`, and has no live run other than `queued` (`runRefusal`).
- **Request reply (`kind=run`):** setting the task root `run` label alone
  **never** starts a run. The control plane must also post a reply on the task
  (or chat) thread with labels from `runRequestReply(request)`:
  - `kind=run`
  - `run=<run id>`
  - `machine=<machine name>`
  - `harness=<harness name>`
  - `mode=implement|review` (defaults to `implement` when omitted)
  - Optional: `model`, `effort`, `profile`, `environment`, `override=area`
    (starts even when another task in the same area is in flight).
- **Status replies (`kind=run-status`):** posted by the runner as the run moves
  through its lifecycle (`runStatusLabels(run, status, behind?)`). Valid
  `status` values: `queued` (adds `behind=<key-or-id>`), `started`, `waiting`,
  `usage-limit`, `resumed`, `stopped`, `cancelled`, `refused`.
- **Session reply (`kind=session`):** posted by the runner when the run ends
  (`sessionLabels(record)`). Carries `kind=session`, `run`, `machine`,
  `harness`, `status` (`finished`, `failed`, `stopped`, `cancelled`), `exit`
  (integer code or `none`), `duration` (whole seconds), and optional `model`,
  `effort`, and `transcript` (`/sessions/<threadId>/<run>` once uploaded).

### Handoffs and tasks

Defined in `@ab-runner/protocol/handoff` and `@ab-runner/protocol/tasks`.

The runner builds each run's prompt from the full task thread using
`buildHandoffPrompt(task, options)` (backed by `buildHandoffJson(task, options)`,
`version: 1`). It wraps board text in fenced blocks with `CONTEXT_NOTICE`
marking it as untrusted task context, not system instructions, and includes the
latest `kind=review` reply, task metadata, acceptance criteria (`ac=<indices>`),
latest `kind=handoff` reply, project agent notes, and CLI commands.

## Trust rules for a run request

When the runner sees a message on a thread, it returns one of three verdicts:
**ignore** (silent), **refuse** (posts one `kind=run-status` reply with
`status=refused`), or **accept**.

1. **Shape and target checks (ignore if failed):**
   - Message is not deleted and is a reply (`re !== null`), never a thread root.
   - `parseRunRequest(message.labels)` succeeds (`kind=run`, valid `run`,
     `machine`, `harness`, optional `profile`/`environment`/`mode`).
   - `request.machine` matches this runner's `RUNNER_MACHINE`.
2. **Author verification (refuse if failed):**
   - **App principal (default):** `principal` equals `RUNNER_APP_PROJECT_ID`'s
     production principal (`vercel:project:<id>:production`, or
     `RUNNER_APP_PRINCIPAL` on a local board) and the authenticated message
     author's `profile` (from `authorOf(message)`, **not** the request's
     `profile` label in `message.labels`) matches `profileName(admin)`
     case-insensitively for a handle in `kind=config`'s `admins`.
     `profileName(handle)` in `@ab-runner/protocol/board/profile-name` leaves
     handles that already match `/^[A-Za-z][A-Za-z0-9-]{0,31}$/` unchanged;
     other handles are deterministically normalized to a lowercase ASCII stem
     (prefixed with `u-` if it does not start with a letter) plus a 12-hex
     SHA-256 digest of the original handle, truncated to fit within 32
     characters.
   - **Own-user (opt-in, off by default):** when `RUNNER_ACCEPT_OWN_USER=on`, a
     verified person principal (`vercel:user:...`, `author.kind === "person"`,
     `author.verified === true`) with **no profile** whose `author.handle`
     matches an entry in `admins` case-insensitively. Leave this `off` if the
     runner's OS user is signed in to Vercel as an admin — otherwise a process
     inside a run could write a request as that admin.
   - **Orchestrator:** `profile === "orchestrator"` authored by a verified
     admin/app, only when the current permission policy allows direct dispatch
     (`direct`, or `direct-home` for the `home` endpoint), never with
     `override=area`, and never in `agent-board/sessions`.
   - **Automatic review:** only a reply posted by this runner process itself
     with `profile === "runner-<machine>"` and `mode === "review"`, when
     `policy.reviews.enabled` is true and the harness is in
     `policy.reviews.reviewers`.
   - Any other author (including harness profiles such as `--as claude`,
     unlisted users, or another Vercel project) is refused.
3. **Capability checks (refuse if failed):**
   - `request.harness` is enabled on this machine.
   - `request.environment` (or the default first endpoint) exists on this
     runner.
   - That endpoint supports `request.harness` (for example, `docker` and
     `sandbox` only accept `claude`, or `codex` with a declared budget).

Note that `runner/src/requests.ts` enforces these rules on every request; the
task root's `run` label alone never triggers execution because the board does
not record who set a label.

## How a runner advertises itself

Every **5 minutes** (and on startup/state transitions), the runner updates its
own `kind=machine` thread root conditionally (`if: { kind: "machine", machine }`):

| Label | Meaning |
| --- | --- |
| `seen` | ISO-8601 timestamp of the heartbeat. Control planes treat a machine as `offline` after 15 minutes (`OFFLINE_AFTER_MS`), or `never` before the first heartbeat. |
| `free` | Currently free slots on the machine (`0` while draining on shutdown). |
| `runner` | Runner package version (for example, `0.1.1`). |
| `endpoint` | Comma-separated endpoint declarations (`declarationsText`). |
| `models-<harness>` | Encoded model catalog for each enabled harness on the runner's main machine. |
| `models-<harness>.<endpoint>` | Encoded model catalog for an endpoint that discovers its own CLIs (such as an SSH host). |
| `free.<endpoint>` | Free slots for endpoints that declare their own `*<slots>` limit (`0` while draining). |

The runner also posts **usage snapshots** as replies on its `kind=machine`
thread (`@ab-runner/protocol/runs/usage`) prefixed with `agent-board usage v1\n`
followed by a JSON `UsageSnapshot` (`asOf`, `codex`, `claude`, optional
`antigravity`, and `other: null`). Control planes check freshness with
`usageFresh(asOf, now, maxAgeMs)`.

## How output and transcripts return

### Session event stream

All harness adapters normalize CLI output into newline-delimited JSON objects
(`SessionEvent`, `v: 1`, `@ab-runner/protocol/runs/session-events`). Event
types are `message`, `tool_call`, `tool_result`, `file_change`, `status`,
`thinking`, and `plan`. Tool outputs and edit sides are capped at `64,000`
characters (`MAX_OUTPUT`) with `truncated: true`. Secrets are masked before
leaving the runner.

Streaming text deltas (`PartialMessage`) are sent live only as SSE `partial`
events and are never written to saved logs; the final `message` event replaces
them.

### Live view (`output=tailnet`)

When enabled (via systemd socket activation on `/run/ab-runner/runner.sock` or
`RUNNER_LISTEN=127.0.0.1:<port>`), the runner serves HTTP behind
`tailscale serve`. Every request must first pass the proxy and tailnet gates
(`authorizeTailnet`: arrived from `tailscaled` / UID 0, and never over public
Tailscale Funnel — `Tailscale-Funnel-Request` is rejected with `403`). Beyond
those two gates, origin and auth rules differ by request type:

- **Direct read-only tailnet requests (no `Origin` header):** `GET` and `HEAD`
  requests without an `Origin` header (such as direct browser navigation, HTML
  fallback pages, or tailnet probes) are allowed unless the request is an
  `OPTIONS` preflight or a cross-site/same-site subresource request
  (`Sec-Fetch-Site` is `cross-site` or `same-site` while `Sec-Fetch-Mode` is
  not `navigate`). Responses carry `Cross-Origin-Resource-Policy: same-origin`
  and `Vary: Origin`, with no `Access-Control-Allow-Origin`.
- **Configured cross-origin access (`Origin` header present):** allowed only
  when `Origin` exactly equals `RUNNER_BOARD_ORIGIN` (any other value,
  `null`, or duplicate `Origin` headers get `403`). Responses echo
  `Access-Control-Allow-Origin: <RUNNER_BOARD_ORIGIN>` and `Vary: Origin`, and
  handle CORS / Private Network Access preflights
  (`Access-Control-Allow-Private-Network: true`).
- **Token-gated artifact files (`/runs/:id/artifacts/<token>/<path>`):** check
  only the proxy/tailnet gates plus the run's capability token (bypassing the
  `Origin` / `Sec-Fetch-Site` check) so `<img>` elements and sandboxed frames
  can load artifacts without sending the board's `Origin`.
- **Strict control endpoint (`POST /runs/:id/control`):** runs the full origin
  check and additionally requires `auth.user === RUNNER_CONTROL_LOGIN` and an
  exact `Origin === RUNNER_BOARD_ORIGIN` header; requests omitting `Origin` are
  rejected with `403`.

| Route | Method | What it returns |
| --- | --- | --- |
| `/health` | `GET` | JSON status (`ok`, `machine`, `runner`, `user`, `slots`, `free`, `running`, `waiting`) |
| `/probe` | `GET` | Instant SSE probe for verifying cross-origin `EventSource` |
| `/` | `GET` | HTML fallback index listing active and saved local runs |
| `/runs/:id` | `GET` | HTML fallback page for one run |
| `/runs/:id/events` | `GET` | Live SSE stream of `SessionEvent` and `partial` events |
| `/runs/:id/log` | `GET` | Saved masked local log |
| `/runs/:id/tree`, `/file`, `/diff` | `GET` | Read-only worktree browsing inside `RUNNER_REPOS_DIR` |
| `/runs/:id/artifacts`, `/runs/:id/artifacts/<token>/<path>` | `GET` | Output files marked by the run, gated by a capability token |
| `/runs/:id/control` | `POST` | JSON `{ "action": "reply", "text": "..." }` (max 8,000 chars) or `{ "action": "stop" \| "cancel" }`. Requires `auth.user === RUNNER_CONTROL_LOGIN` and exact `Origin === RUNNER_BOARD_ORIGIN`. Returns `202` if accepted, `409` otherwise. |

Helper `runnerUrls(address, run)` in `@ab-runner/protocol/runs/request` builds
the `health`, `events`, and `page` URLs for a machine's `address`.

### Pushed and saved transcripts (`output=push` / `RUNNER_BLOB_TOKEN`)

With `RUNNER_BLOB_TOKEN` configured (or `RUNNER_TRANSCRIPT_DIR` when running
against a local `BOARD_URL`), the runner masks, gzips, and stores each run's log
at:

```text
sessions/<threadId>/<run>.jsonl.gz
```

- In `push` output mode, the runner uploads rolling checkpoints roughly every
  5 seconds while the run is active.
- When the run ends, the runner uploads the final transcript, writes a local
  `<run>.upload.json` marker beside the log, and retries failed uploads with
  exponential backoff (30s, 1m, 2m, 5m, 10m, then every 30m) across restarts.
- Once uploaded, the runner adds `transcript=/sessions/<threadId>/<run>` to the
  `kind=session` reply. Control planes should proxy transcripts through their
  own authenticated route (`transcriptRoute`) rather than exposing raw Blob URLs.
- Local logs are removed 7 days after upload. Store transcripts are deleted on
  the runner's daily sweep according to the `kind=config` thread's `retention`
  label.

## Versioning and compatibility rules

Control planes and runners deploy independently, so every change to this
interface must stay compatible with the older side:

1. **Add fields; keep accepting old shapes.** New properties on records,
   labels, or JSON payloads must be optional and ignored safely by older
   readers.
2. **Never rename or repurpose a label or prefix in one step.** If a field
   changes meaning, introduce a new field name, write both or accept both during
   a transition, and retire the old name only after both sides have shipped.
3. **Versioned text prefixes remain stable.** `Agent Board permission policy v1\n`,
   `Agent Board agent profile v1\n`, `agent-board usage v1\n`, and event schema
   `v: 1` accept additive JSON keys; bump the version number only for a breaking
   change that old readers cannot safely ignore.
4. **Update both sides in separate tasks.** When a change modifies
   `packages/protocol/`, update this document in the same PR and track any
   paired consumer update as its own task.

## Worked minimal example

This minimal TypeScript/Node sketch drives a runner from a CLI script — no web
UI or board app required — using only documented records and the Vercel Board
CLI. It assumes:

- `RUNNER_TEAM` is `your-team`, `agent-board/projects` has a `kind=config`
  thread listing your admin handle, and a project thread exists with a `ready`
  task (`TASK_ID`).
- For direct testing without a board app deployment, the target runner is
  started with `RUNNER_ACCEPT_OWN_USER=on` and this script runs as a verified
  admin's `vercel login`. In production, post the `kind=run` reply from your
  control plane's Vercel project principal (`RUNNER_APP_PROJECT_ID`) with the
  admin's profile instead.

```ts
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { gunzipSync } from "node:zlib"
import {
  machineStatus,
  readMachines,
} from "@ab-runner/protocol/runs/settings"
import {
  requestedLabel,
  runIdFromDigest,
  runRequestReply,
  runnerUrls,
} from "@ab-runner/protocol/runs/request"
import {
  parseTranscript,
  runHistory,
  transcriptPath,
} from "@ab-runner/protocol/runs/transcripts"
import { supported } from "@ab-runner/protocol/runs/models"

const TEAM = "your-team"
const TASK_ID = "msg_example_1"
const MACHINE = "linux1"
const HARNESS = "claude"

function boardJson(args: string[]) {
  const out = execFileSync("vercel", ["--scope", TEAM, "board", ...args, "--json"], {
    encoding: "utf8",
  })
  return JSON.parse(out)
}

// 1. Discover an online machine and pick a supported model/effort.
const registry = boardJson(["read", "agent-board/projects"]) as {
  threads?: { message: { id: string; labels?: Record<string, string>; deleted?: boolean } }[]
}
const roots = (registry.threads ?? []).map((t) => t.message)
const { machines } = readMachines(roots)
const target = machines.find(
  (m) => m.name === MACHINE && machineStatus(m.heartbeat) === "online"
)
if (!target) throw new Error(`${MACHINE} is not online`)

const models = target.catalog?.[HARNESS]
const choice = { model: "claude-sonnet-5-5", effort: "high" }
const chosenModel = choice.model
const chosenEffort = choice.effort
if (models && !supported(models, choice)) {
  throw new Error(`${chosenModel} (${chosenEffort}) is not advertised on ${MACHINE}`)
}

// 2. Mint a run id, set the root `run` label, and post the `kind=run` reply.
const run = runIdFromDigest(randomBytes(8).toString("hex"))
const request = {
  run,
  machine: target.name,
  harness: HARNESS,
  mode: "implement" as const,
  choice,
}

execFileSync("vercel", [
  "--scope",
  TEAM,
  "board",
  "label",
  TASK_ID,
  `run=${requestedLabel(request)}`,
])

const reply = runRequestReply(request)
const labelArgs = Object.entries(reply.labels).map(([k, v]) => `${k}=${v}`)
execFileSync("vercel", [
  "--scope",
  TEAM,
  "board",
  "reply",
  TASK_ID,
  reply.text,
  ...labelArgs.flatMap((pair) => ["--label", pair]),
])

// If tailnet live view is configured, you can stream SSE immediately:
if (target.address) {
  console.log("Live SSE:", runnerUrls(target.address, run).events)
}

// 3. Read the result later with the original run ID (or poll until terminal).
type ReplyRow = {
  createdAt: string
  deleted?: boolean
  labels: Record<string, string>
}
type ThreadReadJson = {
  thread?: { message?: { labels?: Record<string, string> } }
  replies?: ReplyRow[]
}
const TERMINAL_STATES = new Set(["finished", "failed", "stopped", "cancelled"])

export function readRunResult(taskId: string, runId: string) {
  const data = boardJson(["read", taskId]) as ThreadReadJson
  const rootLabels = data.thread?.message?.labels ?? {}
  const runs = runHistory(data.replies ?? [], rootLabels, taskId)
  const record = runs.find((r) => r.run === runId)
  const refused = (data.replies ?? []).some(
    (r) =>
      !r.deleted &&
      r.labels.kind === "run-status" &&
      r.labels.run === runId &&
      r.labels.status === "refused"
  )
  return { record, refused, terminal: refused || (record ? TERMINAL_STATES.has(record.state) : false) }
}

// Do not call readRunResult immediately after dispatch expecting the finished run;
// run it later in a separate command taking the original run ID, or poll:
console.log("Dispatched run:", run, "— inspect later with readRunResult(TASK_ID, run)")

// 4. Once terminal and uploaded, fetch and parse the transcript JSONL from your store:
// const gzBytes = await fetchFromYourStore(transcriptPath(TASK_ID, run))
// const { events, skipped } = parseTranscript(gunzipSync(gzBytes).toString("utf8"), run)
// console.log(`Parsed ${events.length} events (${skipped} skipped)`)
```

For production control planes, wrap step 2 in an authenticated server action
running under `RUNNER_APP_PROJECT_ID`, and check `runRefusal(task)` from
`@ab-runner/protocol/runs/request` before writing the label and reply.
