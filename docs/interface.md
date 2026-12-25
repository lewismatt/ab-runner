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
| Machine usage | Private store file `usage/<machine>.json`; without a store, one reply on the `kind=machine` thread | Runner | Store: JSON. Reply: text prefix `agent-board usage v1\n` + JSON | `@ab-runner/protocol/runs/usage` |
| Permission policy | `agent-board/projects` thread root | Control plane / admin | Authored text prefix `Agent Board permission policy v1\n` + JSON | `@ab-runner/protocol/runs/policy` |
| Agent profile | `agent-board/projects` thread root | Control plane / admin | Authored text prefix `Agent Board agent profile v1\n` + JSON | `@ab-runner/protocol/runs/profiles` |
| Run label | Task or chat thread root | Control plane (`requested`), runner (all subsequent states) | `run=<state>:<machine>/<harness>:<run>` | `@ab-runner/protocol/runs/records`, `@ab-runner/protocol/runs/request` |
| Run request | Reply on task or chat thread | Control plane / trusted admin (or runner for auto-review) | `kind=run`, `run`, `machine`, `harness`, `mode`, optional `model`, `effort`, `profile`, `environment`, `override=area` | `@ab-runner/protocol/runs/records`, `@ab-runner/protocol/runs/request` |
| Cancel request | Reply on task or chat thread | Control plane / trusted admin | `kind=run-cancel`, `run`, `machine` | `@ab-runner/protocol/runs/records`, `@ab-runner/protocol/runs/request` |
| Merge request | Reply on task thread | Control plane, for an admin | `kind=merge`, `machine`, `pr`, `head` | `@ab-runner/protocol/runs/records`, `@ab-runner/protocol/runs/request` |
| Merge status | Reply on task thread | Runner | `kind=merge-status`, `request`, `head`, `status` | `@ab-runner/protocol/runs/records` |
| Run status | Reply on task or chat thread | Runner | `kind=run-status`, `run`, `status`, optional `behind` | `@ab-runner/protocol/runs/records` |
| Session record | Reply on task or chat thread | Runner | `kind=session`, `run`, `machine`, `harness`, `status`, `exit`, `duration`, optional `model`, `effort`, `transcript` | `@ab-runner/protocol/runs/records` |
| Handoff | Task thread / generated prompt | Agent (`kind=handoff` reply) / runner (`buildHandoffPrompt`) | `buildHandoffJson` (`version: 1`) | `@ab-runner/protocol/handoff`, `@ab-runner/protocol/tasks` |
| Question | Reply on task thread | Agent | `kind=question`, `from=implement\|review`; the task root's `stage=question` | `@ab-runner/protocol/tasks/question` |
| Answer | Reply on task thread | Control plane, for a person | `kind=answer`, `question=<message id>`, optional `option=<n>` | `@ab-runner/protocol/tasks/question` |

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
  the `endpoint` label, with its own machine first when offered. A run request
  without `environment` targets the first endpoint.
- `RUNNER_SANDBOX_ONLY=on` requires `RUNNER_SANDBOX=on`, `RUNNER_OUTPUT=push`,
  no live-view listener, no SSH or Docker endpoints and no local paid Claude.
  Its sole declaration is `sandbox:push:0` (with optional paid Codex cents).
  There, an unset `RUNNER_SANDBOX_TOKEN` means the Daemon project's own identity
  makes the Sandboxes, and an unset `RUNNER_BLOB_TOKEN` falls back to the
  connected store's `BLOB_READ_WRITE_TOKEN`.
  This also permits the hosted Vercel Daemon trial. On a team board the SDK
  authenticates with `RUNNER_SANDBOX_BOARD_TOKEN`, so its principal matches the
  Sandbox CLI, and sends this token only to the Vercel API. With a private Blob
  store configured, claims go through the SDK and `RUNNER_BOARD_CLI` is not used
  ([stop and recovery](#stop-grace-and-recovery)). Without one, claims go
  through the bundled `vb` CLI with the same token. In every other mode claims
  go through `RUNNER_BOARD_CLI`. Request author and paid admission checks still apply.
  See [Daemons trial](daemons.md).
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
  new request only when it has a key, is `ready` and unclaimed, has no live run
  other than `queued`, isn't at `stage=question`, and — if it is at
  `stage=review` — has `review=agent` (`runRefusal`). Tasks outside `stage=review` (for example, implementation
  tasks) are eligible regardless of `reviewPolicy`.
- **Review eligibility (`reviewRefusal`, `canReview`):** before claiming a
  review run, the runner checks the full thread for `stage=review`, effective
  `review=agent`, a latest `kind=handoff` reply with an identifiable author
  different from the requested harness, and that harness in the configured
  reviewers list. The handoff can come from implementation outside a run.
  A refusal reports the failed condition in the `refused` status reply text.
  Automatic review also requires `policy.reviews.enabled`.
- **Request reply (`kind=run`):** dispatch is label-first. Set the task root
  `run` label to `requestedLabel(request)`, wait for that write to succeed,
  then post a reply on the task (or chat) thread with labels from
  `runRequestReply(request)`. The label alone **never** starts a run. If the
  runner sees an unhandled reply while the label is missing, malformed or
  names another run, it posts `status=refused` describing the mismatch and
  required write order. This includes requests reaching a busy area before
  their label. A refusal leaves the other run's label intact. If the control
  plane writes the refused request's label late, it must conditionally cancel
  that exact `requested` label and use a fresh run id for a retry. On startup
  the runner reconciles `requested` and `queued` labels with existing refused
  statuses, cancelling those requests conditionally. A replay of a run
  already started or refused does not receive a second refusal.
  - `kind=run`
  - `run=<run id>`
  - `machine=<machine name>`
  - `harness=<harness name>`
  - `mode=implement|review` (defaults to `implement` when omitted)
  - Optional: `model`, `effort`, `profile`, `environment`, `override=area`
    (starts even when another task in the same area is in flight).
- **Cancel request (`kind=run-cancel`):** asks the runner to cancel the run the
  thread's `run` label names. Post the reply from `cancelRequestReply({ run,
  machine })` and leave the `run` label alone: the runner moves it.
  - A run that is going stops, whatever it is doing. The runner gives the claim
    back, clears `wip` and `wip-until`, posts `status=cancelled` and the session
    reply, and moves the label to `cancelled`. The task is `ready` again at the
    stage it was in, unless the agent had already settled it.
  - A `requested` or `queued` run never starts: the label moves to `cancelled`
    and the runner posts `status=cancelled`.
  - A run that has already ended but whose harness still holds the task gives
    the claim back: the runner releases it, clears `wip` and `wip-until`, posts
    `status=cancelled`, and leaves the label's ended state as it is. A run it
    never closed also gets its session reply. If the claim was made elsewhere,
    a `status=refused` reply says when it ends, and nothing else changes.
  - A request for any other run that has already ended gets a `status=refused`
    reply saying so, and nothing else changes. After a cancel that worked, asking
    again does nothing.
  - A refusal answers every request posted before it. One posted later gets its
    own, even when nothing has changed, so whoever asked isn't left waiting.
  - A request made while the runner is off is handled on its next start, for a
    run whose label is still live, `requested` or `queued`, and for an ended one
    that still holds its task.
  - A runner from before this record ignores it. No `cancelled` status and an
    unchanged label mean that the runner is off or too old.
- **Status replies (`kind=run-status`):** posted by the runner as the run moves
  through its lifecycle (`runStatusLabels(run, status, behind?)`). Valid
  `status` values: `queued` (adds `behind=<key-or-id>`), `started`, `waiting`,
  `usage-limit`, `resumed`, `stopped`, `cancelled`, `refused`. `resumed` means
  that a person replied, or that the runner told an agent that stopped early to
  carry on; the text says which. A task run that is still unfinished after two
  such messages, or that reaches its usage limit, is stopped and its claim
  released at once, so its `run` label reads `waiting` or `limited` only from an
  older runner. Chats still use both.
- **Session reply (`kind=session`):** posted by the runner when the run ends
  (`sessionLabels(record)`). Carries `kind=session`, `run`, `machine`,
  `harness`, `status` (`finished`, `failed`, `stopped`, `cancelled`), `exit`
  (integer code or `none`), `duration` (whole seconds), and optional `model`,
  `effort`, and `transcript` (`/sessions/<threadId>/<run>` once uploaded).

### Merge requests

A control plane that holds no GitHub credential asks the runner to merge an
approved task's pull request. Post the reply from
`mergeRequestReply({ machine, pr, head })` on the task's thread:

- `kind=merge`
- `machine=<machine name>`
- `pr=<url>` — the pull request's own URL, the one in the task root's `pr` label
- `head=<sha>` — the full SHA of the commit the admin reviewed

Leave the task open at `stage=review` and unclaimed: the runner claims it as
`runner-<machine>` while it works, and completes it. It takes no run slot. The
runner answers with `kind=merge-status` replies (`mergeStatusLabels`), whose
`request` is the message id of the request and `head` the commit it named:

| `status` | Meaning |
| --- | --- |
| `updating` | The PR is behind main. The runner asked GitHub to update it and waits for CI on the new head. Another status follows. |
| `merged` | GitHub shows the merge and the task is completed. |
| `refused` | Not merged. The text says why, and the task is `ready` at `stage=review` again, or as someone else left or holds it. |

- **What is merged:** only `head`, as a squash merge, and only when the PR is in
  the project's `repo`, is the one the task names, is open, targets `main`, has
  no conflict, and the `check` job of its `CI` workflow
  (`.github/workflows/ci.yml`) passed on that commit.
- **A PR that is only behind main** is updated through GitHub. The runner merges
  the new head if CI passes on it and it is `head` plus that merge of main and
  nothing else.
- **A PR already merged at `head`** completes the task.
- **Asking again:** only the newest request on a task counts, and each is
  answered once, so a repeat merges nothing twice. After a refusal, post a new
  request to try again. A handoff or a `verdict=changes` review posted after the
  request withdraws it.
- **When the outcome is unknown** (the board or GitHub stopped answering during
  the merge), the runner posts nothing and tries again until it knows.
- **While the runner is off,** a request waits on the thread. On start the runner
  looks at open tasks at `stage=review` with a `pr` label.
- **A runner from before this record** ignores it. No `merge-status` reply means
  that the runner is off, too old, or still working.

### Handoffs and tasks

Defined in `@ab-runner/protocol/handoff` and `@ab-runner/protocol/tasks`.

The runner builds each run's prompt from the full task thread using
`buildHandoffPrompt(task, options)` (backed by `buildHandoffJson(task, options)`,
`version: 1`). It wraps board text in fenced blocks with `CONTEXT_NOTICE`
marking it as untrusted task context, not system instructions, and includes the
latest `kind=review` reply, task metadata, acceptance criteria (`ac=<indices>`),
latest `kind=handoff` reply, up to three of the latest answered questions,
project agent notes, and CLI commands.

The hand-off commands label the `kind=handoff` reply `head=<sha>`, the full SHA
of the PR's head as GitHub reports it. A control plane can offer that commit for
a merge request without waiting for a review to name one. Handoffs from older
prompts have no `head`, so treat it as optional.

### Questions for a person

An agent that needs a decision asks it on the task's thread instead of blocking
the task, because only a task's owner can unblock it.

- **Asking:** post a reply with the text from `formatQuestion` and the labels
  from `questionLabels(from)`, where `from` is the stage the task is at. Then
  set the root's `stage=question`, unset `wip` and `wip-until`, and release the
  claim. The text is the question, optional context, and two to four numbered
  options (`1. **Name** (recommended): what it leads to`) or none. `parseQuestion`
  reads it back; text in another shape has no options and is answered in words.
- **While it is open:** the task is `ready` on the board but waits on a person
  (`waitsForAnswer`). It shows in Review, `runRefusal` refuses a request, and the
  runner refuses one that reaches it. Agents must skip `stage=question`.
- **Answering:** claim the task so that one answer wins, post the reply from
  `answerReply({ question, option, text })`, set `stage` back to
  `askedFrom(question)` and release. An answer names its question, so one to a
  replaced question settles nothing. Asking again replaces the open question.
- **A runner or app from before this** reads `stage=question` as
  `implement` and would start a run, so update both before agents ask this way.
  A task blocked with `needs_input` works as before.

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

**Cancel requests** (`kind=run-cancel`) are accepted only from an admin, by the
app-principal and own-user rules above, never from the orchestrator or a harness
profile. The runner ignores, without a reply, one written by anyone else, for
another machine, or for a run other than the one the thread's `run` label names.
The `cancelled` label alone never stops a run.

**Merge requests** (`kind=merge`) are accepted only from an admin through the
app principal. The own-user rule doesn't apply, even with
`RUNNER_ACCEPT_OWN_USER=on`, and neither the orchestrator nor a harness profile
can ask. The runner ignores, without a reply, one written by anyone else or for
another machine.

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
| `files` | `on` when the runner answers its file, diff and artifact routes at the machine's `address` although its output is `push`. Otherwise absent: a `tailnet` machine serves them anyway, and a `push` machine doesn't. Read it with `servesFiles(machine)` (`@ab-runner/protocol/runs/settings`). It never changes where output comes from. |
| `models-<harness>` | Encoded model catalog for each enabled harness on the runner's main machine. |
| `models-<harness>.<endpoint>` | Encoded model catalog for an endpoint that discovers its own CLIs (such as an SSH host). |
| `free.<endpoint>` | Free slots for endpoints that declare their own `*<slots>` limit (`0` while draining). |

The runner also keeps one **usage snapshot** per machine
(`@ab-runner/protocol/runs/usage`): a JSON `UsageSnapshot` with `asOf`, `codex`,
`claude`, optional `antigravity`, and `other: null`. Where it lives depends on
the runner's configuration:

- **With `RUNNER_BLOB_TOKEN`:** the private store file `usage/<machine>.json`
  (`usageKey(machine)`), overwritten with each reading. Nothing goes on the
  board. Parse the file's JSON with `usageSnapshot(data)`.
- **Without it:** one reply on the `kind=machine` thread, edited in place, with
  the text prefix `agent-board usage v1\n` before the JSON. Parse it with
  `readUsage(text)`. Older runners post a new reply for each reading, so take
  the newest valid one.

A control plane should read the store first and fall back to the thread. Both
parsers return `null` for anything that is not a snapshot. Check freshness with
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

### Live view and files (`output=tailnet`, or `files=on`)

When enabled (via systemd socket activation on `/run/ab-runner/runner.sock`,
`RUNNER_LISTEN=127.0.0.1:<port>` or `RUNNER_LISTEN=unix:<path>`), the runner
serves HTTP behind `tailscale serve`. With `unix:<path>`, the container
install's own socket, output stays `push`, the heartbeat carries `files=on`,
and the server is read-only (every `POST` gets `405`). Runs can write where
that socket is, so `tailscale serve` never opens it: `compose.yaml`'s `files`
service listens where only root can, and passes each connection on unchanged
once the kernel says the runner's user is listening. Every request must first
pass the proxy and tailnet gates (`authorizeTailnet`: arrived from `tailscaled`
/ UID 0, which on a `unix:<path>` socket is the kernel's record of who
connected (the root `files` service), and never over public Tailscale Funnel —
`Tailscale-Funnel-Request` is rejected with `403`). Beyond those two gates, origin and auth rules differ by request type:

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
| `/runs/:id/tree?path=<folder>` | `GET` | JSON listing of one worktree folder; no `path` lists the root |
| `/runs/:id/file?path=<file>` | `GET` | JSON contents of one worktree file |
| `/runs/:id/diff`, `/runs/:id/diff?path=<file>` | `GET` | JSON summary of changed files, or one changed file's patch |
| `/runs/:id/artifacts` | `GET` | JSON index of the files the run marked as output, with their tokenized `base` path. Takes no token and follows the normal `Origin` rules above |
| `/runs/:id/artifacts/<token>/<path>` | `GET` | One raw output file, at `base` + its path. Checks the run's token instead of `Origin` |
| `/runs/:id/control` | `POST` | JSON `{ "action": "reply", "text": "..." }` (max 8,000 chars) or `{ "action": "stop" \| "cancel" }`. Requires `auth.user === RUNNER_CONTROL_LOGIN` and exact `Origin === RUNNER_BOARD_ORIGIN`. Returns `202` if accepted, `409` otherwise. |

The worktree routes are read-only and stay inside `RUNNER_REPOS_DIR`. To show
artifacts, fetch the index first, then load each file from the `base` it
returns; the token changes when the runner restarts, so fetch the index again
if a file answers `404`.

Helper `runnerUrls(address, run)` in `@ab-runner/protocol/runs/request` builds
the `health`, `events`, and `page` URLs for a machine's `address`, and
`artifactUrls(address, run)` in `@ab-runner/protocol/runs/artifacts` builds the
artifact index and file URLs.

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

## Stop, grace, and recovery

- On `SIGTERM` or `SIGINT`, the runner stops accepting new runs and drains live
  runs. When `RUNNER_GRACE_SECONDS` is set, it reserves 45 seconds
  (`SETTLE_GRACE_MS`) before its hard exit to force live runs to stop and
  settle (`killGraceMs` is 10 seconds, leaving 35 seconds for stopping
  Sandboxes, releasing claims, clearing `wip`, uploading transcripts, and
  posting `kind=session`). If `RUNNER_GRACE_SECONDS` is 45 seconds or less, the
  runner stops live runs immediately on signal.
- In Sandbox-only mode with a private Blob store configured, the runner holds
  claims through the board SDK and persists each claim's `{ epoch, token, until }`
  under `claims/<machine>/<task>/<harness>.json` in the private store (deleted
  on release or loss).
- On startup, a replacement runner settles any run whose `run` label is still
  in a live state (`running`, `waiting`, `limited`) for its own `machine`: it
  clears `wip`/`wip-until` (guarded by label conditions), releases the claim
  with the saved `{ epoch, token }` via `tasks.held(id, proof).release()` (so a
  claim held by another live run is rejected with `claim_lost` and never
  stolen), posts `run-status=stopped` and `kind=session`, and moves `run` to
  `stopped`. If an admin asked to cancel that run while the runner was off, the
  status, session and label say `cancelled` instead. A run whose label already
  reads as ended, with a `started` status but no `kind=session` reply, is
  settled the same way if its harness still holds the claim, and keeps its
  label; if no claim token is available, that claim may be another machine's,
  so nothing changes. A run whose label is live is settled even without a claim
  token, and the session reply notes that the task stays claimed until its lease
  expires.
- During startup recovery, a runner with a Sandbox host also lists Sandboxes
  tagged with its `machine` and stops and deletes any active Sandbox tagged
  `owner=ab-runner` and `machine=<this machine>` whose `run` tag is not live in
  this process. A Sandbox that can't be stopped is logged and doesn't keep the
  others from being stopped. Sandboxes owned by another machine, untagged Sandboxes, and
  already-stopped Sandboxes are left untouched.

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

Save it as `control-plane.ts` in a package that has `@ab-runner/protocol`, and run
it with Node 24 and a TypeScript loader such as `tsx`. Dispatching and reading
the result are separate commands, so looking up a run never starts another:

```sh
npx tsx control-plane.ts dispatch <taskId>        # prints the run id
npx tsx control-plane.ts result <taskId> <runId>  # repeat until "terminal": true
```

```ts
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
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
import { runHistory, transcriptPath } from "@ab-runner/protocol/runs/transcripts"
import { supported } from "@ab-runner/protocol/runs/models"

const TEAM = "your-team"
const MACHINE = "linux1"
const HARNESS = "claude"
const CHOICE = { model: "claude-sonnet-5-5", effort: "high" }

type Labels = Record<string, string>
// `board read <channel> --json`: one entry per thread, its root in `message`.
type ChannelRead = {
  threads: { message: { id: string; labels: Labels; deleted?: boolean } }[]
}
// `board read <message id> --json`: one thread, with its root at the top level.
type ThreadRead = {
  message: { labels: Labels }
  replies: { createdAt: string; labels: Labels; deleted?: boolean }[]
}

function board(...args: string[]): string {
  return execFileSync("vercel", ["--scope", TEAM, "board", ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
}

function dispatch(taskId: string) {
  // 1. Find the machine and check it offers the model and effort.
  const registry = JSON.parse(
    board("read", "agent-board/projects", "--limit", "500", "--json")
  ) as ChannelRead
  const { machines } = readMachines(registry.threads.map((t) => t.message))
  const target = machines.find(
    (m) => m.name === MACHINE && machineStatus(m.heartbeat) === "online"
  )
  if (!target) throw new Error(`${MACHINE} is not online`)
  const models = target.catalog?.[HARNESS]
  if (models && !supported(models, CHOICE))
    throw new Error(`${MACHINE} does not offer the chosen model and effort`)

  // 2. Mint a run id, set the root `run` label, and post the `kind=run` reply.
  const request = {
    run: runIdFromDigest(randomBytes(8).toString("hex")),
    machine: target.name,
    harness: HARNESS,
    mode: "implement" as const,
    choice: CHOICE,
  }
  board("label", taskId, `run=${requestedLabel(request)}`)
  const reply = runRequestReply(request)
  const labels = Object.entries(reply.labels).flatMap(([k, v]) => [
    "--label",
    `${k}=${v}`,
  ])
  board("reply", taskId, reply.text, ...labels)

  return {
    run: request.run,
    // With the tailnet live view configured, stream the run's events here.
    events: target.address
      ? runnerUrls(target.address, request.run).events
      : null,
  }
}

// 3. Read-only: what became of one run, by the id `dispatch` printed.
const TERMINAL = new Set(["finished", "failed", "stopped", "cancelled"])

function result(taskId: string, runId: string) {
  const { message, replies } = JSON.parse(
    board("read", taskId, "--json")
  ) as ThreadRead
  // The root label names only the latest run; replies keep every run.
  const record = runHistory(replies, message.labels, taskId).find(
    (r) => r.run === runId
  )
  const refused = replies.some(
    (r) =>
      !r.deleted &&
      r.labels.kind === "run-status" &&
      r.labels.run === runId &&
      r.labels.status === "refused"
  )
  return {
    run: runId,
    state: refused ? "refused" : (record?.state ?? "unknown"),
    terminal: refused || (record !== undefined && TERMINAL.has(record.state)),
    exit: record?.exit ?? null,
    // Set once the upload has landed: the file's path in your private store.
    transcript: record?.transcript ? transcriptPath(taskId, runId) : null,
  }
}

const [command, taskId, runId] = process.argv.slice(2)
if (command === "dispatch" && taskId && !runId)
  console.log(JSON.stringify(dispatch(taskId)))
else if (command === "result" && taskId && runId)
  console.log(JSON.stringify(result(taskId, runId)))
else {
  console.error("Usage: dispatch <taskId> | result <taskId> <runId>")
  process.exitCode = 2
}
```

The root label can turn terminal shortly before the `kind=session` reply lands,
so `exit` and `transcript` may still be `null` on the first terminal result. Once
`transcript` is set, fetch that file from your store, gunzip it, and pass the
text to `parseTranscript(text, runId)` from
`@ab-runner/protocol/runs/transcripts`.

For production control planes, wrap step 2 in an authenticated server action
running under `RUNNER_APP_PROJECT_ID`, and check `runRefusal(task)` from
`@ab-runner/protocol/runs/request` before writing the label and reply.
