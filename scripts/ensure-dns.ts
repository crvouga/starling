#!/usr/bin/env node
/**
 * Idempotently ensures the Cloudflare zone for the Starling domain is set up so the
 * Worker routes declared in `wrangler.jsonc` actually receive traffic.
 *
 *  1. Finds (or creates) the `starling.codes` zone in the Cloudflare account.
 *  2. Ensures proxied placeholder records (`AAAA 100::`) exist for the control-plane host
 *     and the isolated preview wildcard, replacing stale A/AAAA/CNAME records on those names
 *     (e.g. registrar parking pages).
 *  3. Fails loudly, printing the exact nameservers to set at the registrar, while the zone is
 *     not yet active (i.e. the registrar still delegates to someone else).
 *
 * Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, TARGET_ENV (production|staging).
 * Token needs: Zone:Read, DNS:Edit (and Zone:Edit only if the zone must be created).
 */

import { resolveNs } from "node:dns/promises";

const API = "https://api.cloudflare.com/client/v4";
const ZONE_NAME = "starling.codes";
const PLACEHOLDER_IPV6 = "100::";

const token = process.env.CLOUDFLARE_API_TOKEN ?? "";
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
const targetEnv = process.env.TARGET_ENV === "staging" ? "staging" : "production";

if (!token || !accountId) {
  console.error("::error::CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required.");
  process.exit(1);
}

interface CfError {
  readonly code: number;
  readonly message: string;
}
interface CfEnvelope<T> {
  readonly success: boolean;
  readonly errors: readonly CfError[];
  readonly result: T;
}
interface Zone {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly name_servers: readonly string[];
}
interface DnsRecord {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly content: string;
  readonly proxied?: boolean;
}

async function cf<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json()) as CfEnvelope<T>;
  if (!json.success) {
    const detail = json.errors.map((e) => `${e.code}: ${e.message}`).join("; ");
    throw new Error(`Cloudflare API ${method} ${path} failed (${res.status}): ${detail}`);
  }
  return json.result;
}

const hostnames =
  targetEnv === "staging"
    ? [`staging.${ZONE_NAME}`, `*.preview-staging.${ZONE_NAME}`]
    : [ZONE_NAME, `*.preview.${ZONE_NAME}`];

async function findOrCreateZone(): Promise<Zone> {
  const zones = await cf<Zone[]>("GET", `/zones?name=${ZONE_NAME}&account.id=${accountId}`);
  const existing = zones[0];
  if (existing) return existing;
  console.log(`Zone ${ZONE_NAME} not found in account; creating it.`);
  return cf<Zone>("POST", "/zones", {
    name: ZONE_NAME,
    account: { id: accountId },
    type: "full",
  });
}

async function ensureRecord(zone: Zone, name: string): Promise<void> {
  const existing = await cf<DnsRecord[]>("GET", `/zones/${zone.id}/dns_records?name=${encodeURIComponent(name)}&per_page=100`);
  const routable = existing.filter((r) => r.type === "A" || r.type === "AAAA" || r.type === "CNAME");
  const keep = routable.find((r) => r.type === "AAAA" && r.content === PLACEHOLDER_IPV6 && r.proxied === true);
  for (const record of routable) {
    if (record === keep) continue;
    console.log(`Removing stale ${record.type} ${record.name} -> ${record.content}`);
    await cf("DELETE", `/zones/${zone.id}/dns_records/${record.id}`);
  }
  if (keep) {
    console.log(`ok: ${name} already proxied (AAAA ${PLACEHOLDER_IPV6})`);
    return;
  }
  await cf("POST", `/zones/${zone.id}/dns_records`, {
    type: "AAAA",
    name,
    content: PLACEHOLDER_IPV6,
    proxied: true,
    ttl: 1,
    comment: "Managed by scripts/ensure-dns.ts; Worker routes in wrangler.jsonc serve this host.",
  });
  console.log(`created: ${name} AAAA ${PLACEHOLDER_IPV6} (proxied)`);
}

const zone = await findOrCreateZone();
console.log(`Zone ${zone.name} (${zone.id}) status: ${zone.status}`);

for (const name of hostnames) await ensureRecord(zone, name);

let delegated: string[] = [];
try {
  delegated = (await resolveNs(ZONE_NAME)).map((n) => n.toLowerCase());
} catch {
  delegated = [];
}
const expected = zone.name_servers.map((n) => n.toLowerCase());
const delegatedToCloudflare = expected.length > 0 && delegated.some((n) => expected.includes(n));

if (zone.status !== "active" || !delegatedToCloudflare) {
  console.error(
    [
      `::error::${ZONE_NAME} is not delegated to Cloudflare yet (zone status: ${zone.status}).`,
      `Set these nameservers at the domain registrar: ${expected.join(", ")}`,
      `Current public nameservers: ${delegated.join(", ") || "(none resolved)"}`,
      `The Worker is already deployed; once delegation propagates, re-run Deploy (workflow_dispatch).`,
    ].join("\n"),
  );
  process.exit(1);
}
console.log(`ok: ${ZONE_NAME} is active and delegated to Cloudflare (${delegated.join(", ")})`);
