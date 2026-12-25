# Configure the runner

Machine facts go in `.env` next to `compose.yaml` for the Docker install
(start from `.env.example`), or in the service user's
`~/.config/ab-runner/env` for a host install (start from
`runner/env.example`). Keep either file private: it can hold tokens. The settings an admin
changes from the board, such as slots, harnesses, models and profiles, are read
from the board.

## Machine and board

| Variable | Default | What |
| --- | --- | --- |
| `RUNNER_MACHINE` | (required) | This machine's name, as the board's settings list it |
| `RUNNER_TEAM` | (required unless `BOARD_URL` is set) | The Vercel team whose board it follows |
| `RUNNER_APP_PROJECT_ID` | (required unless `RUNNER_APP_PRINCIPAL`) | The board app's Vercel project id: requests its production deployment writes for an admin are trusted |
| `RUNNER_APP_PRINCIPAL` |  | A principal to trust in its place (local boards only) |
| `RUNNER_ACCEPT_OWN_USER` | `off` | `on` also accepts requests an admin writes as themselves, with no profile. Leave it off while the service user is signed in as an admin |
| `RUNNER_BOARD_CLI` | `vercel --scope <team> board` | The board CLI for claims; `--scope <team>` is added when it names none. Not used in Sandbox-only mode with a Blob store, where claims go through the SDK |
| `BOARD_URL` | unset (the team board) | A board on `127.0.0.1` or `localhost`, for development |
| `AB_RUNNER_UID`, `AB_RUNNER_GID` | `1001`, `1001` | Docker install only, read by `compose.yaml`: the host uid/gid the container runs as. Other than 1001, chown the home volume to it once before the first start |

## Runs

| Variable | Default | What |
| --- | --- | --- |
| `RUNNER_HARNESSES` | `claude` | Harnesses enabled when the board's settings name none |
| `RUNNER_CLAUDE_MODEL`, `RUNNER_CODEX_MODEL`, `RUNNER_ANTIGRAVITY_MODEL` | unset (the CLI's own default) | The model listed first for that harness, and used for chats. A task run names its own |
| `RUNNER_CLAUDE_COMMAND`, `RUNNER_CODEX_COMMAND`, `RUNNER_ANTIGRAVITY_COMMAND` | `claude`, `codex`, `agy` | The CLI each harness starts |
| `RUNNER_REPOS_DIR` | `~/repos` | Clones, and their `.wt/` worktrees |
| `RUNNER_TOOLS_REPO` | unset (no board tools) | The board app's `owner/repo`: kept checked out at its newest main in `<clone>.tools`, for runs' `pnpm task` and `pnpm nit` |
| `RUNNER_LOG_DIR` | `~/.local/state/ab-runner/runs` | One log per run, and the runner's ledgers |
| `RUNNER_IDLE_MINUTES` | `45` | Minutes without output before a run is stopped. A run whose agent ends its turn early doesn't wait this long ([runs.md](runs.md)) |
| `RUNNER_GRACE_SECONDS` | `7200` with `compose.yaml`, `30` in the bare image, unset on a host (wait for the runs to end) | On SIGTERM, how long until the runner exits. The last 45 seconds go to stopping and settling the runs still going, so with 45 or less they are stopped at once |
| `RUNNER_PORTABLE` | `on` in the image, unset on a host | `on` skips the per-run bubblewrap boxes: the container is the boundary ([isolation](install.md#isolation-plainly)) |
| `RUNNER_MAX_FAILED_CALLS` | `20` | Failed tool calls in a row, with none succeeding in between, before a task's run is stopped; `0` for no limit |
| `RUNNER_MAX_SAME_FAILED_CALLS` | `6` | The same, for one call repeated with the same input; `0` for no limit |

## Output and live view

| Variable | Default | What |
| --- | --- | --- |
| `RUNNER_OUTPUT` | `push` (Docker), `tailnet` (host) | `push` uploads masked snapshots to the transcript store; `tailnet` serves the live view over Tailscale |
| `RUNNER_BLOB_TOKEN` | required for `push` (Docker default); optional for `tailnet` (host default) | A private Vercel Blob store for transcripts and usage readings; without it, host logs stay local and Sandbox time isn't recorded for Settings |
| `RUNNER_TRANSCRIPT_DIR` | unset | A folder for transcripts in place of the Blob store, with a local `BOARD_URL` only |
| `RUNNER_LISTEN` | the systemd socket, if there is one | `off`, a `127.0.0.1:<port>` for the live-view server, or `unix:<path>` to serve files, diffs and artifacts from the container beside push output, through the `files` service ([setup](install.md#files-and-diffs-from-the-container)) |
| `RUNNER_BOARD_ORIGIN` | (required with the web server on) | The board app's exact HTTPS origin, allowed to read the live view and files |
| `RUNNER_CONTROL_LOGIN` | unset (controls off) | The Tailscale login that may send replies, Stop and Cancel from the live view. Not used with a `unix:` socket, which is read-only |
| `RUNNER_HEALTH_PORT` | `8080` in the image, unset on a host | A liveness probe on this loopback port |

## Endpoints

| Variable | Default | What |
| --- | --- | --- |
| `RUNNER_ENVIRONMENT` | `home` | The name of the machine's own endpoint |
| `RUNNER_CLAUDE_API_KEY`, `RUNNER_CLAUDE_CENTS` | unset (subscription sign-in) | A paid Claude endpoint: the API key and each run's budget in whole cents, set together and with `RUNNER_BLOB_TOKEN` |
| `RUNNER_ENDPOINTS` | unset | Other endpoints this runner offers (`name@ssh`, `name@docker`), each set by `RUNNER_ENDPOINT_<NAME>_*` |

## Vercel Sandbox endpoint

| Variable | Default | What |
| --- | --- | --- |
| `RUNNER_SANDBOX` | unset (off) | `on` offers a Sandbox endpoint; the settings below need it |
| `RUNNER_SANDBOX_ONLY` | unset | `on` restricts dispatch to the Sandbox endpoint, with push output and the live-view listener disabled; on a Vercel Daemon the project's identity and connected Blob store can replace `RUNNER_SANDBOX_TOKEN` and `RUNNER_BLOB_TOKEN` |
| `RUNNER_SANDBOX_TEAM_ID`, `RUNNER_SANDBOX_PROJECT_ID` | unset (no Sandbox) | Where Vercel Sandbox runs are billed |
| `RUNNER_SANDBOX_TOKEN` | (required, except on a Daemon) | The Vercel token that makes the Sandboxes |
| `RUNNER_SANDBOX_BOARD_TOKEN`, `RUNNER_SANDBOX_GITHUB_TOKEN` | (required) | Kept with the runner: the Sandbox's firewall adds them to requests |
| `RUNNER_SANDBOX_CLAUDE_LOGIN` | (required) | The Claude sign-in passed into the Sandbox |
| `RUNNER_SANDBOX_OPENAI_API_KEY`, `RUNNER_SANDBOX_CODEX_CENTS` | unset (no Codex) | Paid Codex: the API key and each run's budget in whole cents, set together |
| `RUNNER_SANDBOX_GIT_EMAIL`, `RUNNER_SANDBOX_GIT_NAME` | (email required); `Agent Board runner (<machine>)` | The commit author in a Sandbox |
| `RUNNER_SANDBOX_SNAPSHOT`, `RUNNER_SANDBOX_IMAGE` | Vercel's universal image | What a run starts from: a snapshot or a registry image, not both |
| `RUNNER_SANDBOX_VCPUS` | `2` | 1 to 8 |
| `RUNNER_SANDBOX_MAX_MINUTES` | `120` | The longest a Sandbox may live, 5 to 1440 |
