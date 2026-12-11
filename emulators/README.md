# emulators.starling.codes

A free, anonymous service: stateful emulators of 130 services (Stripe, Postgres, S3, Cognito, …), all from [Mockingbird](https://github.com/crvouga/mockingbird). Nothing to provision and nothing to sign up for.

```bash
curl https://emulators.starling.codes/v1/customers \
  -H "x-emulator: stripe" \
  -H "x-emulator-key: $KEY" \
  -H "authorization: Bearer sk_test_anything" \
  -d email=ada@example.com
```

| Header | |
| --- | --- |
| `x-emulator` | Which emulator. `GET /emulators.json` lists them. |
| `x-emulator-key` | Whose state. Any 16 to 128 letters, digits or `_.-`; make one up (`openssl rand -hex 16`). Whoever has it has the state. |
| `x-emulator-origin` | Optional. The origin a proxy is reached at, so links the emulator prints point there. |

Everything else (path, method, body, other headers) is the vendor's own, plus [Mockingbird's controls](https://github.com/crvouga/mockingbird/blob/main/docs/ADMIN_CONTROLS.md) under `/__admin`.

**TCP, and SDKs that cannot send headers.** [bridge.mjs](bridge.mjs) listens locally and adds them. The service serves it at `/bridge.mjs`:

```bash
EMULATOR_KEY=$KEY node bridge.mjs postgres=5432 redis=6379 stripe=4010
```

Redis also takes commands over HTTP (`POST /` with `["SET", "key", "value"]`), and Postgres and SQLite take SQL (`POST /__admin/sql/query` with `{"sql": "…"}`).

**Webhooks** go only to public https hosts that answer `allow` at `/.well-known/starling-emulators`. Otherwise the service would let anyone aim requests at anyone.

## How it works

A Worker of its own, sharing nothing with the app. `sha256(key)/emulator` names a Durable Object, which runs that one emulator in memory:

| File | |
| --- | --- |
| [src/worker.ts](src/worker.ts) | Reads the headers, rate-limits by address, and makes answers safe to serve on this domain. |
| [src/emulator.ts](src/emulator.ts) | The Durable Object: starts the emulator, saves and restores it, carries its sockets, expires it. |
| [src/engines.ts](src/engines.ts) | One interface over HTTP emulators, Postgres, Redis and SQLite. |
| [src/budget.ts](src/budget.ts) | The daily spending ceiling. |
| [src/outbound.ts](src/outbound.ts) | The webhook opt-in. |
| [build.ts](build.ts) | Bundles each emulator as a module loaded only when used. |

State is saved about a second after it changes (less often once saving takes longer), so a deploy or crash can lose the last moments. It is deleted after `IDLE_DAYS` without use.

To add or upgrade an emulator, `npm install --save-exact @crvouga/mockingbird-service-<name>`: the build finds it. If a newer version cannot read older saved state, that emulator starts empty.

## What it can cost

A running emulator leases ten minutes at a time, and `LEASES_PER_DAY` ([wrangler.jsonc](wrangler.jsonc)) caps the total: 5,000 leases is at most about $5 a day of Durable Object duration. Requests, storage and saves are billed on top, and bounded by the rate limit, the 16 MB state cap and expiry. Turn it off with `npx wrangler delete`.

## Develop

```bash
npm ci
npm run dev      # http://localhost:8787
npm test         # the real Worker in workerd
npm run deploy
```

[CI](../.github/workflows/emulators.yml) tests every pull request that touches this folder, and deploys from `main`.
