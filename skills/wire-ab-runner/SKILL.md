---
name: wire-ab-runner
description: Set up, configure, sign in, verify, register, and troubleshoot ab-runner end to end between any control plane and execution endpoints.
---

# Wire `ab-runner`

Use this skill to stand up a new `ab-runner` instance and connect it to a
control plane (a web board, a CLI, or a custom interface) using only this
repository. It assumes no existing deployment or private documentation.

For the wire protocol, record ownership, trust rules, and a worked control-plane
example, read [docs/interface.md](../../docs/interface.md). For
install commands, read [docs/install.md](../../docs/install.md), and for every
variable, [docs/configuration.md](../../docs/configuration.md).

## 1. Choose an install mode and endpoint mix

Pick the install mode first:

- **Docker Compose (default):** easiest setup, no systemd or host tool installs.
  Runs in portable mode (`RUNNER_PORTABLE=on` in the image): the container is
  the isolation boundary and concurrent runs share one home/credentials volume.
  No ports are published; the runner only calls out.
- **Release tarball + systemd (host install):** Linux + Node 24, dedicated
  unprivileged user (never root). Provides per-run bubblewrap boxes for `codex`,
  `grok`, and `antigravity`, and optional Tailscale live view via
  `runner/systemd/ab-runner.socket`.

Then pick the endpoint mix and output mode:

| Endpoint type | Config | Isolation & sign-in | Output options |
| --- | --- | --- | --- |
| `local` (runner's own machine) | `RUNNER_ENVIRONMENT` (default `home`) | Host: bubblewrap for non-Claude harnesses. Docker: container boundary by default. Uses this runner's sign-ins. | `push` (Docker default) or `tailnet` (host default) |
| `ssh` (remote Linux host) | `RUNNER_ENDPOINTS=gpu-box@ssh` (or `*<slots>`) | Runs on the remote machine as its SSH user with that machine's own sign-ins; the runner sends it no keys. | Inherits `RUNNER_OUTPUT` |
| `docker` (container on local or remote Docker) | `RUNNER_ENDPOINTS=lab@docker` (or `*<slots>`) | Container per run. Claude uses `CLAUDE_LOGIN`; Codex is always paid (`CODEX_CENTS` + `OPENAI_API_KEY` + `RUNNER_BLOB_TOKEN`). | Inherits `RUNNER_OUTPUT` |
| `sandbox` (Vercel Sandbox) | `RUNNER_SANDBOX=on` | Fresh microVM per run with brokered tokens. Claude uses `RUNNER_SANDBOX_CLAUDE_LOGIN`; Codex is always paid (`RUNNER_SANDBOX_CODEX_CENTS` + `RUNNER_SANDBOX_OPENAI_API_KEY` + `RUNNER_BLOB_TOKEN`). | Inherits `RUNNER_OUTPUT` |

For the opt-in [Daemons trial](../../docs/daemons.md), `RUNNER_SANDBOX_ONLY=on`
requires the Sandbox endpoint, push output and no direct live-view listener or
other endpoints. The team-board SDK uses the Sandbox board token, for claims
too once a Blob store is connected (without one, claims go through the bundled
`vb` with the same token). Connect the Blob store to the Daemon's
project, so a replacement can release a dead runner's claim, and leave `RUNNER_SANDBOX_TOKEN` unset to use the project's own
identity. Keep one daemon instance per machine name and scale to zero before
replacing an instance. The trial configuration starts at zero instances.

Output mode (`RUNNER_OUTPUT`) defaults differ by install mode:

- **`push` (Docker Compose default, set in `runner/Dockerfile`):** runner
  uploads masked, gzipped snapshots to private Vercel Blob every ~5s while
  running. Requires `RUNNER_BLOB_TOKEN` (or `RUNNER_TRANSCRIPT_DIR` when
  running against a local `BOARD_URL`); without a transcript store, startup
  fails with `Push output needs a transcript store`. The shipped `compose.yaml`
  publishes no live-view port. Files, diffs and artifacts are a separate choice
  ([Serve files from the container](#serve-files-from-the-container-optional)).
- **`tailnet` (host install default when `RUNNER_OUTPUT` is unset):** live SSE
  stream and read-only file/diff browsing over Tailscale only, via
  `runner/systemd/ab-runner.socket` and `tailscale serve`. Requires
  `RUNNER_BOARD_ORIGIN` when the web server is on; `RUNNER_BLOB_TOKEN` is
  optional.

## 2. Configure the environment

### Docker Compose

```sh
git clone https://github.com/lewismatt/ab-runner.git
cd ab-runner
cp .env.example .env
chmod 600 .env
```

Set at minimum:

- `RUNNER_MACHINE` — unique machine name (letters, digits, hyphens, e.g. `linux1`).
- `RUNNER_TEAM` — Vercel team slug (as `vercel --scope <team>` takes it).
- `RUNNER_APP_PROJECT_ID` — the control plane's Vercel project ID (`prj_...`).
  For local development against `BOARD_URL`, set `RUNNER_APP_PRINCIPAL` instead.
- `RUNNER_HARNESSES` — comma-separated list, e.g. `claude` or `claude,codex,antigravity`.
- `RUNNER_BLOB_TOKEN` — read-write token (`vercel_blob_rw_...`) for a private
  Vercel Blob store. Required for the default Docker Compose configuration
  because `runner/Dockerfile` sets `RUNNER_OUTPUT=push` (without it, startup
  fails with `Push output needs a transcript store`). Also used for paid
  Claude/Codex, recording Sandbox compute time, and storing usage readings off
  the board. (Only when running against a local `BOARD_URL`, you can set
  `RUNNER_TRANSCRIPT_DIR` instead.)
- `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`.

Optional settings:

- `RUNNER_TOOLS_REPO` — control plane `owner/repo` if you want runs to keep a
  refreshed board tools checkout.
- `RUNNER_IDLE_MINUTES` — idle timeout before stopping a run (default `45`).
- `RUNNER_ACCEPT_OWN_USER` — leave `off` (default) unless this is a dev runner
  whose OS user is not signed in as an admin.
- `AB_RUNNER_VERSION` or `AB_RUNNER_IMAGE` — pin a release tag or local build.
- `RUNNER_PORTABLE=off` — only if you also uncomment the unconfined
  seccomp/AppArmor override in `compose.yaml` to re-enable bubblewrap boxes.
- `RUNNER_OUTPUT` — defaults to `push` in the image. The shipped `compose.yaml`
  publishes no live-view port, so switching to `RUNNER_OUTPUT=tailnet` does not
  expose a live view without your own listener and Tailscale mapping.

### Host install (tarball + systemd)

The release tarball installed by `install.sh` contains the bundled runner,
bundled board CLI, skills, `LICENSE`, and `README.md` — it does **not** include
`runner/env.example` or `runner/systemd/ab-runner.{service,socket}`. Fetch those
fixtures from the repository before configuring systemd. Run this as the service
user (the `sudo` lines need an administrator):

```sh
curl -fsSL https://raw.githubusercontent.com/lewismatt/ab-runner/main/install.sh | sh
mkdir -p ~/.config/ab-runner
curl -fsSL https://raw.githubusercontent.com/lewismatt/ab-runner/main/runner/env.example -o ~/.config/ab-runner/env
chmod 600 ~/.config/ab-runner/env
sudo curl -fsSL https://raw.githubusercontent.com/lewismatt/ab-runner/main/runner/systemd/ab-runner.service -o /etc/systemd/system/ab-runner.service
sudo curl -fsSL https://raw.githubusercontent.com/lewismatt/ab-runner/main/runner/systemd/ab-runner.socket -o /etc/systemd/system/ab-runner.socket
```

The installer links `~/.local/bin/ab-runner` but does not change `PATH`. The
systemd unit sets its own `PATH`; for the service user's shell, add it now and
for later logins, or the `ab-runner --check` in step 4 is not found:

```sh
export PATH="$HOME/.local/bin:$PATH"
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.profile
ab-runner --version
```

Edit `~/.config/ab-runner/env` with the same `RUNNER_*` variables plus:

- `RUNNER_REPOS_DIR` — clones and `.wt/` worktrees (must **not** contain the
  runner's own checkout).
- `RUNNER_LOG_DIR` — run logs and upload markers.
- `RUNNER_BOARD_ORIGIN` — exact HTTPS origin of the control plane (required when
  serving the live view).
- `RUNNER_CONTROL_LOGIN` — optional Tailscale login allowed to send replies,
  Stop, and Cancel via the live view. An admin can also cancel through the board,
  which needs no setting here.
- `RUNNER_BLOB_TOKEN` — optional under the host default (`RUNNER_OUTPUT=tailnet`),
  where finished logs stay local; required if you set `RUNNER_OUTPUT=push`, use
  paid Claude/Codex, or want Sandbox compute time and usage readings stored in
  private Vercel Blob.

Add a systemd drop-in (`sudo systemctl edit ab-runner.service`) that sets
`WorkingDirectory` and resets `ExecStart=` before pointing it at the installed
`ab-runner` binary (replace `<user>` and `<version>` with the service user and
installed release version):

```ini
[Service]
WorkingDirectory=/home/<user>/.local/lib/ab-runner/<version>/runner
ExecStart=
ExecStart=/home/<user>/.local/bin/ab-runner
```

If your service user is not named `agent`, also override `User=`, `Group=`,
`EnvironmentFile=`, `Environment=PATH=...`, and `BindPaths=` in the same
drop-in. Reload systemd after saving:

```sh
sudo systemctl daemon-reload
```

### Adding remote endpoints or Vercel Sandbox

- **SSH endpoint** (`RUNNER_ENDPOINTS=gpu-box@ssh*2`):
  set `RUNNER_ENDPOINT_GPU_BOX_HOST` (SSH destination), optional `..._DIR`
  (default `.agent-board-runs`), and optional `..._IDENTITY` (private key path).
  Ensure key-based SSH works without prompts and the remote user has signed in
  its own harness CLIs.
- **Docker endpoint** (`RUNNER_ENDPOINTS=lab@docker`):
  set `RUNNER_ENDPOINT_LAB_IMAGE` (must contain no baked secret env vars),
  `RUNNER_ENDPOINT_LAB_GITHUB_TOKEN`, `RUNNER_ENDPOINT_LAB_BOARD_TOKEN`,
  `RUNNER_ENDPOINT_LAB_GIT_EMAIL`, `RUNNER_ENDPOINT_LAB_CLAUDE_LOGIN`, and
  optional `..._DOCKER_HOST`, `..._CPUS`, `..._MEMORY`, `..._GIT_NAME`. Add
  `..._CODEX_CENTS` and `..._OPENAI_API_KEY` (plus `RUNNER_BLOB_TOKEN`) for paid
  Codex.
- **Vercel Sandbox** (`RUNNER_SANDBOX=on`):
  set `RUNNER_SANDBOX_TEAM_ID` (`team_...`), `RUNNER_SANDBOX_PROJECT_ID`
  (`prj_...`), `RUNNER_SANDBOX_TOKEN`, `RUNNER_SANDBOX_GITHUB_TOKEN`,
  `RUNNER_SANDBOX_BOARD_TOKEN`, `RUNNER_SANDBOX_GIT_EMAIL`, and
  `RUNNER_SANDBOX_CLAUDE_LOGIN`. Optional: `RUNNER_SANDBOX_SNAPSHOT` or
  `RUNNER_SANDBOX_IMAGE`, `RUNNER_SANDBOX_VCPUS`, `RUNNER_SANDBOX_MAX_MINUTES`,
  `RUNNER_SANDBOX_GIT_NAME`, and `RUNNER_SANDBOX_CODEX_CENTS` +
  `RUNNER_SANDBOX_OPENAI_API_KEY` (plus `RUNNER_BLOB_TOKEN`).

## 3. Sign in each tool and harness

In **Docker**, use `docker compose run --rm` (not `exec`) so sign-ins work before
the runner container can start. All credentials persist in the named volume.

```sh
docker compose run --rm --entrypoint vercel ab-runner login
docker compose run --rm --entrypoint gh ab-runner auth login --hostname github.com
# Sign in each harness enabled in RUNNER_HARNESSES:
docker compose run --rm --entrypoint claude ab-runner
docker compose run --rm --entrypoint codex ab-runner login --device-auth
docker compose run --rm --entrypoint grok ab-runner login --device-code
docker compose run --rm --entrypoint agy ab-runner login --no-browser
```

On a **host install**, run the same commands (`vercel login`,
`gh auth login --hostname github.com --with-token`, `claude`,
`codex login --device-auth`, `grok login --device-code`,
`agy login --no-browser`) as the dedicated service user.

Never store deployment bypass secrets (`VERCEL_AUTOMATION_BYPASS_SECRET`,
`AUTOMATION_BYPASS_SECRET`, `BYPASS_SECRET`) in the runner's environment.

## 4. Verify with `--check`

Run `--check` before starting the daemon. It probes only exit statuses and
never prints tokens, account emails, or OAuth URLs. It exits `0` when all
required checks pass and `1` otherwise.

```sh
# Docker:
docker compose run --rm ab-runner --check
# Host install (load the configured env file first):
set -a && . ~/.config/ab-runner/env && set +a && ab-runner --check
# Check a specific harness list:
set -a && . ~/.config/ab-runner/env && set +a && ab-runner --check --harnesses claude,codex
```

Resolve every `missing` required line using its printed `fix:` hint before
continuing.

## 5. Register the machine and start

The runner follows the `agent-board/projects` registry channel on your team's
board. Ensure:

1. **Config thread (exactly one):** a thread root in `agent-board/projects` with
   `kind=config` and `admins=<comma-separated-handles>`.
2. **Project thread(s):** at least one thread root with no `kind` label and
   `slug=<slug>`, `prefix=<PREFIX>`, `repo=<owner/name>`.
3. **Machine thread:** a thread root in `agent-board/projects` matching
   `RUNNER_MACHINE` (create it from your control plane's Settings UI, or via
   the board CLI):

```sh
vercel --scope your-team board post agent-board/projects "Runner linux1" \
  --label kind=machine \
  --label machine=linux1 \
  --label slots=2
# Optional: --label harnesses=claude,codex --label address=linux1.your-tailnet.ts.net:8443
```

Start the runner:

```sh
# Docker:
docker compose up -d
# Host install:
sudo systemctl enable --now ab-runner.socket ab-runner.service
```

Within a minute (and every 5 minutes thereafter), confirm the runner writes
`seen`, `free`, `runner`, `endpoint`, and `models-<harness>` labels onto the
`kind=machine` thread. In Docker, check logs with `docker compose logs -f`.

### Publish the live view (host install, `RUNNER_OUTPUT=tailnet`)

Starting the service only opens the local socket `/run/ab-runner/runner.sock`,
which nothing on the network can reach. Skip this section for `push` output;
in Docker, see [the next one](#serve-files-from-the-container-optional).
Otherwise the host must be joined to your tailnet with MagicDNS and HTTPS
certificates enabled. Look at what the host already serves, then map a free
HTTPS port to the socket:

```sh
tailscale serve status
sudo tailscale serve --bg --https=8443 unix:/run/ab-runner/runner.sock
```

Use `serve`, never `funnel`: the runner refuses requests that arrive over the
public internet. The mapping persists across reboots.

The machine thread's `address` label must name the same host and port, without
`https://`. Leave the port out only if you served on `443`:

```sh
vercel --scope your-team board label <machine-thread-id> \
  address=linux1.your-tailnet.ts.net:8443
```

Check it with a read-only request from another device on the tailnet:

```sh
curl -fsS https://linux1.your-tailnet.ts.net:8443/health
```

### Serve files from the container (optional)

In Docker the runner can answer for files, diffs and artifacts, read-only, while
output stays `push`. Set `COMPOSE_PROFILES=files`,
`RUNNER_LISTEN=unix:/home/agent/.local/state/ab-runner/web.sock` and
`RUNNER_BOARD_ORIGIN` in `.env`, recreate the containers, and map a Tailscale
port to the `files` service's socket on the host, as
[docs/install.md](../../docs/install.md#files-and-diffs-from-the-container) shows.
Then set the machine's `address` as above. The `--check` line `files` says
whether the runner is serving them, `docker compose ps files` whether the
service reaches it, and the machine thread gets `files=on`.

Never map Tailscale to a path in `ab-runner-home`: runs can write there, and
the host's root would follow a link they left to any socket on the host. Never
publish a port for this, mount either volume or a host socket into another
container, or run the runner as root.

It answers JSON with `"ok":true` and your `RUNNER_MACHINE` as `machine`. If it
does not, see the live-view rows in step 6.

To run a second runner on the same host, give it a separate directory with its
own `.env`, distinct `RUNNER_MACHINE`, and distinct compose project name
(`docker compose -p ab-runner-2 up -d`).

## 6. Diagnose common failures

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `--check` reports `node`, `pnpm`, `git`, `gh`, or harness `missing` | Tool missing on host, or stale/custom container image | On host, install per the printed `fix:`. In Docker, run `docker compose pull` or rebuild the image. |
| `--check` reports `board` missing | Not signed in to Vercel or wrong `RUNNER_TEAM` | Run `vercel login` (via `docker compose run` in Docker) and verify `vercel --scope <team> board whoami`. |
| `--check` reports `RUNNER_TEAM is not set` | The check ran without the runner's environment, such as from inside a run | Set `RUNNER_TEAM` (load the env file, or prefix the command) and run it again. This says nothing about the sign-in. |
| `--check` reports `checkout` inside `RUNNER_REPOS_DIR` | Runner code lives inside the folder where boxed runs clone repos | Move the runner install outside `RUNNER_REPOS_DIR` (or point `RUNNER_REPOS_DIR` elsewhere). |
| `--check` reports `d20-bypass` missing | A bypass secret env var is set in the runner environment | Unset `VERCEL_AUTOMATION_BYPASS_SECRET`, `AUTOMATION_BYPASS_SECRET`, and `BYPASS_SECRET`. |
| `--check` reports Docker endpoint image holds credential env vars | Secret baked into `Config.Env` of the image | Rebuild the image without API keys or tokens; the runner injects them per run. |
| Run request gets `status=refused` | 0 or >1 `kind=config` threads; wrong `RUNNER_APP_PROJECT_ID`; `RUNNER_ACCEPT_OWN_USER=off` on a manual CLI request; disabled harness; unknown endpoint | Check `agent-board/projects` has exactly one `kind=config` thread with `admins`, verify `RUNNER_APP_PROJECT_ID`, confirm the harness is enabled and supported by the target endpoint. See [docs/interface.md](../../docs/interface.md#trust-rules-for-a-run-request). |
| Machine stays `never` or `offline` | No `kind=machine` thread matching `RUNNER_MACHINE`, or runner stopped / unable to reach the board | Confirm `machine=<RUNNER_MACHINE>` matches exactly, check runner logs for heartbeat errors, and verify board auth. |
| `bwrap` fails inside Docker | Default Docker seccomp/AppArmor blocks user namespaces | Keep default `RUNNER_PORTABLE=on`, or opt in to the unconfined override in `compose.yaml` with `RUNNER_PORTABLE=off` only where host policy permits. |
| Config error on `RUNNER_OUTPUT=push`, paid Claude/Codex, or `RUNNER_SANDBOX=on` | Missing `RUNNER_BLOB_TOKEN` or missing paired `*_CENTS` + API key vars | Set `RUNNER_BLOB_TOKEN` to a private Vercel Blob read-write token, and pair every paid `*_CENTS` setting with its API key variable. |
| Live view does not connect, or `/health` fails | No `tailscale serve` mapping, or `address` names another host or port | Compare `tailscale serve status` with the `address` label, check `systemctl status ab-runner.socket`, and redo the publish step. |
| `ab-runner: not found` on a host install | `~/.local/bin` is not on the shell's `PATH` | Add it as shown in step 2. |
| Live view returns `403` | Request did not arrive via Tailscale proxy, or `Origin` does not match `RUNNER_BOARD_ORIGIN` | Verify `tailscale serve` points at the runner socket/loopback port, check `RUNNER_BOARD_ORIGIN` matches the exact HTTPS origin, and set `RUNNER_CONTROL_LOGIN` for `POST /runs/:id/control`. |
