# Install the runner

## Docker (default)

Docker is the default install: no systemd unit, no dedicated Linux user and
no host tool installs. The image carries Node 24, git, the GitHub and Vercel
CLIs, pnpm, a browser and every harness CLI (Claude Code, Codex, Grok Build,
Antigravity), and runs as an unprivileged user inside the container.

```sh
git clone https://github.com/lewismatt/ab-runner.git
cd ab-runner
cp .env.example .env   # fill in machine, team, project id, git identity, RUNNER_BLOB_TOKEN
```

Then sign in (below) and start it with `docker compose up -d`. The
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

## Files and diffs from the container

With push output, the board app shows a run's output but can't open its files,
diffs or artifacts, because those stay on the machine. To let your tailnet
devices read them, give the runner a Unix socket in its home volume and point
the host's Tailscale at it. It is off until you do. Output stays `push`, and no
port is published.

1. Add these to `.env`, with your board app's exact origin:

   ```sh
   RUNNER_LISTEN=unix:/home/agent/.local/state/ab-runner/web.sock
   RUNNER_BOARD_ORIGIN=https://board.example.com
   ```

2. Recreate the container. The runs going finish first:

   ```sh
   docker compose up -d
   ```

3. Find the socket on the host, and map a free HTTPS port to it. If a port
   still points at an earlier install's socket, use that port here:

   ```sh
   HOME_VOLUME=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/home/agent"}}{{.Source}}{{end}}{{end}}' "$(docker compose ps -q ab-runner)")
   sudo tailscale serve --bg --https=8443 "unix:$HOME_VOLUME/.local/state/ab-runner/web.sock"
   ```

4. In the board app's Settings, set the machine's address to that host and port,
   such as `linux1.your-tailnet.ts.net:8443`.

5. Check both ends, the second from another device on the tailnet:

   ```sh
   docker compose run --rm ab-runner --check
   curl -fsS https://linux1.your-tailnet.ts.net:8443/health
   ```

The mapping survives restarts, upgrades and reboots. Make it again only if the
volume is replaced. To turn files off, remove the two settings, recreate the
container and run `sudo tailscale serve --https=8443 off`.

**Who can read them.** The runner asks the kernel which user opened each
connection, and answers only root, which on the host is Tailscale. A run in the
container can open the socket but is refused, since nothing there can become
root; so is another container, unless you mount the volume into one that runs
as root. Nothing listens on the network. Use `serve`, never `funnel`: requests
from the public internet are refused too. Files and diffs are masked, and the
server is read-only: it takes no replies, Stop or Cancel. As runs share the
runner's user, a hostile run could replace the socket and answer in the
runner's place, as it could already change the files themselves.

This needs Docker Engine on Linux with its usual user mapping. With rootless
Docker or `userns-remap` the host's root isn't the container's, so everyone is
refused. The runner itself must not run as root (`AB_RUNNER_UID=0`): it won't
start with a socket then.

## A second runner on the same host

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

## Isolation, plainly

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

## Advanced: release tarball and systemd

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
curl -fsSL https://raw.githubusercontent.com/lewismatt/ab-runner/v0.2.2/install.sh | sh -s -- v0.2.2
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
