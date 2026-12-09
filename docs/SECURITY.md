# Starling Security Model

This document defines Starling's threat model, distinguishes controls that are **verifiable in this repository** from controls that are **platform-enforced by Cloudflare**, and specifies every boundary protecting user credentials, tenant data, and browser sessions.

---

## Threat Model

### Protected Assets
1. **Provider & VCS Credentials**: User OpenAI API keys, Sign in with ChatGPT OAuth access/refresh tokens, and GitHub OAuth tokens stored in `UserDO`.
2. **Control-Plane Sessions**: `starling_session` cookies granting API and WebSocket access to a user's threads, settings, and sandboxes.
3. **Tenant State**: SQLite Durable Object records (`UserDO`, `ThreadDO`, `SandboxDO`) and R2 checkpoint archives.
4. **Repository & Supply-Chain Integrity**: Preventing untrusted repository code, malicious GitHub issue text, or compromised previews from executing unauthorized actions or exfiltrating secrets.

### Adversaries & Untrusted Inputs
- **Malicious repository code / dependencies** executing inside a `Sandbox` (build scripts, tests, dev servers).
- **Prompt injection** embedded in GitHub issue bodies, PR comments, repository files, or tool outputs.
- **Untrusted preview pages** rendered in the user's browser while inspecting a running sandbox application.
- **External internet callers** attempting CSRF, webhook forgery/replay, or cross-tenant ID enumeration.

---

## Verifiable vs Platform-Enforced Boundaries

Starling never overclaims security guarantees that application code cannot independently verify:

| Security Property | Boundary Type | How It Works / Limits |
| --- | --- | --- |
| Tenant ownership checks on Threads & Sandboxes | **Verifiable (in-repo)** | `assertTenantOwnsResource` enforced in `ThreadCore` and `SandboxCore`; covered by unit/security tests. |
| Tenant-scoped R2 key isolation & traversal prevention | **Verifiable (in-repo)** | `tenantR2Key` strips unsafe path characters and rejects `.` / `..` segments. |
| Outbound allowlist, HTTPS-only credential injection, SSRF IP blocklist | **Verifiable (in-repo policy)** + **Platform-enforced (wiring)** | `decideOutboundRequest` and `Outbound.fetch` are unit-tested in-repo; actual interception of all container egress depends on Cloudflare Containers outbound routing configuration. |
| Container kernel / VM / memory isolation between tenants | **Platform-enforced (Cloudflare)** | Enforced by Cloudflare Containers runtime isolation; Starling cannot independently audit the underlying hypervisor. |
| Durable Object SQLite & R2 encryption at rest, edge TLS | **Platform-enforced (Cloudflare)** | Provided by Cloudflare infrastructure; Starling relies on Cloudflare TLS termination and storage encryption. |
| Session cookie signing, CSRF origin checks, security headers | **Verifiable (in-repo)** | HMAC-SHA256 signed cookies, `verifyCsrfOrigin`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`. |
| Preview origin isolation & short-lived preview tickets | **Verifiable (in-repo)** + **Platform-enforced (DNS/TLS)** | Worker routes `*.preview.starling.codes` exclusively via `verifyPreviewTicket`; DNS and wildcard TLS certificate isolation are configured in Cloudflare. |
| GitHub webhook HMAC-SHA256 verification & replay deduplication | **Verifiable (in-repo)** | `verifyGitHubWebhookSignature` (constant-time comparison) + `UserDO.recordWebhookDeliveryIfNew` + monotonic `version` merge. |
| Secret scrubbing & log redaction inside container supervisor | **Verifiable (in-repo)** | `sandbox-supervisor.mjs` strips sensitive env vars before spawning app processes and runs `redactSecrets` on logs and JSON output. |

---

## Credential Isolation & Outbound Brokering

1. **Zero Raw Secrets in Sandboxes**: OpenAI API keys, SIWC access tokens, and GitHub tokens reside only in `UserDO` SQLite storage. Sandbox processes receive opaque proxy sentinels (`starling-outbound-brokered-token`, `starling-outbound-brokered-key`) and app processes spawn with sensitive environment keys stripped.
2. **Worker-Side HTTPS Injection (`Outbound`)**: `Outbound.fetch` ([`src/worker/durable-objects.ts`](../src/worker/durable-objects.ts)) checks every container request with `decideOutboundRequest`:
   - Rejects malformed URLs, `localhost`, `*.local`, `*.internal`, `metadata.google.internal`, and private/link-local IP ranges (`127/8`, `10/8`, `169.254/16`, `172.16/12`, `192.168/16`, `0/8`, `::1`, `fc00::/7`, `fe80::/10`).
   - Enforces the default egress allowlist (`registry.npmjs.org`, `github.com`, `api.github.com`, `codeload.github.com`, `objects.githubusercontent.com`, `api.openai.com`).
   - Injects `Authorization: Bearer ...` **only** when the scheme is `https:` and the host is an exact match (`api.openai.com` for OpenAI; `github.com` / `api.github.com` for GitHub).
   - **Residual risk**: Malicious code running inside a sandbox can still invoke the allowlisted OpenAI or GitHub APIs on the user's behalf during an active run; it cannot read the raw token string or exfiltrate it to an arbitrary third-party host. Approval gates (`approvalPolicy: "on-request"`) and per-user spend caps bound this impact.
3. **Log & Artifact Redaction**: `redactSecrets` ([`src/domain/security.ts`](../src/domain/security.ts)) and `container/sandbox-supervisor.mjs` scrub OpenAI keys (`sk-...`), GitHub tokens (`ghp_...`, `github_pat_...`), JWTs, `Bearer` headers, PEM private keys, and Mockingbird admin keys before output. Mockingbird private connection manifests are written mode `0600` inside a `0700` state directory.

---

## Preview Origin Isolation (`*.preview.starling.codes`)

Running untrusted user web applications on the same origin as the IDE would let arbitrary preview JavaScript steal session cookies or call `/api/*` directly. Starling enforces strict origin separation:

1. **Separate Subdomain Origin**: Production previews are served from `<sandboxId>-<port>.preview.starling.codes` (`staging`: `*.preview-staging.starling.codes`), distinct from `https://starling.codes`.
2. **Host-Only Session Cookie**: `starling_session` is issued without a `Domain` attribute (`Path=/; HttpOnly; SameSite=Lax; Secure`), so browsers never transmit it to `*.preview.starling.codes`.
3. **Scoped HMAC Preview Tickets**: Preview requests are authenticated exclusively by a short-lived HMAC-SHA256 ticket (`signPreviewTicket` / `verifyPreviewTicket`) bound to `(userId, sandboxId, port, expMs)`. Missing, expired, tampered, or cross-sandbox tickets return HTTP `401`.
4. **Sandboxed Embed**: The Preview Viewer renders previews inside `<iframe sandbox="allow-scripts allow-forms allow-same-origin">` pointing at the isolated preview origin.
5. **Local Development Note**: On `127.0.0.1`, previews run on a dedicated separate preview port (`--preview-port 8788`, distinct origin from `:8787`). The path-based `/preview/:sandboxId/:port/*` route also requires a valid HMAC preview ticket and ignores session cookies, and production deployments should always direct browsers to `*.preview.starling.codes`.

---

## Webhook HMAC & Replay Protection

`POST /webhooks/github` ([`src/worker/app.ts`](../src/worker/app.ts)):

1. Requires `X-GitHub-Delivery`, `X-GitHub-Event`, and `X-Hub-Signature-256` headers.
2. Computes HMAC-SHA256 over the raw request body using `GITHUB_WEBHOOK_SECRET` and compares signatures in constant time (`constantTimeEqual`). Invalid or missing signatures return `401` before JSON parsing.
3. Records `X-GitHub-Delivery` in `UserDO` (`recordWebhookDeliveryIfNew`); duplicate deliveries are ignored (`deduplicated: true`).
4. Applies resource updates monotonically via `upsertResourceAssociation` (older event timestamps never overwrite newer state).

---

## CSRF, Session & Browser Defenses

- **CSRF Protection**: `verifyCsrfOrigin` guards all state-changing `/api/*` requests (`POST`, `PATCH`, `PUT`, `DELETE`), rejecting `Sec-Fetch-Site: cross-site` and any `Origin` header that does not match `APP_ORIGIN`.
- **Signed Sessions**: `starling_session` uses HMAC-SHA256 with `SESSION_SECRET` and constant-time verification, 7-day TTL, `HttpOnly`, `SameSite=Lax`, and `Secure` on HTTPS origins.
- **Hardened Headers**: Every control-plane response sets `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, and `X-Frame-Options: DENY` (omitted only on preview routes).
- **Local Dev Login Disabled in Production**: `ALLOW_LOCAL_DEV_LOGIN` is absent from `wrangler.jsonc`; `POST /auth/local` returns `403` unless explicitly enabled in local development.

---

## Untrusted Input Containment & Automation Authorization

- **Prompt-Injection Envelopes**: External GitHub issue bodies, PR comments, repository snippets, and agent outputs passed into prompts are wrapped with `wrapUntrustedExternalContent` inside `<untrusted_input source="..." id="...">...</untrusted_input>`, stripping any nested closing tags (`[stripped-tag]`) and explicitly instructing the agent to treat contents strictly as data.
- **Explicit Automation Allowlisting**: Webhook-driven automatic thread creation (`issues` `opened`/`labeled`) is disabled by default. `isAuthorizedIssueAutomation` requires **both** the repository (`issueAutomationRepos`) **and** the issue author (`issueAutomationTrustedActors`) to be explicitly allowlisted in the user's preferences. Free-form issue text can never grant authorization.
- **No Silent Billing Escalation**: Exhausting a ChatGPT subscription pauses execution rather than silently falling back to a configured OpenAI API key.
