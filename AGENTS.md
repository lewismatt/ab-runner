# AGENTS.md

How coding agents (and people) work in this repository. The [README](README.md) says what the
runner is and links the docs.

## Before you change anything

- **Work from a task.** The maintainer files this repo's work on an Agent Board as `ABR-NN`
  tasks. If you were given one, hold its claim before you edit, commit or open a PR, follow the
  `agent-board` skill for pickup, claims and review, and pass your harness's fixed board name
  (`claude`, `codex`, …) as `--as` on every write. If you can't reach the board, stop and say what
  failed.
- **Name the task.** Branch `abr-NN-<slug>`, PR title and commits `<type>(ABR-NN): <what>`
  (conventional commits), and fill in [the PR template](.github/pull_request_template.md).
- **One task, one repo, one PR.** The board app is a separate, private repository. Work that
  needs a change there too is a second task, chained to this one; don't open PRs in both repos
  from one task.
- **Hand off and review by hand.** This repo has no `pnpm handoff` or `pnpm review`: use the
  skill's manual handoff and review (its `references/manual.md`). CI's job is `check`; approve
  only when it passed on the reviewed head.
- **Read the skill from the board app's newest main.** This repo has no copy of the
  `agent-board` skill. A globally installed copy can be older than the board's rules, so read
  `skills/agent-board/` from an up-to-date checkout of the board app's repository (a run's
  brief names the runner's), and file follow-up work and nits only with its `pnpm task` and
  `pnpm nit --project <slug>`. Never pick a task key yourself.

## Layout

| Path | What |
| --- | --- |
| `runner/src/` | The daemon: `main.ts` starts it, `runner.ts` follows the board, `run.ts` runs one request |
| `runner/src/board/` | The only runtime import of `@vercel/board`; `testing.ts` is the in-memory board for tests |
| `runner/src/harness/` | One adapter per harness CLI, and the bubblewrap box (`box.ts`) |
| `runner/src/endpoints/` | Where a run executes (this machine, SSH, Docker, Vercel Sandbox) |
| `runner/src/sandbox/` | Vercel Sandbox host, process management, usage tracking and credentials |
| `runner/src/web/` | Live-view server, authentication, artifacts and browsing files and diffs |
| `runner/test/` | Vitest tests with fake harness CLIs (`fixtures/`) and helpers |
| `runner/systemd/`, `runner/Dockerfile`, `runner/scripts/` | Service units, the image, the restart and package scripts |
| `docs/install.md`, `docs/configuration.md`, `docs/runs.md` | Installing the runner, its variables, and how a run goes |
| `docs/daemons.md`, `vercel.json` | The opt-in Vercel Daemons host and its trial results |
| `docs/interface.md` | Control-plane interface specification, trust rules, advertisement, output, and worked example |
| `packages/protocol/` | `@ab-runner/protocol`: the records the board app and the runner share |
| `skills/board-orchestrator/` | The orchestrator profile's instructions, shipped in the release |
| `skills/wire-ab-runner/` | Generic agent skill for setting up, verifying, registering, and diagnosing the runner |
| `install.sh`, `.github/workflows/release.yml` | Installing a release, and building one from a `v<version>` tag |

## Commands

Node 24 (`.nvmrc`) and pnpm (`packageManager` in `package.json`).
`pnpm install --frozen-lockfile` first.

- `pnpm vitest run runner/test/<file>.test.ts` — the tests for what you changed; run these while
  you work
- `pnpm typecheck`, `pnpm test`, `pnpm format:check` (Prettier, which skips Markdown here),
  `pnpm build` — what CI runs on every PR. **CI is the full gate**: run the full suite only when
  your change reaches across the runner, and `pnpm build` only when you change packaging,
  `install.sh`, the release workflow or the protocol's exports
- `pnpm format` — write Prettier's formatting

## Ground rules

1. **The board only through `runner/src/board/`.** Nothing else imports `@vercel/board` at run
   time; `packages/protocol/src/board/types.ts` imports its types only. There is no ESLint here,
   so a reviewer checks `grep -rn "@vercel/board" runner/src packages/protocol/src`.
2. **Tests never touch a real board.** Use the in-memory board (`runner/src/board/testing.ts`),
   which refuses a thread read naming no channel as the team board does. For a live local check,
   `BOARD_URL` must point at a board on `127.0.0.1`, `localhost` or `[::1]`.
3. **The protocol is a contract.** `packages/protocol` is plain TypeScript with no I/O. The board
   app keeps a byte-for-byte copy and follows a change here in its own task. The app ships when
   its PR merges and a runner only when a release is installed, so every change must work with
   the older side: add fields, keep accepting the old shape, never rename or repurpose a label in
   one step. Say in the PR that the app's copy needs the change.
4. **This repository is public.** No team or account names, machine or tailnet host names,
   people's names, board channel names of a real deployment, tokens or internal URLs, in code,
   tests, docs, commits or PR text. The runner takes its team and principals from configuration
   (`RUNNER_TEAM`, `RUNNER_APP_PROJECT_ID`); examples use placeholders such as `your-team` and
   `linux1`.
5. **Keep the boundaries.** Don't widen what a harness box can reach, what goes into a Vercel
   Sandbox or Docker container, the transcript masking, or the listeners (loopback and tailnet
   only), as a side effect. A change to any of them is the task itself, said in its title.
6. **Behaviour changes are documented.** Update `docs/configuration.md` and `docs/runs.md` in the
   same PR when you change a variable, an endpoint or the run flow. The design and its decisions
   are kept with the board app; when a change alters them, say so in the handoff so the
   maintainer files the paired update.

## Control-plane interface and wiring

Read [docs/interface.md](docs/interface.md) for the control-plane contract
(records, ownership, trust rules, heartbeat/advertisement, output/transcripts,
and compatibility rules) and
[skills/wire-ab-runner/SKILL.md](skills/wire-ab-runner/SKILL.md) for setting up
and diagnosing a runner instance.

The runner is a generic component between any control plane and its endpoints:
deployment-specific facts never enter this repository. Any PR that changes the
control-plane interface (protocol records, trust rules, heartbeat labels,
output/live-view routes, CLI flags, or `RUNNER_*` variables) must update
`docs/interface.md` (and `skills/wire-ab-runner/SKILL.md` when setup changes) in
the same PR.

## Releases

A release is a `v<version>` tag matching `runner/package.json`; the workflow builds and checks
the tarball and attaches it with its checksum. Bump the version in the PR that needs releasing,
but leave the tag to the maintainer unless your task says to push it. Installed runners change
only when someone installs the new version and restarts the service after its runs drain.
