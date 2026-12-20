# Build from the repository root. No checkout or login state in the final stage.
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
RUN apt-get update && apt-get install -y --no-install-recommends git gh ca-certificates curl chromium \
 && rm -rf /var/lib/apt/lists/* && useradd -m -s /bin/bash agent \
 && npm install -g pnpm@11.25.0 vercel@69.4.0 @anthropic-ai/claude-code agent-browser
WORKDIR /opt/board
COPY --from=package /src/runner/dist ./
RUN npm install --omit=dev && chmod -R a+rX /opt/board \
 && git config --system credential.https://github.com.helper '!gh auth git-credential'
ENV PATH="/opt/board/node_modules/.bin:${PATH}" RUNNER_BOARD_CLI=vb
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium RUNNER_PORTABLE=on RUNNER_OUTPUT=push RUNNER_GRACE_SECONDS=30 RUNNER_HEALTH_PORT=8080
USER agent
WORKDIR /home/agent
HEALTHCHECK CMD curl -fsS http://127.0.0.1:${RUNNER_HEALTH_PORT}/health || exit 1
ENTRYPOINT ["node","/opt/board/runner/src/main.mjs"]
