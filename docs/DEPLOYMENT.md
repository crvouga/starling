# Starling Deployment Guide

This guide covers provisioning, secret configuration, DNS & TLS routing for `starling.codes` and `*.preview.starling.codes`, staging/production isolation, smoke testing, and rollback procedures.

---

## Prerequisites

- **Cloudflare account** on the Workers Paid plan with **Durable Objects (SQLite)**, **R2**, and **Cloudflare Containers** enabled.
- **Node.js** `>= 22.12` (CI uses Node 24; native TypeScript execution verified on Node 24/26).
- **Docker** (required locally when `wrangler deploy` builds and pushes [`container/Dockerfile`](../container/Dockerfile)).
- **Wrangler** v4 (installed as a project `devDependency`, invoked via `npx wrangler`).

---

## 1. Environment Isolation (Staging vs Production)

Both environments are declared in [`wrangler.jsonc`](../wrangler.jsonc) with completely separate Worker scripts, origins, preview domains, R2 buckets, and default limits:

| Setting | Production (default) | Staging (`--env staging`) |
| --- | --- | --- |
| Worker Name | `starling` | `starling-staging` |
| `APP_ORIGIN` | `https://starling.codes` | `https://staging.starling.codes` |
| `PREVIEW_DOMAIN` | `preview.starling.codes` | `preview-staging.starling.codes` |
| R2 Bucket (`STORAGE`) | `starling-storage` | `starling-storage-staging` |
| Durable Objects | `UserDO`, `ThreadDO`, `SandboxDO` (SQLite, `v1`) | Isolated staging instances |
| Default Inactivity Timeout | `600000` ms (10 min) | `300000` ms (5 min) |
| Default Monthly Budget Cap | `$25` | `$10` |
| Local Dev Login | Disabled (`ALLOW_LOCAL_DEV_LOGIN` unset) | Disabled (`ALLOW_LOCAL_DEV_LOGIN` unset) |

---

## 2. Provision R2 Buckets

Create the R2 buckets once per Cloudflare account before the first deploy:

```bash
npx wrangler r2 bucket create starling-storage
npx wrangler r2 bucket create starling-storage-staging
```

Durable Object SQLite namespaces (`UserDO`, `ThreadDO`, `SandboxDO`) are provisioned automatically via the `v1` migration in `wrangler.jsonc`.

---

## 3. DNS, Routes & Wildcard TLS Setup

### Control Plane Domains
Attach Custom Domains or Worker Routes in the Cloudflare Dashboard (zone: `starling.codes`):

| Hostname | Target Worker | Purpose |
| --- | --- | --- |
| `starling.codes` | `starling` | Production IDE & API control plane |
| `staging.starling.codes` | `starling-staging` | Staging IDE & API control plane |

### Isolated Preview Subdomains (`*.preview.starling.codes`)
1. Add proxied DNS records (orange-clouded `AAAA` `100::` placeholder records) for:
   - `*.preview.starling.codes`
   - `*.preview-staging.starling.codes`
2. Add Worker Routes matching:
   - `*.preview.starling.codes/*` -> Worker `starling`
   - `*.preview-staging.starling.codes/*` -> Worker `starling-staging`
3. **Important TLS Requirement for Multi-Level Wildcards**: Cloudflare Universal SSL covers only `starling.codes` and first-level `*.starling.codes`. Serving HTTPS on `*.preview.starling.codes` (and `*.preview-staging.starling.codes`) requires either:
   - **Cloudflare Advanced Certificate Manager (ACM)** with an edge certificate covering `*.preview.starling.codes` and `*.preview-staging.starling.codes`, **or**
   - Delegating `preview.starling.codes` as its own Cloudflare subdomain zone so Universal SSL covers `*.preview.starling.codes`.

Never set a shared parent `Domain=.starling.codes` on session cookies — `starling_session` is intentionally host-only so preview origins cannot read it.

---

## 4. Secret Configuration

### Wrangler Runtime Secrets

Generate strong random values (`openssl rand -hex 32`) for `SESSION_SECRET` and `GITHUB_WEBHOOK_SECRET`, and configure secrets independently for staging and production:

```bash
# Production
npx wrangler secret put SESSION_SECRET
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put GITHUB_WEBHOOK_SECRET

# Optional — enables Sign in with ChatGPT once OpenAI partner OAuth client ID is approved
npx wrangler secret put OPENAI_SIWC_CLIENT_ID
npx wrangler secret put OPENAI_SIWC_CLIENT_SECRET

# Staging (use separate GitHub OAuth app & distinct random secrets)
npx wrangler secret put SESSION_SECRET --env staging
npx wrangler secret put GITHUB_CLIENT_ID --env staging
npx wrangler secret put GITHUB_CLIENT_SECRET --env staging
npx wrangler secret put GITHUB_WEBHOOK_SECRET --env staging
```

| Secret | Required | Purpose |
| --- | --- | --- |
| `SESSION_SECRET` | **Yes** | Signs `starling_session` cookies and short-lived HMAC preview tickets. |
| `GITHUB_CLIENT_ID` | **Yes** | GitHub OAuth App client ID (`https://starling.codes/auth/github/callback`). |
| `GITHUB_CLIENT_SECRET` | **Yes** | GitHub OAuth App client secret. |
| `GITHUB_WEBHOOK_SECRET` | **Yes** | Verifies `X-Hub-Signature-256` on `POST /webhooks/github`. |
| `OPENAI_SIWC_CLIENT_ID` | Optional | OpenAI partner Sign in with ChatGPT OAuth client ID (feature-gated when unset; users fall back to OpenAI API keys in Settings). |
| `OPENAI_SIWC_CLIENT_SECRET` | Optional | Confidential OAuth client secret if issued by OpenAI SIWC. |

### GitHub OAuth & Webhook URLs
- **Production Authorization Callback**: `https://starling.codes/auth/github/callback`
- **Production Webhook URL**: `https://starling.codes/webhooks/github` (Content type `application/json`, events: `pull_request`, `pull_request_review`, `issues`, `check_run`, `release`)
- **Staging Authorization Callback**: `https://staging.starling.codes/auth/github/callback`
- **Staging Webhook URL**: `https://staging.starling.codes/webhooks/github`

### GitHub Actions Secrets & Variables

Configure these in **Repository Settings -> Secrets and variables -> Actions** (and scope environment secrets to `staging` / `production` GitHub Environments):

| Name | Kind | Used By | Purpose |
| --- | --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | Secret | `release.yml` | Workers Scripts Edit, Durable Objects, R2, Containers, and Account Read permissions. Deploy skips cleanly if unset. |
| `CLOUDFLARE_ACCOUNT_ID` | Variable | `release.yml` | Target Cloudflare account ID. |
| `HEROUI_AUTH_TOKEN` | Secret (optional) | `pr.yml`, `release.yml`, `nightly.yml` | Authenticates optional licensed `@heroui-pro/react`; builds automatically fall back to HeroUI OSS when unset. |
| `OPENAI_API_KEY` | Secret (optional) | `nightly.yml` | Enables nightly live OpenAI API contract check. |
| `GITHUB_CONTRACT_TOKEN` | Secret (optional) | `nightly.yml` | Enables nightly live GitHub REST API contract check. |

---

## 5. Deploying

### Automated CI/CD (Recommended)
Pushing to `main` triggers [`.github/workflows/release.yml`](../.github/workflows/release.yml), which runs:
1. Full verification (`npm run verify`)
2. Playwright Desktop & Mobile E2E (`npm run test:e2e`)
3. Sandbox container build & supervisor smoke check (`container/Dockerfile`)
4. `npx wrangler deploy` (when `CLOUDFLARE_API_TOKEN` is configured)
5. Automated post-deploy smoke test

To deploy to staging on demand, dispatch `Release & Deploy` with `target_environment: staging`.

### Manual CLI Deploy

```bash
npm ci
npm run verify
npx wrangler deploy --env staging   # Deploy & verify staging first
npx wrangler deploy                 # Deploy production
```

---

## 6. Post-Deploy Smoke Test

Run after every staging or production deploy (replace `BASE_URL` and `PREVIEW_HOST` for staging):

```bash
BASE_URL="https://starling.codes"
PREVIEW_HOST="smoke-3000.preview.starling.codes"

# 1. Health endpoint & hardened response headers
curl -fsS -D - "${BASE_URL}/healthz"
# Expect: HTTP 200, {"ok":true,"service":"starling",...}, X-Content-Type-Options: nosniff, X-Frame-Options: DENY

# 2. Control-plane authentication gate
test "$(curl -s -o /dev/null -w '%{http_code}' "${BASE_URL}/api/threads")" = "401"

# 3. Local dev login disabled in production
test "$(curl -s -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/auth/local")" = "403"

# 4. Isolated preview origin rejects missing/invalid tickets
test "$(curl -s -o /dev/null -w '%{http_code}' "https://${PREVIEW_HOST}/")" = "401"

# 5. Webhook endpoint rejects unsigned payloads
test "$(curl -s -o /dev/null -w '%{http_code}' -X POST \
  -H 'x-github-delivery: smoke-1' -H 'x-github-event: ping' \
  -d '{}' "${BASE_URL}/webhooks/github")" = "401"
```

---

## 7. Rollback

### Option A: Instant CLI Rollback
List recent Worker versions and roll back immediately to the last known-good version ID:

```bash
# Production
npx wrangler deployments list
npx wrangler rollback <VERSION_ID> --yes

# Staging
npx wrangler deployments list --env staging
npx wrangler rollback <VERSION_ID> --env staging --yes
```

### Option B: GitHub Actions Rollback
Run the **Release & Deploy** workflow (`workflow_dispatch`) with:
- `target_environment`: `production` or `staging`
- `rollback_version_id`: `<VERSION_ID>` from `wrangler deployments list`

The `rollback` job executes `wrangler rollback` and re-verifies `/healthz`.

### SQLite Durable Object & Checkpoint Rollback Safety
- Keep DO SQLite schema changes strictly **additive and backward-compatible** (e.g., `CREATE TABLE IF NOT EXISTS`, nullable columns) so rolling back a Worker version never breaks existing `UserDO`, `ThreadDO`, or `SandboxDO` state.
- Durable R2 checkpoints (`tenants/<userId>/checkpoints/...`) are immutable per checkpoint ID and retained for 14 days (with the latest verified checkpoint exempt from GC), so sandboxes can always restore cleanly after a rollback.
