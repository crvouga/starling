# Starling Security Model

This document states the threat model and separates controls **verifiable in this repository** (and covered by tests) from controls **provided by the platform** (Cloudflare, Clerk, GitHub) or **not yet verified against real infrastructure**. Nothing in this repository has been exercised against a real Cloudflare account, OpenSandbox, GitHub Actions or a browser; the verification column says what a control actually rests on.

---

## Protected assets

1. **User identity and sessions**: Clerk session JWTs that grant access to a user's `User` and `Thread` Durable Objects and sandboxes.
2. **GitHub OAuth tokens**: held by Clerk and fetched server-side on demand. They are never given to browsers, replicas, prompts, sandboxes or user machines.
3. **Tenant state**: per-user `User` SQLite, per-thread `Thread` SQLite, the browser replica, and tenant-prefixed R2 checkpoints.
4. **User model endpoint keys**: API keys a user saves for their own OpenAI-compatible endpoints.
5. **Spend**: Workers AI usage, managed-cloud compute time, concurrency. Limits are enforced by the `User` Durable Object, outside the agent.
6. **User machines**: a connected machine must never run another user's workload and never holds broad credentials.
7. **Cloudflare account**: the Worker holds a Tunnel+DNS-scoped token only for machine lifecycle; machines hold none.

## Adversaries and untrusted inputs

- Repository code, dependencies and build scripts running in a sandbox.
- Prompt injection in issue bodies, PR comments, repository files and command output.
- Untrusted preview pages and their JavaScript.
- Internet callers: CSRF, webhook forgery/replay, cross-tenant id guessing, SSRF through the sandbox, enrollment-token guessing.
- A stale or partitioned lease holder (a "zombie" that still believes it owns a sandbox).
- A compromised or revoked user machine.

---

## Controls and what they rest on

| Property | Mechanism | Rests on |
| --- | --- | --- |
| Authentication on every API, sync and WS request | `authenticateClerkRequest` (`@clerk/backend`); WebSocket takes `?token=` (browsers cannot set headers on `WebSocket`) | In-repo + Clerk |
| Tenant isolation of objects | A user's DOs are addressed by the verified user id (`USERS.getByName(userId)`, `THREADS` by `<userId>:<threadId>`); a Thread DO checks that the caller owns it (`assertThread`/`authorize`); R2 keys go through `tenantR2Key` (rejects `.`/`..`) | In-repo, property/simulation tests (`tests/architecture.test.ts`: tenant isolation) |
| Replication boundary | `REPLICATED_TABLES` allowlist, `PRIVATE_SERVER_TABLES`, `FORBIDDEN_REPLICATED_COLUMNS`, `sanitizeRowForReplication` (`src/sync/schema.ts`) | In-repo, `arch:check` + tests |
| Lease fencing | Generation-numbered leases; `commit_checkpoint`/`renew_lease` from a stale, fenced or released generation are denied; an expired lease is **not** treated as proof the compute stopped | In-repo, simulation + property tests (`tests/scheduling.property.test.ts`) |
| Spend enforced outside the agent | `reserve_run` in the `User` Durable Object before any inference (monthly budget, concurrency); cloud placement gated by limits; own-machines-only never allocates cloud compute | In-repo, tests |
| Credential-free sandboxes | The sandbox never holds a GitHub token. The `github_*` tools broker git in the Worker (`src/worker/git-broker.ts`). On managed Cloudflare sandboxes, plain `git` and `gh` also work: the egress entrypoint (`Outbound`) replaces any `Authorization` header on requests to `github.com` (git paths only), `api.github.com`, `codeload.github.com` and `uploads.github.com` with the owning user's token, and never credentials any other host. The owner is the `ownerUserId` the control plane registered, not anything the sandbox says. | In-repo, unit-tested (`tests/compute-host.test.ts`, `tests/github-egress.test.ts`). **Whether the platform routes the sandbox's HTTPS through `Outbound` is unverified** until the probe below passes on a real deploy |
| Egress policy for managed sandboxes | `decideOutboundRequest`: host allowlist (`registry.npmjs.org`, `github.com`, `api.github.com`, `codeload.github.com`, `uploads.github.com`, `objects.githubusercontent.com`), private/loopback/link-local/metadata addresses denied | Policy unit-tested in-repo; HTTPS interception for container egress is unverified (see limitations) |
| GitHub request policy | `evaluateGitHubRequest` (`src/domain/github-egress.ts`): credentials only on exact hosts over HTTPS; writes (git push, REST mutations, release uploads) must target a repository in the user's authorized list (all pages) or the thread's `github_repo` resources; admin endpoints (keys, hooks, collaborators, rulesets, secrets, branch protection, org/user mutations, repo settings and deletion) are denied; `POST /graphql` mutations are allowlisted by name (no merge, no delete) and anything unparsable is denied; redirects are never followed with the credential; each request logs method and path only | In-repo, unit-tested |
| Preview isolation | Separate origin per `<sandboxId>-<port>` host; HMAC ticket scoped to `(userId, sandboxId, port, expiry)`; host-only `HttpOnly; Secure` cookie; the ticket is stripped before forwarding to the sandbox; the IDE shows previews only in a sandboxed cross-origin `<iframe>` or a separate tab | In-repo + Cloudflare DNS/TLS |
| Webhook authenticity | Signed callback URL (`?u=<userId>&sig=`) **and** GitHub `X-Hub-Signature-256` HMAC, both constant-time; delivery-id dedup | In-repo |
| CSRF | `verifyCsrfOrigin` on state-changing `/api/*` | In-repo |
| Prompt-injection containment | External text is wrapped as `<untrusted_input>` and treated as data; mutating tools sit behind approval gates | In-repo (mitigation, not a guarantee) |
| Secret redaction | `redactSecrets` over tool output and logs; supervisor strips sensitive env | In-repo |
| Storage and VM isolation | Cloudflare Containers/DO/R2 | Platform |

### Authentication notes

- Sign-in and GitHub OAuth are delegated to Clerk; there are no custom OAuth routes or GitHub credential tables (`arch:check` fails on them).
- `/auth/local` dev login is refused unless `ALLOW_LOCAL_DEV_LOGIN` is set, which is never set in deployed environments.
- Signing out wipes the OPFS replica and notifies all tabs.
- GitHub token failure modes (missing scopes, revoked/expired token, org SAML/SSO restriction, shared Clerk dev credentials) are detected and surfaced rather than falling back to unauthenticated calls.

### User model endpoints

How keys are stored and used:
- **Encrypted at rest.** A key is sealed with AES-GCM under `STARLING_VAULT_KEY`, with additional data `("model-endpoint", userId, endpointId, "api_key")`. A sealed key copied to another row or another user will not decrypt.
- **Never replicated.** The key lives in `private_model_endpoint_keys`, which is never replicated. Browsers only see `has_api_key`, and no API returns the key.
- **Decrypted only for a call.** The key is decrypted in the `User` DO only to check the endpoint or to hand it to the owning `Thread` DO for one run. It goes only in the `Authorization` header to the saved base URL.
- **Bound to one host.** If the base URL's host changes, the key must be entered again, so a saved key cannot be redirected to a host the user did not type it for.

How the endpoint itself is restricted:
- **Address checks (SSRF).** Base URLs must use HTTPS and may not contain credentials or a query. IPv4 private, loopback, link-local, CGNAT, benchmark and multicast ranges are refused, as are non-global IPv6 addresses, single-label hosts and local suffixes. `MODEL_ENDPOINTS_ALLOW_LOOPBACK` relaxes this for loopback only, for local development. The checks look at the URL, not at DNS answers, so a public name that resolves to a private address is not caught here. Cloudflare Workers' `fetch` cannot reach private networks anyway, so this rests on the platform.
- **No redirects.** Redirects are refused (`redirect: "manual"`), so the key is never forwarded.
- **Limits.** Headers must arrive within 120 s, a stream may be silent for at most 300 s, and response bodies are size-bounded.
- **Error messages.** Provider error text is shortened and the key is removed from it before it reaches the thread or a log.

How spend and terms are handled:
- **Spend.** Endpoint runs still take a concurrency slot through `reserve_run`, but they cost $0 against Starling's budget. The provider bills the user.
- **Terms.** The UI tells users to use only keys the provider allows for this use. Starling ships no presets for subscription-reselling proxies.

### Automation credentials

External systems trigger threads with `POST /api/automation/threads` and `Authorization: Bearer sta_<base64url(userId)>.<64 hex>`. Only a SHA-256 of the secret is stored in `private_automation_credentials`; the user id prefix only routes to the right `User` Durable Object and carries no authority. Credentials are listed, created and revoked in Settings → Automation; the secret is shown once. A revoked credential is rejected immediately.

---

## Own-machine compute

Full user documentation: [MACHINES.md](./MACHINES.md). Security properties:

- **Registration** uses a single-use enrollment credential `ste_<base64url(userId)>.<secret>`; only its hash is stored; 15-minute default lifetime; invalid, expired and used tokens are indistinguishable (identical 404). No Starling daemon or CLI is installed: the generated Docker Compose file runs only `cloudflared`, OpenSandbox and a pre-pull container, all digest-pinned, with CPU/memory/pid limits, `cap_drop: ALL`, `no-new-privileges`, read-only root filesystems where supported, and no published inbound ports.
- **Outbound only.** The machine opens a Cloudflare Tunnel; nothing listens on a public interface.
- **Authenticated API.** The Worker reaches the machine's hostname with a Cloudflare Access service token **and** a per-machine OpenSandbox API key. The Docker socket is never exposed on the network.
- **Schedulable only after verification.** A machine becomes `online` only after the control plane successfully probes it with those credentials.
- **Revocation.** Revoking disconnects the tunnel, deletes the tunnel and DNS record, deletes the machine's secrets in the `User` Durable Object, fences its leases and queues `lease_fenced` commands to holders; the machine can never be scheduled again.
- **No broad credentials on machines.** No GitHub tokens, no Cloudflare account credentials, no R2 credentials. A machine holds its tunnel token (can run only that tunnel) and its OpenSandbox API key. Checkpoints move through the control plane.
- **Tenant isolation.** A machine is only ever scheduled for its owning user (`selectCompute` input is that user's own machines); one OpenSandbox server has one API key, so machines are single-tenant by construction.
- **Explicit resource limits** apply to the Compose services and to each sandbox (CPU/memory).

---

## Previews

Running untrusted web apps on the IDE origin would let preview JavaScript reach IDE storage and `/api/*`, so previews use `<sandboxId>-<port>-<PREVIEW_DOMAIN>` (a separate origin per sandbox and port, opened in a separate tab). `POST /api/threads/:id/preview` (Clerk-authenticated) issues a ticket valid for up to one hour; the preview host redeems it for a host-only cookie and removes it from the URL, and rejects missing, expired, tampered or cross-sandbox tickets with `401`. Clerk tokens never go to preview origins. A sandbox with no active lease returns `503` and does not allocate compute. Internal files/artifacts open on `/resources/:threadId/:resourceId` with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN` (only the IDE's Resource Viewer may frame them; it loads them with scripts disabled). Every other IDE route sends `X-Frame-Options: DENY`. The viewer's `GET /api/frame-check` (signed-in only) fetches a page's headers server-side to decide whether it can be framed; results are cached for 10 minutes.

---

## Decisions and limitations

Be explicit about what is **not** guaranteed:

**Verification status**

- Nothing has been run against real Cloudflare (Workers, DO, Containers, R2, Access, Tunnel), OpenSandbox, GitHub Actions or a browser. Tests run the production runtimes in an in-process simulation (`src/local/world.ts`) with fakes for containers and the Cloudflare API.

**Machines**

- The Docker socket is root-equivalent on the host. OpenSandbox needs it to create sibling containers; use rootless Docker and/or gVisor/Kata, and dedicate the machine to Starling.
- OpenSandbox's server proxy route used to reach sandbox ports is deprecated upstream, and it **may forward the `OPEN-SANDBOX-API-KEY` header into the sandbox** (unverified). Treat the machine API key as exposed to code running in a sandbox on that same machine until verified; it protects only that single-tenant machine.
- Cloudflare Access service-token auth in front of WebSocket upgrades is unverified.
- OpenSandbox umbrella images are not signed; the control is the digest pin. The Starling runtime image is cosign-signed in CI, but nothing on the machine verifies it at pull time.
- Per-tunnel scoping of the Worker's Cloudflare API token is unverified: the token can manage every tunnel and DNS record it is scoped to, so keep it Worker-only.
- One API key per OpenSandbox server (per-tenant keys are Kubernetes-only).
- A machine's CPU architecture is not reported by the machine; it defaults to `amd64` and is flagged as unverified.
- `GET /enroll/:token` is unauthenticated and not rate-limited. Tokens carry 256 bits of secret so guessing is infeasible, but bogus tokens can cause empty `User` Durable Objects to be instantiated.
- A machine is marked offline after an unreachable release and has to be re-verified manually; there is no polling or heartbeat.

**Managed sandboxes**

- **HTTPS interception is unverified.** The platform exposes separate APIs for plain HTTP (`interceptAllOutboundHttp`, the catch-all we have always registered) and HTTPS (`interceptOutboundHttps(addr, binding)`, per address). `ComputeHost.start()` now registers the latter for the four GitHub hosts, under both address spellings (`host` and `host:443`; see `HTTPS_INTERCEPT_ADDRESS_FORMATS`), and re-registers on every `start()` including when the container is already running. Nobody has run this against a real container. If the platform ignores it, nothing regresses: requests reach GitHub directly with no credential, and the `github_*` tools remain the way to use GitHub. Run the probe (below) on a real deploy.
- Until the probe says otherwise, assume the host allowlist does **not** apply to HTTPS to hosts that are not registered for interception (it applies to plain HTTP).
- The sandbox's TLS clients must trust the interception CA. After start, `ComputeHost` builds `/etc/ssl/certs/starling-ca-bundle.crt` (system roots plus `/etc/cloudflare/certs/cloudflare-containers-ca.crt`) and `exec` points `GIT_SSL_CAINFO`, `SSL_CERT_FILE`, `CURL_CA_BUNDLE` and `REQUESTS_CA_BUNDLE` at it. Processes started by the supervisor (rather than `exec`) do not get these variables.
- Self-hosted (OpenSandbox) machines have no `Outbound` in their egress path, so plain `git`/`gh` cannot authenticate there and `GH_TOKEN` is only a placeholder that GitHub rejects. They keep the `github_*` tools. A control-plane proxy route is the follow-up that would cover them.
- The write allowlist is a guard, not a boundary: `resource_associate` is agent-controlled, so a thread can add any repository it can name to its own resources. The OAuth token's scopes (`repo`, `workflow`, `read:org`) and GitHub's own permissions remain the real bound, and the denied endpoints above are what stops a prompt-injected agent from using `repo` for admin actions. GraphQL mutations cannot be scoped to a repository (they carry node ids), only to an operation name.
- Untrusted code inside a sandbox can use the egress allowlist (e.g. reach `registry.npmjs.org`, `github.com` anonymously), and on managed sandboxes can use the user's GitHub credential through `Outbound` for anything the policy allows, within the limits above.

### Verifying GitHub egress credential injection

The probe is baked into the sandbox image and sends no credentials itself. On a deployed preview, open a thread and have the agent (or you, through `exec_command`) run:

```
node /usr/local/share/starling/probe-github-egress.ts            # add owner/repo to read a specific repository
```

It checks Node's `fetch`, `curl`, `git ls-remote` and `gh api user` (each trusts certificates differently). `Outbound` tags every GitHub response with `x-starling-egress: <injected|anonymous|passthrough|denied>; via=<registration>`, so a header proves the request was intercepted, `injected` with HTTP 200 from `GET /user` proves the credential was added on the way out, and `via=https:host` or `via=https:host:443` shows which address spelling the platform honored. It also reports whether HTTPS to a non-GitHub host is filtered. A result of `NOT intercepted` means HTTPS is not reaching `Outbound`; keep the `github_*` tools. To register only the spelling that worked, set the Worker variable `HTTPS_INTERCEPT_ADDRESS_FORMATS` (for example `host:443`) or edit the list in `src/worker/compute-host.ts`.

**Leases, checkpoints, previews**

- An expired lease is not proof that compute stopped. The old environment is cleaned up on the next grant (and by `lease_fenced`), so there is a window in which an orphaned environment may still run; stale checkpoint writes from it are rejected by generation.
- Work since the last checkpoint can be lost if a lease expires mid-run.
- Preview tickets are valid for up to one hour and cannot be revoked per request.
- Preference changes (for example switching to cloud-only) apply at the next lease renewal or placement, not instantly.
- Checkpoint layers are held in memory during capture/restore (512 MiB total cap) against the 128 MB Durable Object memory limit; very large repositories can fail. `.git` directories with more than 50,000 loose objects exceed `maxFiles`.
- Legacy sandbox checkpoints from the earlier single-sandbox design are not migrated.

**Agent**

- Approvals provide gate parity only: the same mutating tools are gated as before; prompt-injection containment is a mitigation, not a guarantee.
- The agent can merge a pull request (`github_pr_merge`, behind the **Merge** and **Babysit** quick actions). It merges only what GitHub allows: branch protection, required checks and required reviews are never bypassed, and a refused merge comes back to the agent as a refusal with GitHub's reason. Tool definitions mark it `requiresApproval`, but the runtime does not read that flag for any tool yet, so no approval card precedes the merge: a repository without branch protection has no gate between the agent and its default branch.
- A long agent run is a floating promise guarded by a 60-second watchdog alarm; an evicted Thread DO fails the orphaned run on recovery.

**Deployment**

- Rollback does not undo Durable Object migrations or data (see [DEPLOYMENT.md](./DEPLOYMENT.md)).
- Wrangler rejects `instance_type`/`max_instances` together with `scheduling_policy: durable_object`, so container size is not pinned in `wrangler.jsonc`; per-user concurrency limits bound it instead.
- The arm64 runtime image build is configured but its result is unchecked.
