FROM node:24-bookworm-slim

ARG CLAUDE_CODE_VERSION=latest

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git openssh-client ripgrep tini \
    && rm -rf /var/lib/apt/lists/*

# Install official Claude Code CLI (runs outside project root so postinstall native binary setup succeeds cleanly)
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    && claude --version \
    && npm cache clean --force

RUN useradd --uid 1000 --create-home --shell /bin/bash t3ct || true \
    && mkdir -p /app /data/home /data/state \
    && chown -R 1000:1000 /app /data

WORKDIR /app
COPY --chown=1000:1000 package.json ./
COPY --chown=1000:1000 packages/protocol/package.json packages/protocol/package.json
COPY --chown=1000:1000 packages/server/package.json packages/server/package.json
COPY --chown=1000:1000 packages/tunnel/package.json packages/tunnel/package.json
COPY --chown=1000:1000 packages/cli/package.json packages/cli/package.json

USER 1000
RUN npm install --omit=dev --workspace=@t3-claude-tunnel/protocol --workspace=@t3-claude-tunnel/server \
    && npm cache clean --force

COPY --chown=1000:1000 packages/protocol/src packages/protocol/src
COPY --chown=1000:1000 packages/server/src packages/server/src

ENV HOME=/data/home \
    T3CT_DATA_DIR=/data/state \
    T3CT_HOST=0.0.0.0 \
    T3CT_PORT=8787

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.T3CT_PORT || 8787) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["node", "packages/server/src/main.ts"]
