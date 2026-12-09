# Starling Architecture

Starling is a cloud-native, thread-first, agent-first IDE hosted on Cloudflare (`starling.codes` for the control plane, `*.preview.starling.codes` for isolated app previews). It stores durable state exclusively in Cloudflare SQLite Durable Objects and R2, runs untrusted workspace code inside disposable Cloudflare Sandboxes, emulates third-party services locally with Mockingbird, and executes coding turns via OpenAI's Codex `app-server`.

---

## System Topology

```mermaid
flowchart LR
  Browser["Browser (React + HeroUI v3)"] -->|"HTTPS / WSS (starling.codes)"| Worker["Cloudflare Worker (Hono Control Plane)"]
  Browser -->|"HTTPS + HMAC Preview Ticket (*.preview.starling.codes)"| Worker
  GitHub["GitHub OAuth & Webhooks"] -->|"HMAC-SHA256 /webhooks/github"| Worker

  Worker --> UserDO["UserDO (SQLite DO)"]
  Worker --> ThreadDO["ThreadDO (SQLite DO + Hibernating WS)"]
  Worker --> SandboxDO["SandboxDO (SQLite DO + Cloudflare Container)"]

  SandboxDO -->|"8-step verified checkpoints"| R2["Cloudflare R2 (STORAGE)"]
  SandboxDO -->|"container.exec()"| Container["Single Sandbox Image (node:24-trixie-slim)"]

  subgraph Container
    Sup["sandbox-supervisor.mjs"]
    Codex["codex app-server"]
    MB["Mockingbird Fleet (Postgres/Redis/AWS/Stripe/Resend)"]
    App["User App Processes"]
  end

  Container -->|"Egress intercepted"| Outbound["Outbound WorkerEntrypoint"]
  Outbound -->|"Injects OpenAI / GitHub tokens over HTTPS"| ExtAPI["api.openai.com / api.github.com / npm"]
```

---

## Layering & Hexagonal Boundaries

Enforced on every PR by [`scripts/arch-check.ts`](../scripts/arch-check.ts):

1. **`src/domain/`** — Pure, zero-I/O TypeScript core (only relative domain imports and `zod`). Contains deterministic thread lifecycle derivation (`deriveThreadLifecycle`), 7-state sandbox lifecycle & 8-step checkpoint state machine, resource canonicalization & monotonic webhook merging, security primitives, repository dependency discovery, and 2026 Cloudflare cost estimation.
2. **`src/integrations/`** — Protocol adapters:
   - `agent/port.ts` — Minimal `CodingAgentProvider` interface (`providerId: "codex"`).
   - `codex/` — Official `codex app-server` JSON-RPC v2 client (`CodexAppServerClient`) with overload backoff (`-32001`), approvals, turn steering, interrupt, token usage, and rate limits. No fabricated Claude/Gemini/Grok stubs exist.
   - `openai/siwc.ts` — Official OpenAI Sign in with ChatGPT (OAuth 2.0 + PKCE) boundary.
   - `github/` — Octokit REST client and pure webhook event translator (`parseGitHubWebhookEvent`).
   - `mockingbird/client.ts` — Dynamic capability-discovering Mockingbird fleet admin client (`MockingbirdFleetClient`).
3. **`src/worker/`** — Cloudflare Workers runtime (Hono API router, `StarlingControlPlane` port, `UserDO`/`UserCore`, `ThreadDO`/`ThreadCore`, `SandboxDO`/`SandboxCore`, `Outbound` credential broker, storage adapters).
4. **`src/web/`** — React 19 + HeroUI v3 + Tailwind v4 SPA implementing the 3-pane mental model (`Threads`, `Thread`, `Resources`).

---

## Cloudflare Workers + SQLite Durable Objects

Starling intentionally avoids external databases (no D1, Redis, Postgres, or Prisma in the control plane). Each actor owns an isolated SQLite database co-located with its compute:

- **`UserDO` (`src/worker/user-core.ts`)**:
  - Per-user profile, preferences, spend caps, and provider credentials (GitHub token, OpenAI API key, SIWC OAuth tokens).
  - Short-lived OAuth PKCE transactions (`saveOAuthTransaction` / `consumeOAuthTransaction`).
  - Materialized `ThreadSummary` index grouped into `attention`, `working`, `snoozed`, `settled`, plus a resource-to-thread reverse index for instant webhook fan-out.
  - Durable webhook delivery deduplication (`recordWebhookDeliveryIfNew`) and active sandbox concurrency accounting.
- **`ThreadDO` (`src/worker/thread-core.ts`)**:
  - Authoritative message log, idempotent command ledger (`commandId`), runs, timeline items, approvals, resource associations, and snooze / manual settlement state.
  - Runs `deriveThreadLifecycle` deterministically on every mutation and DO alarm — never delegates workflow classification to an LLM.
  - Serves live browser updates over **Hibernating WebSockets** (`ctx.acceptWebSocket`), incurring $0 idle duration billing while preserving active agent runs across client disconnects.
- **`SandboxDO` (`src/worker/sandbox-core.ts` & `src/worker/durable-objects.ts`)**:
  - Coordinates one Cloudflare Container per sandbox through seven states: `uninitialized`, `restoring`, `ready`, `running`, `checkpointing`, `sleeping`, and `failed`.
  - Enforces durable mutation leases across concurrent sessions.
  - Runs the strict **8-step checkpoint-before-sleep protocol** before stopping compute:
    1. `fence_mutations` — reject new edits/runs (never sleeps while an active agent run is executing unless forced).
    2. `establish_boundary` — quiesce Mockingbird (`POST /__admin/fleet/wait-until-idle`).
    3. `persist_repository` — upload git bundle + uncommitted patch + Cloudflare `DirectoryBackup` to R2.
    4. `persist_agent_session` — upload non-secret resumable Codex session metadata to R2.
    5. `export_mockingbird` — export portable Mockingbird fleet archive to R2.
    6. `persist_startup_config` — save `/workspace/starling.json` to R2.
    7. `verify_checkpoint` — verify every uploaded R2 object with `HEAD`, compute SHA-256 manifest, record manifest in R2 and DO SQLite (and optionally capture an expiring platform snapshot as a warm-restore cache).
    8. `stop_compute` — call `container.destroy()` only after verification passes. If any earlier step fails, the sandbox enters `failed` rather than silently destroying uncheckpointed state.
  - **R2 as Durable Source of Truth (`STORAGE` binding)**: All objects live under tenant-scoped keys (`tenants/<userId>/<category>/...`). Platform container snapshots expire and are used strictly as an optional warm accelerator (`canUsePlatformSnapshot` with a 60s safety margin); expired snapshots or unexpected terminations restore cleanly from verified R2 checkpoints and surface a `RecoveryReport`.

---

## Single Versioned Sandbox Image & Supervisor

Defined in [`container/Dockerfile`](../container/Dockerfile) and built by Wrangler (`wrangler.jsonc`):

- Base image: `node:24-trixie-slim` with `COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim`.
- Pre-installed toolchain: `git`, `curl`, `ca-certificates`, `ripgrep`, `jq`, `python3`, `bash`, `pnpm`, `@openai/codex`.
- Pre-installed Mockingbird runtime under `/opt/starling/mockingbird`: `@crvouga/mockingbird-fleet` plus verified emulators (`postgres`, `redis`, `aws`, `stripe`, `resend`) symlinked into `/usr/local/bin/mockingbird-fleet`.
- [`container/sandbox-supervisor.mjs`](../container/sandbox-supervisor.mjs) is a zero-dependency Node ESM supervisor invoked via `container.exec()` that manages background app processes, Mockingbird fleet startup/readiness/archive export/import, git bundle+patch capture/restore, and Codex `app-server` startup without leaking credentials.

---

## Outbound Credential Brokering

`Outbound` (`WorkerEntrypoint` in [`src/worker/durable-objects.ts`](../src/worker/durable-objects.ts)) intercepts sandbox outbound HTTP/HTTPS requests:

- Evaluates every destination with `decideOutboundRequest` (allowlisted hosts only; blocks RFC1918, loopback, link-local, `.internal`, `.local`, and cloud metadata IPs).
- Injects OpenAI and GitHub `Authorization: Bearer ...` headers from `UserDO` **strictly over HTTPS** inside the Worker.
- Inside the container, Codex receives an opaque sentinel (`starling-outbound-brokered-token` / `starling-outbound-brokered-key`) and untrusted application processes receive scrubbed environments with zero provider tokens.

---

## Mockingbird Service Emulation

- `discoverProjectEnvironment` ([`src/domain/project-config.ts`](../src/domain/project-config.ts)) inspects `package.json` and `.env.example` keys to generate `mockingbird.json` and `starling.json`. Unsupported dependencies (e.g., MongoDB, Kafka) return explicit compatibility errors and **never** silently fall back to production services.
- `MockingbirdFleetClient` discovers running emulators and capabilities dynamically from `http://127.0.0.1:9000/__admin/fleet`, exposes reset, virtual clock, fault injection, latency, notifications, and portable archive export/import, and keeps private `connections.json` files mode `0600`.
- Application-side OpenAI emulation (`APP_OPENAI_BASE_URL`) is strictly separate from Starling's coding-agent inference.

---

## Codex App-Server, Sign in with ChatGPT (SIWC) & API Key Fallback

- **Codex `app-server`**: Starling connects over JSON-RPC v2 (`initialize`, `model/list`, `thread/start`, `thread/resume`, `turn/start`, `turn/steer`, `turn/interrupt`, `item/*/requestApproval`, `account/chatgptAuthTokens/refresh`).
- **Sign in with ChatGPT (SIWC) Commercial Blocker**: Hosting Sign in with ChatGPT in a commercial multi-tenant service requires an approved OpenAI partner OAuth client ID (`OPENAI_SIWC_CLIENT_ID`). When unconfigured, `getSiwcFeatureStatus` ([`src/integrations/openai/siwc.ts`](../src/integrations/openai/siwc.ts)) feature-gates `/auth/openai/start` (HTTP 501), displays the official partner waitlist URL in Settings, and never scrapes browser sessions or repurposes local CLI tokens.
- **OpenAI API Key Fallback & Spend Protection**: Users can configure an OpenAI API key in Settings (brokered strictly via `Outbound`). When SIWC is active and a ChatGPT subscription allowance is exhausted, `evaluateSubscriptionAllowance` pauses execution and notifies the user — Starling **never** silently falls back to paid API billing (`allowApiKeyFallbackOnSubscriptionExhausted: false`).

---

## Agent-Native Primitives & Repository-Owned Configuration

Starling follows the invariant: **build primitives, not workflows; persist configuration in repositories, not proprietary databases.**

- **Minimal Composable Tool Surface (`src/integrations/agent/tools.ts`)**: Exposes 19 orthogonal, Zod-validated, tenant-authorized primitives across five fundamental domains (**Execution**, **Threads** including parent/child delegation, **Resources**, **GitHub**, and **Mockingbird**). No bespoke workflow tools are duplicated.
- **Intent-Driven UI (`src/domain/intents.ts`)**: UI shortcuts (`Add Service`, `Add Script`, `Start Preview`, `Configure CI`, `Fix CI`, `Reproduce Bug`, `Run Tests`, `Configure Deployment`) compose transparent, visible messages directly into the active **Thread** rather than opening custom configuration wizards or hidden backend flows.
- **Repository Portability (`src/domain/project-config.ts`)**: Capabilities are discovered directly from ecosystem conventions (`package.json`, `mockingbird.json`, `.github/workflows/`, `.env.example`, `wrangler.jsonc`). Repositories configured in Starling (such as `examples/commerce-demo`) remain 100% portable outside Starling.
- **Deterministic Boundaries**: Thread navigation, lifecycle derivation, authorization, spending caps, webhook HMAC verification, diff/preview rendering, and sandbox checkpointing always execute deterministically — never via an LLM.

---

## UI System & HeroUI / HeroUI Pro Licensing

- All UI surfaces consume semantic Tailwind v4 + HeroUI v3 design tokens defined in [`src/web/styles/theme.css`](../src/web/styles/theme.css); raw hex/rgb/hsl colors outside `theme.css` are rejected by `npm run arch:check`.
- [`vite.config.ts`](../vite.config.ts) resolves the `#ui-kit` alias at build time:
  - **HeroUI Pro (`src/web/ui/pro-kit.tsx`)**: Selected automatically when licensed `@heroui-pro/react` (optional dependency) is authenticated via `npx heroui-pro login` or `HEROUI_AUTH_TOKEN` in CI. Uses `ChatMessage`, `ChatTool`, `ApprovalCard`, `CodeBlock`, and `Markdown`.
  - **HeroUI OSS (`src/web/ui/oss-kit.tsx`)**: Automatic, license-clean fallback composing native MIT-licensed `@heroui/react` primitives (`Card`, `Disclosure`, `Alert`, `Chip`, `Button`) when Pro credentials are not present. No proprietary Pro source is vendored in this repository.
