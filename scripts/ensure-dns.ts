#!/usr/bin/env node
/**
 * Idempotently ensures the Cloudflare zone for the Starling domain is set up so the
 * Worker routes declared in `wrangler.jsonc` actually receive traffic.
 *
 *  1. Finds (or creates) the `starling.codes` zone in the Cloudflare account.
 *  2. Ensures proxied records for the control-plane host and the zone wildcard used by previews.
 *     Replaces stale control-plane records with `AAAA 100::`; preserves an existing proxied
 *     wildcard because unrelated hosts may use it, and creates a placeholder if absent.
 *  3. For production, creates the DNS-only CNAME records Clerk requires for its production
 *     domain (frontend API, accounts portal, email, DKIM), read from Clerk's Backend API.
 *     Non-fatal: a failure only warns, since the Clerk dashboard shows the same records.
 *  4. Fails loudly, printing the exact nameservers to set at the registrar, while the zone is
 *     not yet active (i.e. the registrar still delegates to someone else).
 *
 * Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, TARGET_ENV (production|staging),
 * optional CLERK_SECRET_KEY (sk_live_… enables the Clerk CNAME step).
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
    ? [`staging.${ZONE_NAME}`, `*.${ZONE_NAME}`]
    : [ZONE_NAME, `*.${ZONE_NAME}`];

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
  // The root wildcard is shared with unrelated subdomains. A proxied record already routes
  // our suffix-specific Worker hosts; never replace the origin of someone else's wildcard.
  if (name === `*.${ZONE_NAME}` && routable.length > 0) {
    if (routable.every((r) => r.proxied)) {
      console.log(`ok: ${name} existing proxied wildcard preserved`);
      return;
    }
    throw new Error(`Existing DNS-only wildcard ${name} cannot route previews; enable proxying after reviewing its other uses.`);
  }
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

interface ClerkCnameTarget {
  readonly host: string;
  readonly value: string;
}

/**
 * Clerk also requires a TXT record at `_dmarc.<zone>` for its email setup, but its Backend API only
 * reports CNAME targets. The value Clerk expects is fixed (Platform API `dns_targets`).
 */
async function ensureDmarcTxt(zone: Zone): Promise<void> {
  const name = `_dmarc.${ZONE_NAME}`;
  const want = "v=DMARC1; p=none;";
  const existing = await cf<DnsRecord[]>(
    "GET",
    `/zones/${zone.id}/dns_records?name=${encodeURIComponent(name)}&type=TXT&per_page=100`,
  );
  const norm = (v: string) => v.replace(/^"|"$/g, "").trim();
  if (existing.some((r) => norm(r.content).toLowerCase().startsWith("v=dmarc1"))) {
    console.log(`ok: ${name} TXT already present`);
    return;
  }
  await cf("POST", `/zones/${zone.id}/dns_records`, {
    type: "TXT",
    name,
    content: want,
    ttl: 1,
    comment: "Managed by scripts/ensure-dns.ts; required by Clerk production instance.",
  });
  console.log(`created: ${name} TXT ${want}`);
}

/** Clerk production domains require unproxied CNAMEs (proxying breaks cert issuance + email). */
async function ensureClerkRecords(zone: Zone): Promise<void> {
  const clerkKey = process.env.CLERK_SECRET_KEY ?? "";
  if (targetEnv !== "production" || !clerkKey.startsWith("sk_live_")) {
    console.log("skip: Clerk DNS records (needs production target and an sk_live_ CLERK_SECRET_KEY)");
    return;
  }
  try {
    const res = await fetch("https://api.clerk.com/v1/domains", {
      headers: { authorization: `Bearer ${clerkKey}` },
    });
    if (!res.ok) throw new Error(`Clerk API responded ${res.status}`);
    const body = (await res.json()) as {
      data?: { name?: string; cname_targets?: ClerkCnameTarget[] | null }[];
    };
    const targets = (body.data ?? [])
      .filter((d) => !d.name || d.name === ZONE_NAME)
      .flatMap((d) => d.cname_targets ?? []);
    if (targets.length === 0) {
      console.warn("::warning::Clerk returned no CNAME targets; add the records from the Clerk dashboard.");
      return;
    }
    await ensureDmarcTxt(zone);
    for (const t of targets) {
      const name = t.host.endsWith(`.${ZONE_NAME}`) || t.host === ZONE_NAME ? t.host : `${t.host}.${ZONE_NAME}`;
      const value = t.value.replace(/\.$/, "");
      const existing = await cf<DnsRecord[]>(
        "GET",
        `/zones/${zone.id}/dns_records?name=${encodeURIComponent(name)}&per_page=100`,
      );
      const conflicting = existing.filter((r) => ["A", "AAAA", "CNAME"].includes(r.type));
      const ok = conflicting.find((r) => r.type === "CNAME" && r.content === value && r.proxied !== true);
      for (const r of conflicting) {
        if (r === ok) continue;
        console.log(`Removing stale ${r.type} ${r.name} -> ${r.content}`);
        await cf("DELETE", `/zones/${zone.id}/dns_records/${r.id}`);
      }
      if (ok) {
        console.log(`ok: ${name} CNAME ${value}`);
        continue;
      }
      await cf("POST", `/zones/${zone.id}/dns_records`, {
        type: "CNAME",
        name,
        content: value,
        proxied: false,
        ttl: 1,
        comment: "Managed by scripts/ensure-dns.ts; required by Clerk production instance.",
      });
      console.log(`created: ${name} CNAME ${value} (DNS only)`);
    }
  } catch (err) {
    console.warn(`::warning::Could not sync Clerk DNS records: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const zone = await findOrCreateZone();
console.log(`Zone ${zone.name} (${zone.id}) status: ${zone.status}`);

for (const name of hostnames) await ensureRecord(zone, name);
await ensureClerkRecords(zone);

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
