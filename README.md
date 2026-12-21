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

Licensed under [Apache-2.0](LICENSE).

## What is here

| Path                 | What                                                                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runner/`            | The daemon (`@ab-runner/runner`): it follows the board, claims, runs and records                                                                                         |
| `packages/protocol/` | `@ab-runner/protocol`: the records the board app and the runner share (run requests, run labels, settings, endpoints, model catalogs, agent profiles, handoffs and tasks) |
| `skills/`            | Instructions the runner gives an agent profile, such as the board orchestrator                                                                                              |

The board app itself is a separate, private Next.js app. Anything that writes the
records in `@ab-runner/protocol` can drive this runner.

## Harnesses and endpoints

Harnesses: Claude Code, Codex, Grok Build and Antigravity, each through its own
unmodified CLI and its own sign-in. Every harness but Claude Code runs inside a
bubblewrap box.

Usage limits for the Run dialog: the runner asks Codex's app server and
Antigravity's `agy usage --json` (agy 1.5.22 or later) at startup, every five
minutes and after runs. Claude Code has no such read outside a session: its
limits come from the rate-limit events of its runs and, when none reported in
the last hour, from a one-turn Haiku call with no tools, which uses a little
plan usage. The call disables settings sources and Chrome integration. If the
runner cannot read the usage history, it skips the call until a later refresh.
A paid (API key) Claude endpoint is never probed.

Endpoints, which an admin picks per run:

- **This machine:** a worktree under `RUNNER_REPOS_DIR`, the agent's CLI as the
  service user.
- **SSH:** another machine the runner reaches as a user there, with the same
  layout.
- **Docker:** a container from an image you name, started per run.
- **Vercel Sandbox:** a fresh microVM per run. The runner holds the
  credentials and gives the box only what the run needs.

Each endpoint has its own slots, models and price. Paid runs count against a
monthly cap that starts at $0.

## Install

The runner needs Linux and Node 24. The release includes the JavaScript SDKs and
its local-board CLI. Git, the GitHub CLI, pnpm, Vercel CLI, browser and enabled
harness CLIs are separate tools needed to run jobs. Run it as a dedicated,
unprivileged user, never root.

Install the latest release (requires curl, tar and sha256sum):

```sh
curl -fsSL https://raw.githubusercontent.com/lewismatt/ab-runner/main/install.sh | sh
```

Or pin an exact version:

```sh
curl -fsSL https://raw.githubusercontent.com/lewismatt/ab-runner/v0.1.0/install.sh | sh -s -- v0.1.0
```

Each install verifies the release's SHA256 checksum and selects the version under
`~/.local/lib/ab-runner/<version>` by linking `~/.local/bin/ab-runner` to its
executable. Add `~/.local/bin` to `PATH` if needed. `AB_RUNNER_PREFIX` can
select another prefix (for instance for a scratch install). With an explicit
version, `AB_RUNNER_RELEASE_BASE` can point to a local `file://` directory that
contains the archive and its `.sha256` file.

```sh
export PATH="$HOME/.local/bin:$PATH"
ab-runner --version
RUNNER_MACHINE=linux1 RUNNER_TEAM=your-team RUNNER_APP_PROJECT_ID=prj_... \
  ab-runner --check
```

`--check` verifies the tools and sign-ins the enabled harnesses need and prints
fixes for missing items without revealing credentials. It exits nonzero until
all required checks pass.

### Upgrade and rollback

Re-run the latest or pinned installer to select a new version. Running services
continue using their current version until restarted. Drain and restart the
service after changing the link. Previous versions stay on disk, so rollback
can select one without downloading it again:

```sh
ln -sfnT "$HOME/.local/lib/ab-runner/0.1.0/runner/src/main.mjs" "$HOME/.local/bin/ab-runner"
ab-runner --version
```

`runner/systemd/` in the source repository has a service unit and a root-owned
socket for the live view. For a release install using that unit, add a drop-in
with `sudo systemctl edit ab-runner.service`:

```ini
[Service]
WorkingDirectory=/home/agent
ExecStart=
ExecStart=/home/agent/.local/bin/ab-runner
```

Keep the environment file and drain settings from the unit. The service user
must own the installation. `runner/Dockerfile` builds an image for container
deployments.

## Configure

Machine facts go in the service user's `~/.config/ab-runner/env`
(`runner/env.example` lists them). Keep the file `0600`. The settings an admin
changes from the board, such as slots, harnesses, models and profiles, are read
from the board.

| Variable                                     | Default                                  | What                                                                                                         |
| -------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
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
| `RUNNER_BLOB_TOKEN`                          | unset (logs stay local)                  | A private Vercel Blob store for finished transcripts; without it, Sandbox time isn't recorded for Settings   |
| `RUNNER_CONTROL_LOGIN`                       | unset (controls off)                     | The Tailscale login that may send replies, Stop and Cancel from the live view                                |
| `RUNNER_BOARD_ORIGIN`                        | (required with the web server on)        | The board app's exact HTTPS origin, allowed to read the live view                                            |
| `RUNNER_ENDPOINTS`                           | unset                                    | Other endpoints this runner offers (`name@ssh`, `name@docker`), each set by `RUNNER_ENDPOINT_<NAME>_*` |
| `RUNNER_SANDBOX_TEAM_ID`, `..._PROJECT_ID`   | unset (no Sandbox)                       | Where Vercel Sandbox runs are billed                                                                         |

## How a run goes

1. An admin presses Run. The board app writes a run request on the task's
   thread, as its production deployment, naming the machine, endpoint, harness,
   model and effort.
2. The runner sees the request, checks it was written by the app for an admin,
   and checks the endpoint has a free slot and offers that model.
3. It claims the task for the harness, makes a worktree on the task's branch
   and writes a brief: the task, the latest review, how to hand off, and board
   rules for filing follow-up work. With `RUNNER_TOOLS_REPO` set, it first
   brings the board tools checkout to the board app's newest main (installing
   its dependencies without scripts when the lockfile changed), and the brief
   names that folder for `pnpm task` and `pnpm nit`; agents never pick a task
   key. If the refresh fails, or the run is on another endpoint, the brief says
   the tools aren't available instead, and so does the run's started status.
4. It starts the CLI and streams its output to the run's log and, over the
   tailnet, to the board's live view.
5. When the agent hands off, or stops, the runner records the session on the
   thread, uploads the transcript, and cleans up.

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
dependencies, checks an isolated install, and attaches `ab-runner-<version>.tar.gz`
and `ab-runner-<version>.tar.gz.sha256` to the GitHub Release.

## Security

Report a vulnerability privately through GitHub's security advisories for this
repository rather than in an issue.
