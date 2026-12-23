# Agent Board runner

A Linux daemon that runs coding agents for tasks on an Agent Board, a task board
for coding agents built on [Vercel Board](https://vercel.com/docs). An admin
presses Run on a task, the board app writes a run request, and the runner takes
it: it claims the task for the agent, prepares a worktree, starts the agent's
own CLI there and records the run on the board until the agent hands off.

The runner is the handler. It can run the work on the machine it lives on, send
it to another machine over SSH, start it in a Docker container, or spawn a
Vercel Sandbox, each with the context, credentials and environment that run
needs.

To drive the runner from your own board, CLI, or custom UI, read the
[control-plane interface](docs/interface.md) (includes a worked minimal
example). To have a coding agent set up and wire a runner end to end, use
[`skills/wire-ab-runner/SKILL.md`](skills/wire-ab-runner/SKILL.md).

Licensed under [Apache-2.0](LICENSE).

## What is here

| Path                 | What                                                                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runner/`            | The daemon (`@ab-runner/runner`): it follows the board, claims, runs and records                                                                                         |
| `packages/protocol/` | `@ab-runner/protocol`: the records the board app and the runner share (run requests, run labels, settings, endpoints, model catalogs, agent profiles, handoffs and tasks) |
| `docs/interface.md`  | The control-plane interface: records, ownership, trust rules, heartbeat, output/transcripts, compatibility rules and a worked example                                       |
| `skills/`            | Agent skills: `board-orchestrator` (run profile instructions) and `wire-ab-runner` (end-to-end setup and troubleshooting)                                                   |
| `compose.yaml`       | The default Docker install, with `.env.example` beside it                                                                                                                    |

The board app itself is a separate, private Next.js app. Anything that writes the
records in `@ab-runner/protocol` can drive this runner.

## Harnesses and endpoints

Harnesses: Claude Code, Codex, Grok Build and Antigravity, each through its own
unmodified CLI and its own sign-in. Every harness but Claude Code runs inside a
bubblewrap box.

If Claude Code offers more models than fit in a board label, the runner keeps
the configured model first (if available) and advertises the other models
that fit. Discovery failures include a masked diagnostic in the runner log.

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

Endpoints, which an admin picks per run:

- **This machine:** a worktree under `RUNNER_REPOS_DIR`, the agent's CLI as the
  service user.
- **SSH:** another machine the runner reaches as a user there, with the same
  layout.
- **Docker:** a container from an image you name, started per run.
- **Vercel Sandbox:** a fresh microVM per run. The runner holds the
  credentials and gives the box only what the run needs.

For an outbound-only Vercel Daemon trial, see [Daemons trial](docs/daemons.md).
`RUNNER_SANDBOX_ONLY=on` advertises only the Sandbox endpoint and requires push output.

Each endpoint has its own slots, models and price. Paid runs count against a
monthly cap that starts at $0.

## Install

Docker is the default install: no systemd unit, no dedicated Linux user and
no host tool installs. The image carries Node 24, git, the GitHub and Vercel
CLIs, pnpm, a browser and every harness CLI (Claude Code, Codex, Grok Build,
Antigravity), and runs as an unprivileged user inside the container.

```sh
git clone https://github.com/lewismatt/ab-runner.git
cd ab-runner
cp .env.example .env   # fill in machine, team, project id, git identity, RUNNER_BLOB_TOKEN
```

Then sign in (next section) and start it with `docker compose up -d`. The
runner cannot start before the board sign-in exists, so sign-ins use
`docker compose run`, which works whether or not the container is up.

`compose.yaml` pulls `ghcr.io/lewismatt/ab-runner:latest` (pin a release
with `AB_RUNNER_VERSION` in `.env`), restarts it unless stopped, publishes
no ports — the runner only calls out — and keeps sign-ins, clones and run
logs in one named volume, so they survive recreate and upgrade. The image also
carries `python3`, `jq`, `ripgrep`, `unzip` and `tini` (as PID 1, reaping
orphaned processes), and points the npm/pnpm/corepack caches at the home
volume so tools never write under the root-owned `/opt/board`. The image sets
`RUNNER_OUTPUT=push`, so set `RUNNER_BLOB_TOKEN` to a
private Vercel Blob read-write token (`vercel_blob_rw_...`) in `.env` before
starting (or `RUNNER_TRANSCRIPT_DIR` when running against a local `BOARD_URL`).

If you set `AB_RUNNER_UID`/`AB_RUNNER_GID` to anything but the defaults, prepare
the home volume ownership first, before the first sign-in and whenever either
value changes on an existing volume:

```sh
docker compose run --rm --user root --cap-add CHOWN --cap-add DAC_OVERRIDE --entrypoint sh ab-runner -c 'chown -R ${AB_RUNNER_UID:-1001}:${AB_RUNNER_GID:-1001} /home/agent'
```

Sign in once, inside the container, for the board and each harness you
enable in `RUNNER_HARNESSES`:

```sh
docker compose run --rm --entrypoint vercel ab-runner login
docker compose run --rm --entrypoint gh ab-runner auth login --hostname github.com
docker compose run --rm --entrypoint claude ab-runner   # complete login
docker compose run --rm --entrypoint codex ab-runner login --device-auth
docker compose run --rm --entrypoint grok ab-runner login --device-code
docker compose run --rm --entrypoint agy ab-runner login --no-browser
docker compose run --rm ab-runner --check
docker compose up -d
```

`--check` verifies the tools and sign-ins the enabled harnesses need and
prints fixes for missing items without revealing credentials. It exits
nonzero until all required checks pass.

Upgrade is `docker compose pull && docker compose up -d`; rollback is
pinning the previous `AB_RUNNER_VERSION` and the same two commands. A stop
drains: the runner starts no new run and exits once the runs going have
ended, and `compose.yaml` gives that a long grace period before Docker
kills it.

### A second runner on the same host

Nothing in the compose setup assumes it is the only runner on the machine.
To run one alongside another install (for example a host/systemd runner),
give it its own directory with its own `.env` and compose project name, a
distinct `RUNNER_MACHINE`, and its own volume:

```sh
mkdir ab-runner-2 && cd ab-runner-2
cp ../ab-runner/compose.yaml ../ab-runner/.env.example .
cp .env.example .env   # distinct RUNNER_MACHINE, same team if you like
docker compose -p ab-runner-2 up -d
```

The project name keeps the container and the `ab-runner-home` volume
separate from the first runner's, no ports are published by either, and
each machine name is picked per run on the board. Before a release
publishes an image, build one locally and point `AB_RUNNER_IMAGE` at it:
`docker build -f runner/Dockerfile -t ab-runner:dev .` from a checkout.

### Isolation, plainly

On a host install, every harness but Claude Code runs inside a bubblewrap
box. Bubblewrap needs to create a user namespace, which Docker's default
seccomp/AppArmor profiles block on some hosts, so the image runs in
portable mode: the container is the isolation boundary, and concurrent runs
share one user, home and credentials. That is weaker per run than the
boxed host install, and stronger than running the daemon as your own user.
Where the host allows it, `compose.yaml` documents an opt-in override
(unconfined seccomp/AppArmor plus `RUNNER_PORTABLE=off`) that restores the
per-run boxes; it weakens the container's own profile, so it is not the
default.

### Advanced: release tarball and systemd

For a host install with per-run boxes and the tailnet live view, the
release tarball still ships. The runner needs Linux and Node 24; git, the
GitHub CLI, pnpm, Vercel CLI, browser and enabled harness CLIs are separate
tools needed to run jobs. Run it as a dedicated, unprivileged user, never
root.

```sh
curl -fsSL https://raw.githubusercontent.com/lewismatt/ab-runner/main/install.sh | sh
```

Or pin an exact version:

```sh
curl -fsSL https://raw.githubusercontent.com/lewismatt/ab-runner/v0.2.1/install.sh | sh -s -- v0.2.1
```

Each install verifies the release's SHA256 checksum and selects the version
under `~/.local/lib/ab-runner/<version>` by linking
`~/.local/bin/ab-runner` to its executable. Add `~/.local/bin` to `PATH` if
needed. `AB_RUNNER_PREFIX` can select another prefix (for instance for a
scratch install). With an explicit version, `AB_RUNNER_RELEASE_BASE` can
point to a local `file://` directory that contains the archive and its
`.sha256` file.

```sh
export PATH="$HOME/.local/bin:$PATH"
ab-runner --version
RUNNER_MACHINE=linux1 RUNNER_TEAM=your-team RUNNER_APP_PROJECT_ID=prj_... \
  ab-runner --check
```

Re-run the installer to upgrade; running services keep their version until
drained and restarted, and previous versions stay on disk for rollback:

```sh
ln -sfnT "$HOME/.local/lib/ab-runner/0.1.1/runner/src/main.mjs" "$HOME/.local/bin/ab-runner"
ab-runner --version
```

`runner/systemd/` in the source repository has a service unit and a
root-owned socket for the live view. For a release install using that unit,
add a drop-in with `sudo systemctl edit ab-runner.service`:

```ini
[Service]
WorkingDirectory=/home/agent
ExecStart=
ExecStart=/home/agent/.local/bin/ab-runner
```

Keep the environment file and drain settings from the unit. The service
user must own the installation.

## Configure

Machine facts go in `.env` next to `compose.yaml` for the Docker install
(`.env.example` lists the common ones), or in the service user's
`~/.config/ab-runner/env` for a host install (`runner/env.example` lists
them all). Keep either file private: it can hold tokens. The settings an admin
changes from the board, such as slots, harnesses, models and profiles, are read
from the board.

| Variable                                     | Default                                  | What                                                                                                         |
| -------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `AB_RUNNER_UID`, `AB_RUNNER_GID`             | `1001`, `1001`                           | Docker install only, read by `compose.yaml`: the host uid/gid the container runs as. Other than 1001, chown the home volume to it once before the first start |
| `RUNNER_MACHINE`                             | (required)                               | This machine's name, as the board's settings list it                                                         |
| `RUNNER_TEAM`                                | (required unless `BOARD_URL` is set)     | The Vercel team whose board it follows                                                                       |
| `RUNNER_APP_PROJECT_ID`                      | (required unless `RUNNER_APP_PRINCIPAL`) | The board app's Vercel project id: requests its production deployment writes for an admin are trusted        |
| `RUNNER_APP_PRINCIPAL`                       |                                          | A principal to trust in its place (local boards only)                                                        |
| `RUNNER_BOARD_CLI`                           | `vercel --scope <team> board`            | The board CLI for claims; `--scope <team>` is added when it names none                                       |
| `BOARD_URL`                                  | unset (the team board)                   | A board on `127.0.0.1` or `localhost`, for development                                                       |
| `RUNNER_HARNESSES`                           | `claude`                                 | Harnesses enabled when the board's settings name none                                                        |
| `RUNNER_REPOS_DIR`                           | `~/repos`                                | Clones, and their `.wt/` worktrees                                                                           |
| `RUNNER_TOOLS_REPO`                          | unset (no board tools)                   | The board app's `owner/repo`: kept checked out at its newest main in `<clone>.tools`, for runs' `pnpm task` and `pnpm nit` |
| `RUNNER_LOG_DIR`                             | `~/.local/state/ab-runner/runs` | One log per run, and the runner's ledgers                                                                    |
| `RUNNER_IDLE_MINUTES`                        | `45`                                     | Minutes without output before a run is stopped                                                               |
| `RUNNER_OUTPUT`                              | `push` (Docker), `tailnet` (host)        | `push` uploads masked snapshots to the transcript store; `tailnet` serves the live view over Tailscale       |
| `RUNNER_BLOB_TOKEN`                          | required for `push` (Docker default); optional for `tailnet` (host default) | A private Vercel Blob store for transcripts and usage readings; without it, host logs stay local and Sandbox time isn't recorded for Settings |
| `RUNNER_CONTROL_LOGIN`                       | unset (controls off)                     | The Tailscale login that may send replies, Stop and Cancel from the live view                                |
| `RUNNER_BOARD_ORIGIN`                        | (required with the web server on)        | The board app's exact HTTPS origin, allowed to read the live view                                            |
| `RUNNER_ENDPOINTS`                           | unset                                    | Other endpoints this runner offers (`name@ssh`, `name@docker`), each set by `RUNNER_ENDPOINT_<NAME>_*` |
| `RUNNER_SANDBOX_ONLY`                        | unset                                    | `on` restricts dispatch to the Sandbox endpoint, with push output and the live-view listener disabled; on a Vercel Daemon the project's identity and connected Blob store can replace `RUNNER_SANDBOX_TOKEN` and `RUNNER_BLOB_TOKEN` |
| `RUNNER_SANDBOX_TEAM_ID`, `..._PROJECT_ID`   | unset (no Sandbox)                       | Where Vercel Sandbox runs are billed                                                                         |

## How a run goes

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
5. It claims the task for the harness, makes a worktree on the task's branch
   and writes a brief: the task, the latest review, how to hand off, and board
   rules for filing follow-up work. With `RUNNER_TOOLS_REPO` set, it first
   brings the board tools checkout to the board app's newest main (installing
   its dependencies without scripts when the lockfile changed), and the brief
   names that folder for `pnpm task` and `pnpm nit`; agents never pick a task
   key. If the refresh fails, or the run is on another endpoint, the brief says
   the tools aren't available instead, and so does the run's started status.
6. It starts the CLI and streams its output to the run's log and, over the
   tailnet, to the board's live view.
7. When the agent hands off, or stops, the runner records the session on the
   thread, uploads the transcript, and cleans up (sweeping only the finished
   task's worktree ledger entry; startup and hourly sweeps check the rest).

The runner only calls out: to the board, to GitHub and to the endpoints. It
opens nothing to the internet. The live view is served over Tailscale only.

## Develop

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test            # an in-memory board and fake harness CLIs; no server
pnpm build           # the protocol package's dist and the runner's bundle
```

Contributors and coding agents: read [AGENTS.md](AGENTS.md) first (tasks, ground rules, the
protocol contract, and what never goes in this public repo).

## Release

Update `runner/package.json` (and the lockfile if needed), then push the matching
`v<version>` tag. The release workflow builds the bundle with the locked
dependencies, checks an isolated install, attaches `ab-runner-<version>.tar.gz`
and `ab-runner-<version>.tar.gz.sha256` to the GitHub Release, and publishes
the multi-arch image as `ghcr.io/lewismatt/ab-runner:<version>` and `latest`.

## Security

Report a vulnerability privately through GitHub's security advisories for this
repository rather than in an issue.
