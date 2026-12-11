import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { parse as parseYaml } from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDeterministicIdGenerator, type Clock } from "../src/domain/types.ts";
import {
  buildEnrollCommand,
  CloudflareApi,
  CloudflareApiError,
  createEnrollmentCredential,
  DEFAULT_MACHINE_LIMITS,
  generateMachineCompose,
  handleEnrollRequest,
  machineHostname,
  MachineComposeError,
  MachineProvisioningError,
  missingMachineSettings,
  parseEnrollmentToken,
  provisionMachine,
  redeemAndProvision,
  revokeMachineInfra,
  sha256Hex,
  verifyMachineConnectivity,
  type EnrollmentUser,
  type MachineImageRefs,
} from "../src/worker/machines.ts";
import { UserStore } from "../src/worker/user-store.ts";
import { provision } from "../scripts/provision-cloudflare.ts";
import { wrapNodeSqlite } from "./helpers/sqlite.ts";

const D1 = `sha256:${"a".repeat(64)}`;
const D2 = `sha256:${"b".repeat(64)}`;
const D3 = `sha256:${"c".repeat(64)}`;
const IMAGES: MachineImageRefs = {
  cloudflared: `docker.io/cloudflare/cloudflared@${D1}`,
  opensandbox: `docker.io/opensandbox/server@${D2}`,
  execd: `docker.io/opensandbox/execd@${D2}`,
  runtime: `ghcr.io/crvouga/starling-runtime@${D3}`,
};
const TUNNEL_TOKEN = "eyJhIjoiYWNjdCIsInQiOiJ0dW5uZWwtaWQiLCJzIjoic2VjcmV0LXNlY3JldC1zZWNyZXQifQ==";
const API_KEY = "k".repeat(43);
const API_TOKEN = "cf-api-token-super-secret";

class FakeClock implements Clock {
  #now = Date.parse("2026-12-09T12:00:00.000Z");
  now(): number {
    return this.#now;
  }
  advance(ms: number): void {
    this.#now += ms;
  }
}

// ---------------------------------------------------------------------------------------------
// In-test Cloudflare API
// ---------------------------------------------------------------------------------------------

interface Call {
  method: string;
  path: string;
  body: unknown;
  authorization: string | undefined;
}

class FakeCloudflare {
  calls: Call[] = [];
  /** `"METHOD /path-prefix"` -> HTTP status to return with a Cloudflare error envelope. */
  failures = new Map<string, number>();
  tunnels = new Map<string, { name: string; connections: number }>();
  dns = new Map<string, { name: string; content: string }>();
  buckets = new Set<string>();
  serviceTokens: Array<{ id: string; name: string; client_id: string }> = [];
  apps: Array<{ id: string; domain: string }> = [];
  policies = new Map<string, Array<{ id: string; name: string; body: unknown }>>();
  #seq = 0;
  server!: Server;
  baseUrl = "";

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.#handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/client/v4`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  paths(): string[] {
    return this.calls.map((c) => `${c.method} ${c.path.replace("/client/v4", "")}`);
  }

  async #handle(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname.replace("/client/v4", "");
    this.calls.push({
      method: req.method ?? "",
      path: url.pathname,
      body: raw ? JSON.parse(raw) : undefined,
      authorization: req.headers.authorization,
    });
    const send = (status: number, result: unknown, errors: unknown[] = []): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: status < 400, errors, result }));
    };
    const key = `${req.method} ${path}`;
    for (const [prefix, status] of this.failures) {
      if (key.startsWith(prefix)) return send(status, null, [{ code: 9109, message: `boom with ${API_TOKEN}` }]);
    }
    const body = raw ? (JSON.parse(raw) as Record<string, any>) : {};
    let m: RegExpMatchArray | null;
    if (key === "POST /accounts/acct/cfd_tunnel") {
      const id = `tun-${++this.#seq}`;
      this.tunnels.set(id, { name: body["name"], connections: 1 });
      return send(200, { id, token: `token-for-${id}-padding-padding`, name: body["name"] });
    }
    if ((m = path.match(/^\/accounts\/acct\/cfd_tunnel\/([^/]+)\/token$/))) return send(200, `token-for-${m[1]}-padding-padding`);
    if ((m = path.match(/^\/accounts\/acct\/cfd_tunnel\/([^/]+)\/configurations$/)) && req.method === "PUT") return send(200, {});
    if ((m = path.match(/^\/accounts\/acct\/cfd_tunnel\/([^/]+)\/connections$/)) && req.method === "DELETE") {
      const t = this.tunnels.get(m[1]!);
      if (!t) return send(404, null, [{ code: 1003, message: "not found" }]);
      t.connections = 0;
      return send(200, {});
    }
    if ((m = path.match(/^\/accounts\/acct\/cfd_tunnel\/([^/]+)$/)) && req.method === "DELETE") {
      const t = this.tunnels.get(m[1]!);
      if (!t) return send(404, null, [{ code: 1003, message: "not found" }]);
      if (t.connections > 0) return send(400, null, [{ code: 1022, message: "active connections" }]);
      this.tunnels.delete(m[1]!);
      return send(200, {});
    }
    if (key === "POST /zones/zone/dns_records") {
      const id = `dns-${++this.#seq}`;
      this.dns.set(id, { name: body["name"], content: body["content"] });
      return send(200, { id });
    }
    if (key === "GET /zones/zone/dns_records") {
      const name = url.searchParams.get("name");
      return send(200, [...this.dns].filter(([, v]) => v.name === name).map(([id, v]) => ({ id, name: v.name })));
    }
    if ((m = path.match(/^\/zones\/zone\/dns_records\/([^/]+)$/)) && req.method === "DELETE") {
      if (!this.dns.delete(m[1]!)) return send(404, null, [{ code: 81044, message: "not found" }]);
      return send(200, { id: m[1] });
    }
    // bootstrap endpoints
    if ((m = path.match(/^\/accounts\/acct\/r2\/buckets\/([^/]+)$/))) {
      return this.buckets.has(m[1]!) ? send(200, { name: m[1] }) : send(404, null, [{ code: 10006, message: "no such bucket" }]);
    }
    if (key === "POST /accounts/acct/r2/buckets") {
      this.buckets.add(body["name"]);
      return send(200, { name: body["name"] });
    }
    if (key === "GET /accounts/acct/access/service_tokens") return send(200, this.serviceTokens);
    if (key === "POST /accounts/acct/access/service_tokens") {
      const t = { id: `st-${++this.#seq}`, name: body["name"], client_id: `cid-${this.#seq}.access` };
      this.serviceTokens.push(t);
      return send(200, { ...t, client_secret: "SECRET-VALUE-ISSUED-ONCE" });
    }
    if ((m = path.match(/^\/accounts\/acct\/access\/service_tokens\/([^/]+)\/rotate$/))) {
      return send(200, { client_id: this.serviceTokens[0]!.client_id, client_secret: "ROTATED-SECRET" });
    }
    if (key === "GET /accounts/acct/access/apps") return send(200, this.apps);
    if (key === "POST /accounts/acct/access/apps") {
      const a = { id: `app-${++this.#seq}`, domain: body["domain"] };
      this.apps.push(a);
      return send(200, a);
    }
    if ((m = path.match(/^\/accounts\/acct\/access\/apps\/([^/]+)\/policies(?:\/([^/]+))?$/))) {
      const list = this.policies.get(m[1]!) ?? [];
      this.policies.set(m[1]!, list);
      if (req.method === "GET") return send(200, list.map(({ id, name }) => ({ id, name })));
      if (req.method === "POST") {
        const p = { id: `pol-${++this.#seq}`, name: body["name"], body };
        list.push(p);
        return send(200, { id: p.id });
      }
      if (req.method === "PUT") {
        const p = list.find((x) => x.id === m![2])!;
        p.body = body;
        return send(200, { id: p.id });
      }
    }
    send(404, null, [{ code: 7003, message: `no route ${key}` }]);
  }
}

function makeApi(cf: FakeCloudflare): CloudflareApi {
  return new CloudflareApi({
    accountId: "acct",
    apiToken: API_TOKEN,
    zoneId: "zone",
    machinesDomain: "machines.example.test",
    baseUrl: cf.baseUrl,
  });
}

// ---------------------------------------------------------------------------------------------
// Real UserStore on node:sqlite
// ---------------------------------------------------------------------------------------------

function makeStore(clock: Clock = new FakeClock()) {
  const db = new DatabaseSync(":memory:");
  const store = new UserStore(wrapNodeSqlite(db), { clock, ids: createDeterministicIdGenerator() });
  const status = (machineId: string): string | undefined =>
    (db.prepare("SELECT status FROM machines WHERE id = ?").get(machineId) as { status: string } | undefined)?.status;
  return { db, store, status };
}

async function enroll(store: UserStore, clock: Clock, userId = "user_1", machineId = "mach_000001") {
  const cred = await createEnrollmentCredential(userId, clock.now(), 15 * 60_000);
  store.beginEnrollment({ machineId, name: "My laptop", tokenHash: cred.tokenHash, expiresAtMs: cred.expiresAtMs });
  return cred;
}

// ---------------------------------------------------------------------------------------------

describe("missingMachineSettings", () => {
  const pinned = (repo: string) => `docker.io/${repo}@sha256:${"a".repeat(64)}`;
  const complete = {
    MACHINES_CF_API_TOKEN: "tok",
    MACHINES_CF_ACCOUNT_ID: "acct",
    MACHINES_CF_ZONE_ID: "zone",
    MACHINES_DOMAIN: "machines.starling.codes",
    MACHINES_ACCESS_CLIENT_ID: "id.access",
    MACHINES_ACCESS_CLIENT_SECRET: "secret",
    CLOUDFLARED_IMAGE_REF: pinned("cloudflare/cloudflared"),
    OPENSANDBOX_IMAGE_REF: pinned("opensandbox/server"),
    OPENSANDBOX_EXECD_IMAGE_REF: pinned("opensandbox/execd"),
    RUNTIME_IMAGE_REF: pinned("starling/runtime"),
  };

  it("is empty for a complete configuration", () => {
    expect(missingMachineSettings(complete)).toEqual([]);
  });

  it("names absent or blank settings and image refs that are not digest-pinned", () => {
    expect(
      missingMachineSettings({ ...complete, MACHINES_CF_API_TOKEN: undefined, MACHINES_CF_ZONE_ID: " ", RUNTIME_IMAGE_REF: "starling/runtime:latest" }),
    ).toEqual(["MACHINES_CF_API_TOKEN", "MACHINES_CF_ZONE_ID", "RUNTIME_IMAGE_REF"]);
  });
});

describe("enrollment credential", () => {
  it("has the documented format and stores only a SHA-256 of the secret", async () => {
    const now = 1_000;
    const cred = await createEnrollmentCredential("user_abc", now, 60_000);
    expect(cred.token).toMatch(/^ste_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(cred.expiresAtMs).toBe(61_000);
    const parsed = parseEnrollmentToken(cred.token)!;
    expect(parsed.userId).toBe("user_abc");
    expect(cred.tokenHash).toBe(await sha256Hex(parsed.secret));
    expect(cred.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(cred.tokenHash).not.toContain(parsed.secret);
    const other = await createEnrollmentCredential("user_abc", now);
    expect(other.token).not.toBe(cred.token);
  });

  it("round-trips arbitrary user ids and rejects non-canonical or malformed tokens", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 1, maxLength: 80 }), async (userId) => {
        fc.pre(!/[\ud800-\udfff]/.test(userId));
        const cred = await createEnrollmentCredential(userId, 0);
        expect(parseEnrollmentToken(cred.token)?.userId).toBe(userId);
      }),
      { numRuns: 100 },
    );
    const { token } = await createEnrollmentCredential("user_1", 0);
    for (const bad of [
      "",
      "ste_",
      token.replace("ste_", "xxx_"),
      token.slice(0, -1),
      `${token}A`,
      token.replace(".", ""),
      token.replace(/^ste_[^.]+/, "ste_"),
      `ste_AB.${"A".repeat(43)}`, // trailing bits set: not the canonical encoding
      token + "\n",
    ]) {
      expect(parseEnrollmentToken(bad)).toBeNull();
    }
  });

  it("rejects an invalid ttl and builds a stdin-compose enroll command", async () => {
    await expect(createEnrollmentCredential("u", 0, 0)).rejects.toThrow();
    await expect(createEnrollmentCredential("", 0)).rejects.toThrow();
    const { token } = await createEnrollmentCredential("user_1", 0);
    const cmd = buildEnrollCommand("https://starling.codes", token);
    expect(cmd).toBe(`curl -fsSL --proto '=https' --tlsv1.2 'https://starling.codes/enroll/${token}' | docker compose -f - up -d`);
    expect(() => buildEnrollCommand("http://starling.codes", token)).toThrow();
    expect(() => buildEnrollCommand("https://starling.codes", "garbage")).toThrow();
    expect(buildEnrollCommand("http://localhost:8787", token)).toContain("--proto '=http'");
  });

  it("is single-use, expires, and cannot be redeemed with the wrong secret (real UserStore)", async () => {
    const clock = new FakeClock();
    const { store } = makeStore(clock);
    const cred = await enroll(store, clock);
    expect(store.redeemEnrollment(await sha256Hex("not-the-secret"))).toBeNull();
    expect(store.redeemEnrollment(cred.tokenHash)).toEqual({ machineId: "mach_000001" });
    expect(store.redeemEnrollment(cred.tokenHash)).toBeNull();

    const clock2 = new FakeClock();
    const { store: s2 } = makeStore(clock2);
    const c2 = await enroll(s2, clock2);
    clock2.advance(15 * 60_000 + 1);
    expect(s2.redeemEnrollment(c2.tokenHash)).toBeNull();
  });
});

describe("CloudflareApi (in-test HTTP server)", () => {
  let cf: FakeCloudflare;
  beforeEach(async () => {
    cf = new FakeCloudflare();
    await cf.start();
  });
  afterEach(() => cf.stop());

  it("creates tunnel, ingress with mandatory catch-all, and proxied CNAME DNS", async () => {
    const api = makeApi(cf);
    const hostname = api.hostnameFor("mach_000001");
    expect(hostname).toBe("mach-000001-machines.example.test");
    const tunnel = await api.createTunnel("t");
    expect(tunnel.token).toContain(tunnel.id);
    await api.putTunnelIngress(tunnel.id, hostname, "http://opensandbox:8080");
    const dns = await api.createDnsRecord(hostname, tunnel.id);
    expect(cf.dns.get(dns.id)).toEqual({ name: hostname, content: `${tunnel.id}.cfargotunnel.com` });
    expect(await api.getTunnelToken(tunnel.id)).toContain(tunnel.id);

    expect(cf.calls[0]!.body).toEqual({ name: "t", config_src: "cloudflare" });
    expect(cf.calls[1]!.body).toEqual({
      config: { ingress: [{ hostname, service: "http://opensandbox:8080" }, { service: "http_status:404" }] },
    });
    expect(cf.calls[2]!.body).toMatchObject({ type: "CNAME", proxied: true });
    expect(cf.calls.every((c) => c.authorization === `Bearer ${API_TOKEN}`)).toBe(true);
  });

  it("maps API failures to typed errors without leaking the token", async () => {
    const api = makeApi(cf);
    cf.failures.set("POST /accounts/acct/cfd_tunnel", 403);
    const error = await api.createTunnel("t").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CloudflareApiError);
    const e = error as CloudflareApiError;
    expect(e.status).toBe(403);
    expect(e.codes).toEqual([9109]);
    expect(e.operation).toBe("createTunnel");
    expect(e.message).not.toContain(API_TOKEN);
    expect(e.message).toContain("[redacted]");

    const dead = new CloudflareApi({ accountId: "a", apiToken: API_TOKEN, zoneId: "z", machinesDomain: "m.example.test", baseUrl: "http://127.0.0.1:1", timeoutMs: 500 });
    const net = (await dead.createTunnel("t").catch((x: unknown) => x)) as CloudflareApiError;
    expect(net).toBeInstanceOf(CloudflareApiError);
    expect(net.status).toBe(0);
    expect(net.message).not.toContain(API_TOKEN);
  });

  it("rejects machine ids and domains that are not DNS-safe", () => {
    expect(() => machineHostname("a.b", "m.example.test")).toThrow();
    expect(() => machineHostname("ok", "bad domain")).toThrow();
    expect(machineHostname("Mach_1", "m.example.test")).toBe("mach-1-m.example.test");
  });

  it("revocation disconnects, deletes tunnel then DNS, and tolerates already-deleted resources", async () => {
    const api = makeApi(cf);
    const hostname = api.hostnameFor("m1");
    const t = await api.createTunnel("t");
    await api.createDnsRecord(hostname, t.id);
    cf.calls = [];
    await revokeMachineInfra({ api, tunnelId: t.id, hostname });
    expect(cf.paths()).toEqual([
      `DELETE /accounts/acct/cfd_tunnel/${t.id}/connections`,
      `DELETE /accounts/acct/cfd_tunnel/${t.id}`,
      `GET /zones/zone/dns_records`,
      expect.stringMatching(/^DELETE \/zones\/zone\/dns_records\/dns-/),
    ]);
    expect(cf.tunnels.size).toBe(0);
    expect(cf.dns.size).toBe(0);
    // Second run: everything is gone (404s) and it still succeeds.
    await expect(revokeMachineInfra({ api, tunnelId: t.id, dnsRecordId: "dns-gone", hostname })).resolves.toBeUndefined();
  });

  it("revocation still removes DNS when tunnel deletion fails, then reports the failure", async () => {
    const api = makeApi(cf);
    const hostname = api.hostnameFor("m1");
    const t = await api.createTunnel("t");
    const dns = await api.createDnsRecord(hostname, t.id);
    cf.failures.set(`DELETE /accounts/acct/cfd_tunnel/${t.id}`, 500);
    await expect(revokeMachineInfra({ api, tunnelId: t.id, dnsRecordId: dns.id })).rejects.toBeInstanceOf(CloudflareApiError);
    expect(cf.dns.size).toBe(0);
  });
});

describe("provisioning", () => {
  let cf: FakeCloudflare;
  beforeEach(async () => {
    cf = new FakeCloudflare();
    await cf.start();
  });
  afterEach(() => cf.stop());

  it("provisions on redeem: tunnel + ingress + DNS + stored access, returns compose; token works once", async () => {
    const clock = new FakeClock();
    const { store } = makeStore(clock);
    const cred = await enroll(store, clock);
    const api = makeApi(cf);
    const deps = { store, api, imageRefs: IMAGES };

    const compose = await redeemAndProvision(deps, cred.tokenHash);
    expect(compose).toContain("name: starling-machine");
    const rec = store.getMachineAccess("mach_000001")!;
    expect(rec.tunnelId).toMatch(/^tun-/);
    expect(rec.access?.endpoint).toBe("https://mach-000001-machines.example.test");
    expect(rec.access?.apiKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The generated compose embeds exactly the stored API key and that tunnel's token.
    expect(compose).toContain(rec.access!.apiKey);
    expect(compose).toContain(`token-for-${rec.tunnelId}-padding-padding`);
    expect(cf.tunnels.size).toBe(1);
    expect(cf.dns.size).toBe(1);

    expect(await redeemAndProvision(deps, cred.tokenHash)).toBeNull();
    expect(cf.tunnels.size).toBe(1);
  });

  it("compensates when DNS creation fails: nothing left in Cloudflare, machine revoked, token consumed", async () => {
    const clock = new FakeClock();
    const { store, status } = makeStore(clock);
    const cred = await enroll(store, clock);
    cf.failures.set("POST /zones/zone/dns_records", 500);
    const error = await redeemAndProvision({ store, api: makeApi(cf), imageRefs: IMAGES }, cred.tokenHash).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MachineProvisioningError);
    expect((error as MachineProvisioningError).step).toBe("createDnsRecord");
    expect((error as MachineProvisioningError).cleanup).toBe("complete");
    expect(String((error as Error).message)).not.toContain(API_TOKEN);
    expect(cf.tunnels.size).toBe(0);
    expect(cf.dns.size).toBe(0);
    expect(status("mach_000001")).toBe("revoked");
    expect(store.getMachineAccess("mach_000001")?.access).toBeNull();
    expect(store.redeemEnrollment(cred.tokenHash)).toBeNull();
  });

  it("compensates when ingress configuration fails and reports incomplete cleanup if cleanup also fails", async () => {
    const clock = new FakeClock();
    const { store } = makeStore(clock);
    const cred = await enroll(store, clock);
    cf.failures.set("PUT /accounts/acct/cfd_tunnel/", 500);
    const error = (await redeemAndProvision({ store, api: makeApi(cf), imageRefs: IMAGES }, cred.tokenHash).catch((e: unknown) => e)) as MachineProvisioningError;
    expect(error.step).toBe("putTunnelIngress");
    expect(error.cleanup).toBe("complete");
    expect(cf.tunnels.size).toBe(0);

    const { store: s2 } = makeStore(clock);
    const c2 = await enroll(s2, clock);
    cf.failures.set("POST /zones/zone/dns_records", 500);
    cf.failures.set("DELETE /accounts/acct/cfd_tunnel/tun-", 500);
    const e2 = (await redeemAndProvision({ store: s2, api: makeApi(cf), imageRefs: IMAGES }, c2.tokenHash).catch((e: unknown) => e)) as MachineProvisioningError;
    expect(e2.cleanup).toBe("incomplete");
    expect(e2.orphan.tunnelId).toMatch(/^tun-/);
  });

  it("refuses unpinned images before creating any Cloudflare resource", async () => {
    const clock = new FakeClock();
    const { store } = makeStore(clock);
    const cred = await enroll(store, clock);
    const bad = { ...IMAGES, runtime: "ghcr.io/crvouga/starling-runtime:latest" };
    await expect(redeemAndProvision({ store, api: makeApi(cf), imageRefs: bad }, cred.tokenHash)).rejects.toBeInstanceOf(MachineComposeError);
    expect(cf.calls).toHaveLength(0);
  });

  it("provisionMachine is usable directly with a minimal store", async () => {
    const attached: unknown[] = [];
    const yaml = await provisionMachine({
      store: { attachMachineAccess: (p) => void attached.push(p), revokeMachine: () => undefined },
      api: makeApi(cf),
      machineId: "mach_9",
      imageRefs: IMAGES,
    });
    expect(attached).toHaveLength(1);
    expect(yaml).toContain("mach-9-machines.example.test");
  });
});

describe("generated machine compose", () => {
  const input = {
    tunnelToken: TUNNEL_TOKEN,
    apiKey: API_KEY,
    endpointHostname: "mach-1.machines.example.test",
    imageRefs: IMAGES,
  };
  const yaml = generateMachineCompose(input);
  const doc = parseYaml(yaml) as any;

  it("parses and has exactly the intended services, internal network and state volume", () => {
    expect(Object.keys(doc.services).sort()).toEqual(["cloudflared", "execd-image", "opensandbox", "runtime-image"]);
    expect(doc.networks.backend.internal).toBe(true);
    expect(doc.volumes["opensandbox-state"]).toBeDefined();
    expect(doc.services.cloudflared.command).toEqual(["tunnel", "--no-autoupdate", "run"]);
    expect(doc.services.cloudflared.restart).toBe("unless-stopped");
    expect(doc.services.opensandbox.restart).toBe("unless-stopped");
  });

  it("pins every image by digest", () => {
    for (const svc of Object.values<any>(doc.services)) expect(svc.image).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it("fails closed on unpinned or malformed image refs", () => {
    for (const bad of ["repo/img:latest", "repo/img", `repo/img@sha256:${"a".repeat(63)}`, `repo/img@sha256:${"A".repeat(64)}`, "", `x y@${D1}`]) {
      for (const key of ["cloudflared", "opensandbox", "execd", "runtime"] as const) {
        expect(() => generateMachineCompose({ ...input, imageRefs: { ...IMAGES, [key]: bad } })).toThrow(MachineComposeError);
      }
    }
  });

  it("rejects secrets/hostnames that would need escaping", () => {
    expect(() => generateMachineCompose({ ...input, apiKey: 'a"b'.padEnd(40, "x") })).toThrow(MachineComposeError);
    expect(() => generateMachineCompose({ ...input, apiKey: "short" })).toThrow(MachineComposeError);
    expect(() => generateMachineCompose({ ...input, tunnelToken: "a b".padEnd(40, "x") })).toThrow(MachineComposeError);
    expect(() => generateMachineCompose({ ...input, endpointHostname: "evil\nhost" })).toThrow(MachineComposeError);
  });

  it("publishes nothing to the host", () => {
    for (const svc of Object.values<any>(doc.services)) {
      expect(svc.ports).toBeUndefined();
      expect(svc.network_mode === undefined || svc.network_mode === "none").toBe(true);
    }
    expect(yaml).not.toMatch(/0\.0\.0\.0:\d|^\s*ports:/m);
    expect(doc.services.opensandbox.networks).toEqual(["backend", "sandboxes"]);
    expect(doc.networks.sandboxes.name).toBe("starling-mach-1-sandboxes");
    expect(doc.configs.opensandbox_config.content).toContain('network_mode = "starling-mach-1-sandboxes"');
    expect(doc.configs.opensandbox_config.content).toContain(`execd_image = "${IMAGES.execd}"`);
  });

  it("contains exactly two secrets, each in exactly one place", () => {
    const count = (s: string) => yaml.split(s).length - 1;
    expect(count(TUNNEL_TOKEN)).toBe(1);
    expect(count(API_KEY)).toBe(1);
    expect(doc.services.cloudflared.environment).toEqual({ TUNNEL_TOKEN });
    expect(doc.services.opensandbox.environment).toEqual({ SANDBOX_CONFIG_PATH: "/etc/opensandbox/config.toml" });
    expect(doc.configs.opensandbox_config.content).toContain(`api_key = "${API_KEY}"`);
    expect(yaml).not.toMatch(/CLOUDFLARE_API|ACCESS_CLIENT|GITHUB|R2_|AWS_|CLERK/i);
  });

  it("keeps the docker socket away from cloudflared and the runtime image", () => {
    const mounts = (s: any): string[] => (s.volumes ?? []).map(String);
    expect(mounts(doc.services.opensandbox).some((v) => v.startsWith("/var/run/docker.sock:"))).toBe(true);
    expect(mounts(doc.services.cloudflared)).toEqual([]);
    expect(mounts(doc.services["runtime-image"])).toEqual([]);
    expect(yaml.match(/docker\.sock/g)?.length).toBeGreaterThanOrEqual(1);
    expect(doc.services.cloudflared.depends_on).toBeUndefined();
  });

  it("hardens containers and sets explicit resource limits", () => {
    for (const name of ["cloudflared", "opensandbox"] as const) {
      const s = doc.services[name];
      expect(s.cap_drop).toEqual(["ALL"]);
      expect(s.security_opt).toContain("no-new-privileges:true");
      expect(s.cpus).toBe(DEFAULT_MACHINE_LIMITS[name].cpus);
      expect(s.mem_limit).toBe(DEFAULT_MACHINE_LIMITS[name].memory);
      expect(s.pids_limit).toBe(DEFAULT_MACHINE_LIMITS[name].pids);
    }
    expect(doc.services.cloudflared.read_only).toBe(true);
    expect(() =>
      generateMachineCompose({ ...input, limits: { ...DEFAULT_MACHINE_LIMITS, opensandbox: { cpus: 0, memory: "1g", pids: 10 } } }),
    ).toThrow(MachineComposeError);
    expect(() =>
      generateMachineCompose({ ...input, limits: { ...DEFAULT_MACHINE_LIMITS, cloudflared: { cpus: 1, memory: "lots", pids: 10 } } }),
    ).toThrow(MachineComposeError);
  });

  it("configures OpenSandbox with auth, loopback-only published ports and the docker backend", () => {
    const toml: string = doc.configs.opensandbox_config.content;
    expect(toml).toMatch(/^api_key = ".{32,}"$/m);
    expect(toml).toContain('type = "docker"');
    expect(toml).toContain('publish_host = "127.0.0.1"');
    expect(toml).toContain("no_new_privileges = true");
    expect(toml).not.toMatch(/INSECURE/i);
    expect(yaml).not.toContain("OPENSANDBOX_INSECURE_SERVER");
  });
});

describe("/enroll/:token handler", () => {
  const userFor = (result: string | null | Error): ((id: string) => EnrollmentUser) => () => ({
    async enroll() {
      if (result instanceof Error) throw result;
      return result;
    },
  });

  it("serves the compose once as uncacheable text/yaml", async () => {
    const { token } = await createEnrollmentCredential("user_1", 0);
    const res = await handleEnrollRequest({ request: new Request(`https://x/enroll/${token}`), token, resolveUser: userFor("name: x\n") });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/yaml/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("name: x\n");
  });

  it("returns byte-identical 404s for malformed, unknown, used, failing and non-GET requests", async () => {
    const { token } = await createEnrollmentCredential("user_1", 0);
    const cases: Array<[string, Request, () => (id: string) => EnrollmentUser]> = [
      ["garbage", new Request("https://x/enroll/garbage"), () => userFor("SHOULD-NOT-SERVE")],
      ["unknown/used", new Request(`https://x/enroll/${token}`), () => userFor(null)],
      ["do error", new Request(`https://x/enroll/${token}`), () => userFor(new Error("do exploded"))],
      ["post", new Request(`https://x/enroll/${token}`, { method: "POST" }), () => userFor("SHOULD-NOT-SERVE")],
      ["head", new Request(`https://x/enroll/${token}`, { method: "HEAD" }), () => userFor("SHOULD-NOT-SERVE")],
    ];
    const seen = new Set<string>();
    for (const [name, request, resolver] of cases) {
      const tokenArg = name === "garbage" ? "garbage" : token;
      const res = await handleEnrollRequest({ request, token: tokenArg, resolveUser: resolver() });
      expect(res.status, name).toBe(404);
      expect(res.headers.get("cache-control"), name).toBe("no-store");
      seen.add(`${res.headers.get("content-type")}|${await res.text()}`);
    }
    expect(seen.size).toBe(1);
  });

  it("routes to the user encoded in the token and hands over only the secret hash", async () => {
    const cred = await createEnrollmentCredential("user_route", 0);
    let routedTo = "";
    let hash = "";
    await handleEnrollRequest({
      request: new Request("https://x/"),
      token: cred.token,
      resolveUser: (id) => {
        routedTo = id;
        return { enroll: async (h) => ((hash = h), null) };
      },
    });
    expect(routedTo).toBe("user_route");
    expect(hash).toBe(cred.tokenHash);
    expect(cred.token).not.toContain(hash);
  });

  it("reports a provisioning failure as 502 without any detail", async () => {
    const { token } = await createEnrollmentCredential("user_1", 0);
    const res = await handleEnrollRequest({
      request: new Request("https://x/"),
      token,
      resolveUser: userFor(new MachineProvisioningError("createTunnel", "complete", {})),
    });
    expect(res.status).toBe(502);
    expect(await res.text()).not.toMatch(/tunnel|token/i);
  });
});

describe("verifyMachineConnectivity", () => {
  const base = { endpoint: "https://m.example.test/", apiKey: "k-secret", access: { clientId: "cid", clientSecret: "csecret" } };

  it("sends API key and Access headers to the list endpoint and reports ok", async () => {
    let seen: { url: string; headers: Headers } | null = null;
    const r = await verifyMachineConnectivity({
      ...base,
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen = { url, headers: new Headers(init.headers) };
        return Response.json({ items: [] });
      }) as unknown as typeof fetch,
    });
    expect(r.ok).toBe(true);
    expect(seen!.url).toBe("https://m.example.test/v1/sandboxes?pageSize=1");
    expect(seen!.headers.get("OPEN-SANDBOX-API-KEY")).toBe("k-secret");
    expect(seen!.headers.get("CF-Access-Client-Id")).toBe("cid");
    expect(seen!.headers.get("CF-Access-Client-Secret")).toBe("csecret");
  });

  it("maps failures to non-secret reasons", async () => {
    const respond = (status: number, headers?: HeadersInit) =>
      verifyMachineConnectivity({ ...base, fetchImpl: (async () => new Response("", { status, headers })) as unknown as typeof fetch });
    expect((await respond(302, { location: "https://x.cloudflareaccess.com/" })).reason).toMatch(/Access/);
    expect((await respond(530)).reason).toMatch(/Tunnel/);
    expect((await respond(401)).reason).toMatch(/credentials/);
    expect((await respond(500)).ok).toBe(false);
    const net = await verifyMachineConnectivity({ ...base, fetchImpl: (async () => { throw new Error("k-secret csecret"); }) as unknown as typeof fetch });
    expect(net.ok).toBe(false);
    for (const r of [net, await respond(401)]) expect(JSON.stringify(r)).not.toMatch(/k-secret|csecret/);
  });
});

describe("scripts/provision-cloudflare (in-test Cloudflare)", () => {
  let cf: FakeCloudflare;
  let dir: string;
  beforeEach(async () => {
    cf = new FakeCloudflare();
    await cf.start();
    dir = mkdtempSync(join(tmpdir(), "provision-"));
  });
  afterEach(async () => {
    await cf.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (extra: { rotateAccessToken?: boolean } = {}) => {
    const lines: string[] = [];
    const secretsOut = join(dir, "out", "secrets.json");
    return provision({ accountId: "acct", apiToken: API_TOKEN, env: "staging", secretsOut, baseUrl: cf.baseUrl, log: (l) => lines.push(l), ...extra }).then((report) => ({ report, lines, secretsOut }));
  };

  it("creates bucket, service token and Access app; writes secrets 0600; logs no secrets", async () => {
    const { report, lines, secretsOut } = await run();
    expect(report.bucket).toEqual({ name: "starling-storage-staging", created: true });
    expect(report.accessApp.domain).toBe("*-machines-staging.starling.codes");
    expect(report.secretNames).toEqual(["MACHINES_ACCESS_CLIENT_ID", "MACHINES_ACCESS_CLIENT_SECRET"]);
    expect(JSON.parse(readFileSync(secretsOut, "utf8"))).toMatchObject({ MACHINES_ACCESS_CLIENT_SECRET: "SECRET-VALUE-ISSUED-ONCE" });
    expect(statSync(secretsOut).mode & 0o777).toBe(0o600);
    expect(lines.join("\n")).not.toMatch(/SECRET-VALUE|cid-|CF_API/);
    const policy = [...cf.policies.values()][0]![0]!.body as any;
    expect(policy).toMatchObject({ decision: "non_identity", include: [{ service_token: { token_id: cf.serviceTokens[0]!.id } }] });
    expect(cf.apps[0]!.domain).toBe("*-machines-staging.starling.codes");
  });

  it("is idempotent: a second run creates nothing and issues no secret; rotate issues a new one", async () => {
    await run();
    const before = cf.calls.length;
    const second = await run();
    expect(second.report.bucket.created).toBe(false);
    expect(second.report.accessToken).toMatchObject({ created: false, secretIssued: false });
    expect(second.report.accessApp.created).toBe(false);
    expect(second.report.secretNames).toEqual(["MACHINES_ACCESS_CLIENT_ID", "MACHINES_ACCESS_CLIENT_SECRET"]);
    expect(JSON.parse(readFileSync(second.secretsOut, "utf8"))).toMatchObject({ MACHINES_ACCESS_CLIENT_SECRET: "SECRET-VALUE-ISSUED-ONCE" });
    expect(cf.calls.slice(before).filter((c) => c.method === "POST")).toHaveLength(0);
    expect(cf.apps).toHaveLength(1);
    expect([...cf.policies.values()][0]).toHaveLength(1);

    const rotated = await run({ rotateAccessToken: true });
    expect(JSON.parse(readFileSync(rotated.secretsOut, "utf8")).MACHINES_ACCESS_CLIENT_SECRET).toBe("ROTATED-SECRET");
  });

  it("retains the issued secret when Access setup fails, and reuses it on retry", async () => {
    cf.failures.set("POST /accounts/acct/access/apps", 503);
    await expect(run()).rejects.toThrow(/createAccessApp/);
    const file = join(dir, "out", "secrets.json");
    const issued = JSON.parse(readFileSync(file, "utf8"));
    expect(issued.MACHINES_ACCESS_CLIENT_SECRET).toBe("SECRET-VALUE-ISSUED-ONCE");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    cf.failures.clear();
    const retry = await run();
    expect(retry.report.accessToken.secretIssued).toBe(false);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(issued);
    expect(cf.serviceTokens).toHaveLength(1);
  });
});
