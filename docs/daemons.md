# Vercel Daemons trial (ABR-02)

Status (2026-12-22): prepared for an approval-gated trial. Cloud deployment,
actual billing, cloud dispatch, pushed live output and platform SIGTERM have
yet to be measured. The default deployment remains the existing Docker or
host installation.

## Configuration

Daemons is a [Public Beta](https://vercel.com/docs/daemons). The trial uses the
same Linux amd64 image as Docker Compose. `vercel.json` declares one named
Daemon in `iad1` with 1 GiB memory, a loopback liveness probe and 75 seconds
termination grace. Its configured instance count is **zero**. The operator
must approve both a paid instance and storage of the credentials before
linking a dedicated project, adding secrets or deploying it. The dedicated
project has an empty static output directory. Keep its production deployments
separate from the board app's deployments.

The command fixes `RUNNER_SANDBOX_ONLY=on`, `RUNNER_SANDBOX=on`,
`RUNNER_OUTPUT=push`, `RUNNER_LISTEN=off`, `RUNNER_HEALTH_PORT=8080` and
`RUNNER_GRACE_SECONDS=60`. It runs Node as the image's unprivileged user via
tini. The Daemon accepts no public incoming connections; the health probe
runs inside the instance. Requests without an endpoint choose Sandbox; named
local, SSH or Docker endpoints are refused. Keep the machine's slot count at
one for the trial.

## Cost estimate

The [published Pro starting rates](https://vercel.com/kb/guide/startups-on-vercel-daemons)
are $0.0212 per GB-hour of provisioned memory and $0.128 per active CPU-hour.
With 1 GiB for 30 days (720 hours), memory costs $15.26 even if no work arrives.

| Average active CPU | CPU hours/month | CPU cost | Total estimate |
| --- | ---: | ---: | ---: |
| 0% | 0 | $0.00 | $15.26 |
| 1% | 7.2 | $0.92 | $16.19 |
| 5% | 36 | $4.61 | $19.87 |
| 100% | 720 | $92.16 | $107.42 |

These are gross incremental compute estimates before any shared plan credit,
regional adjustments or tax. Blob reads/writes, Sandbox CPU/memory and model
charges are additional. The Sandbox model spend cap continues to govern paid
model starts; it does not cap Daemon compute. Idle CPU includes board polling,
TLS, heartbeats and transcript maintenance. Measure idle and active CPU in
project Usage over a representative hour, then multiply the hourly rates by
720. Record actual billed memory, CPU and other costs separately.

## Credentials and isolation

After approval, configure the dedicated project with sensitive Production
environment variables via the dashboard. Use a dedicated machine name and
register it in the control plane with one slot, no tailnet address, Claude
only for the first run. Set the following runtime values with the operator's
approved account/project identifiers and credentials.

| Setting | Purpose |
| --- | --- |
| `RUNNER_MACHINE`, `RUNNER_TEAM`, `RUNNER_APP_PROJECT_ID` | Machine identity, board team and trusted board app principal |
| `RUNNER_HARNESSES` | `claude` for the subscription trial |
| `BLOB_READ_WRITE_TOKEN` | Set by Vercel when the private session Blob store is connected to the project; `RUNNER_BLOB_TOKEN` overrides it |
| `RUNNER_SANDBOX_TEAM_ID`, `RUNNER_SANDBOX_PROJECT_ID` | Where Sandboxes are made: the trial project itself. The Daemon's own rotating project identity makes them, so `RUNNER_SANDBOX_TOKEN` is needed only for another project |
| `RUNNER_SANDBOX_BOARD_TOKEN` | Board SDK, `vb` claims and brokered Sandbox board CLI, using the same Vercel user |
| `RUNNER_SANDBOX_GITHUB_TOKEN` | Repository-scoped GitHub token, host PR checks and brokered git/gh in the box |
| `RUNNER_SANDBOX_GIT_EMAIL`, `RUNNER_SANDBOX_GIT_NAME` | Commit identity |
| `RUNNER_SANDBOX_CLAUDE_LOGIN` | Claude subscription login, injected as `CLAUDE_CODE_OAUTH_TOKEN` |
| `RUNNER_SANDBOX_CODEX_CENTS`, `RUNNER_SANDBOX_OPENAI_API_KEY` | Optional paid Codex, subject to existing spend policy |

Keep own-user dispatch disabled. Vercel provides a rotating deployment OIDC
token file, but the board SDK and claims CLI in this mode explicitly use the
same user token used for the brokered agent CLI. A project principal would
change claim ownership and automatic review authorization. Token renewal,
permission to act as the user, and revocation are operator concerns. Sandbox
creation uses the project's own identity unless a Sandbox token is set. Blob
access uses the connected store's token, which the runner drops from its
environment once read. GitHub, Vercel and paid model tokens are held by the Daemon and
added by the existing Sandbox firewall broker; the Claude login itself enters
the Sandbox. The Daemon uses the Claude login for model discovery. Local usage
probes are disabled for this mode. See [the credential model](interface.md).
Vercel makes deployment variables available as build arguments; the Dockerfile
copies only packaged sources and never declares secret build args. Do not put
credentials in image layers, committed `.env` files, CLI arguments or logs.

## Approved trial and rollout

1. Deploy the branch to the dedicated project with zero instances. Confirm the
   image builds, and that the daemon has no existing scaling overrides.
2. After approval, scale `runner` to `iad1=1` from the dashboard or CLI. Verify
   one ready instance and a machine heartbeat advertising `sandbox:push:0`.
   A green liveness probe only shows that the process answers HTTP; check the
   board heartbeat and logs for auth or registry failures as well.
3. Dispatch a disposable Claude Sandbox task through the trusted app. Observe
   Sandbox creation, claim, log snapshots and final transcript in the signed-in
   board app; record the first visible event latency, exit status and released
   claim. Try an explicit local endpoint request and verify refusal. Never
   stop another machine's runner to prove this; the dedicated machine's
   Sandbox task and logs establish independence.
4. Stop or restart the Daemon with an idle run queue, then with a disposable
   run in progress. Measure signal-to-exit time, board state, transcript
   checkpoint, claim release and Sandbox cleanup. Vercel logs should show
   SIGTERM; Node stops admission, drains for up to 45s, then starts forced
   settlement and exits within 60s. Vercel's 75s deadline leaves shutdown
   margin. A replacement reconciles unfinished runs by machine name.
5. For an ordinary rollout, wait for current runs to finish, scale to zero,
   confirm the old instance has exited, and deploy the new image. Scale to
   one after checking the production deployment. Vercel can overlap old and
   new instances during a rolling deploy, which is unsafe with the same
   machine name: a replacement may settle a still-active run. Avoid that
   overlap for the trial. Record the actual rollout logs and gap in dispatch.
6. End the trial by scaling to zero and clearing overrides (the checked-in
   desired count is zero), checking no instance remains. Verify all trial
   Sandboxes have stopped. Remove the trial project's secrets and revoke any
   dedicated tokens after capturing billing and results.

See [configuration](https://vercel.com/docs/daemons/config-reference) and
[limits and pricing](https://vercel.com/docs/daemons/limits).

## Pre-deployment verification

- The package builds and focused tests cover configuration, board SDK token
  handling, request routing, mocked Sandbox execution and local-worktree
  exclusion, masked push snapshots, recovery, draining, and heartbeat.
- Docker is unavailable in the preparation environment. A packaged-process
  smoke against a local board could not seed the test registry, so actual
  process-level health and SIGTERM timing remain unverified. The environment
  check reported an unconfigured board CLI for its default team. The live
  team board was reachable through the explicitly scoped CLI.
- The checked-in configuration uses the existing Dockerfile. CI builds the
  image; the first Vercel build and instance start await approval.

## What breaks and preliminary recommendation

- No direct SSE, partial text, file/diff browsing, or interactive controls on
  the pushed path. The board app can poll complete masked events from Blob.
- No persistent home or claim-token files after machine replacement. An
  unexpected stop may leave a claim until its lease expires, an incomplete
  transcript, or a Sandbox alive until its timeout. Work that wasn't pushed
  to Git can be lost. A new runner cannot retrieve the old local logs.
- The machine name is a single-process identity. A rollout or host move
  that overlaps instances can incorrectly recover live runs; safe unattended
  rollout would need ownership/fencing across generations.
- Sign-ins and the live deployment's authorization, model discovery, health,
  cleanup and billing are pending real validation. The normal host `--check`
  expects local harness sign-ins, so it is not a Daemon readiness check.

Recommendation before the live results: keep the trial opt-in, and keep the
existing control plane as the default. Decide keep/drop for the optional
Daemon after real idle cost, dispatch and restart measurements. The paired
Agent Board task records the final decision and updates DESIGN §14.
