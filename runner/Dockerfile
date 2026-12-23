# Build from the repository root: docker build -f runner/Dockerfile .
# No checkout or login state in the final stage; sign-ins live in the
# /home/agent volume (see compose.yaml). The Daemons trial (vercel.json)
# uses this same image with runtime-only credentials and Sandbox-only dispatch.
# Do not declare build args for deployment secrets.
FROM node:24-bookworm-slim AS package
WORKDIR /src
RUN npm install -g pnpm@11.25.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY runner/package.json runner/
COPY packages/protocol/package.json packages/protocol/
RUN pnpm install --frozen-lockfile
COPY runner/src runner/src
COPY runner/scripts runner/scripts
COPY runner/LICENSE runner/README.md runner/
COPY packages/protocol/src packages/protocol/src
COPY skills skills
RUN pnpm --dir runner package

FROM node:24-bookworm-slim
# Tool versions are pinned so an image tag is reproducible; bump them in a
# normal PR. Antigravity's installer is the exception: it takes no version
# and the CLI self-updates, so the image carries whatever it fetches at
# build time. Every CLI here ships linux/amd64 and linux/arm64 builds.
ARG PNPM_VERSION=11.25.0
ARG VERCEL_VERSION=69.6.1
ARG CLAUDE_CODE_VERSION=2.1.354
ARG CODEX_VERSION=0.179.0
ARG GROK_VERSION=1.0.116
ARG AGENT_BROWSER_VERSION=0.45.1
RUN apt-get update && apt-get install -y --no-install-recommends \
      git gh ca-certificates curl chromium bubblewrap python3 python-is-python3 jq ripgrep unzip tini \
 && rm -rf /var/lib/apt/lists/* && useradd -m -s /bin/bash agent \
 && npm install -g "pnpm@${PNPM_VERSION}" "vercel@${VERCEL_VERSION}" \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "@openai/codex@${CODEX_VERSION}" \
      "@xai-official/grok@${GROK_VERSION}" \
      "agent-browser@${AGENT_BROWSER_VERSION}" \
 && curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /usr/local/bin
WORKDIR /opt/board
COPY --from=package /src/runner/dist ./
RUN chmod -R a+rX /opt/board \
 && ln -s /opt/board/runner/src/main.mjs /usr/local/bin/ab-runner \
 && git config --system credential.https://github.com.helper '!gh auth git-credential'
ENV PATH="/opt/board/bin:/home/agent/.local/bin:${PATH}" RUNNER_BOARD_CLI=vb \
    HOME=/home/agent XDG_CACHE_HOME=/home/agent/.cache \
    npm_config_cache=/home/agent/.cache/npm PNPM_HOME=/home/agent/.local/share/pnpm \
    COREPACK_HOME=/home/agent/.cache/corepack
# Portable mode: bubblewrap boxes need unconfined seccomp/AppArmor on some
# hosts, so by default the container is the isolation boundary and runs
# share the agent user and home. compose.yaml documents the opt-in
# override that restores per-run boxes where the host allows them.
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium RUNNER_PORTABLE=on RUNNER_OUTPUT=push RUNNER_GRACE_SECONDS=30 RUNNER_HEALTH_PORT=8080
USER agent
WORKDIR /home/agent
HEALTHCHECK CMD curl -fsS http://127.0.0.1:${RUNNER_HEALTH_PORT}/health || exit 1
# tini as PID 1 reaps orphaned grandchildren (vitest/esbuild/chromium
# corpses otherwise accumulate as zombies under the runner, ABR-17).
ENTRYPOINT ["/usr/bin/tini","--","node","/opt/board/runner/src/main.mjs"]
