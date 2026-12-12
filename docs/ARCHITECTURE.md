# Starling Architecture

Starling is a workspace for agents on Cloudflare. Desktop keeps three panes visible (**Threads | Thread | Resources**). Resource views can expand to fill the workspace. Small screens switch between the conversation and resource views. Threads have four statuses (**Attention, Working, Snoozed, Settled**). Everything below the UI is built from the smallest set of primitives that satisfies it:

- **Two app-owned Durable Object types**: `User` (the per-user relational database) and `Thread` (one conversation each). A third class, `ComputeHost`, is the Cloudflare Containers host for managed sandboxes; it owns no application data.
- **One browser database**: a reactive SQLite (WASM, OPFS) replica per user, fed by one sync protocol with independent per-source revisions.
- **Logical sandboxes** (one per thread, lazily provisioned) that run on one of exactly two interchangeable compute backends.
- **Portable checkpoints** in R2 that let a sandbox move between any two machines.

`npm run arch:check` mechanically enforces the structural rules (see [Enforced invariants](#enforced-invariants)).

---

## Ownership

| Concern | Owner | Notes |
| --- | --- | --- |
| Threads, hierarchy, lifecycle/status, snooze | `User` | Relational source of truth; status derived deterministically from thread + resource state (no LLM). |
| Resources and associations, deliverables | `User` | Resolution of `@`-mentions and webhook state merges live here. |
| Sandboxes (logical), machines, leases, checkpoint refs | `User` | Scheduling and fencing authority. |
| Preferences, usage, monthly budget, concurrency limits | `User` | Spend is reserved here **before** inference or compute is allocated. |
| Automation credentials, enrollment tokens, pending ops | `User` | Hashes only; secrets are shown once. |
| Messages, tool calls/timeline, runs, approvals, queued commands | `Thread` | Plus agent context/compaction, execution history, cancellation/recovery, token streaming. |
| Agent loop, token streaming | `Thread` | `User` never runs an agent loop or a token stream (enforced by `arch:check`). |
| Physical compute (containers) | `ComputeHost` or a user machine | Holds no application state; identity is the logical sandbox id. |
| Checkpoint bytes | R2 (`STORAGE`) | Tenant-prefixed keys; content-addressed layers. |

Source layout:

| Path | Role |
| --- | --- |
| `src/domain/` | Pure types and rules (lifecycle, scheduling `selectCompute`, cost, checkpoint format, security, the User↔Thread op protocol). No I/O. |
| `src/worker/user-runtime.ts`, `user-store.ts` | Host-agnostic User DO logic over a SQL port. |
| `src/worker/thread-runtime.ts`, `thread-store.ts`, `agent-runtime.ts`, `sandbox-session.ts` | Host-agnostic Thread DO logic, the agent tool registry, and the lease/checkpoint-aware sandbox session. |
| `src/worker/user.ts`, `thread.ts`, `compute-host.ts`, `index.ts`, `app.ts` | Thin Cloudflare adapters (DO classes, Hono routes, preview/webhook entry). |
| `src/compute/` | The execution port, the Cloudflare and OpenSandbox backends, bounded-output helpers. |
| `src/sync/` | Schema allowlists, typed queries/mutations, the replica engine, SQLite WASM worker, React hooks. |
| `src/local/` | `World`: an in-process harness that runs the production runtimes over `node:sqlite`, in-memory R2, per-environment temp dirs, a scripted AI and a virtual clock. Used by tests, benchmarks and local development. |

The runtimes take every host capability as a port (SQL, R2, clock, alarms, AI, GitHub, compute `connect`, peer-object stubs), so the Durable Object classes are adapters and the same logic runs unchanged in `World`.

---

## Topology

```mermaid
flowchart LR
  Browser["Browser: React + SQLite WASM replica"] -->|"HTTPS + WS (Clerk JWT)"| Worker["Worker (Hono)"]
  Tab["Resource / preview tab"] -->|"signed ticket"| Worker
  GH["GitHub webhooks"] --> Worker
  Auto["External automation (bearer)"] --> Worker
  Worker --> User
  Worker --> Thread
  Thread <-->|"idempotent ops / commands"| User
  Thread -->|"env.AI"| AI["Workers AI"]
  Thread -->|"ExecutionPort"| CH["ComputeHost container"]
  Thread -->|"ExecutionPort via Tunnel + Access"| M["User machine (OpenSandbox)"]
  Thread --> R2[("R2: checkpoints")]
```

There is one deployment: a single Worker (`starling`, plus `starling-staging`) with the bindings `USERS`, `THREADS`, `COMPUTE`, `STORAGE`, `AI`. No D1, KV, Queues or Hyperdrive.

---

## Browser navigation and continuity

Threads and Resources remain the only work concepts. The right pane shows associated resources or the open item. The agent can list and inspect the current thread’s associations. Uploaded and published files use tenant-scoped R2 storage. Spreadsheet previews run in a dedicated worker. `ResourceBrowser` owns tab chrome, `ResourcesPane` owns the list, and `ResourceViewer` remains the only iframe boundary. Authenticated standalone resources render workspace folders and text files, supervised process logs, emulator status or persisted command output. File reads use the owning user’s existing compute assignment, enforce the workspace boundary, and cap output at 256 KiB; browsing never acquires a lease. Untrusted content is escaped under a restrictive CSP.

`workspace-location.ts` defines shareable thread/resource URLs; the React hook mirrors browser history without fetching domain data outside the replica. `workspace-state.ts` stores unsent drafts per user in local storage; send mutations retain the existing durable SQLite queue. Startup disables submission until the replica is ready. Reconnect restores previously unopened conversations, including revision-zero empty threads, and clears their stale offline errors.

## Browser sync

The browser keeps **one** SQLite database per user. It is not a cache in front of a second store: UI state comes from typed queries over it (`useQuery`) and changes go through typed mutations (`useMutation`); there are no other client stores.

- **Sources.** Rows belong to a source: `user` (`user_profile`, `threads`, `resources`, `deliverables`, `sandboxes`, `machines`; served by `User`) or `thread:<id>` (`messages`, `timeline_items`, `runs`, `queued_commands`, `approvals`; served by that `Thread` Durable Object). Each source has its own monotonic revision (`rev:user`, `rev:thread:<id>`), so threads advance independently and never serialize on the User DO.
- **Startup.** The client opens the `user` source only. A thread source is subscribed on demand when a thread is opened (`useThreadSubscription`) and unsubscribed when it is not needed; conversations are never bulk-downloaded.
- **Protocol.** `GET /api/sync/user/{snapshot,pull,ws}` and `GET /api/sync/threads/:id/{snapshot,pull,ws}`. Patches are row diffs against a revision; `pull(sinceRev)` returns incremental patches when the server still has the range and a snapshot otherwise. The WebSocket is hibernating, so an idle connection costs nothing. Streaming assistant text is sent as ephemeral `stream_delta` frames (batched, about every 50 ms) that never touch SQLite; only the final message is a row.
- **Mutations.** `POST /api/sync/mutate` (or over the socket) with `mutationId`, `name`, `input`. Each mutation declares its target source (`mutationTarget`); the Worker routes it to the owning DO, which applies it idempotently (`_server_processed_mutations`) and returns the patch.
- **Optimistic transactions.** The client applies the mutation locally, stores it in `_sync_mutations` (a durable pending queue that survives reload), and keeps authoritative rows in `_sync_base_rows`. When a patch arrives it updates the base rows, drops acknowledged mutations and **rebases**: rebuilds materialized tables from base rows and replays the remaining pending mutations in order. A rejected mutation is removed alone; siblings survive.
- **Multi-tab.** The tab that wins the exclusive OPFS lock persists the replica; other tabs fall back to an in-memory replica of the same sources and are told about new revisions over a `BroadcastChannel`. Sign-out wipes the persisted replica and signals every tab.
- **Privacy boundary.** `REPLICATED_TABLES`, `PRIVATE_SERVER_TABLES` and `FORBIDDEN_REPLICATED_COLUMNS` in `src/sync/schema.ts` mechanically keep server-private tables (leases, checkpoints, secrets, outboxes, usage ledgers) and credential columns off the wire.

---

## User DO ↔ Thread DO protocol

There are no cross-object transactions. Both directions use narrow typed messages (`src/domain/ops.ts`), each **idempotent by `opId`** (the receiver records the outcome and replays it on duplicates) and **delivered at-least-once from a durable outbox** with exponential backoff until acknowledged. There is no generic workflow engine.

**Thread → User ops** (`ThreadToUserOp`): `reserve_run`, `settle_run`, `report_state` (carries a monotonic `stateSeq`, so a reordered retry cannot regress status), `set_title`, `associate_resource`, `remove_resource`, `create_child_thread`, `send_to_thread`, `acquire_lease`, `renew_lease`, `commit_checkpoint`, `release_lease`, `ack_fenced_environment`.

**User → Thread commands** (`UserToThreadCommand`): `deliver_message` (automation, webhook, parent thread), `interrupt`, `lease_fenced`, and `import_legacy` (one-time cutover from the earlier single-DO layout).

Ops that need an answer before the thread can proceed (`acquire_lease`, `renew_lease`, `commit_checkpoint`, `reserve_run`, `send_to_thread`, `create_child_thread`) are sent directly and their failure is surfaced to the caller (a run whose spend cannot be reserved fails rather than proceeding). Everything else is written to the thread's durable outbox first, then sent; a failed send is retried by the outbox with backoff. Because a thread keeps running when the User DO is briefly unreachable, a thread's own history is always consistent and only the *metadata* (status, resources, billing) catches up.

Typical flow for `sendMessage`: the browser's mutation lands in the Thread DO (message + run row, one SQLite transaction) → the runner calls `reserve_run` (denied ⇒ the run fails **before any inference** with a budget/concurrency code) → tokens stream to subscribers → on completion the run and a `settle_run` (token counts) are committed and `report_state` updates the thread's status in the User DO, which re-derives `Attention/Working/Snoozed/Settled`.

Hierarchy and resource resolution are User DO concerns: a child thread is created by `create_child_thread`, and `send_to_thread` resolves the target in the User DO and delivers a `deliver_message` command to the target's Thread DO. Sub-agents close the loop: when a child thread finishes a run (completed or failed), its Thread DO sends the result back to the parent through the same durable path (`send_to_thread` with `origin: "child_thread"`), wrapped in a `<sub_agent_result>` message, and the parent agent continues from there — no polling.

---

## Logical sandboxes and compute

A **sandbox** is a logical identity (`sbx-…`, DNS-safe) created for a thread only when something first needs execution. A thread that only reasons never allocates a sandbox, a lease or a container. Threads, resources and preview URLs reference only the logical id; the physical environment is `${sandboxId}-g${generation}` and changes on every new lease.

**Two backends behind one interface** (`src/compute/port.ts`, `execution-port.ts`): `RawExecutionPort` is the small primitive set a backend implements (create/destroy environment, exec, read/write file, fetch a port) and `createExecutionPort` layers the canonical operations (bounded output, workspace path mapping, process supervision, checkpoint capture/restore) on top. Agents only see `ExecutionPort`.

| Backend | Where | Reached via |
| --- | --- | --- |
| `cloudflare` | Managed Cloudflare Sandboxes (`ComputeHost` container DO, scheduled by the DO) | DO RPC for execution; DO `fetch` for previews |
| `opensandbox` | The user's machine, running OpenSandbox | Cloudflare Tunnel hostname, protected by Access service token + a per-machine API key |

### Scheduling (User DO)

`selectCompute` (`src/domain/compute.ts`) is intentionally tiny: filter machines to `online`, runtime-contract-compatible and under `maxConcurrent`; prefer the last machine used, then matching CPU arch, then most free capacity; otherwise fall back to cloud only if the preference and spending authorization allow it.

| Preference | Behavior |
| --- | --- |
| `automatic` (default) | Own machine if one is usable, else managed cloud (subject to limits). |
| `cloud_only` | Never uses machines. |
| `own_machines_only` | Never allocates cloud compute; fails with `NO_COMPATIBLE_MACHINE` if none is usable. |

Cloud placement is gated by the per-user concurrent-sandbox limit and the monthly budget (`CLOUD_NOT_AUTHORIZED`). Preference changes apply at the next lease renewal or placement (`PREFERENCE_CHANGED` on renewal makes the holder checkpoint and release).

### Leases and fencing

Exactly one valid lease exists per logical sandbox. A lease carries a monotonically increasing **generation** (the fencing token) and expires after `LEASE_TTL_MS` (10 minutes) unless renewed.

- `acquire_lease` is idempotent by `opId`; it reuses a valid lease when the user's preference still permits its backend, and otherwise increments the generation and returns the latest committed checkpoint to restore.
- `commit_checkpoint` is accepted only for the **current generation** while the lease is `active` (or `expired` but not yet superseded); stale, fenced or released generations are denied, so a zombie holder can never overwrite newer state.
- An **expired lease is not proof that compute stopped.** On expiry the User DO marks the lease expired, finalizes metering, and records the old environment in a fenced-environment list; the next grant tells its holder to destroy those environments, and a `lease_fenced` command asks the old holder to drop its session. 
- Revoking a machine fences every lease on it, deletes its secrets and queues `lease_fenced` commands.
- If a holder cannot reach its compute it reports `release_lease(reason: "unreachable")`; a machine is then marked `offline` and the scheduler places the sandbox elsewhere (restoring from the last checkpoint).

### Zero idle compute

Nothing polls and nothing heartbeats. The only timers are Durable Object alarms, armed for a concrete deadline: lease expiry, outbox retry, snooze wake, and (while a run is active) a 60-second orphan watchdog. After the last activity the thread's alarm fires at `idleReleaseMs` (default 10 minutes, `DEFAULT_INACTIVITY_TIMEOUT_MS`), checkpoints if dirty, releases the lease and destroys the environment. A sleeping sandbox consumes no compute, and DOs hibernate. Cloud lease time is metered by duration at release/expiry.

---

## Checkpoints (`src/domain/checkpoint.ts`)

Format v1 is provider-independent: a JSON **manifest** in R2 plus content-addressed **layers**.

- Captured: the repository including `.git` and uncommitted/untracked-but-not-ignored changes, other workspace files, the Mockingbird emulator archive, and the startup configuration (process name/command/cwd/port) to restart after restore.
- Never captured: OS files, image contents, reconstructible dependency/build/cache directories (`node_modules`, `.cache`, `dist`, `target`, …, see `CHECKPOINT_EXCLUDED_DIRS`), temp files, process memory. There is no live migration.
- Layers are gzip tarballs holding only files changed since the parent checkpoint (`diffFileIndex`); unchanged files are never re-uploaded. The manifest lists every file with its layer; chain length is bounded (`maxLayerChain`).
- Keys: `tenants/<user>/checkpoints/<sandbox>/<generation>-<seq>.json` and `tenants/<user>/caches/cas/<sha256>`; content addressing dedupes only within one user's data.
- Restore works across cloud↔cloud, cloud↔machine and machine↔machine because the manifest records only workspace content and the runtime contract version and CPU arch, never provider details. Manifests are validated on read (`parseCheckpointManifest`: version, safe relative paths, digests, layer references).
- Limits: 50,000 files, 50 MiB per file, 512 MiB total.

A checkpoint is taken at the end of a turn when the workspace is dirty, before an idle release, and on a user "checkpoint & sleep"; it is committed to the User DO with `commit_checkpoint` (fenced as above). If the pre-release checkpoint fails, the environment is left running (bounded by its lease TTL) rather than destroying uncheckpointed work. The User DO keeps the latest 3 checkpoints per sandbox; on each commit the session deletes the superseded manifests and any layers no retained manifest references. A daily cron removes `artifacts/` objects older than 30 days.

---

## Previews

A preview is just another resource of the thread's sandbox. URLs name the **logical** sandbox: `https://<sandboxId>-<port>-<PREVIEW_DOMAIN>/`. On each request the Worker resolves the sandbox's *current* assignment through the User DO and forwards over the execution port (HTTP and WebSocket upgrades, so HMR works), so the URL is stable across relocation between machines or clouds. A sandbox with no active lease answers `503` and does **not** allocate compute. Each preview has its own origin; the IDE shows it in a sandboxed Resource Viewer `<iframe>` (one per open resource view in the workspace) or in a separate browser tab, so preview JavaScript never runs on the IDE origin.

Authentication: `POST /api/threads/:id/preview` (Clerk-authenticated) returns a URL carrying an HMAC ticket scoped to `(userId, sandboxId, port, expiry)`. The preview host exchanges it for a host-only `HttpOnly; Secure` cookie and strips it from the URL; the ticket is never forwarded into the sandbox.

Starting a named process with a port associates its preview resource automatically, without storing a signed URL. Stopping the process updates that resource's state. Managed previews use the ComputeHost's HTTP `fetch` handler: a WebSocket upgrade response cannot be serialized through RPC. The adapter supplies the target port as internal metadata, which the host removes before forwarding the request.

---

## Agent runtime

Workers AI (`env.AI`, default `@cf/deepseek-ai/deepseek-v4.1-flash-1017`) is the built-in model provider.

**User model endpoints.** A user can add OpenAI-compatible endpoints in Settings → Models. The data is stored in two places:
- The `model_endpoints` table in the `User` DO, which replicates. It holds the name, base URL, enabled models and last check result.
- `private_model_endpoint_keys`, which never replicates. It holds the API key, sealed with AES-GCM under `STARLING_VAULT_KEY` and bound to `(user, endpoint)`.

A thread whose model is `endpoint:<id>/<model>` works like this:
- At run start, after `reserve_run`, the `Thread` DO asks the `User` DO to `resolveModelEndpoint`. This returns the base URL and the decrypted key over DO RPC, and the key is never persisted elsewhere.
- The `Thread` DO then drives the same agent loop through `createModelEndpointBinding` (`src/integrations/model-endpoint/client.ts`).
- The run makes no Workers AI fallback, and its Starling cost is $0.

The client rejects the following:
- non-HTTPS URLs, and private, reserved or local addresses;
- redirects;
- slow headers and idle streams;
- oversized bodies, malformed or truncated streams, and empty answers.

Each failure becomes a classified `ModelEndpointError`. Rate limits, 5xx responses and dropped connections are marked retryable, and the loop retries them. Other errors fail the run with `MODEL_ENDPOINT_ERROR` and the provider's own message, with the key removed. The run does not end as "Done". A removed endpoint fails with `MODEL_ENDPOINT_NOT_FOUND`, and a disabled model with `MODEL_ENDPOINT_MODEL_DISABLED`. Thread titles for these threads come from the same endpoint.

The agent loop runs in the `Thread` Durable Object, never inside a sandbox. Tools (`exec_command`, process and file tools, `sandbox_provision`, `thread_*`, `resource_*`, `github_*`, Mockingbird) are Zod-validated and tenant-authorized. Execution tools go through `SandboxSession.use`, which acquires/renews a lease and restores a checkpoint on demand, and relocates the sandbox transparently if its environment disappears. User metadata changes go through `ThreadToUserOp`s.

**Brokered Git.** Sandboxes never hold GitHub credentials. Clone downloads a tarball with the user's token inside the Worker and unpacks it into the sandbox; push reads changed files from the sandbox and commits through the GitHub Git Data API (`src/worker/git-broker.ts`; at most 300 files and 5 MiB per file per push).

**Cost controls that sit outside the agent:** per-run token reservation (`reserve_run` before the first token, `settle_run` with actual usage), monthly budget, per-user concurrency, step and token caps (`MAX_AGENT_STEPS`, `MAX_RUN_TOKENS`), streaming batched in memory (no per-token writes), bounded tool output and log sizes.

---

## External automation

An existing HTTP API triggers threads: `POST /api/automation/threads` with `Authorization: Bearer sta_<…>`. Credentials are created in Settings → Automation (`/api/automation/credentials`), shown once, stored hashed, revocable; the secret embeds the user id only for routing and is verified against the stored hash. GitHub issue automation via signed webhooks is allowlist-only (see [SECURITY.md](./SECURITY.md)).

---

## Enforced invariants

`node scripts/arch-check.ts` (part of `npm run verify`) fails on:

1. runtime import cycles in `src/` (type-only imports are erased and ignored);
2. a non-pure `src/domain/` (no `node:`, `cloudflare:`, framework, network or `src/*` imports);
3. raw colors outside the theme; competing database/queue/state/AI dependencies;
4. Workers AI built in, user model endpoints only through `src/integrations/model-endpoint/` (endpoint keys stay in `user-store.ts`, and the resolve and vault calls are kept out of sync, agent tools and web), exclusive Clerk usage, and no integrated viewers;
5. replication-boundary exports and the canonical vocabulary/glossary;
6. any Durable Object class beyond `User`, `Thread`, `ComputeHost`, any wrangler binding/migration for others, and D1/KV/Hyperdrive/Queues/Vectorize/etc. bindings;
7. Cloudflare/HTTP-framework imports inside the host-agnostic runtimes and stores, and the User DO importing agent or sandbox-session code.

---

## Decisions and limitations

Decisions:

- **Cloudflare Agents SDK is not adopted.** Its state sync and WebSocket model would compete with the single sync protocol the browser database already uses, and `ThreadRuntime`/`UserRuntime` already provide what we would use it for (hibernating sockets, alarms, durable outboxes) while staying host-agnostic and testable in `World`.
- **User model endpoints use the OpenAI chat-completions format and an API key, not subscription sign-in.** The major providers do not allow third-party hosted apps to use consumer chat subscriptions. A plain endpoint plus key works with every OpenAI-compatible provider and keeps billing between the user and that provider.
- **No D1/Redis/queues/extra DOs.** Cross-object delivery is a durable outbox plus idempotent ops, not a workflow engine.
- **Approvals provide gate parity only**: approval cards gate the same mutating tools as before; this architecture adds no new approval policy.

Known limitations (not hidden by the tests):

- Nothing here has been run against real Cloudflare, OpenSandbox, GitHub Actions or a browser; the simulation (`World`) runs the production runtimes, but containers, tunnels, Access, Workers AI and OPFS are faked or absent. See the verification section of the README.
- The default idle-release of 10 minutes is a guess, not a measurement.
- Legacy sandbox checkpoints from the previous single-sandbox design are not migrated; conversation rows are (via `import_legacy`).
- A machine is marked **offline** after an unreachable release and must be re-verified manually (Settings → Compute); there is no polling or heartbeat to bring it back.
- A long agent run is a floating promise inside the Thread DO guarded by a 60-second watchdog alarm; if the object is evicted mid-run the run is failed on recovery and the thread continues from its history.
- Work done since the last checkpoint can be lost if the lease expires mid-run (checkpoints are taken at turn end and before release, not continuously).
- Preference changes take effect at the next lease renewal or placement, not instantly.
- Previews: a ticket is valid for up to one hour and there is no per-request revocation.
- `GET /enroll/:token` is unauthenticated and not rate-limited; an invalid token cannot enroll anything, but bogus tokens can cause empty User DOs to be instantiated.
- `ComputeUnavailableError` codes degrade across DO RPC (they surface as `ENVIRONMENT_GONE`).
- Large checkpoint layers are held in memory (512 MiB cap) against a 128 MB Durable Object memory limit; a repository whose `.git` has more than 50,000 loose objects exceeds `maxFiles`.
- Infrastructure limitations of machines and deployment are listed in [MACHINES.md](./MACHINES.md), [SECURITY.md](./SECURITY.md) and [DEPLOYMENT.md](./DEPLOYMENT.md).
