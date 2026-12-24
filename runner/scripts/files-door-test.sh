#!/usr/bin/env bash
# What a run could do to the host through the `files` service (ABR-28), in real
# containers from compose.yaml. CI runs it on the image it built:
#   sudo AB_RUNNER_IMAGE=ab-runner:ci runner/scripts/files-door-test.sh
# A stand-in listens as the runner's user where the runner would; the service
# is the one that ships. Root plays the host's Tailscale.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${AB_RUNNER_IMAGE:?name the image to test}"
export AB_RUNNER_IMAGE AB_RUNNER_UID=1001 AB_RUNNER_GID=1001
export COMPOSE_PROFILES=files COMPOSE_PROJECT_NAME=files-door-test
compose() { docker compose --env-file /dev/null "$@"; }
cleanup() {
  docker rm -f files-door-run files-door-other files-door-host >/dev/null 2>&1 || true
  compose down -v --timeout 2 >/dev/null 2>&1 || true
  docker volume rm files-door-test_host >/dev/null 2>&1 || true
  [ -z "${made_env:-}" ] || unlink .env
}
trap cleanup EXIT
cleanup
fail() { echo "FAIL $1"; exit 1; }
same() { [ "$1" = "$2" ] || fail "$3: got '$1'"; echo "ok   $3"; }
# curl's own words for a connection closed with no answer, so a broken test can't pass.
refused() { case "$1" in *"Empty reply"* | *"reset by peer"*) echo "ok   $2" ;; *) fail "$2: got '$1'" ;; esac; }
appears() { for _ in $(seq 100); do [ -S "$1" ] && return; sleep 0.1; done; fail "no socket at $1"; }
ask() { curl -sS --max-time 5 --unix-socket "$1" -H 'Tailscale-User-Login: owner' http://localhost/health 2>&1 || true; }

listen='const [path, name] = process.argv.slice(1)
require("http").createServer((req, res) => res.end(name + " " + req.url + " " + req.headers["tailscale-user-login"]))
  .listen(path, () => require("fs").chmodSync(path, 0o666))'
runner=/home/agent/.local/state/ab-runner/web.sock

[ -e .env ] || { touch .env; made_env=1; } # compose.yaml names it
compose up -d --no-deps files
home=$(docker volume inspect -f '{{.Mountpoint}}' files-door-test_ab-runner-home)
door=$(docker volume inspect -f '{{.Mountpoint}}' files-door-test_ab-runner-files)/serve/web.sock
backend=$home/.local/state/ab-runner/web.sock
appears "$door"

# Where a run stands: the runner's user, in the runner's volume.
docker run -d --name files-door-run --user 1001:1001 --cap-drop ALL \
  --security-opt no-new-privileges:true -v files-door-test_ab-runner-home:/home/agent \
  --entrypoint sleep "$AB_RUNNER_IMAGE" infinity >/dev/null
as_run() { docker exec files-door-run sh -euc "$1"; }
runner_listens() {
  as_run 'mkdir -p /home/agent/.local/state/ab-runner'
  docker exec -d files-door-run node -e "$listen" "$runner" runner
  appears "$backend"
}
# Another of the host's sockets, which anyone may open: only the door can refuse.
# Its path is the volume's, which means nothing in any other container.
docker run -d --name files-door-host -v files-door-test_host:/host \
  --user 0:0 --entrypoint node "$AB_RUNNER_IMAGE" -e "$listen" /host/web.sock host-secret >/dev/null
host=$(docker volume inspect -f '{{.Mountpoint}}' files-door-test_host)
appears "$host/web.sock"

refused "$(ask "$door")" "with no runner, nothing answers"
runner_listens
same "$(ask "$door")" "runner /health owner" "the host's root reaches the runner, headers and all"

as_run "ln -sfn '$host/web.sock' $runner"
same "$(ask "$backend")" "host-secret /health owner" "(root opening the runner's volume itself is led to a host socket)"
refused "$(ask "$door")" "the socket swapped for a link to a host socket"

as_run "mv /home/agent/.local/state/ab-runner /home/agent/moved && ln -s '$host' /home/agent/.local/state/ab-runner"
same "$(ask "$backend")" "host-secret /health owner" "(and so it is by a link in place of the folder)"
refused "$(ask "$door")" "the folder swapped for a link to a host folder"

as_run "unlink /home/agent/.local/state/ab-runner; mkdir /home/agent/.local/state/ab-runner; ln -s /door/serve/web.sock $runner"
refused "$(ask "$door")" "a link back to the door"

as_run "unlink $runner"
docker run --rm -d --name files-door-other -v files-door-test_ab-runner-home:/home/agent \
  --user 0:0 --entrypoint node "$AB_RUNNER_IMAGE" -e "$listen" "$runner" other >/dev/null
appears "$backend"
same "$(ask "$backend")" "other /health owner" "(another user listens where the runner should)"
refused "$(ask "$door")" "a listener that isn't the runner's user"
docker rm -f files-door-other >/dev/null

as_run "unlink $runner"
runner_listens
same "$(ask "$door")" "runner /health owner" "the runner again, once it's back"

id=$(compose ps -q files)
same "$(docker inspect -f '{{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{len .HostConfig.PortBindings}}' "$id")" \
  "none true 0" "the service has no network, no ports and a read-only disk"
if docker exec --user 1001:1001 "$id" ls /door/serve >/dev/null 2>&1; then
  fail "the door's folder is open to the runner's user"
fi
echo "ok   the door's folder is root's alone"
