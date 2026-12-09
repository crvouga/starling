# Starling Security Model

This document defines Starling's threat model, distinguishes controls **verifiable in this repository** from controls **platform-enforced by Cloudflare and Clerk**, and documents every boundary protecting user identities, GitHub OAuth tokens, tenant data, sandboxes, and browser sessions.

---

## Threat Model

### Protected Assets
1. **User Identity & Sessions**: Clerk session JWTs granting access to a user's `UserDO` sync endpoints, threads, preferences, and sandboxes.
2. **GitHub OAuth Access Tokens**: Delegated GitHub credentials held exclusively by Clerk (`app_3NDv5ePG46m06SIFWzAEdUqx9oY`) and fetched on demand server-side (`repo`, `workflow`, `read:org`, `read:user`, `user:email`).
3. **Tenant State**: Per-user `UserDO` SQLite tables, `SandboxDO` SQLite leases/manifests, local browser SQLite WASM OPFS replicas, and tenant-scoped R2 checkpoint archives.
4. **Workers AI Inference & Compute Quotas**: Per-user monthly budget caps, run token budgets, and sandbox concurrency limits enforced outside the agent loop.
5. **Repository & Supply-Chain Integrity**: Preventing untrusted repository code, malicious GitHub issue text, or untrusted app previews from executing unauthorized actions or exfiltrating credentials.

### Adversaries & Untrusted Inputs
- **Malicious repository code / dependencies** executing inside a disposable `Sandbox` (build scripts, tests, dev servers).
- **Prompt injection** embedded in GitHub issue bodies, PR comments, repository files, or command outputs.
- **Untrusted preview pages** opened in a separate browser tab while inspecting a running sandbox application.
- **External internet callers** attempting CSRF, webhook forgery/replay, cross-tenant ID enumeration, or SSRF against internal endpoints.

---

## Verifiable vs. Platform-Enforced Boundaries

Starling explicitly separates guarantees verifiable inside this repository from guarantees provided by Cloudflare and Clerk infrastructure:

| Security Property | Boundary Type | How It Works / Limits |
| --- | --- | --- |
| Clerk JWT signature & `authorizedParties` verification | **Verifiable (in-repo)** + **Platform-enforced (Clerk)** | `authenticateClerkRequest` ([`src/integrations/clerk/auth.ts`](../src/integrations/clerk/auth.ts)) calls `@clerk/backend` `authenticateRequest()` (HTTP) and `verifyToken()` (WebSocket `?token=`) on every protected request before any DO access. Key issuance & session revocation are managed by Clerk. |
| Server-side-only GitHub OAuth token lifecycle | **Verifiable (in-repo)** + **Platform-enforced (Clerk)** | `getClerkGitHubOAuthToken` calls `clerk.users.getUserOauthAccessToken(userId, "github")` strictly server-side; `arch:check` forbids legacy credential/OAuth tables and custom OAuth routes. Encrypted OAuth token storage at rest is provided by Clerk. |
| SQLite replication allowlist & secret column blocklist | **Verifiable (in-repo)** | `REPLICATED_TABLES`, `PRIVATE_SERVER_TABLES`, `FORBIDDEN_REPLICATED_COLUMNS`, `assertTableReplicable`, and `sanitizeRowForReplication` ([`src/sync/schema.ts`](../src/sync/schema.ts)) mechanically prevent server-private tables or token columns from replicating to clients. |
| Tenant ownership checks & R2 key isolation | **Verifiable (in-repo)** | `assertTenantOwnsResource` guards tool/thread/sandbox operations; `tenantR2Key` strips unsafe characters and rejects `.` / `..` path traversal. |
| Outbound allowlist, HTTPS-only GitHub injection, SSRF blocklist | **Verifiable (in-repo policy)** + **Platform-enforced (wiring)** | `decideOutboundRequest` and `Outbound.fetch` are unit-tested in-repo; actual container egress interception depends on Cloudflare Containers outbound routing. |
| Container kernel / VM / memory isolation & storage encryption at rest | **Platform-enforced (Cloudflare)** | Enforced by Cloudflare Containers hypervisor isolation, Cloudflare edge TLS, and Cloudflare DO SQLite / R2 encryption at rest. |
| Signed webhook user routing + GitHub HMAC-SHA256 + replay dedup | **Verifiable (in-repo)** | `verifySignedWebhookUserParam`, `verifyGitHubWebhookSignature` (constant-time), `UserDO.recordWebhookDeliveryIfNew`, and monotonic `upsertResourceAssociation`. |
| Preview origin isolation & short-lived signed preview tickets | **Verifiable (in-repo)** + **Platform-enforced (DNS/TLS)** | `*.preview.starling.codes` authenticates exclusively with `verifyPreviewTicket` (`PREVIEW_SIGNING_SECRET`); DNS and wildcard edge TLS are managed in Cloudflare. |
| Secret scrubbing & log redaction inside container supervisor | **Verifiable (in-repo)** | `redactSecrets` ([`src/domain/security.ts`](../src/domain/security.ts)) and `container/sandbox-supervisor.mjs` strip sensitive env vars and redact tokens/keys before output. |

---

## Clerk Exclusive Authentication & JWT Verification

Starling uses **Clerk exclusively** (`app_3NDv5ePG46m06SIFWzAEdUqx9oY`) for user authentication and GitHub OAuth—there are no custom `/auth/github/*` OAuth routes, no custom session cookies, and no GitHub credentials stored in `UserDO` SQLite.

1. **Mandatory Login Gate**: Unauthenticated users see a blocking sign-in modal (`LoginRequiredModal` in [`src/web/App.tsx`](../src/web/App.tsx)) rendering Clerk's `<SignIn />` flow. Local dev login (`/auth/local`) is strictly disabled in production (`ALLOW_LOCAL_DEV_LOGIN` is absent from `wrangler.jsonc` and returns HTTP `403`).
2. **HTTP Request Verification**: Every `/api/*` and `/resources/*` request passes the Clerk session JWT in `Authorization: Bearer <jwt>` and is verified by `clerk.authenticateRequest(request, { authorizedParties })` (`authenticateClerkRequest` in [`src/integrations/clerk/auth.ts`](../src/integrations/clerk/auth.ts)) using `CLERK_SECRET_KEY` and optional `CLERK_JWT_KEY` (PEM public key for zero-latency networkless verification).
3. **WebSocket Upgrade Verification**: Because browser `WebSocket` constructors cannot attach custom `Authorization` headers, `/api/sync/ws` passes `?token=<jwt>` and cryptographically verifies the token via `@clerk/backend` `verifyToken()` before routing to `env.USERS.getByName(userId)`.
4. **Multi-Tab Logout & Local Replica Wipe**: Signing out invokes `syncClient.wipeAndDisconnect(true)` before `clerk.signOut()`, wiping the user's OPFS SQLite replica (`activePoolUtil.wipeFiles()`) and broadcasting `"logout"` on `BroadcastChannel("starling-sync-tabs")` so all open tabs immediately disconnect and clear local state.

---

## Server-Side-Only GitHub OAuth Token Handling

GitHub access tokens are retrieved strictly server-side per operation via `clerk.users.getUserOauthAccessToken(userId, "github")` (`getClerkGitHubOAuthToken` in [`src/integrations/clerk/auth.ts`](../src/integrations/clerk/auth.ts)):

### Zero Token Exposure Invariant
Raw GitHub OAuth access tokens MUST NEVER appear in:
- **Browser memory, cookies, `localStorage`, or HTTP responses** (`/api/me` returns only normalized non-secret profile metadata, `githubConnected`, `githubLogin`, and `missingGitHubScopes`).
- **Replicated SQLite tables** (`user_profile` and all 8 other tables in `REPLICATED_TABLES` contain zero credential columns, mechanically enforced by `FORBIDDEN_REPLICATED_COLUMNS` and `sanitizeRowForReplication`).
- **Workers AI prompts or tool outputs** (every tool output and error message passes through `redactSecrets` before entering conversation history or timeline items).
- **Worker or Sandbox logs** (`redactSecrets` scrubs `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`, `Bearer ...`, JWTs, and PEM private keys).
- **Untrusted Sandbox filesystems or environment variables** (sandboxes never receive raw GitHub tokens; git/API auth is injected strictly at the `Outbound` Worker boundary).

### Revocation, Expiry, Missing-Scope & Org-Restriction Handling

Starling explicitly detects and surfaces every GitHub OAuth failure mode instead of failing silently:

| Condition | Detection | Behavior |
| --- | --- | --- |
| **Shared Clerk dev credentials** | Clerk returns `shared_credentials` error | Classified as `shared_credentials_unsupported`; instructs operator to configure Custom GitHub OAuth App credentials in Clerk Dashboard. |
| **Missing required scopes** (`repo`, `workflow`, `read:org`, `read:user`, `user:email`) | `findMissingScopes()` on Clerk external account / token scopes, or `GitHubAuthorizationError` (`code: "missing_scope"`) comparing `X-OAuth-Scopes` vs `X-Accepted-OAuth-Scopes` | Highlights exact missing scopes in `SettingsModal` and prompts the user to sign out and re-authorize with GitHub. |
| **Revoked or expired token** | Clerk 401/`invalid_grant` or `expiresAt <= nowMs`, or GitHub HTTP 401 (`GitHubAuthorizationError` `revoked` / `expired`) | Fails the operation cleanly with an actionable re-authorization prompt; never falls back to unauthenticated requests. |
| **Organization SAML SSO / third-party restriction** | GitHub HTTP 403 with `X-GitHub-SSO` header or org OAuth restriction message (`GitHubAuthorizationError` `org_restricted`) | Surfaces the exact organization authorization / SAML SSO URL (`ssoUrl`) so the user can approve the OAuth App for that org. |

---

## Outbound WorkerEntrypoint Credential Isolation

`Outbound` (`WorkerEntrypoint` in [`src/worker/durable-objects.ts`](../src/worker/durable-objects.ts)) intercepts outbound traffic from disposable Cloudflare Sandboxes:

1. **SSRF & Allowlist Enforcement (`decideOutboundRequest` in [`src/domain/security.ts`](../src/domain/security.ts))**:
   - Rejects malformed URLs, `localhost`, `*.local`, `*.internal`, `metadata.google.internal`, and private/loopback/link-local/ULA IPs (`127/8`, `10/8`, `169.254/16`, `172.16/12`, `192.168/16`, `0/8`, `::1`, `fc00::/7`, `fe80::/10`).
   - Allows only `DEFAULT_ALLOWED_SANDBOX_HOSTS`: `registry.npmjs.org`, `github.com`, `api.github.com`, `codeload.github.com`, and `objects.githubusercontent.com`.
   - External AI vendor endpoints are **not allowlisted**—all AI inference runs privately through Cloudflare Workers AI (`env.AI`) outside the sandbox.
2. **HTTPS-Only GitHub Token Injection**:
   - Injects `Authorization: Bearer <token>` (retrieved freshly server-side from Clerk via `getUserOauthAccessToken(userId, "github")`) **only** when `protocol === "https:"` and the host is an exact match (`github.com` or `api.github.com`). Plaintext `http:` requests targeting GitHub are unconditionally denied (`403`).
3. **Residual Risk & Mitigation**:
   - Untrusted code inside an active sandbox can still make HTTPS calls to `github.com` / `api.github.com` through the brokered egress path during an active session, though it cannot read the raw token or exfiltrate it to arbitrary hosts. Destructive/mutating agent tools (`exec_command`, `fs_write`, `github_pr_create`, `github_repo_create`) enforce approval gates (`requiresApproval: true`) and per-user concurrency/spend quotas.

---

## Signed GitHub Webhook Routing & HMAC-SHA256 Verification

Because Starling has no shared cross-user index database, incoming GitHub repository webhooks must be routed to the owning Clerk user's `UserDO` without allowing arbitrary user-ID spoofing:

1. **Tamper-Proof Callback URL (`buildSignedWebhookCallbackUrl` in [`src/integrations/clerk/auth.ts`](../src/integrations/clerk/auth.ts))**:
   - Generates `https://starling.codes/webhooks/github?u=<clerkUserId>&sig=<hmac>`, where `sig = HMAC-SHA256(GITHUB_WEBHOOK_SECRET, "wh_user:" + clerkUserId)`.
2. **Dual Constant-Time Verification on `POST /webhooks/github`**:
   - Verifies `?u=<clerkUserId>&sig=<hmac>` via `verifySignedWebhookUserParam` (`constantTimeEqual`).
   - Requires `X-GitHub-Delivery`, `X-GitHub-Event`, and `X-Hub-Signature-256`, and verifies the payload signature against the raw request body via `verifyGitHubWebhookSignature` (`constantTimeEqual`) before parsing JSON. Invalid or missing signatures return HTTP `401`.
3. **Replay Protection & Monotonic State Updates**:
   - `UserDO` records `X-GitHub-Delivery` in server-private `private_webhook_deliveries` (`recordWebhookDeliveryIfNew`); duplicate deliveries are ignored (`deduplicated: true`).
   - Resource state updates merge monotonically via `upsertResourceAssociation` so out-of-order deliveries never overwrite newer state.

---

## Isolated Preview Origin (`*.preview.starling.codes`) & Signed Tickets

Running untrusted user web apps on `starling.codes` would allow preview JavaScript to access IDE origin storage or invoke `/api/*`. Starling enforces strict origin isolation:

1. **Separate Subdomain Origin & Separate Browser Tab**: Production previews serve exclusively on `<sandboxId>-<port>.preview.starling.codes` (`*.preview-staging.starling.codes` in staging) and open directly in a new browser tab (`target="_blank" rel="noopener noreferrer"`). Starling never embeds untrusted previews inside IDE `<iframe>` viewers.
2. **Short-Lived Scoped HMAC Preview Tickets**: Preview requests are authenticated exclusively by an HMAC-SHA256 ticket (`signPreviewTicket` / `verifyPreviewTicket` in [`src/domain/security.ts`](../src/domain/security.ts)) signed with `PREVIEW_SIGNING_SECRET` and scoped strictly to `(userId, sandboxId, port, expMs)`. Missing, expired, tampered, or cross-sandbox tickets return HTTP `401`. Clerk session tokens are never transmitted to preview origins.
3. **Standalone Internal Resource Tabs**: Internal files, artifacts, and sandbox logs served on `/resources/:threadId/:resourceId` escape all HTML and enforce `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'`.

---

## CSRF, Headers, Untrusted Input Containment & Quotas

- **CSRF Protection**: `verifyCsrfOrigin` guards all state-changing `/api/*` requests (`POST`, `PATCH`, `PUT`, `DELETE`), rejecting `Sec-Fetch-Site: cross-site` and any `Origin` header not matching `APP_ORIGIN`.
- **Hardened Response Headers**: Control-plane responses set `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, and `X-Frame-Options: DENY`.
- **Prompt-Injection Containment**: External GitHub issue bodies, PR comments, repository files, and command outputs are wrapped via `wrapUntrustedExternalContent` inside `<untrusted_input source="..." id="...">...</untrusted_input>`, stripping nested tags (`[stripped-tag]`) and instructing the Workers AI agent to treat contents strictly as untrusted data.
- **Explicit Issue Automation Allowlisting**: Webhook-driven automatic thread creation is disabled by default and requires **both** the repository (`issueAutomationRepos`) and author (`issueAutomationTrustedActors`) to be explicitly allowlisted (`isAuthorizedIssueAutomation`).
- **Hard External Quotas**: Monthly budget caps, per-run token budgets (`MAX_RUN_TOKENS`), max step limits (`MAX_AGENT_STEPS`), and concurrent sandbox limits are checked in `UserDO` outside the model loop before every inference step or sandbox start.
