# How a run goes

1. An admin presses Run. The board app sets the task's `run` label to
   `requested:<machine>/<harness>:<run id>` first, then writes a run request
   on the task's thread, as its production deployment, naming the machine,
   endpoint, harness, model and effort.
2. The runner follows the board's event feed without a server-side label filter
   (long-polling and filtering events in memory) and keeps a single-flight
   cached registry while the feed is live. Registry root changes (excluding
   runner heartbeat writes), feed errors, and a 15-minute safety TTL invalidate
   and refresh the cache; invalidated reads never overwrite newer state.
3. When a request arrives, the runner checks it against the cached registry (or
   reads fresh when stale or offline) to confirm it was written by the app for
   an admin and that the endpoint has a free slot and offers that model.
   Before claiming and launching any review, orchestrated, or profile run
   (whether starting immediately or after waiting), it always reads a fresh
   registry so policy and profile changes take effect. If an unhandled
   request's task `run` label is missing, malformed or names another run,
   the runner posts `refused` on the thread with the expected label and the
   dispatch order. A reply sent before its label can cause this refusal.
   If the label is written late after a refusal, conditionally cancel that
   request before retrying with a fresh run id. On startup the runner also
   cancels requested or queued labels for runs it finds already refused.
   Review refusals name the specific failed condition. A request without an
   environment uses the first advertised endpoint, which is `sandbox` in
   Sandbox-only mode.
4. For automatic reviews, the runner skips ineligible tasks it already checked
   while the feed is live. Thread activity, registry changes, run finishes,
   feed reconnects, and periodic 15-minute reconciliation clear the skip cache
   so missed activity recovers; in-flight scans never re-cache invalidated
   tasks.
   For a run on this machine it then checks that the board CLI, GitHub's and
   the harness's own are signed in, with the environment and in the box the run
   gets. If one isn't, it refuses the run without claiming the task, and the
   reply names what failed and the fix. A failed probe is tried once more, and a
   passing check is reused for five minutes. Sign-ins on another endpoint aren't
   checked, and the run's started status says so. Chats aren't checked.
5. It claims the task for the harness, makes a worktree on the task's branch
   and writes a brief: the task and the command that reads its thread, the
   latest review, the questions a person has answered, how to hand off or ask a
   person, and board rules for filing follow-up work.
   Runs get no `RUNNER_*` variables, so the brief's `--check` command sets the
   team (and portable mode) itself. With `RUNNER_TOOLS_REPO` set, it first
   brings the board tools checkout to the board app's newest main (installing
   its dependencies without scripts when the lockfile changed), and the brief
   names that folder for `pnpm task` and `pnpm nit`; agents never pick a task
   key. If the refresh fails, or the run is on another endpoint, the brief says
   the tools aren't available instead, and so does the run's started status.
6. It starts the CLI and streams its output to the run's log and, over the
   tailnet, to the board's live view.
7. If the agent ends its turn with the task unfinished, the runner tells it to
   carry on (see "When an agent stops early").
8. When the agent hands off, or stops, the runner records the session on the
   thread, uploads the transcript, and cleans up (sweeping only the finished
   task's worktree ledger entry; startup and hourly sweeps check the rest).

## When an agent stops early

An agent can end its turn with no handoff, no verdict and no question. Nobody
may be there to reply, so the runner tells it to carry on, in the same session,
and says so on the thread. If the task is still unfinished after two such
messages, the runner stops the run and frees the task at once. A reply someone
sends from the live view goes first and starts the count over.

A run whose subscription reaches its usage limit is stopped and its task freed
at once too, because usage can take hours to come back. A chat holds no task, so
it waits for a reply in both cases, up to `RUNNER_IDLE_MINUTES`.

When the runner starts, it also frees a task it still holds for a run whose
`run` label someone else set to an ended state meanwhile.

## Asking a person

An agent that needs a person's decision posts a question on the task's thread,
with two to four named options or none, sets the task's `stage` to `question`
and releases it, which ends the run. The runner starts nothing on the task while
the question is open. The answer puts the task back at the stage it was in, and
the next run's brief has the question and the answer. An answer does not start a
run by itself.

## When tool calls keep failing

An agent whose tools don't work, such as a signed-out CLI, can go on trying and
spend tokens with no way forward. The runner counts failed tool calls and stops
a task's run after 20 in a row, or after the same call fails 6 times, and frees
the task. Any call that succeeds starts the count over, and a command that fails
without printing anything, like a search with no match, isn't counted. The run's
stopped reply and session reply name the calls that failed and how often. Both
limits can be changed or turned off
([configuration](configuration.md#runs)). Chats aren't stopped,
because a person is there.

## Cancelling a run

An admin can cancel a run in two ways: from the live view, which needs a direct
connection to the machine and `RUNNER_CONTROL_LOGIN`, or through the board, which
needs neither. For the board, the app writes a cancel request on the task's
thread as its production deployment, for an admin. The runner checks who wrote
it, stops the run, gives the claim back and moves the `run` label to
`cancelled`, so the task is ready again at the stage it was in. A run that is
still waiting to start is dropped the same way, and a request made while the
runner was off is handled when it starts. On the runner's own machine,
uncommitted work stays in the task's worktree. Stop and replies to a run still
go only through the live view.

The same request frees a task that a run still holds after it has ended. The
board lets only the holder of a claim release it, so the runner that made the
claim gives it back. It can't free a task claimed on another machine: it says so
on the thread each time it's asked, with the time that claim ends.

## Merging an approved pull request

When an admin approves a task in the app, the app asks the runner to merge the
task's pull request, because the app has no GitHub sign-in. The request names the
pull request and the commit that was reviewed. The runner checks that an admin
wrote it through the app, then squash-merges that commit with the agent user's
`gh` login, and completes the task once GitHub shows the merge.

It merges only when the pull request is open, belongs to the task's repository,
has no conflict with main, and passed CI on that commit. A pull request that is
only behind main is updated through GitHub first; the runner waits up to 20
minutes for CI on the updated head, and merges it only if it adds nothing but
main to the reviewed commit.

If it can't merge, it posts the reason on the thread, merges nothing, and leaves
the task in review. Approve again once that is fixed. Approving twice merges
once, a pull request that is already merged at that commit just completes the
task, and a request made while the runner was off is handled when it starts. A
merge takes no slot, and holds the task meanwhile so that no run starts on it.

## Network

The runner only calls out: to the board, to GitHub and to the endpoints. It
opens nothing to the internet. The live view is served over Tailscale only.

## Models

If Claude Code offers more models than fit in a board label, the runner keeps
the configured model first (if available) and advertises the other models
that fit. Discovery failures include a masked diagnostic in the runner log.

## Usage limits

Usage limits for the Run dialog: the runner asks Codex's app server and
Antigravity's `agy usage --json` (agy 1.5.22 or later) at startup, every five
minutes and after runs. Claude Code has no such read outside a session: its
limits come from the rate-limit events of its runs and, when none reported in
the last hour, from a one-turn Haiku call with no tools, which uses a little
plan usage. The call disables settings sources and Chrome integration. If the
runner cannot read the usage history, it skips the call until a later refresh.
A paid (API key) Claude endpoint is never probed.

The runner keeps one usage reading per machine and writes it only when a
figure moves by a whole point, or hourly to keep its time fresh. With
`RUNNER_BLOB_TOKEN` set, the reading is a private file in that store
(`usage/<machine>.json`) that the board app fetches when the dialog opens, and
nothing goes on the board. Without it, the runner edits one usage reply on the
machine's thread instead of adding one.
