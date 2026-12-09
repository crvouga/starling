# Starling

Cloud-native, thread-first, agent-first IDE built on **Cloudflare Workers**, **SQLite Durable Objects**, **Cloudflare Sandboxes**, **R2**, **Mockingbird**, and OpenAI's **Codex `app-server`**.

> **Threads are where work happens. Resources are what work involves.**

---

## Quickstart (Localhost)

Requires **Node.js `>= 22.12`** (verified on Node 24/26).

```bash
npm install
npm run Localhost
```

Open `http://127.0.0.1:8787` and click **Continue in Localhost Dev Mode**.

- **HeroUI Pro (optional)**: `@heroui-pro/react` is configured as an optional dependency. If you have a license, run `npx heroui-pro login` (or set `HEROUI_AUTH_TOKEN`) before `npm install`; otherwise `vite.config.ts` automatically falls back to the native HeroUI OSS v3 composition kit (`src/web/ui/oss-kit.tsx`).
- **Codex / OpenAI**: Configure an OpenAI API key in **Settings -> Connections** (Sign in with ChatGPT is feature-gated until an approved OpenAI partner `OPENAI_SIWC_CLIENT_ID` is configured).

---

## Architecture Overview

Starling uses a single-vendor Cloudflare control plane with zero external databases:

- **Control Plane (`src/worker/`)**: Hono HTTP/WebSocket router backed by three SQLite Durable Object classes:
  - `UserDO`: user profile, preferences, isolated provider credentials, OAuth PKCE transactions, thread list index, webhook delivery deduplication, and spend/concurrency limits.
  - `ThreadDO`: authoritative conversation timeline, idempotent message commands, runs, approvals, resource associations, deterministic lifecycle derivation (`deriveThreadLifecycle`), snooze alarms, and Hibernating WebSockets.
  - `SandboxDO`: 7-state disposable container lifecycle, durable mutation leases, strict 8-step checkpoint-before-sleep protocol into tenant-scoped R2 (`STORAGE`), and recovery reporting.
- **Disposable Sandbox Image (`container/Dockerfile` & `container/sandbox-supervisor.mjs`)**: Single versioned Cloudflare Sandbox 1.0 image (`node:24-trixie-slim` + `sandbox-shim` + dev tools + `@openai/codex` + Mockingbird fleet & emulators for Postgres, Redis, AWS, Stripe, Resend).
- **Credential Isolation (`Outbound` WorkerEntrypoint)**: Intercepts container egress, enforces a host allowlist + SSRF blocklist, and injects OpenAI/GitHub bearer tokens strictly over HTTPS in the Worker so raw secrets never enter sandbox code.
- **Isolated Previews (`*.preview.starling.codes`)**: User application previews render on a separate subdomain origin authenticated solely with short-lived HMAC preview tickets—never IDE session cookies.

---

## Canonical Vocabulary

Starling uses a strict 3-pane mental model (**Threads**, **Thread**, **Resources**) and four deterministically derived thread statuses:

- **Attention** — Needs human attention (approval, clarification, failure, review, or stale resource; highlighted in blue).
- **Working** — Autonomous work in progress (active agent run, queued commands, pending CI/auto-merge).
- **Snoozed** — Deferred until a scheduled time or external event (CI finished, PR reviewed/merged).
- **Settled** — All blocking obligations resolved (auto-settled) or explicitly acknowledged (manually settled); automatically reactivates if a resource reopens.

Agents, reasoning effort, repositories, pull requests, issues, files, and Mockingbird services are all referenced uniformly as resources via inline `@` mentions in the minimal chat composer (`@agent:codex`, `@effort:high`, `@repo:owner/name`, `@file:path/to/file.ts`, `@service:postgres`).

See [`docs/GLOSSARY.md`](docs/GLOSSARY.md) for the complete definitions of all core concepts (`Thread`, `Resource`, `Viewer`, `Association`, `Agent`, `Message`, `Run`, `Sandbox`, `Checkpoint`) and external resources (`Repository`, `Branch`, `Pull Request`, `Issue`, `Deployment`, `Service`, `File`, `URL`, `Preview`).

---

## Verification Commands

```bash
npm run arch:check   # Static architecture, boundary, color token & vocabulary checks
npm run check        # Strict TypeScript typecheck (tsc --noEmit)
npm test             # Vitest unit, domain, security & property-based tests
npm run build        # Vite production bundle build
npm run verify       # Full PR suite: arch:check + check + test + build
npm run test:e2e     # Playwright Desktop (1440x900) & Mobile (390x844) E2E tests
npm run demo:test    # Commerce demo integration tests
npm run bench        # Performance benchmarks
```

---

## Documentation

- [Canonical Product Glossary](docs/GLOSSARY.md)
- [System Architecture](docs/ARCHITECTURE.md)
- [Security Model & Threat Boundaries](docs/SECURITY.md)
- [Deployment, DNS, Secrets & Rollback](docs/DEPLOYMENT.md)
