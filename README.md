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

## Quick start

You need Docker, a Vercel team with a board, and a board app that writes run requests.

```sh
git clone https://github.com/lewismatt/ab-runner.git
cd ab-runner
cp .env.example .env   # fill in machine, team, project id, git identity, RUNNER_BLOB_TOKEN
docker compose run --rm --entrypoint vercel ab-runner login
docker compose run --rm --entrypoint gh ab-runner auth login --hostname github.com
docker compose run --rm --entrypoint claude ab-runner   # and each other harness you enable
docker compose run --rm ab-runner --check
docker compose up -d
```

[Install](docs/install.md) has the other harness sign-ins, upgrades, a second runner on one host,
isolation, and the host install with systemd.

## Docs

| Read | For |
| --- | --- |
| [Install](docs/install.md) | Docker, sign-ins, upgrades, and the release tarball with systemd |
| [Configuration](docs/configuration.md) | Every variable the runner reads |
| [How a run goes](docs/runs.md) | From the Run press to the recorded session, models and usage limits |
| [Control-plane interface](docs/interface.md) | Driving the runner from your own board, CLI or UI, with a worked example |
| [Vercel Daemons trial](docs/daemons.md) | Hosting the runner on Vercel: results, cost and limits |
| [Setup skill](skills/wire-ab-runner/SKILL.md) | Having a coding agent install, wire and diagnose a runner |
| [AGENTS.md](AGENTS.md) | Working in this repository |

## Harnesses and endpoints

Harnesses: Claude Code, Codex, Grok Build and Antigravity, each through its own
unmodified CLI and its own sign-in. Every harness but Claude Code runs inside a
bubblewrap box.

Endpoints, which an admin picks per run:

- **This machine:** a worktree under `RUNNER_REPOS_DIR`, the agent's CLI as the
  service user.
- **SSH:** another machine the runner reaches as a user there, with the same
  layout.
- **Docker:** a container from an image you name, started per run.
- **Vercel Sandbox:** a fresh microVM per run. The runner holds the
  credentials and gives the box only what the run needs.

The runner itself can also be hosted on Vercel, opt-in: see [Daemons trial](docs/daemons.md).

Each endpoint has its own slots, models and price. Paid runs count against a
monthly cap that starts at $0.

The runner only calls out: to the board, to GitHub and to the endpoints. It opens nothing to the
internet. The live view is served over Tailscale only.

## What is here

| Path                 | What                                                                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runner/`            | The daemon (`@ab-runner/runner`): it follows the board, claims, runs and records                                                                                         |
| `packages/protocol/` | `@ab-runner/protocol`: the records the board app and the runner share (run requests, run labels, settings, endpoints, model catalogs, agent profiles, handoffs and tasks) |
| `docs/`              | Install, configuration, how a run goes, the control-plane interface and the Vercel Daemons trial |
| `skills/`            | Agent skills: `board-orchestrator` (run profile instructions) and `wire-ab-runner` (end-to-end setup and troubleshooting)                                                   |
| `compose.yaml`       | The default Docker install, with `.env.example` beside it                                                                                                                    |

The board app itself is a separate, private Next.js app. Anything that writes the
records in `@ab-runner/protocol` can drive this runner.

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
