# Starling Deployment Guide

Everything except the one-time external bootstrap below is automated by GitHub Actions. Infrastructure is declared in [`wrangler.jsonc`](../wrangler.jsonc) and [`scripts/provision-cloudflare.ts`](../scripts/provision-cloudflare.ts); there is no manual dashboard configuration after bootstrap.

| Workflow | Trigger | Does |
| --- | --- | --- |
| [`pr.yml`](../.github/workflows/pr.yml) | pull request | Parallel `typecheck`, `test` (arch check + vitest), `build`, and desktop/mobile Playwright checks. |
| [`main.yml`](../.github/workflows/main.yml) | push to `main`, manual | verify **in parallel with** the content-addressed sandbox image (multi-arch GHCR, cosign keyless-signed, by digest; its amd64 variant mirrored to `registry.cloudflare.com`; both skipped when the image inputs are unchanged) -> provision -> sync secrets -> `wrangler deploy` with the prebuilt image -> `/healthz` smoke test -> automatic rollback on smoke failure. A deploy whose commit is no longer the tip of `main` is skipped. |
| [`rollback.yml`](../.github/workflows/rollback.yml) | manual | `wrangler rollback` (previous deployment, or a given version id) + smoke test. |
| [`nightly.yml`](../.github/workflows/nightly.yml) | cron, manual | High-iteration property/simulation tests, Playwright e2e, benchmarks (artifact), and an optional real-Cloudflare tunnel/DNS lifecycle check (skipped when credentials are absent). |

Target budgets: PR checks under 1 minute, `main` merge-to-live about 1-2 minutes when `container/` is unchanged, nightly 45-60 minutes.

**Why deploys are fast.** `node_modules` is cached by lockfile hash (`.github/actions/setup`), tests are sharded, and the sandbox image is content-addressed: its tag is a hash of every file the Dockerfile reads (`container/**`, `.dockerignore`, local `COPY` sources). An unchanged hash means no Docker build, no push, and no Cloudflare image preparation. `wrangler deploy` runs against a generated `wrangler.deploy.json` that points the container at that prebuilt, digest-pinned image. `wrangler.jsonc` keeps the Dockerfile form, so a local `npm run deploy` still builds it. Apt and npm packages inside the image are refreshed only when those inputs change; to pick up upstream updates, bump `org.opencontainers.image.version` in `container/Dockerfile`. Property tests run with `FAST_CHECK_NUM_RUNS` = 50 by default and 5000 nightly (`npm run test:nightly` reproduces it locally); expensive properties cap their nightly runs and scale their timeouts with the run count (`tests/helpers/property-budget.ts`). These are targets, not measurements: no workflow has been run yet.

---

## 1. One-time bootstrap (external, manual)

### 1.1 Cloudflare

- Workers Paid plan with Workers AI, Durable Objects (SQLite), R2, and Containers enabled.
- The zone `starling.codes` on Cloudflare.
- **Universal SSL** covering `starling.codes` and `*.starling.codes`. Previews and machines use one subdomain label (`sbx-…-3000-preview.starling.codes`, `mach-…-machines.starling.codes`), so no paid certificate add-on is required.
- Proxied DNS for `*.starling.codes` (orange-clouded placeholder `AAAA 100::`). Existing proxied wildcard records are preserved; an existing DNS-only wildcard requires review before proxying. Worker routes match only the preview suffixes. Machine hostnames get their own proxied CNAME per machine at enrollment, which takes precedence over the wildcard.
- An API token. Scope names change over time: use the names shown in the dashboard (My Profile -> API Tokens) at the time. Required capabilities:
  - Account: Workers Scripts (Edit), Workers R2 Storage (Edit), Containers (Edit), Cloudflare Tunnel (Edit), Access: Apps and Policies (Edit), Access: Service Tokens (Edit), Account Settings (Read)
  - Zone `starling.codes`: Workers Routes (Edit), DNS (Edit)
  - Store it as `CLOUDFLARE_API_TOKEN` (CI deploy and `npm run provision`).
- **Recommended: a second, narrower token** for the running Worker (`MACHINES_CF_API_TOKEN`) limited to Account: Cloudflare Tunnel (Edit) and Zone `starling.codes`: DNS (Edit). The Worker needs nothing else to enroll and revoke machines. Per-tunnel token scoping is UNVERIFIED, so this token can manage every tunnel and DNS record in the account; keep it Worker-only.
- **`npm run setup:machines`** ([`scripts/setup-machines.ts`](../scripts/setup-machines.ts), `-- --env staging` for staging) does all of the machine setup interactively: opens Cloudflare's Create Token page prefilled, checks the pasted token by creating and deleting a test tunnel and DNS record, stores `MACHINES_CF_API_TOKEN` / `MACHINES_CF_ZONE_ID` in the GitHub environment, pins missing image refs, deploys, and confirms `/healthz` reports `machines.ready`. Re-running it is safe; `--reconfigure` replaces the token.

### 1.2 Clerk and GitHub OAuth

Starling delegates authentication and GitHub OAuth token storage to Clerk (`app_3NDv5ePG46m06SIFWzAEdUqx9oY`).

1. Create a GitHub OAuth App (Settings -> Developer settings -> OAuth Apps). Homepage `https://starling.codes` (or the staging origin); callback URL = the **Authorized Redirect URI** Clerk shows for its GitHub connection.
2. Clerk Dashboard -> Configure -> SSO Connections -> GitHub -> **Use custom credentials** ON (Clerk's shared dev credentials cannot request custom scopes). Paste the OAuth App's client id/secret.
3. Enable the scopes in `REQUIRED_GITHUB_OAUTH_SCOPES` ([`src/integrations/clerk/auth.ts`](../src/integrations/clerk/auth.ts)): `repo`, `workflow`, `read:org`, `read:user`, `user:email`.
4. Clerk -> Domains: add `starling.codes` (and the staging origin). `npm run setup:github-auth` ([`scripts/setup-github-auth.ts`](../scripts/setup-github-auth.ts)) walks through the GitHub connection setup, and when `CLERK_SECRET_KEY` is a live key `ensure-dns.ts` also creates the Clerk production CNAME records.

### 1.3 GitHub repository

Create GitHub Environments `production` and `staging` (secrets/vars below may be repository- or environment-scoped).

| Name | Kind | Purpose |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | secret | Deploy + provisioning token (1.1). `main.yml` fails the run (it never silently skips) when this, `CLOUDFLARE_ACCOUNT_ID`, `CLERK_SECRET_KEY` or `VITE_CLERK_PUBLISHABLE_KEY` is missing. |
| `CLOUDFLARE_ACCOUNT_ID` | secret or var | Target account. |
| `MACHINES_CF_API_TOKEN` | secret | Worker-only Tunnel + DNS token (1.1). Synced to the Worker. Without it, Settings -> Connect machine reports that machines are not set up (the deploy only warns). |
| `CLERK_SECRET_KEY`, `CLERK_JWT_KEY` | secrets | Clerk backend API and networkless JWT verification. Synced to the Worker. |
| `GH_WEBHOOK_SECRET` | secret | Synced to the Worker as `GITHUB_WEBHOOK_SECRET` (GitHub forbids secret names starting with `GITHUB_`). `openssl rand -hex 32`. |
| `PREVIEW_SIGNING_SECRET` | secret | Preview ticket HMAC key. `openssl rand -hex 32`. |
| `VITE_CLERK_PUBLISHABLE_KEY` | var | Public Clerk key (`pk_live_...` / `pk_test_...`); baked into the SPA and passed as `CLERK_PUBLISHABLE_KEY`. |
| `MACHINES_CF_ZONE_ID` | var, optional | Zone id of `starling.codes` (DNS for machine hostnames). When unset, `main.yml` looks it up with `CLOUDFLARE_API_TOKEN`. |
| `OPENSANDBOX_IMAGE_REF` | var | `docker.io/opensandbox/server@sha256:<digest>`. **Must be digest-pinned**; the deploy fails otherwise. |
| `OPENSANDBOX_EXECD_IMAGE_REF` | var | `docker.io/opensandbox/execd@sha256:<digest>`. Required by OpenSandbox; digest-pinned and pre-pulled before the server starts. |
| `CLOUDFLARED_IMAGE_REF` | var | `docker.io/cloudflare/cloudflared@sha256:<digest>`. Same rule. |

Choose the three upstream digests deliberately (inspect the release, then `docker buildx imagetools inspect <image>:<tag>`). Updating them is a repository-variable change plus a deploy; machines already enrolled keep the digests in their generated file.

The runtime image (`RUNTIME_IMAGE_REF`) is produced by `main.yml` and injected with `--var`; never set it by hand.

Nothing else is required: the first `main.yml` run creates the R2 bucket, the Access service token and Access application, syncs secrets, applies Durable Object migrations, and deploys.

---

### 1.4 Registrar delegation (required once)

Worker routes only receive traffic when the registrar delegates `starling.codes` to Cloudflare. `main.yml` runs [`scripts/ensure-dns.ts`](../scripts/ensure-dns.ts) after `wrangler deploy`: it finds (or creates) the Cloudflare zone, ensures proxied placeholder records for the control-plane host and the preview wildcard (replacing stale registrar parking records), and **fails with the exact nameservers to set** while delegation is missing. Set those nameservers at the registrar, then re-run the workflow. The API token needs Zone:Read and DNS:Edit (Zone:Edit only if the zone must be created).

Until delegation propagates, the Worker is reachable at its `workers.dev` URL. `ADDITIONAL_APP_ORIGINS` in `wrangler.jsonc` lists that origin so Clerk tokens and CSRF checks are accepted there too (comma-separated, `https://` only).

## 2. What the pipeline creates and manages

[`wrangler.jsonc`](../wrangler.jsonc), with full staging parity (`--env staging`; non-inheritable bindings are repeated):

| | Production | Staging |
| --- | --- | --- |
| Worker | `starling` | `starling-staging` |
| Routes | `starling.codes/*`, `*-preview.starling.codes/*` | `staging.starling.codes/*`, `*-preview-staging.starling.codes/*` |
| Durable Objects | `USERS`=`User`, `THREADS`=`Thread`, `COMPUTE`=`ComputeHost` (container-backed) | same, isolated namespaces |
| Migrations | `v1` (`UserDO`, `SandboxDO`), `v2` (+`ThreadDO`, `ComputeHost`; deletes `SandboxDO`), `v3` (renames `UserDO` -> `User`, `ThreadDO` -> `Thread`; data preserved) | same |
| R2 (`STORAGE`) | `starling-storage` | `starling-storage-staging` |
| `MACHINES_DOMAIN` | `machines.starling.codes` | `machines-staging.starling.codes` |
| Cron | `0 3 * * *` (R2 retention sweep) | same |

`scripts/provision-cloudflare.ts` (run by CI as `npm run provision`; needs `TARGET_ENV` + the Cloudflare token) is idempotent and ensures: the R2 bucket; an Access **service token** `starling-worker-<env>`; an Access **application** on `*-<MACHINES_DOMAIN>` with a single Service Auth policy that includes only that token. Cloudflare returns a service token's secret exactly once, so it is written to `.wrangler/provision-secrets.json` (mode 0600, gitignored, masked in logs) and pushed as `MACHINES_ACCESS_CLIENT_ID` / `MACHINES_ACCESS_CLIENT_SECRET`. On later runs the token already exists and nothing is overwritten. To rotate: run with `ROTATE_ACCESS_TOKEN=1` and deploy.

`PREVIEW_DOMAIN` and `MACHINES_DOMAIN` are hostname suffixes, appended to the resource identity with a **hyphen**, not a dot. The asset binding runs the Worker first for every path, so preview roots, assets, and WebSocket requests are authorized and proxied before the IDE's static assets can respond. Production and staging use distinct suffixes and Access applications.

For existing deployments, provision the new suffix-specific Access application before deploying. Legacy `*.machines…` Access applications are retained to protect previously enrolled endpoints; reconnect an existing machine to obtain its new single-level hostname. Reopening a preview resource issues a fresh URL with the new hostname. Old bookmarked preview URLs cannot redirect through a failed TLS handshake and must be replaced.

### Worker runtime configuration

Secrets: `CLERK_SECRET_KEY`, `CLERK_JWT_KEY`, `GITHUB_WEBHOOK_SECRET`, `PREVIEW_SIGNING_SECRET`, `MACHINES_CF_API_TOKEN`, `MACHINES_ACCESS_CLIENT_ID`, `MACHINES_ACCESS_CLIENT_SECRET`.

Vars: `APP_ORIGIN`, `PREVIEW_DOMAIN`, `MACHINES_DOMAIN`, `MACHINES_CF_ACCOUNT_ID`, `MACHINES_CF_ZONE_ID`, `RUNTIME_IMAGE_REF`, `OPENSANDBOX_IMAGE_REF`, `OPENSANDBOX_EXECD_IMAGE_REF`, `CLOUDFLARED_IMAGE_REF`, `CLERK_APPLICATION_ID`, `CLERK_PUBLISHABLE_KEY`, `WORKERS_AI_MODEL`, `GITHUB_API_URL`, `DEFAULT_*`, `MAX_AGENT_STEPS`, `MAX_RUN_TOKENS`. The four image refs are empty in `wrangler.jsonc` and overridden by CI; an empty or unpinned ref makes machine enrollment fail closed.

Google Sheets and user model endpoints need the environment secret `STARLING_VAULT_KEY`. Set it once using 32 random bytes encoded as base64. The deploy workflow syncs it to the Worker.
- Keep the key stable across releases. Replacing it makes existing Sheets grants and saved endpoint API keys unreadable. Users then have to reconnect Sheets and enter their endpoint keys again; the error tells them where.
- Without a key, the Sheets broker rejects connections, reads and writes, and saving an endpoint with an API key fails with 503.

`MODEL_ENDPOINTS_ALLOW_LOOPBACK=true` lets users add `http://localhost` endpoints. It is for local development only; never set it in a deployed environment.

Local dev login stays disabled unless `ALLOW_LOCAL_DEV_LOGIN` is set (never in deployed environments).

---

## 3. Machine enrollment flow (summary)

`GET /healthz` includes `machines: { ready, missing }` (setting names only, never values); Settings refuses to create an enrollment command while anything is missing.

User-facing description: [`MACHINES.md`](./MACHINES.md). Control-plane behavior ([`src/worker/machines.ts`](../src/worker/machines.ts)):

1. Settings -> Compute -> Connect Machine creates a pending machine and a credential `ste_<base64url(userId)>.<32 random bytes>`; only the SHA-256 of the secret is stored. Valid 15 minutes, single use.
2. The user runs `curl -fsSL https://<origin>/enroll/<token> | docker compose -f - up -d`.
3. `/enroll/:token` (unauthenticated; invalid, expired and used tokens all return an identical 404) redeems the token inside the owning `User` Durable Object, then creates a Cloudflare Tunnel (remotely managed), ingress `<machine>-<MACHINES_DOMAIN>` -> `http://opensandbox:8080` (plus the mandatory 404 catch-all), a proxied CNAME to `<tunnel-id>.cfargotunnel.com`, and a random per-machine OpenSandbox API key. It stores endpoint, tunnel id and key in the `User` Durable Object private tables and returns the Compose file once (`Cache-Control: no-store`, never logged).
4. If provisioning fails, created tunnel/DNS are deleted, the pending machine is revoked, and the user generates a new command.
5. The machine's `cloudflared` connects outbound; the control plane probes `GET /v1/sandboxes?pageSize=1` with the API key and the Access service-token headers, then marks the machine online.
6. Revocation: disconnect connectors, delete the tunnel, delete the DNS record (404s tolerated), and delete the machine's secrets and fence its leases in the `User` Durable Object.

The Worker calls the machine hostname with `CF-Access-Client-Id` / `CF-Access-Client-Secret` plus `OPEN-SANDBOX-API-KEY`: Cloudflare Access gates the hostname, OpenSandbox's API key gates the API.

---

## 4. Manual deploy

```bash
npm ci
npm run verify
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... TARGET_ENV=staging   # or production
VITE_CLERK_PUBLISHABLE_KEY=pk_test_... npm run build
npm run provision
npx wrangler secret bulk --env staging < secrets.json
npx wrangler deploy --env staging \
  --var CLERK_PUBLISHABLE_KEY:pk_test_... \
  --var RUNTIME_IMAGE_REF:ghcr.io/<owner>/<repo>/runtime@sha256:<digest> \
  --var OPENSANDBOX_IMAGE_REF:docker.io/opensandbox/server@sha256:<digest> \
  --var OPENSANDBOX_EXECD_IMAGE_REF:docker.io/opensandbox/execd@sha256:<digest> \
  --var CLOUDFLARED_IMAGE_REF:docker.io/cloudflare/cloudflared@sha256:<digest> \
  --var MACHINES_CF_ACCOUNT_ID:$CLOUDFLARE_ACCOUNT_ID --var MACHINES_CF_ZONE_ID:<zone-id>
```

## 5. Smoke test

`main.yml` retries `GET /healthz` (expects `"service":"starling"` and `"authMode":"clerk"`) for about two minutes, then checks the gates below. Run the same checks by hand (adjust the origin for staging):

```bash
BASE_URL="https://starling.codes"
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
curl -fsS -D - "${BASE_URL}/healthz"
test "$(status "${BASE_URL}/api/sync/user/snapshot")" = "401"          # sync requires Clerk auth
case "$(status -X POST "${BASE_URL}/auth/local")" in 403|404|405) ;; *) false;; esac   # no local dev login
test "$(status "${BASE_URL}/enroll/ste_bogus.bogus")" = "404"            # bad enrollment tokens look identical
test "$(status -X POST -H 'x-github-delivery: smoke-1' -H 'x-github-event: ping' -d '{}' "${BASE_URL}/webhooks/github")" = "401"
test "$(status "${BASE_URL}/")" = "200"
```

## 6. Rollback

- **Automatic**: if the smoke step fails, `main.yml` runs `wrangler rollback --yes` (no version id = previous deployment). No version id has to be captured beforehand.
- **Manual**: dispatch `rollback.yml` with the environment, an optional version id (`npx wrangler deployments list`), and a reason. Or locally: `npx wrangler rollback [<VERSION_ID>] [--env staging] --yes`.
- **What rollback does not undo**: Durable Object migrations and SQLite data. The `v2` migration deleted `SandboxDO`; a version that still expects it cannot be rolled back to. Keep `User` / `Thread` schema changes additive, bump `SYNC_SCHEMA_VERSION` for breaking replica layout changes, and note that R2 checkpoints are immutable per id (the User DO keeps the latest 3 per sandbox). Rollback of container image changes is UNVERIFIED; the runtime image digest is a Worker var, so it follows the Worker version.

Durable Object code updates are deferred by default for up to five minutes, so a successful deployment can temporarily serve old runtime behavior in existing threads. For validation against idle staging objects, apply the tested version with `npx wrangler versions deploy <version>@100% --env staging --yes --durable-objects-code-update-mode immediate`. This resets active objects, so finish their runs first. Keep the default deferral for normal deployments. [Cloudflare code-update behavior](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/).

---

## 7. Limitations (read before enabling own-machine compute)

1. **Docker socket = root-equivalent on the host.** The OpenSandbox server must create sibling containers through `/var/run/docker.sock`. Anyone who can execute inside that container (or compromise OpenSandbox) controls the host. Mitigate with rootless Docker and/or a gVisor or Kata runtime via OpenSandbox's `[secure_runtime]`; gVisor conflicts with `networkPolicy`.
2. **Single-tenant machines.** OpenSandbox per-tenant keys are Kubernetes-only; here one server has one API key. A machine runs workloads for its owning user only and the scheduler never places another user's workload on it.
3. **OpenSandbox umbrella images are not cosign-signed** (verified for 1.1.x to 1.2.0; 1.3.0 unconfirmed). The control is the digest pin you choose in `OPENSANDBOX_IMAGE_REF`. The runtime image *is* cosign keyless-signed (GitHub OIDC) in `main.yml`, but nothing on the machine verifies the signature at pull time.
4. **OpenSandbox server proxy route deprecation.** Reaching sandbox ports through the server's proxy route is deprecated upstream; the previews/ports path depends on it. Track upstream.
5. **Preview transport validation.** Public signed HTTPS previews and browser WebSockets pass on both managed compute and Worker → Access → Tunnel → OpenSandbox, including after moving a checkpoint between backends. The single-level hostnames use the existing Universal certificate. Missing/incorrect Access credentials return 403; a missing OpenSandbox API key returns 401. Managed preview traffic uses the ComputeHost HTTP handler because WebSocket upgrade responses cannot cross RPC.
6. **Per-tunnel API token scoping is UNVERIFIED**, so the Worker's Cloudflare token can manage all tunnels in the account.
7. **Pinned-image compatibility.** The generated configuration was exercised against the server/execd digests recorded in [WORKSPACE_AUDIT.md](WORKSPACE_AUDIT.md#live-service-validation). The lifecycle server joins a per-machine sandbox network and proxies to sandbox IPs; host-published ports stay on loopback. Re-run `node scripts/validate-opensandbox.ts` after changing either image. Access service-token/application/policy creation and repeat provisioning were also validated live; service-token rotation remains unverified live.
8. **Docker Compose >= 2.23.1** is required for inline `configs.content`; live validation used Compose 2.40.3. Compose reads the file from stdin with `-f -`.
9. **Hostname depth.** Keep the configured hostname suffix one label above the zone (for example, `machines.starling.codes`). Adding another dot would require deeper certificate coverage. Resource labels are validated against DNS length limits before provisioning.
10. **Enrollment is single fetch.** If the `curl` response is lost after redemption, generate a new command.
11. **Container sizing.** With `scheduling_policy: durable_object`, wrangler rejects `instance_type` and `max_instances`; `ComputeHost` concurrency is bounded by Starling's own per-user limits instead.
