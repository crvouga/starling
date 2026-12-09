# Starling Architecture

Starling is a cloud-native, thread-first, agent-native IDE hosted on Cloudflare (`starling.codes` for the control plane, `*.preview.starling.codes` for isolated app previews). It uses a **2-Durable-Object Cloudflare architecture** (`UserDO` + `SandboxDO`), a **SQLite-to-SQLite reactive sync engine** replicating `UserDO` SQLite into each client's local SQLite WASM (OPFS) database, **Cloudflare Workers AI** exclusively for coding-agent inference, **Clerk + GitHub OAuth** for authentication, **Cloudflare R2** for durable sandbox checkpoints, and **Mockingbird** for hermetic service emulators.

---

## System Topology

```mermaid
flowchart LR
  subgraph Client["Browser (React 19 + HeroUI v3 + Clerk)"]
    UI["3-Pane SPA (Threads | Thread | Resources)"]
    SyncClient["useQuery / useMutation + StarlingSyncClient"]
    WasmDb["SQLite WASM Worker (opfs-sahpool)"]
    UI --> SyncClient
    SyncClient <--> WasmDb
  end

  SyncClient -->|"HTTPS + Clerk JWT (/api/sync/*)"| Worker["Cloudflare Worker (Hono Control Plane)"]
  SyncClient <-->|"WSS + Clerk JWT (/api/sync/ws)"| Worker
  BrowserTab["Separate Browser Tab"] -->|"HTTPS + Signed Preview Ticket (*.preview.starling.codes)"| Worker
  GitHub["GitHub API & Webhooks"] -->|"Signed URL + HMAC-SHA256 (/webhooks/github)"| Worker
  Worker <-->|"JWT Verification + Server-Side GitHub OAuth Token"| Clerk["Clerk (app_3NDv5ePG46m06SIFWzAEdUqx9oY)"]

  Worker --> UserDO["UserDO (Authoritative Per-User SQLite DO + Hibernating WS)"]
  Worker --> SandboxDO["SandboxDO (SQLite DO + Cloudflare Container)"]

  UserDO -->|"Native Binding (env.AI)"| WorkersAI["Cloudflare Workers AI (deepseek-v4-flash-0731)"]
  SandboxDO -->|"8-Step Verified Checkpoints"| R2["Cloudflare R2 (STORAGE)"]
  SandboxDO -->|"container.exec()"| Container["Single Sandbox Image (node:24-trixie-slim)"]

  subgraph Container["Disposable Sandbox Container (Untrusted)"]
    Shim["sandbox-shim 1.0.3"]
    Sup["sandbox-supervisor.mjs"]
    MB["Mockingbird Emulators (Postgres/Redis/AWS/Stripe/Resend)"]
    App["User App Processes"]
  end

  Container -->|"Egress Intercepted"| Outbound["Outbound WorkerEntrypoint"]
  Outbound -->|"HTTPS-Only GitHub Token Injection"| ExtAPI["github.com / api.github.com / registry.npmjs.org"]
```

---

## Layering & Hexagonal Boundaries

Enforced on every PR by [`scripts/arch-check.ts`](../scripts/arch-check.ts):

1. **`src/domain/`** — Pure, zero-I/O TypeScript core (only relative domain imports and `zod`). Contains deterministic thread lifecycle derivation (`deriveThreadLifecycle`), Workers AI model catalog & run limits (`ai-config.ts`), 7-state sandbox lifecycle & 8-step checkpoint state machine (`sandbox.ts`), resource canonicalization & destination URL resolution (`resources.ts`), `@`-directive parsing (`mentions.ts`), security primitives (`security.ts`), intent shortcuts (`intents.ts`), repository dependency discovery (`project-config.ts`), and 2026 Cloudflare cost estimation (`cost.ts`).
2. **`src/sync/`** — SQLite-to-SQLite reactive sync protocol shared between browser and server:
   - `schema.ts`: Identical `REPLICATED_SCHEMA_DDL`, explicit `REPLICATED_TABLES` allowlist, `PRIVATE_SERVER_TABLES`, `FORBIDDEN_REPLICATED_COLUMNS`, `assertTableReplicable`, and `sanitizeRowForReplication`.
   - `primitives.ts`: `defineQuery` and `defineMutation` contracts.
   - `queries.ts` & `mutations.ts`: Typed local SQLite queries (`getProfile`, `getThreads`, `getMessages`, `getResources`, `getThreadSnapshot`) and optimistic mutations (`createThread`, `sendMessage`, `interruptRun`, `resolveApproval`, `snoozeThread`, `unsnoozeThread`, `settleThread`, `reactivateThread`, `setResourceRole`, `removeResource`, `updatePreferences`).
   - `client-engine.ts`: Runtime-agnostic `LocalReplicaEngine` (runs in browser SQLite WASM and Node `node:sqlite` tests).
   - `sqlite-worker.ts`: Dedicated Web Worker hosting `@sqlite.org/sqlite-wasm` with `opfs-sahpool`.
   - `react.tsx`: `SyncProvider`, `useQuery`, `useMutation`, `useSyncStatus`, `useSyncClient`.
3. **`src/integrations/`** — External and platform protocol adapters:
   - `clerk/auth.ts`: Clerk JWT verification (`authenticateClerkRequest`), normalized identity resolution, server-side-only `getClerkGitHubOAuthToken`, and signed webhook URL generation/verification.
   - `workers-ai/agent.ts`: Exclusive Cloudflare Workers AI streaming agent loop (`runWorkersAiAgentTurn`), structured output helper (`runWorkersAiStructuredOutput`), deterministic context compactor (`compactConversationMessages`), and Zod-to-JSON-Schema tool schema builder.
   - `agent/tools.ts`: 25 orthogonal, Zod-validated, tenant-authorized agent tool primitives (`AgentToolRegistry`).
   - `github/`: Octokit REST client with typed authorization error classification (`GitHubAuthorizationError`) and pure webhook translator (`parseGitHubWebhookEvent`).
   - `mockingbird/client.ts`: Dynamic capability-discovering Emulator fleet client (`MockingbirdFleetClient`).
4. **`src/worker/`** — Cloudflare Workers runtime: Hono router (`app.ts`), control plane port (`control-plane.ts`), `UserDO` + `UserStore` (`durable-objects.ts`, `user-store.ts`), `SandboxDO` + `SandboxCore` (`durable-objects.ts`, `sandbox-core.ts`), `Outbound` credential broker, storage adapters (`storage.ts`), and Worker entrypoint (`index.ts`).
5. **`src/web/`** — React 19 + HeroUI v3 + Tailwind v4 SPA implementing the 3-pane zero-viewer workspace (`ThreadsPane`, `ThreadPane`, `ResourcesPane`, `CommandPalette`, `SettingsModal`).

---

## 2-Durable-Object Cloudflare Architecture

Starling deliberately avoids external databases, queues, or competing Cloudflare storage bindings (no D1, KV, Hyperdrive, Queues, Postgres, Redis, or Prisma in the control plane). All durable control-plane state lives in exactly **two** SQLite Durable Object classes plus R2:

### 1. `UserDO` (`src/worker/durable-objects.ts` & `src/worker/user-store.ts`)

Each authenticated Clerk user maps 1:1 to a single `UserDO` (`env.USERS.getByName(clerkUserId)`):

- **Authoritative Replicated Tables (9 tables)**: `user_profile`, `threads`, `messages`, `timeline_items`, `runs`, `queued_commands`, `approvals`, `resources`, `deliverables`.
- **Private Server-Only Tables (never replicated)**: `private_webhook_deliveries`, `private_active_sandboxes`, `private_usage_monthly`, `_server_revisions`, `_server_processed_mutations`.
- **Monotonic Revision Log & Idempotency**: Every authoritative state mutation runs in a single SQLite transaction, computes deterministic lifecycle state (`recomputeThreadLifecycleInSql`), records exact `SyncRowOp[]` diffs in `_server_revisions`, and deduplicates client retries via `_server_processed_mutations`.
- **Hibernating WebSocket Sync Hub**: Accepts browser connections via `ctx.acceptWebSocket(server)`, incurring $0 idle DO duration billing while broadcasting transactional revision patches and batched streaming token deltas.
- **Deterministic Alarms**: Schedules DO `alarm()` callbacks for `until_time` snooze wakes and blocking-resource staleness transitions.
- **Privileged Workers AI Agent Loop**: Executes `runWorkersAiAgentTurn` directly inside the Worker/DO control plane via `env.AI` (`ctx.waitUntil(...)`), completely isolated from untrusted sandbox containers.

### 2. `SandboxDO` (`src/worker/durable-objects.ts` & `src/worker/sandbox-core.ts`)

Each disposable execution sandbox maps 1:1 to a `SandboxDO` (`env.SANDBOXES.getByName(sandboxId)`):

- **7-State Lifecycle**: `uninitialized` -> `restoring` -> `ready` -> `running` -> `checkpointing` -> `sleeping` / `failed`.
- **Durable Mutation Leases**: Serializes concurrent writes and prevents sleeping during active runs unless forced.
- **Strict 8-Step Checkpoint-Before-Sleep Protocol**:
  1. `fence_mutations` — Reject new mutations/runs once checkpointing starts.
  2. `establish_boundary` — Quiesce Mockingbird Emulators (`POST /__admin/fleet/wait-until-idle`).
  3. `persist_repository` — Upload git bundle, uncommitted patch, and Cloudflare `DirectoryBackup` to tenant-scoped R2 (`STORAGE`).
  4. `persist_agent_session` — Persist non-secret resumable session metadata to R2.
  5. `export_mockingbird` — Export portable Emulator archive to R2.
  6. `persist_startup_config` — Save `/workspace/starling.json` to R2.
  7. `verify_checkpoint` — Verify every uploaded R2 object with `HEAD`, write SHA-256 `CheckpointManifest` to R2 and `SandboxDO` SQLite, and optionally capture a platform container snapshot as a warm cache.
  8. `stop_compute` — Call `container.destroy()` only after verification succeeds (billing drops to $0/hr). If any step fails, the sandbox enters `failed` rather than destroying uncheckpointed work.
- **R2 as Durable Source of Truth**: Tenant-scoped keys (`tenants/<userId>/<category>/...`) remain authoritative. Expiring platform container snapshots are used strictly as an optional warm accelerator (`canUsePlatformSnapshot` with a 60s safety margin); expired snapshots or crashes recover cleanly from verified R2 checkpoints and emit a `RecoveryReport`.

---

## SQLite-to-SQLite Reactive Sync Protocol

Starling eliminates frontend state/query libraries (`Redux`, `Zustand`, `TanStack Query`, `SWR`) in favor of a single local-first relational replica:

```mermaid
sequenceDiagram
  participant UI as React Component (useQuery/useMutation)
  participant W as SQLite WASM Worker (OPFS)
  participant API as Worker (/api/sync/*)
  participant DO as UserDO SQLite

  UI->>W: enqueueMutation (BEGIN IMMEDIATE)
  W-->>UI: Immediate optimistic UI update (<1ms)
  UI->>API: POST /api/sync/mutate (mutationId, name, input)
  API->>DO: executeSyncMutation (idempotent tx + rev++)
  DO-->>API: SyncPatch (rev, ops, ackedMutationId)
  DO-->>UI: WSS broadcast patch to all tabs/devices
  API-->>UI: HTTP 200 SyncPatch
  UI->>W: applyPatch (fast path OR deterministic rebase)
  W-->>UI: Notify subscribed tables -> useQuery re-evaluates
```

### Core Primitives

- **`defineQuery({ name, tables, run })`** ([`src/sync/primitives.ts`](../src/sync/primitives.ts)): Declares a pure SQL query against the replicated schema and the exact table dependencies that invalidate it.
- **`defineMutation({ name, inputSchema, tables, optimistic })`**: Declares a Zod-validated mutation with a deterministic optimistic SQL handler shared by both browser and server.
- **`useQuery(query, params, fallback)`** ([`src/sync/react.tsx`](../src/sync/react.tsx)): Executes off the main thread in `sqlite-worker.ts` and automatically re-runs whenever any listed table changes (locally or via server patch).
- **`useMutation(mutation)`**: Enqueues the mutation durably into `_sync_mutations`, applies its optimistic effect in one SQLite transaction, and submits it to `POST /api/sync/mutate`.

### Local Storage, Optimistic Rebase & Crash Recovery

- **Off-Main-Thread SQLite WASM + OPFS (`src/sync/sqlite-worker.ts`)**: Uses `@sqlite.org/sqlite-wasm` with `installOpfsSAHPoolVfs` for zero-COOP/COEP OPFS persistence. Uses `navigator.locks` to prevent multi-tab OPFS contention (secondary tabs fall back seamlessly to `:memory:` SQLite and coordinate via `BroadcastChannel("starling-sync-tabs")`).
- **Instant Cold Start**: If the persisted OPFS replica already contains synced rows (`lastRev > 0`), `StarlingSyncClient` surfaces cached threads immediately before the incremental `GET /api/sync/pull?sinceRev=N` delta completes.
- **Deterministic Optimistic Rebase (`LocalReplicaEngine`)**: Authoritative server state is mirrored in `_sync_base_rows`. When an authoritative `SyncPatch` arrives while local unacknowledged mutations remain in `_sync_mutations`, `LocalReplicaEngine` updates `_sync_base_rows`, removes any acknowledged `mutationId`, rebuilds materialized tables from `_sync_base_rows`, and replays remaining pending mutations in `seq` order. A `4xx` server rejection removes only the rejected mutation and rebases cleanly without losing sibling edits.
- **Offline, Crash & Corruption Recovery**:
  - Pending mutations survive tab refreshes, crashes, and transient `5xx`/network outages in `_sync_mutations` and replay idempotently on reconnect.
  - Missing revision gaps (`patch.rev > lastRev + 1`) automatically trigger `GET /api/sync/pull` or full snapshot resync (`GET /api/sync/snapshot`).
  - `PRAGMA quick_check` runs on OPFS open; corrupted local files are wiped and re-bootstrapped automatically from `UserDO`.
  - User switches or logout wipe the local OPFS pool and broadcast `"logout"` / `"auth_changed"` across tabs.
- **High-Frequency Streaming Overlay**: Workers AI token deltas are batched every ~50ms over WebSocket (`stream_delta`) and overlaid in memory in `sqlite-worker.ts` so live typing stays smooth without churning SQLite writes; once the final assistant message commits as a transactional `SyncPatch`, the overlay clears automatically.
- **Mechanical Replication Boundary**: `REPLICATED_TABLES`, `PRIVATE_SERVER_TABLES`, `FORBIDDEN_REPLICATED_COLUMNS`, `assertTableReplicable`, and `sanitizeRowForReplication` ([`src/sync/schema.ts`](../src/sync/schema.ts)) enforce that private server tables and secret column names can never be serialized into snapshots or patches.

---

## Cloudflare Workers AI Exclusive Inference

Starling runs **exclusively** on Cloudflare Workers AI (`env.AI` binding) with zero external AI coding agent runtimes, zero external AI SDKs, and zero user-supplied third-party API keys.

### Model Selection (`src/domain/ai-config.ts`)

Starling configures a single centrally upgradeable default model (`DEFAULT_WORKERS_AI_MODEL` in [`src/domain/ai-config.ts`](../src/domain/ai-config.ts), overridable via `WORKERS_AI_MODEL` in `wrangler.jsonc` or per-message `@model:` directive) rather than complex multi-model routers or fallback chains:

| Model ID | Display Name | Context Window | Input ($/1M) | Cached Input ($/1M) | Output ($/1M) | Tool Calling | Prefix Caching | Selection Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **`@cf/deepseek-ai/deepseek-v4-flash-0731`** *(Default)* | DeepSeek V4 Flash (Workers AI) | 1,048,576 | $0.30 | $0.006 | $1.20 | Yes | Yes | **Selected default**: 1M context, native tool calling + streaming + reasoning effort, prefix caching via `x-session-affinity`, lowest cost per completed multi-step coding task. |
| `@cf/zai-org/glm-5.3-flash` | GLM-5.3 Flash | 1,000,000 | $1.40 | $0.14 | $4.40 | Yes | Yes | Strong agentic coding and tool calling, ~4x higher token cost than DeepSeek V4 Flash. |
| `@cf/moonshotai/kimi-k2.7-code` | Kimi K2.7 Code | 256,000 | $1.50 | $0.15 | $4.50 | Yes | Yes | Specialized coding model with fixed always-on reasoning; higher cost tier. |
| `@cf/openai/gpt-oss-120b` | GPT-OSS 120B | 128,000 | $0.35 | $0.035 | $0.75 | Yes | No | Strong open-weight reasoning model, smaller 128K context window. |
| `@cf/qwen/qwen3-30b-a3b-fp8` | Qwen3 30B A3B FP8 | 32,768 | $0.0509 | $0.01 | $0.335 | Yes | No | Ultra-low cost MoE model, smaller context window for complex multi-file coding. |

### Agent Loop Guarantees (`src/integrations/workers-ai/agent.ts`)

- **Prefix Caching**: Passes `extraHeaders: { "x-session-affinity": threadId }` alongside the stable `STARLING_SYSTEM_PROMPT` prefix to maximize KV prefix cache hits ($0.006/1M cached input).
- **Deterministic Context Compaction**: `compactConversationMessages` truncates individual tool outputs above `8,000` chars and condenses older turns once estimated context exceeds `24,000` tokens while keeping the system prefix and most recent `8` messages intact. Complete transcripts always remain persisted in `UserDO` SQLite.
- **Hard Server-Side Quotas**: Checked strictly outside the model loop before every inference step (`WORKERS_AI_RUN_LIMITS`: `maxStepsPerRun: 12`, `maxOutputTokensPerStep: 4,096`, `maxTotalTokensPerRun: 64,000`, plus per-user monthly budget caps in `checkInferenceQuota`).
- **Reasoning Effort Mapping**: `mapReasoningEffortToWorkersAi` maps Starling's `low | medium | high | xhigh` effort directive to Workers AI `low | high | max`.
- **Structured Outputs**: `runWorkersAiStructuredOutput` uses native `response_format: { type: "json_schema", strict: true }` validated by Zod.

---

## Single Versioned Sandbox Image & Emulators

Defined in [`container/Dockerfile`](../container/Dockerfile) and built by Wrangler:

- **Base Image**: `node:24-trixie-slim` with `COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim`.
- **Pre-Installed Toolchain**: `bash`, `ca-certificates`, `curl`, `git`, `jq`, `python3`, `ripgrep`, `pnpm`. Zero external AI coding-agent CLIs are installed in the sandbox.
- **Pre-Installed Mockingbird Emulators** (`/opt/starling/mockingbird`, symlinked at `/usr/local/bin/mockingbird-fleet`): `@crvouga/mockingbird-fleet` plus verified emulators for `postgres`, `redis`, `aws`, `stripe`, and `resend`, exposing stable URLs for hermetic development and testing.
- **Supervisor (`container/sandbox-supervisor.mjs`)**: Zero-dependency Node ESM supervisor invoked via `container.exec()` managing background app processes, Emulator fleet lifecycle/export/import, and git bundle+patch capture/restore with strict secret redaction.
- **Dependency Discovery (`src/domain/project-config.ts`)**: `discoverProjectEnvironment` reads `package.json` and `.env.example` to generate portable `mockingbird.json` and `starling.json`. Unsupported dependencies (e.g., MongoDB, Kafka) return explicit compatibility errors and never silently fall back to production services.

---

## Zero-Viewer Browser-Tab Resource Model

Starling intentionally avoids embedded viewers inside the IDE:

- `ResourcesPane` ([`src/web/components/ResourcesPane.tsx`](../src/web/components/ResourcesPane.tsx)) renders a compact, live-synced list of associated resources with state chips and a contextual action menu (`Open in new tab`, `Require for settlement` / `Make informational`, `Ask agent to fix`, `Checkpoint & sleep`, `Reset emulator`, `Remove from thread`).
- Clicking any resource link resolves its destination via `resolveResourceDestinationUrl` ([`src/domain/resources.ts`](../src/domain/resources.ts)) and opens it in a new browser tab (`target="_blank" rel="noopener noreferrer"`):
  - GitHub repos, branches, PRs, issues, checks, and releases open directly on GitHub.
  - Previews open directly on `<sandboxId>-<port>.preview.starling.codes` with a signed preview ticket.
  - Emulators open their Mockingbird dashboard URL.
  - Workspace files, artifacts, and sandbox logs open on `/resources/:threadId/:resourceId`, served with strict CSP (`default-src 'none'; style-src 'unsafe-inline'`).

---

## Agent-Native Primitives & Repository-Owned Configuration

Starling follows the invariant: **build primitives, not workflows; persist configuration in repositories, not proprietary databases.**

- **25 Composable Tool Primitives (`src/integrations/agent/tools.ts`)**: Zod-validated, tenant-authorized primitives across five fundamental domains:
  - **Execution (7)**: `exec_command`, `process_start`, `process_stop`, `process_logs`, `fs_read`, `fs_write`, `sandbox_provision`
  - **Threads (3)**: `thread_create_child`, `thread_send`, `thread_status`
  - **Resources (3)**: `resource_associate`, `resource_inspect`, `resource_remove`
  - **GitHub (10)**: `github_repos`, `github_clone`, `github_inspect`, `github_pr_create`, `github_repo_create`, `github_branch_create`, `github_issue_manage`, `github_workflow_runs`, `github_webhooks`, `github_deployments`
  - **Emulator (2)**: `mockingbird_discover`, `mockingbird_fleet_control`
- **Intent-Driven UI (`src/domain/intents.ts`)**: Shortcuts (`Add Emulator`, `Add Script`, `Start Preview`, `Configure CI`, `Run Tests`, `Configure Deployment`, etc.) compose visible user messages into the active **Thread** rather than hidden configuration wizards.
- **Repository Portability**: Capabilities live in standard repository files (`package.json`, `mockingbird.json`, `.github/workflows/`, `.env.example`, `wrangler.jsonc`), keeping every repository 100% portable outside Starling.
- **Deterministic Boundaries**: Thread navigation, lifecycle derivation (`deriveThreadLifecycle`), authorization, quotas, webhook HMAC verification, and sandbox checkpointing always execute deterministically—never via an LLM.

---

## UI System & Optional HeroUI Pro Licensing

- All UI surfaces consume semantic Tailwind v4 + HeroUI v3 design tokens in [`src/web/styles/theme.css`](../src/web/styles/theme.css); raw hex/rgb/hsl color literals outside `theme.css` fail `npm run arch:check`.
- [`vite.config.ts`](../vite.config.ts) resolves `#ui-kit` at build time:
  - **HeroUI Pro (`src/web/ui/pro-kit.tsx`)**: Enabled automatically when licensed `@heroui-pro/react` (optional dependency) is authenticated via `npx heroui-pro login` or `HEROUI_AUTH_TOKEN`.
  - **HeroUI OSS (`src/web/ui/oss-kit.tsx`)**: License-clean automatic fallback composing MIT-licensed `@heroui/react` primitives when Pro credentials are absent.
