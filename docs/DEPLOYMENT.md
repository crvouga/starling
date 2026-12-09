# Starling Deployment Guide

This guide covers Cloudflare Infrastructure-as-Code (`wrangler.jsonc`), Clerk + Custom GitHub OAuth App setup, CLI bootstrap, strict **GitHub Secrets vs. Cloudflare Worker Secrets** separation, DNS & wildcard TLS routing, CI/CD deployment, smoke verification, and rollback.

---

## Prerequisites

- **Cloudflare account** on the Workers Paid plan with **Workers AI**, **Durable Objects (SQLite)**, **R2**, and **Cloudflare Containers** enabled.
- **Clerk application**: `app_3NDv5ePG46m06SIFWzAEdUqx9oY` (with separate Development and Production instances as needed).
- **GitHub OAuth App**: Custom OAuth credentials configured under Clerk Dashboard -> **SSO Connections -> GitHub**.
- **Node.js** `>= 22.12` (CI uses Node 24; verified on Node 24 and 26).
- **Docker** (required locally when `wrangler deploy` builds and pushes [`container/Dockerfile`](../container/Dockerfile)).
- **Wrangler** v4 (installed as a project `devDependency`, invoked via `npx wrangler`).

---

## 1. Cloudflare IaC (`wrangler.jsonc`) & Environment Isolation

All Cloudflare bindings and environment settings are declared in [`wrangler.jsonc`](../wrangler.jsonc):

| Setting | Production (default) | Staging (`--env staging`) |
| --- | --- | --- |
| Worker Name | `starling` | `starling-staging` |
| Control Plane Route | `starling.codes/*` | `staging.starling.codes/*` |
| Isolated Preview Route | `*.preview.starling.codes/*` | `*.preview-staging.starling.codes/*` |
| `APP_ORIGIN` | `https://starling.codes` | `https://staging.starling.codes` |
| `PREVIEW_DOMAIN` | `preview.starling.codes` | `preview-staging.starling.codes` |
| Workers AI Binding (`AI`) | `@cf/deepseek-ai/deepseek-v4-flash-0731` | `@cf/deepseek-ai/deepseek-v4-flash-0731` |
| Durable Objects (SQLite, `v1`) | `UserDO`, `SandboxDO` | Isolated staging `UserDO`, `SandboxDO` |
| Sandbox Container (`SandboxDO`) | `./container/Dockerfile` | `./container/Dockerfile` |
| R2 Bucket (`STORAGE`) | `starling-storage` | `starling-storage-staging` |
| Cron Trigger | `0 3 * * *` (daily 30-day R2 artifact sweep) | `0 3 * * *` |
| `CLERK_APPLICATION_ID` | `app_3NDv5ePG46m06SIFWzAEdUqx9oY` | `app_3NDv5ePG46m06SIFWzAEdUqx9oY` |
| Default Inactivity Timeout | `600000` ms (10 min) | `300000` ms (5 min) |
| Default Monthly Budget Cap | `$25` | `$10` |
| Max Agent Steps / Run Tokens | `12` steps / `64000` tokens | `12` steps / `64000` tokens |
| Local Dev Login | Disabled (`ALLOW_LOCAL_DEV_LOGIN` unset) | Disabled (`ALLOW_LOCAL_DEV_LOGIN` unset) |

### Provision R2 Buckets (One-Time)

Create the R2 buckets once per Cloudflare account before the first deploy:

```bash
npx wrangler r2 bucket create starling-storage
npx wrangler r2 bucket create starling-storage-staging
```

SQLite Durable Object namespaces (`UserDO` and `SandboxDO`) are provisioned automatically via the `v1` migration in `wrangler.jsonc`.

---

## 2. Clerk Dashboard & Custom GitHub OAuth App Setup

Starling delegates authentication and GitHub OAuth token storage exclusively to Clerk (`app_3NDv5ePG46m06SIFWzAEdUqx9oY`).

> **Important: Custom OAuth Credentials Required**
> Clerk's built-in shared development credentials **do not support custom OAuth scopes** (`shared_credentials_unsupported`). You MUST configure your own GitHub OAuth App in Clerk Dashboard so Starling can request repository and workflow permissions.

### Step-by-Step Configuration

1. Open **Clerk Dashboard** -> select application **`app_3NDv5ePG46m06SIFWzAEdUqx9oY`**.
2. Go to **Configure -> SSO Connections -> GitHub** and toggle **Use custom credentials** ON.
3. Copy the **Authorized Redirect URI** displayed by Clerk (format: `https://<your-clerk-frontend-api>/v1/oauth_callback`).
4. In **GitHub -> Settings -> Developer settings -> OAuth Apps -> New OAuth App**:
   - **Application name**: `Starling` (or `Starling Staging` / `Starling Dev` for non-prod instances)
   - **Homepage URL**: `https://starling.codes` (or `https://staging.starling.codes` / `http://127.0.0.1:8787`)
   - **Authorization callback URL**: paste the exact Clerk Authorized Redirect URI from step 3.
5. Copy the GitHub OAuth App's **Client ID** and **Client Secret** into Clerk's GitHub SSO connection settings.
6. Under **Scopes** in Clerk's GitHub SSO connection, enable all five required scopes (`REQUIRED_GITHUB_OAUTH_SCOPES` in [`src/integrations/clerk/auth.ts`](../src/integrations/clerk/auth.ts)):
   - `repo`
   - `workflow`
   - `read:org`
   - `read:user`
   - `user:email`
7. Save the connection and verify your production domain (`starling.codes`) and authorized origins are configured in Clerk Dashboard -> **Domains**.

---

## 3. CLI Bootstrap (Clerk + Wrangler)

Link your local checkout to the canonical Clerk application and pull local development keys (gitignored — never commit `.env*` or `.dev.vars`):

```bash
# 1. Authenticate Clerk CLI & link Starling's Clerk application
npx -y clerk@latest auth login
npx -y clerk@latest link --app app_3NDv5ePG46m06SIFWzAEdUqx9oY
npx -y clerk@latest env pull

# 2. Authenticate Wrangler CLI
npx wrangler login
```

Next, push runtime secrets directly to Cloudflare Workers using `wrangler secret put` (see Section 4).

---

## 4. Repo-Owned Hosting & Secrets Management (`starling.codes`)

This repository owns **100% of hosting** ([`wrangler.jsonc`](../wrangler.jsonc) routes for `starling.codes/*`, `*.preview.starling.codes/*`, `staging.starling.codes/*`, `*.preview-staging.starling.codes/*`, Workers AI, SQLite Durable Objects, R2 buckets, Sandbox containers, and cron sweeps) and **automated secret synchronization** via [`.github/workflows/release.yml`](../.github/workflows/release.yml).

### A. GitHub Repository / Environment Secrets & Variables (Single Control Point)

Configure in **GitHub Repository Settings -> Secrets and variables -> Actions** (using `staging` and `production` GitHub Environments for per-environment isolation). On every release deploy, `release.yml` idempotently ensures the R2 bucket exists, syncs any configured runtime secrets into Cloudflare Worker Secrets via `wrangler secret bulk` over stdin (never printed to logs or written to disk), and deploys to `starling.codes`:

| Name | Kind | Synced To | Purpose |
| --- | --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | **Secret** | CI deploy only | Cloudflare API token with Workers Scripts Edit, Durable Objects, R2, Containers, Workers AI, and Account Read permissions. Deploy skips cleanly if unset. |
| `CLOUDFLARE_ACCOUNT_ID` | **Secret** | CI deploy only | Target Cloudflare Account ID. |
| `CLERK_SECRET_KEY` | **Secret** | Cloudflare Worker Secret | Authenticates Clerk backend API calls (`authenticateRequest`, `users.getUser`, server-side `getUserOauthAccessToken`). |
| `CLERK_JWT_KEY` | **Secret** (recommended) | Cloudflare Worker Secret | PEM public key enabling zero-latency networkless Clerk JWT verification in Cloudflare Workers. |
| `GH_WEBHOOK_SECRET` | **Secret** | Cloudflare Worker Secret `GITHUB_WEBHOOK_SECRET` (GitHub forbids Actions secret names starting with `GITHUB_`) | Verifies `X-Hub-Signature-256` on `POST /webhooks/github` and signs/verifies per-user `?u=<clerkUserId>&sig=<hmac>` webhook routing params (`openssl rand -hex 32`). |
| `PREVIEW_SIGNING_SECRET` | **Secret** | Cloudflare Worker Secret | Signs and verifies short-lived HMAC-SHA256 preview tickets for `*.preview.starling.codes` (`openssl rand -hex 32`). |
| `VITE_CLERK_PUBLISHABLE_KEY` | **Variable** (public) | Vite build + Worker var | Public Clerk Publishable Key (`pk_live_...` for production, `pk_test_...` for staging) baked into the SPA and forwarded to the Worker as `CLERK_PUBLISHABLE_KEY`. |
| `HEROUI_AUTH_TOKEN` | **Secret** (optional) | CI install only | Authenticates optional licensed `@heroui-pro/react`; builds automatically fall back to HeroUI OSS v3 when unset. |
| `GITHUB_CONTRACT_TOKEN` | **Secret** (optional) | `nightly.yml` | Enables nightly live GitHub REST API contract check. |

### B. Direct Cloudflare Worker Secrets (Optional Manual Override)

If you prefer setting or rotating runtime secrets directly in Cloudflare without storing them in GitHub Secrets, leave the runtime secrets unset in GitHub (`release.yml` preserves existing Cloudflare Worker Secrets) and run `wrangler secret put`:

```bash
# Production runtime secrets (starling.codes)
npx wrangler secret put CLERK_SECRET_KEY
npx wrangler secret put CLERK_JWT_KEY
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler secret put PREVIEW_SIGNING_SECRET

# Staging runtime secrets (staging.starling.codes)
npx wrangler secret put CLERK_SECRET_KEY --env staging
npx wrangler secret put CLERK_JWT_KEY --env staging
npx wrangler secret put GITHUB_WEBHOOK_SECRET --env staging
npx wrangler secret put PREVIEW_SIGNING_SECRET --env staging
```

### C. Public Non-Secret Vars (`wrangler.jsonc` / `--var`)

- `APP_ORIGIN`: `"https://starling.codes"` (staging: `"https://staging.starling.codes"`).
- `PREVIEW_DOMAIN`: `"preview.starling.codes"` (staging: `"preview-staging.starling.codes"`).
- `CLERK_APPLICATION_ID`: `"app_3NDv5ePG46m06SIFWzAEdUqx9oY"` (committed in `wrangler.jsonc`).
- `CLERK_PUBLISHABLE_KEY` / `VITE_CLERK_PUBLISHABLE_KEY`: Public Clerk publishable key (safe to expose to browsers; passed automatically by `release.yml` via `--var`).

---

## 5. DNS, Routes & Wildcard TLS Setup

### Registrar delegation (required once)

Worker routes only receive traffic when the registrar delegates `starling.codes` to Cloudflare. The **Deploy** workflow runs `scripts/ensure-dns.ts` after `wrangler deploy`: it finds (or creates) the Cloudflare zone, ensures proxied placeholder records for the control-plane host and preview wildcard (replacing stale registrar parking records), and **fails with the exact nameservers to set** while delegation is missing. Set those nameservers at the registrar, then re-run Deploy. The API token needs Zone:Read and DNS:Edit (Zone:Edit only if the zone must be created).

Until delegation propagates, the Worker is reachable at its `workers.dev` URL. `ADDITIONAL_APP_ORIGINS` in `wrangler.jsonc` lists that origin so Clerk tokens and CSRF checks are accepted there too.

### Control Plane Domains
Attach Worker Routes or Custom Domains in Cloudflare Dashboard (zone: `starling.codes`):

| Hostname | Target Worker | Purpose |
| --- | --- | --- |
| `starling.codes` | `starling` | Production IDE, sync API & webhooks |
| `staging.starling.codes` | `starling-staging` | Staging IDE, sync API & webhooks |

### Isolated Preview Subdomains (`*.preview.starling.codes`)
1. Add proxied DNS records (orange-clouded `AAAA` `100::` placeholder records) for:
   - `*.preview.starling.codes`
   - `*.preview-staging.starling.codes`
2. Ensure Worker Routes (already declared in `wrangler.jsonc`) match:
   - `*.preview.starling.codes/*` -> Worker `starling`
   - `*.preview-staging.starling.codes/*` -> Worker `starling-staging`
3. **Multi-Level Wildcard TLS Requirement**: Cloudflare Universal SSL covers only `starling.codes` and first-level `*.starling.codes`. HTTPS on `*.preview.starling.codes` and `*.preview-staging.starling.codes` requires either:
   - **Cloudflare Advanced Certificate Manager (ACM)** covering `*.preview.starling.codes` and `*.preview-staging.starling.codes`, **or**
   - Delegating `preview.starling.codes` as its own Cloudflare subdomain zone so Universal SSL covers `*.preview.starling.codes`.

### GitHub Repository Webhooks
Starling uses signed per-user callback URLs generated by `buildSignedWebhookCallbackUrl` (`https://starling.codes/webhooks/github?u=<clerkUserId>&sig=<hmac>`), with content type `application/json`, secret `GITHUB_WEBHOOK_SECRET`, and events: `pull_request`, `pull_request_review`, `issues`, `check_run`, `release`.

---

## 6. Deploying

### Automated CI/CD (Recommended)
Pushing to `main` triggers [`.github/workflows/release.yml`](../.github/workflows/release.yml), which executes:
1. Credential gate: fails the run (never silently skips) if `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLERK_SECRET_KEY` or `VITE_CLERK_PUBLISHABLE_KEY` is missing
2. Typecheck + production Vite build (with `VITE_CLERK_PUBLISHABLE_KEY`)
3. R2 bucket provisioning + Worker secret sync
4. `npx wrangler deploy` (builds the sandbox container image; needs Docker, present on `ubuntu-latest`)
5. Post-deploy smoke test against the live URL (health, Clerk auth active, auth gates, webhook signature gate)

To deploy to staging on demand, dispatch **Release & Deploy** (`workflow_dispatch`) with `target_environment: staging`.

### Manual CLI Deploy

```bash
npm ci
npm run verify

# Staging
VITE_CLERK_PUBLISHABLE_KEY="pk_test_..." npm run build
npx wrangler deploy --env staging --var "CLERK_PUBLISHABLE_KEY:pk_test_..."

# Production
VITE_CLERK_PUBLISHABLE_KEY="pk_live_..." npm run build
npx wrangler deploy --var "CLERK_PUBLISHABLE_KEY:pk_live_..."
```

---

## 7. Post-Deploy Smoke Test

Run after every staging or production deploy (adjust `BASE_URL` and `PREVIEW_HOST` for staging):

```bash
BASE_URL="https://starling.codes"
PREVIEW_HOST="smoke-3000.preview.starling.codes"

# 1. Health endpoint & hardened response headers
curl -fsS -D - "${BASE_URL}/healthz"
# Expect: HTTP 200, {"ok":true,"service":"starling",...}, X-Content-Type-Options: nosniff, X-Frame-Options: DENY

# 2. Control-plane Clerk JWT gate
test "$(curl -s -o /dev/null -w '%{http_code}' "${BASE_URL}/api/sync/snapshot")" = "401"

# 3. Local dev login unreachable in production (403/404/405)
case "$(curl -s -o /dev/null -w "%{http_code}" -X POST "${BASE_URL}/auth/local")" in 403|404|405) ;; *) false;; esac

# 4. Isolated preview origin rejects missing/invalid preview tickets
test "$(curl -s -o /dev/null -w '%{http_code}' "https://${PREVIEW_HOST}/")" = "401"

# 5. Webhook endpoint rejects unsigned payloads
test "$(curl -s -o /dev/null -w '%{http_code}' -X POST \
  -H 'x-github-delivery: smoke-1' -H 'x-github-event: ping' \
  -d '{}' "${BASE_URL}/webhooks/github")" = "401"
```

---

## 8. Rollback

### Option A: Instant CLI Rollback
```bash
# Production
npx wrangler deployments list
npx wrangler rollback <VERSION_ID> --yes

# Staging
npx wrangler deployments list --env staging
npx wrangler rollback <VERSION_ID> --env staging --yes
```

### Option B: GitHub Actions Rollback
Dispatch **Release & Deploy** (`workflow_dispatch`) with:
- `target_environment`: `production` or `staging`
- `rollback_version_id`: `<VERSION_ID>` from `wrangler deployments list`

The `rollback` job runs `wrangler rollback` and re-verifies `/healthz`.

### SQLite Durable Object & Checkpoint Rollback Safety
- Keep `UserDO` and `SandboxDO` SQLite schema changes strictly **additive and backward-compatible** (`CREATE TABLE IF NOT EXISTS`, nullable columns) and increment `SYNC_SCHEMA_VERSION` when breaking client replica layouts so clients cleanly resync.
- R2 checkpoints (`tenants/<userId>/checkpoints/...`) are immutable per checkpoint ID and retained for 14 days (latest verified checkpoint exempt from GC), ensuring safe sandbox restoration after any Worker rollback.
