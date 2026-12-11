# syntax=docker/dockerfile:1.7
# Starling Sandbox 1.0 — the single versioned runtime image for BOTH compute backends:
#  - Cloudflare Containers (built by Wrangler: `wrangler.jsonc`, build_context "." and dockerfile
#    "./container/Dockerfile"), and
#  - user-owned machines running OpenSandbox (the same image, pulled by the machine; pin it by
#    digest in `RUNTIME_IMAGE_REF`). Multi-arch: build with `docker buildx --platform linux/amd64,linux/arm64`.
# Privileged AI orchestration runs in Cloudflare Workers AI outside this untrusted sandbox.
# No GitHub credential is ever baked into this image or written into a sandbox. On managed Cloudflare
# Containers the control plane (`Outbound` in src/worker/compute-host.ts) adds the user's credential to GitHub
# requests on the way out, so plain `git` and `gh` work without one. Self-hosted machines have no such proxy yet.

# Base image pinned by tag (multi-arch manifest list); production builds should pin the digest.
FROM node:24-trixie-slim

# Keep `starling.runtime-contract` equal to RUNTIME_CONTRACT_VERSION in src/domain/compute.ts.
LABEL org.opencontainers.image.title="starling-sandbox" \
      org.opencontainers.image.version="1.0.4" \
      org.opencontainers.image.description="Starling cloud IDE disposable sandbox with Cloudflare Sandbox shim and Mockingbird fleet emulators" \
      starling.runtime-contract="1.0.0"

# Cloudflare Sandbox 1.0 runtime shim
COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

# Core developer & inspection toolchain
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    gzip \
    jq \
    python3 \
    python3-openpyxl \
    python3-docx \
    python3-reportlab \
    poppler-utils \
    ripgrep \
    tar \
  && rm -rf /var/lib/apt/lists/*

# GitHub CLI from GitHub's official apt repository. It authenticates with the placeholder GH_TOKEN below; the
# egress proxy overwrites that header with the real credential, which never exists in the sandbox.
RUN mkdir -p -m 755 /etc/apt/keyrings \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

# Global git defaults: an identity, and no credential helper or prompt, so a missing or rejected credential
# fails fast with an error instead of hanging an agent on a username prompt.
RUN git config --system user.name "Starling" \
  && git config --system user.email "agent@starling.invalid" \
  && git config --system init.defaultBranch main \
  && git config --system credential.helper "" \
  && git config --system core.askPass /bin/true

# Package manager tooling
RUN npm install -g --no-audit --no-fund pnpm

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

# Lightweight ESM supervisor invoked through the backend-agnostic execution port (processes,
# Mockingbird, durable-state index for checkpoints).
COPY container/sandbox-supervisor.mjs /usr/local/bin/sandbox-supervisor.mjs
# Run inside a sandbox to check that GitHub egress is intercepted and credentialed:
#   node /usr/local/share/starling/probe-github-egress.ts
COPY scripts/probe-github-egress.ts /usr/local/share/starling/probe-github-egress.ts
RUN chmod 0755 /usr/local/bin/sandbox-supervisor.mjs && \
    mkdir -p /workspace /var/run/starling && \
    chmod 0700 /var/run/starling

ENV STARLING_SANDBOX_IMAGE_VERSION="1.0.4" \
    STARLING_MOCKINGBIRD_ROOT="/opt/starling/mockingbird" \
    STARLING_STATE_DIR="/var/run/starling" \
    NO_UPDATE_NOTIFIER="1" \
    npm_config_update_notifier="false" \
    GIT_TERMINAL_PROMPT="0" \
    GH_PROMPT_DISABLED="1" \
    GH_NO_UPDATE_NOTIFIER="1" \
    GH_NO_EXTENSION_UPDATE_NOTIFIER="1" \
    GH_TOKEN="starling-egress-placeholder"

WORKDIR /workspace

CMD ["sleep", "infinity"]
