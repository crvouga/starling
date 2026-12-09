# syntax=docker/dockerfile:1.7
# Starling Sandbox 1.0 — Single versioned Cloudflare Containers image.
# Built by Wrangler (`wrangler.jsonc`) with build_context "." and dockerfile "./container/Dockerfile".

FROM node:24-trixie-slim

LABEL org.opencontainers.image.title="starling-sandbox" \
      org.opencontainers.image.version="1.0.3" \
      org.opencontainers.image.description="Starling cloud IDE disposable sandbox with Cloudflare Sandbox shim, Codex app-server, and Mockingbird fleet emulators"

# Cloudflare Sandbox 1.0 runtime shim
COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

# Core developer & inspection toolchain
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    jq \
    python3 \
    ripgrep \
  && rm -rf /var/lib/apt/lists/*

# Global CLI tooling: pnpm + OpenAI Codex CLI (app-server)
RUN npm install -g --no-audit --no-fund \
    pnpm \
    @openai/codex

# Pre-installed Mockingbird fleet + verified service emulators in a dedicated root
# so `mockingbird-fleet serve --project-root /opt/starling/mockingbird` can resolve
# emulators even when a target repository does not list them in its own node_modules.
RUN mkdir -p /opt/starling/mockingbird && \
    printf '{"name":"starling-mockingbird-runtime","private":true,"type":"module"}\n' > /opt/starling/mockingbird/package.json && \
    npm install --prefix /opt/starling/mockingbird --no-audit --no-fund \
      @crvouga/mockingbird-fleet@0.20.2 \
      @crvouga/mockingbird-service-postgres@3.27.1 \
      @crvouga/mockingbird-service-redis@2.23.1 \
      @crvouga/mockingbird-service-aws@0.21.1 \
      @crvouga/mockingbird-service-stripe@3.23.1 \
      @crvouga/mockingbird-service-resend@3.21.1 && \
    ln -sf /opt/starling/mockingbird/node_modules/.bin/mockingbird-fleet /usr/local/bin/mockingbird-fleet && \
    npm cache clean --force

# Lightweight ESM supervisor invoked by SandboxDO via container.exec()
COPY container/sandbox-supervisor.mjs /usr/local/bin/sandbox-supervisor.mjs
RUN chmod 0755 /usr/local/bin/sandbox-supervisor.mjs && \
    mkdir -p /workspace /var/run/starling && \
    chmod 0700 /var/run/starling

ENV STARLING_SANDBOX_IMAGE_VERSION="1.0.3" \
    STARLING_MOCKINGBIRD_ROOT="/opt/starling/mockingbird" \
    STARLING_STATE_DIR="/var/run/starling" \
    CODEX_HOME="/var/run/starling/codex" \
    NO_UPDATE_NOTIFIER="1" \
    npm_config_update_notifier="false"

WORKDIR /workspace

CMD ["sleep", "infinity"]
