import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadToUserOp } from "../src/domain/ops.ts";
import { wrapNodeSqlite } from "../src/local/sqlite.ts";
import { ManualClock } from "../src/local/world.ts";
import {
  handleEnrollRequest,
  isMachinesNotConfiguredMessage,
  MachinesNotConfiguredError,
  parseEnrollmentToken,
  sha256Hex,
} from "../src/worker/machines.ts";
import type { CloudflareApi } from "../src/worker/machines.ts";
import { UserRuntime } from "../src/worker/user-runtime.ts";
import { UserStore } from "../src/worker/user-store.ts";

const USER = "user_alice";
const ORIGIN = "https://starling.test";
const IMAGES = {
  cloudflared: `cloudflare/cloudflared@sha256:${"a".repeat(64)}`,
  opensandbox: `opensandbox/server@sha256:${"b".repeat(64)}`,
  execd: `opensandbox/execd@sha256:${"d".repeat(64)}`,
  runtime: `ghcr.io/starling/runtime@sha256:${"c".repeat(64)}`,
};

/** A Cloudflare API that records every call, so tests can assert on resources created and deleted. */
function recordingApi(options: { failAt?: string } = {}) {
  const calls: string[] = [];
  const live = { tunnels: new Set<string>(), dns: new Set<string>() };
  let n = 0;
  const step = (name: string) => {
    calls.push(name);
    if (options.failAt === name) throw new Error(`injected failure at ${name}`);
  };
  const api = {
    hostnameFor: (id: string) => `${id.replaceAll("_", "-")}-machines.test`,
    createTunnel: async () => {
      step("createTunnel");
      const id = `tun_${++n}`;
      live.tunnels.add(id);
      return { id, token: "tunnel-token-0123456789abcdef" };
    },
    getTunnelToken: async () => "tunnel-token-0123456789abcdef",
    putTunnelIngress: async () => void step("putTunnelIngress"),
    createDnsRecord: async () => {
      step("createDnsRecord");
      const id = `dns_${n}`;
      live.dns.add(id);
      return { id };
    },
    findDnsRecordId: async () => `dns_${n}`,
    deleteDnsRecord: async (id: string) => {
      step("deleteDnsRecord");
      live.dns.delete(id);
    },
    disconnectTunnel: async () => void step("disconnectTunnel"),
    deleteTunnel: async (id: string) => {
      step("deleteTunnel");
      live.tunnels.delete(id);
    },
  };
  return { api: api as unknown as CloudflareApi, calls, live };
}

function harness(
  options: { failAt?: string; cloudflareApi?: () => CloudflareApi | null; imageRefs?: Partial<typeof IMAGES> } = {},
) {
  const clock = new ManualClock(Date.parse("2026-03-01T00:00:00Z"));
  const store = new UserStore(wrapNodeSqlite(new DatabaseSync(":memory:")), { clock });
  store.ensureProfile({ userId: USER, login: "alice" });
  const cf = recordingApi(options);
  const delivered: Array<{ threadId: string; command: { kind: string; sandboxId?: string; generation?: number } }> = [];
  const runtime = new UserRuntime({
    store,
    threads: (_uid, threadId) => ({
      applyCommand: async (p) => void delivered.push({ threadId, command: p.command as never }),
    }),
    broadcast: () => undefined,
    setAlarm: async () => undefined,
    keepAlive: () => undefined,
    cloudflareApi: options.cloudflareApi ?? (() => cf.api),
    config: { appOrigin: ORIGIN, imageRefs: { ...IMAGES, ...options.imageRefs }, accessClientId: "access-id", accessClientSecret: "access-secret" },
    clock,
  });
  const enroll = (token: string, method = "GET") =>
    handleEnrollRequest({
      request: new Request(`${ORIGIN}/enroll/${token}`, { method }),
      token,
      resolveUser: (uid) => {
        if (uid !== USER) throw new Error("unknown user");
        return { enroll: (hash) => runtime.enroll(hash) };
      },
    });
  return { clock, store, runtime, cf, delivered, enroll };
}

const tokenOf = (command: string) => /\/enroll\/(ste_[A-Za-z0-9_.-]+)'/.exec(command)![1]!;
const machineRow = (h: ReturnType<typeof harness>, id: string) =>
  (h.store.getSnapshot().tables.machines ?? []).find((m) => m.id === id) as Record<string, unknown> | undefined;
let opSeq = 0;
const acquire = (h: ReturnType<typeof harness>, threadId: string) =>
  h.runtime.applyThreadOp({ kind: "acquire_lease", opId: `mop_${opSeq++}`, threadId } satisfies ThreadToUserOp);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("machine enrollment (Settings → Compute → Connect Machine)", () => {
  it("issues a short-lived credential, a pinned compose file exactly once, and nothing schedulable until verified", async () => {
    const h = harness();
    const begin = await h.runtime.beginMachineEnrollment({ name: "Garage box" });
    expect(begin.command).toContain(`${ORIGIN}/enroll/ste_`);
    expect(begin.command).toContain("| docker compose -f - up -d");
    expect(begin.expiresAtMs - h.clock.now()).toBeLessThanOrEqual(24 * 3_600_000);
    expect(begin.expiresAtMs).toBeGreaterThan(h.clock.now());
    expect(machineRow(h, begin.machineId)).toMatchObject({ status: "pending", name: "Garage box" });

    const token = tokenOf(begin.command);
    expect(parseEnrollmentToken(token)?.userId).toBe(USER);

    // The first redemption returns the compose file; its secrets never reach the synced rows.
    const first = await h.enroll(token);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const compose = await first.text();
    expect(compose).toContain(`cloudflared@sha256:${"a".repeat(64)}`);
    expect(compose).toContain(`runtime@sha256:${"c".repeat(64)}`);
    // Outbound-only and no published ports; the Docker socket is mounted ONLY into the OpenSandbox server
    // (documented root-equivalent limitation), never into the internet-facing connector or the runtime image.
    expect(compose).not.toMatch(/^\s*ports:/m);
    const service = (name: string) => new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|^[a-z]+:)`, "m").exec(compose)![1]!;
    expect(service("cloudflared")).not.toContain("docker.sock");
    expect(service("runtime-image")).not.toContain("docker.sock");
    expect(service("opensandbox")).toContain("docker.sock");
    expect(compose).toMatch(/cap_drop: \["ALL"\]/);
    expect(compose).toMatch(/mem_limit/);
    const synced = JSON.stringify(h.store.getSnapshot());
    expect(synced).not.toContain("tunnel-token-0123456789abcdef");
    expect(synced).not.toContain(parseEnrollmentToken(token)!.secret);

    // Single use: replaying the exact command yields the same 404 as a bogus token.
    const replay = await h.enroll(token);
    expect(replay.status).toBe(404);
    expect(await replay.text()).toBe(await (await h.enroll("ste_bogus.bogus")).text());

    // Enrolled but not yet verified: never scheduled, even for an own-machines-only user.
    await h.runtime.executeSyncMutation({ actorUserId: USER, mutationId: "m_pref", name: "updatePreferences", input: { computePreference: "own_machines_only" } });
    h.runtime.executeSyncMutation({ actorUserId: USER, mutationId: "m_t", name: "createThread", input: { threadId: "thr_1" } });
    expect(acquire(h, "thr_1")).toMatchObject({ status: "denied" });
  });

  it("rejects expired, tampered, wrong-method and wrong-user enrollment tokens identically", async () => {
    const h = harness();
    const { command } = await h.runtime.beginMachineEnrollment({ name: "m" });
    const token = tokenOf(command);
    const parsed = parseEnrollmentToken(token)!;

    h.clock.set(h.clock.now() + 16 * 60_000); // credentials live 15 minutes
    expect((await h.enroll(token)).status).toBe(404);

    const fresh = tokenOf((await h.runtime.beginMachineEnrollment({ name: "m2" })).command);
    const freshParsed = parseEnrollmentToken(fresh)!;
    const flipped = fresh.slice(0, -1) + (fresh.endsWith("A") ? "B" : "A");
    expect((await h.enroll(flipped)).status).toBe(404);
    expect((await h.enroll(fresh, "POST")).status).toBe(404);
    // A real secret routed to a different user's object redeems nothing.
    const asBob = `ste_${btoa("user_bob").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}.${freshParsed.secret}`;
    expect((await h.enroll(asBob)).status).toBe(404);
    // The genuine credential still works afterwards (failed attempts burn nothing).
    expect((await h.enroll(fresh)).status).toBe(200);
    expect(parsed.secret).not.toBe(freshParsed.secret);
  });

  it("verification requires an authenticated probe; failure keeps the machine unschedulable and success makes it schedulable", async () => {
    const h = harness();
    const { machineId, command } = await h.runtime.beginMachineEnrollment({ name: "Mini PC" });
    expect(await h.runtime.verifyMachine(machineId)).toMatchObject({ ok: false }); // not enrolled yet
    expect((await h.enroll(tokenOf(command))).status).toBe(200);

    await h.runtime.executeSyncMutation({ actorUserId: USER, mutationId: "m_pref", name: "updatePreferences", input: { computePreference: "own_machines_only" } });
    h.runtime.executeSyncMutation({ actorUserId: USER, mutationId: "m_t", name: "createThread", input: { threadId: "thr_1" } });

    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    let status = 401;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      return status === 200 ? new Response(JSON.stringify({ version: "1.2.3" }), { status: 200 }) : new Response("no", { status });
    });

    // Credentials rejected → offline, not schedulable, reason surfaced.
    const rejected = await h.runtime.verifyMachine(machineId);
    expect(rejected.ok).toBe(false);
    expect(rejected.reason).toMatch(/rejected|credentials/i);
    expect(machineRow(h, machineId)!.status).not.toBe("online");
    expect(acquire(h, "thr_1")).toMatchObject({ status: "denied" });

    // Unreachable tunnel → still offline.
    vi.stubGlobal("fetch", async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(await h.runtime.verifyMachine(machineId)).toMatchObject({ ok: false });
    expect(acquire(h, "thr_1")).toMatchObject({ status: "denied" });

    // Authenticated probe succeeds → online and scheduled; the probe carried the machine's own credentials.
    status = 200;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      return new Response(JSON.stringify({ version: "1.2.3" }), { status: 200 });
    });
    expect(await h.runtime.verifyMachine(machineId)).toEqual({ ok: true });
    expect(machineRow(h, machineId)!.status).toBe("online");
    const probe = seen.find((s) => s.url.includes("/v1/sandboxes"))!;
    expect(probe.url).toMatch(/^https:\/\/mach-[a-z0-9-]+-machines\.test\//);
    expect(probe.headers["open-sandbox-api-key"]).toBeTruthy();
    expect(probe.headers["cf-access-client-id"]).toBe("access-id");
    const grant = acquire(h, "thr_1");
    expect(grant).toMatchObject({ status: "granted", target: { backend: "opensandbox", machineId } });
  });

  it("revoking a machine fences its leases, tells the holders, deletes its tunnel, and can never be scheduled again", async () => {
    const h = harness();
    const { machineId, command } = await h.runtime.beginMachineEnrollment({ name: "Box" });
    await h.enroll(tokenOf(command));
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ version: "1" }), { status: 200 }));
    expect((await h.runtime.verifyMachine(machineId)).ok).toBe(true);
    await h.runtime.executeSyncMutation({ actorUserId: USER, mutationId: "m_pref", name: "updatePreferences", input: { computePreference: "own_machines_only" } });
    h.runtime.executeSyncMutation({ actorUserId: USER, mutationId: "m_t", name: "createThread", input: { threadId: "thr_1" } });
    const grant = acquire(h, "thr_1") as { status: "granted"; sandboxId: string; generation: number };
    expect(grant.status).toBe("granted");
    expect(h.cf.live.tunnels.size).toBe(1);

    const out = await h.runtime.revokeMachine(machineId);
    expect(out).toEqual({ ok: true, infraCleanup: "complete" });
    expect(h.cf.live.tunnels.size).toBe(0);
    expect(h.cf.live.dns.size).toBe(0);
    expect(h.cf.calls).toEqual(expect.arrayContaining(["disconnectTunnel", "deleteTunnel"]));
    expect(machineRow(h, machineId)!.status).toBe("revoked");
    expect(h.store.getMachineAccess(machineId)!.access).toBeNull(); // credentials are gone from the control plane

    // The lease is fenced, and the owning Thread DO is told (durably).
    expect(h.store.getLeaseState(grant.sandboxId)).toMatchObject({ status: "fenced" });
    await h.runtime.idle();
    expect(h.delivered.map((d) => d.command)).toContainEqual(expect.objectContaining({ kind: "lease_fenced", sandboxId: grant.sandboxId }));

    // A stale holder's renewal or checkpoint is refused; nothing can be placed on the revoked machine again.
    expect(h.runtime.applyThreadOp({ kind: "renew_lease", opId: "r1", sandboxId: grant.sandboxId, generation: grant.generation })).toMatchObject({ status: "denied" });
    expect(
      h.runtime.applyThreadOp({ kind: "commit_checkpoint", opId: "c1", sandboxId: grant.sandboxId, generation: grant.generation, seq: 1, manifestKey: "x", sizeBytes: 1, arch: "amd64", uploadedBytes: 0, uploadedObjects: 0 }),
    ).toMatchObject({ status: "denied" });
    expect(acquire(h, "thr_1")).toMatchObject({ status: "denied" });
    expect((await h.enroll(tokenOf(command))).status).toBe(404);
  });

  it("a failure while provisioning removes created Cloudflare resources and leaves no half-working machine", async () => {
    const h = harness({ failAt: "createDnsRecord" });
    const { machineId, command } = await h.runtime.beginMachineEnrollment({ name: "Flaky" });
    const res = await h.enroll(tokenOf(command));
    expect(res.status).toBe(502);
    expect(await res.text()).not.toMatch(/tun_|token/i); // no internals in the error body
    expect(h.cf.live.tunnels.size).toBe(0);
    expect(machineRow(h, machineId)!.status).toBe("revoked");
    // The consumed credential cannot be replayed to retry.
    expect((await h.enroll(tokenOf(command))).status).toBe(404);
  });

  it("refuses to hand out a command when the deployment cannot provision machines", async () => {
    const unconfigured = harness({
      cloudflareApi: () => {
        throw new MachinesNotConfiguredError(["MACHINES_CF_API_TOKEN", "MACHINES_CF_ZONE_ID"]);
      },
      imageRefs: { runtime: "" },
    });
    const err = await unconfigured.runtime.beginMachineEnrollment({ name: "Laptop" }).then(
      () => new Error("expected enrollment to be refused"),
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(MachinesNotConfiguredError);
    expect(isMachinesNotConfiguredMessage(err.message)).toBe(true);
    expect(err.message).toContain("MACHINES_CF_API_TOKEN, MACHINES_CF_ZONE_ID, RUNTIME_IMAGE_REF");
    // No pending machine or token was created.
    expect(unconfigured.store.getSnapshot().tables.machines ?? []).toEqual([]);

    const noApi = harness({ cloudflareApi: () => null });
    await expect(noApi.runtime.beginMachineEnrollment({ name: "x" })).rejects.toBeInstanceOf(MachinesNotConfiguredError);
  });

  it("hashes are all the control plane keeps of an enrollment token", async () => {
    const h = harness();
    const { command } = await h.runtime.beginMachineEnrollment({ name: "x" });
    const parsed = parseEnrollmentToken(tokenOf(command))!;
    const hash = await sha256Hex(parsed.secret);
    // Redeeming by hash works; the raw secret is not an accepted lookup key.
    expect(h.store.redeemEnrollment(parsed.secret)).toBeNull();
    expect(h.store.redeemEnrollment(hash)).not.toBeNull();
  });
});
