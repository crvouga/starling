# Starling

Cloud-native, thread-first, agent-native IDE built on **Cloudflare Workers**, **Cloudflare Workers AI**, **SQLite Durable Objects** (`UserDO`, `SandboxDO`), **Local SQLite WASM (OPFS)** reactive sync, **Cloudflare Sandboxes**, **Cloudflare R2**, **Clerk + GitHub OAuth**, and **Mockingbird Emulators**.

> **Threads are where work happens. Resources are what work involves.**

---

## 3-Step Onboarding

1. **Sign in with GitHub** — Single sign-in via Clerk (`app_3NDv5ePG46m06SIFWzAEdUqx9oY`) authenticates your session and authorizes GitHub access (`repo`, `workflow`, `read:org`, `read:user`, `user:email`). Zero API keys to paste.
2. **Create a thread** — Click **+** (or press `⌘⇧N`) and optionally attach stateful resources inline (`@repo:owner/name`, `@pr:owner/name#12`, `@issue:owner/name#7`, `@file:src/app.ts`, `@emulator:postgres`, `@url:https://...`).
3. **Send a message** — Built-in **Cloudflare Workers AI** (`@cf/deepseek-ai/deepseek-v4-flash-0731`) begins working immediately with live streaming, deterministic thread status tracking, and resources that open directly in browser tabs.

---

## Quickstart (Localhost)

Requires **Node.js `>= 22.12`** (verified on Node 24 and 26).

```bash
npm install
npm run Localhost
```

Open `http://127.0.0.1:8787` and sign in via **Localhost Dev Mode** (or pull Clerk development keys locally with `npx -y clerk@latest link --app app_3NDv5ePG46m06SIFWzAEdUqx9oY && npx -y clerk@latest env pull`).

- **HeroUI Pro (optional)**: `@heroui-pro/react` is an optional dependency. If you hold a license, authenticate via `npx heroui-pro login` (or `HEROUI_AUTH_TOKEN`) before `npm install`; otherwise [`vite.config.ts`](vite.config.ts) automatically uses the MIT-licensed HeroUI v3 OSS kit ([`src/web/ui/oss-kit.tsx`](src/web/ui/oss-kit.tsx)).
- **Built-in AI**: Starling runs exclusively on Cloudflare Workers AI—no third-party AI SDKs or user-supplied API keys are required.

---

## Keyboard-First IDE

Every workspace action is reachable without a mouse, and every shortcut is discoverable on screen:

- **Hold `⌘` (macOS) / `Ctrl` (Windows, Linux) or `Alt` for ~⅓ s** — shortcut badges appear on top of every control; release (or press any key) to hide them. Right-click the status-bar hint to pin them on permanently, or run *Always show shortcut hints* from `⌘K`.
- **`?` or `⌘/`** — full cheat sheet, generated from the same catalog ([`src/web/keyboard/catalog.ts`](src/web/keyboard/catalog.ts)) that drives the key dispatcher, so it cannot drift.
- **Status bar** — contextual keys for whichever pane has focus (Threads, Conversation, Composer, Resources).
- **Right-click / `M` / Menu key / `Shift+F10`** — context menus on threads, resources, sections, messages, the conversation background and the top bar; menus support arrow keys, `→`/`←` for submenus, single-key hotkeys, and `Esc`.

| Keys | Action |
| --- | --- |
| `⌘K` · `⌘P` / `/` | Command palette · go to thread |
| `⌥1` / `⌥2` / `⌥3` (or `G T` / `G C` / `G R`) | Focus Threads / composer / Resources |
| `⌥↑` `⌥↓` (or `[` `]`) | Previous / next thread, from anywhere (even while typing) |
| `G A` | Next thread needing Attention |
| `⌘⇧N` / `C` | New thread |
| `⌘⇧E` / `E` | Settle or reopen · `⌘⇧H` / `S` snooze or wake |
| `⌘⇧X` · `⌥Y` / `⌥N` | Stop run · approve / deny the pending request |
| `⌘B` · `⌘.` · `⌘\` | Toggle Threads · Resources · Zen mode (hide both) |
| `Enter` / `⌘Enter` / `Esc` (composer) | Send or queue · steer · leave composer for the conversation |
| `↑↓` / `J K`, `Home` `End`, `Enter`, `Space`, `E`, `S`, `R`, `A`, `M` | Inside the Threads and Resources lists |

On macOS `mod` is `⌘` and `alt` is `⌥`; elsewhere they are `Ctrl` and `Alt`. Bare-key shortcuts (`C`, `E`, `G T`, `[`, …) only fire when you are not typing in a text field and no dialog or menu is open. Only one row per list is in the Tab order, so `Tab` hops between panes instead of walking every thread.

---

## Architecture Summary

- **Frontend (`src/web/`, `src/sync/`)**: React 19 + HeroUI v3 + Tailwind v4 SPA backed by an off-main-thread **SQLite WASM (`@sqlite.org/sqlite-wasm` OPFS)** replica synchronized with `UserDO` via `defineQuery`, `defineMutation`, `useQuery`, and `useMutation`—zero Redux, Zustand, or TanStack Query.
- **2-DO Control Plane (`src/worker/`)**: Hono router + Clerk JWT verification backed by exactly two SQLite Durable Object classes and R2 (no D1, KV, Queues, or external databases):
  - **`UserDO`**: Authoritative per-user SQLite store (9 replicated tables + server-private tables), monotonic revision log, Hibernating WebSocket sync hub ($0 idle duration), deterministic lifecycle alarms, and the privileged Cloudflare Workers AI coding agent loop.
  - **`SandboxDO`**: 7-state disposable Cloudflare Container lifecycle, durable mutation leases, and verified 8-step checkpoint-before-sleep persistence into tenant-scoped R2 (`STORAGE`), sleeping to $0/hr when idle.
- **Cloudflare Workers AI Exclusive (`src/domain/ai-config.ts`, `src/integrations/workers-ai/agent.ts`)**: Single centrally configurable default model (`@cf/deepseek-ai/deepseek-v4-flash-0731`), prefix caching (`x-session-affinity`), deterministic context compaction, and hard server-side step/token/budget caps.
- **Zero-Viewer Browser-Tab Model**: Clicking any associated resource opens its native destination directly in a new browser tab (GitHub, isolated `*.preview.starling.codes` signed preview, Mockingbird Emulator dashboard, or CSP-hardened `/resources/:threadId/:resourceId`).
- **Clerk Auth & Credential Isolation (`src/integrations/clerk/auth.ts`, `Outbound`)**: GitHub OAuth tokens are fetched exclusively server-side from Clerk (`getUserOauthAccessToken`) and injected only over HTTPS at the `Outbound` WorkerEntrypoint—never exposed to browsers, SQLite replicas, agent prompts, logs, or sandboxes.
- **Hermetic Emulators (`container/Dockerfile`)**: Pre-installed Mockingbird fleet (`postgres`, `redis`, `aws`, `stripe`, `resend`) exposing stable URLs so repositories develop and test cleanly without touching production infrastructure.

---

## Canonical Vocabulary

Starling uses a 3-pane mental model (**Threads**, **Thread**, **Resources**) and four deterministically derived thread statuses (`deriveThreadLifecycle` in [`src/domain/lifecycle.ts`](src/domain/lifecycle.ts)):

- **Attention** — Needs human attention now (approval, clarification, failure, review, or stale resource; highlighted in blue).
- **Working** — Autonomous work in progress (active agent run, queued commands, pending CI/auto-merge).
- **Snoozed** — Deferred until a scheduled time or external webhook event.
- **Settled** — All blocking obligations resolved (auto-settled) or explicitly acknowledged (manually settled); reactivates automatically if a blocking resource reopens.

See [`docs/GLOSSARY.md`](docs/GLOSSARY.md) for the complete canonical vocabulary.

---

## Verification Commands

```bash
npm run arch:check   # Static architecture, boundary, color token, auth & vocabulary checks
npm run check        # Strict TypeScript typecheck (tsc --noEmit)
npm test             # Vitest unit, sync, domain, security & property-based tests
npm run build        # Vite production bundle build
npm run verify       # Full verification suite: arch:check + check + test + build
npm run test:e2e     # Playwright Desktop (1440x900) & Mobile (390x844) E2E tests
npm run demo:test    # Commerce demo integration tests
npm run bench        # Performance benchmarks
```

---

## Documentation

- [Canonical Product Glossary](docs/GLOSSARY.md)
- [System Architecture](docs/ARCHITECTURE.md)
- [Security Model & Threat Boundaries](docs/SECURITY.md)
- [Deployment, Clerk Setup, Secrets & Rollback](docs/DEPLOYMENT.md)
