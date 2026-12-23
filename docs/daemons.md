# Vercel Daemons trial (ABR-02)

Status (2026-12-23): trial run and taken down. A run started from the board
app was hosted end to end, with no other runner involved. An ordinary stop was
clean; a stop during a run was not (see [Results](#results-2026-12-23)). ABR-26
has since changed how a run is settled, tested with fakes only and not yet
tried again on a Daemon. The default deployment remains the existing Docker or
host installation.

## Results (2026-12-23)

One 1 GiB instance in `iad1`, up for about 14 minutes across three starts.

| What | Measured |
| --- | --- |
| First image build and deploy | 4.5 minutes; about 1.5 minutes with the build cache |
| Scale to one until the first heartbeat | 9 and 11 seconds |
| Run request to "Started" in a Sandbox | 4 seconds |
| Run request to the agent's answer (its work included a 45 second sleep) | 55 seconds |
| Sandbox used by that run | 4 GiB for 467 seconds, 13.7 seconds of active CPU |
| Stop with no run going | `SIGTERM` arrived within 3 seconds and the instance exited at once |
| Rollout by scaling to zero, deploying and scaling to one | no dispatch for 1 minute 42 seconds |

**Stop with a run going.** The run was waiting for input. The drain ended after
45 seconds as configured, but the 15 seconds left were not enough to end the
CLI in the Sandbox (it gets 10 seconds before it is killed), save and settle.
The instance exited with the run still `waiting`. A replacement settled it as
stopped 4 seconds after it started. Two things stayed behind: the task's
claim, which only its lease would have ended, and the Sandbox, which would
have billed until its 30 minute timeout. This is what ABR-26 addresses; the
settings and steps below describe the runner since that change.

**Cost.** Memory for the time it was up comes to under one cent. Vercel shows
no per-Daemon CPU metric and had no billing data for the day yet, so idle CPU
is still an estimate (below).

**Credentials.** Three were entered by hand as sensitive variables: the board
token, the GitHub token and the Claude login. The Blob token came from
connecting the store, and Sandboxes were made with the project's own identity.

**Found and fixed on the way.** Vercel refuses an empty output directory. A
Sandbox run that named a model was refused, because the Sandbox's adapters had
no model list. `tini` needs `-s`, since it isn't PID 1 on a Daemon.

**Not tested live.** Refusing a request for a local endpoint (covered by unit
tests), how soon the board app shows the pushed output, and a run that pushes
to GitHub.

## Configuration

Daemons is a [Public Beta](https://vercel.com/docs/daemons). The trial uses the
same Linux amd64 image as Docker Compose. `vercel.json` declares one named
Daemon in `iad1` with 1 GiB memory, a loopback liveness probe and 120 seconds
termination grace. Its configured instance count is **zero**. The operator
must approve both a paid instance and storage of the credentials before
linking a dedicated project, adding secrets or deploying it. The dedicated
project publishes one placeholder file, since Vercel refuses an empty output. Keep its production deployments
separate from the board app's deployments.

The command fixes `RUNNER_SANDBOX_ONLY=on`, `RUNNER_SANDBOX=on`,
`RUNNER_OUTPUT=push`, `RUNNER_LISTEN=off`, `RUNNER_HEALTH_PORT=8080` and
`RUNNER_GRACE_SECONDS=105`. It runs Node as the image's unprivileged user via
tini. On `SIGTERM`, the runner drains for up to 60 seconds, then reserves
45 seconds (`SETTLE_GRACE_MS`) to stop active CLIs, stop and delete their
Sandboxes, release claims, clear `wip`, upload transcripts and post closing
`kind=session` replies before exiting. Vercel's 120 second termination grace
leaves 15 seconds of margin after the runner's deadline. The Daemon accepts no
public incoming connections; the health probe runs inside the instance.
Requests without an endpoint choose Sandbox; named local, SSH or Docker
endpoints are refused. Keep the machine's slot count at one for the trial.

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
| `RUNNER_SANDBOX_BOARD_TOKEN` | Board SDK (which also makes the claims) and brokered Sandbox board CLI, using the same Vercel user |
| `RUNNER_SANDBOX_GITHUB_TOKEN` | Repository-scoped GitHub token, host PR checks and brokered git/gh in the box |
| `RUNNER_SANDBOX_GIT_EMAIL`, `RUNNER_SANDBOX_GIT_NAME` | Commit identity |
| `RUNNER_SANDBOX_CLAUDE_LOGIN` | Claude subscription login, injected as `CLAUDE_CODE_OAUTH_TOKEN` |
| `RUNNER_SANDBOX_CODEX_CENTS`, `RUNNER_SANDBOX_OPENAI_API_KEY` | Optional paid Codex, subject to existing spend policy |

Keep own-user dispatch disabled. Vercel provides a rotating deployment OIDC
token file, but the board SDK in this mode explicitly uses the same user token
used for the brokered agent CLI. With the Blob store connected, claims go
through the SDK too, and each claim's proof is saved in the store for a
replacement. Without a Blob store the runner falls back to the bundled `vb`
CLI for claims, with the same token, and a replacement can't release them.
A project principal would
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
   SIGTERM; Node stops admission, drains for up to 60s, then reserves 45s for
   forced settlement and exits within 105s. Vercel's 120s deadline leaves
   shutdown margin. A replacement reconciles unfinished runs by machine name,
   releases stale claims using the saved claim proof in Blob, and stops
   leftover Sandboxes tagged with its own machine whose run is no longer live.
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

## What breaks, and the recommendation

- No direct SSE, partial text, file/diff browsing, or interactive controls on
  the pushed path. The board app can poll complete masked events from Blob.
- No persistent home after machine replacement. Work that wasn't pushed to
  Git can be lost, a transcript can be incomplete, and a new runner cannot
  retrieve the old local logs.
- A stop during a run is now settled on the way out, within 45 seconds. If the
  runner dies first, its replacement settles the run, releases the claim with
  the proof saved in Blob and stops the run's Sandbox. Something can still
  stay behind:
  - the claim, until its lease expires, when no proof was saved: no Blob store
    is connected, the write failed, or an older runner made the claim;
  - the Sandbox, until its timeout, when listing or stopping it fails (the
    runner logs it);
  - both, for as long as no replacement starts under the same machine name.
- The machine name is a single-process identity. A rollout or host move
  that overlaps instances can incorrectly recover live runs; safe unattended
  rollout would need ownership/fencing across generations.
- The normal host `--check` expects local harness sign-ins, so it is not a
  Daemon readiness check.

**Recommendation: keep it opt-in, and don't leave one running yet.** It does
what it is for: a run needs no machine at home. The longer settling time and
the replacement's cleanup have only been tested with fakes, so before one is
left on, repeat step 4 on a Daemon: stop it during a run, once with
time to settle and once with a grace too short for that, and check that the claim and the Sandbox are gone.
Keep the Docker or host installation as the default.
