import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeGitHub } from "../src/local/fake-github.ts";
import { createLocalControlPlane, type LocalControlPlane } from "../src/local/host.ts";
import { World } from "../src/local/world.ts";
import { createStarlingApp, handlePreviewRequest, parsePreviewHost } from "../src/worker/app.ts";

/**
 * HTTP-level tests: the real Hono app over the local control plane (real runtimes and stores,
 * in-process), exercised only through `app.fetch` like a browser or external client would.
 */

// Machine enrollment refuses a non-https app origin, so the whole suite runs as https.
const ORIGIN = "https://app.test";
const PREVIEW_ORIGIN = "http://preview.test:8788";

let world: World;
let cp: LocalControlPlane;
let app: ReturnType<typeof createStarlingApp>;

beforeEach(() => {
  world = new World({ appOrigin: ORIGIN, github: async () => createFakeGitHub() });
  cp = createLocalControlPlane(world, { appOrigin: ORIGIN, previewOrigin: PREVIEW_ORIGIN, previewSigningSecret: "test-secret" });
  app = createStarlingApp(cp);
});
afterEach(async () => {
  await world.dispose();
});

interface Session {
  readonly cookie: string;
  request(path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }): Promise<Response>;
  json<T = any>(path: string, init?: { method?: string; body?: unknown }): Promise<{ status: number; body: T }>;
}

async function login(name: string): Promise<Session> {
  const res = await app.fetch(
    new Request(`${ORIGIN}/auth/local`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ login: name }),
    }),
  );
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  const request: Session["request"] = async (path, init = {}) =>
    app.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: { cookie, origin: ORIGIN, "content-type": "application/json", ...init.headers },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      }),
    );
  return {
    cookie,
    request,
    async json(path, init) {
      const r = await request(path, init);
      return { status: r.status, body: await r.json() };
    },
  };
}

let mutationCounter = 0;
const mutate = (s: Session, name: string, input: unknown) =>
  s.json("/api/sync/mutate", { body: { mutationId: `m${++mutationCounter}`, name, input } });

describe("authentication", () => {
  it("rejects every authenticated route without a session", async () => {
    for (const path of [
      "/api/sync/user/snapshot",
      "/api/sync/user/pull?sinceRev=0",
      "/api/sync/threads/thr_x/snapshot",
      "/api/usage",
      "/api/automation/credentials",
    ]) {
      expect((await app.fetch(new Request(`${ORIGIN}${path}`))).status, path).toBe(401);
    }
    const post = await app.fetch(
      new Request(`${ORIGIN}/api/sync/mutate`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ mutationId: "m", name: "createThread", input: {} }),
      }),
    );
    expect(post.status).toBe(401);
    const me = (await (await app.fetch(new Request(`${ORIGIN}/api/me`))).json()) as { authenticated: boolean };
    expect(me.authenticated).toBe(false);
  });

  it("rejects cross-origin state changes and forged session cookies", async () => {
    const alice = await login("alice");
    const crossOrigin = await alice.request("/api/sync/mutate", {
      body: { mutationId: "m", name: "createThread", input: {} },
      headers: { origin: "http://evil.test" },
    });
    expect(crossOrigin.status).toBe(403);
    const forged = await app.fetch(new Request(`${ORIGIN}/api/sync/user/snapshot`, { headers: { cookie: `${alice.cookie}x` } }));
    expect(forged.status).toBe(401);
  });
});

describe("one sync protocol, independent sources", () => {
  it("routes mutations by source and serves independent snapshots and pulls", async () => {
    const alice = await login("alice");
    const threadId = "thr_http_1";

    const created = await mutate(alice, "createThread", { threadId, parentThreadId: null });
    expect(created.status).toBe(200);

    const userSnap = await alice.json("/api/sync/user/snapshot");
    expect(userSnap.status).toBe(200);
    expect(userSnap.body.tables.threads.map((t: { id: string }) => t.id)).toContain(threadId);
    // Conversation rows are NOT in the user source.
    expect(userSnap.body.tables.messages ?? []).toEqual([]);

    const sent = await mutate(alice, "sendMessage", { threadId, messageId: "msg_http_1", text: "hello over http" });
    expect(sent.status).toBe(200);
    await world.settle();

    const threadSnap = await alice.json(`/api/sync/threads/${threadId}/snapshot`);
    expect(threadSnap.status).toBe(200);
    const texts = JSON.stringify(threadSnap.body.tables.messages);
    expect(texts).toContain("hello over http");
    expect(texts).toContain("Simulated reply");

    // Independent revisions: pulling from the current revision yields no patches for either source.
    const userRev = userSnap.body.rev as number;
    const behind = await alice.json(`/api/sync/user/pull?sinceRev=${Math.max(0, userRev - 1)}`);
    expect(behind.status).toBe(200);
    const caughtUp = await alice.json(`/api/sync/threads/${threadId}/pull?sinceRev=${threadSnap.body.rev}`);
    expect(caughtUp.status).toBe(200);
    expect(caughtUp.body.mode).toBe("patches");
    expect(caughtUp.body.patches).toEqual([]);
  });

  it("deduplicates a replayed mutation by id", async () => {
    const alice = await login("alice");
    const body = { mutationId: "same-id", name: "createThread", input: { threadId: "thr_dup", parentThreadId: null } };
    const first = await alice.json("/api/sync/mutate", { body });
    const second = await alice.json("/api/sync/mutate", { body });
    expect(first.body.deduplicated).toBe(false);
    expect(second.body.deduplicated).toBe(true);
  });

  it("rejects unknown mutations", async () => {
    const alice = await login("alice");
    expect((await mutate(alice, "dropEverything", {})).status).toBe(400);
  });

  it("never lets one tenant read or write another tenant's thread", async () => {
    const alice = await login("alice");
    const bob = await login("bob");
    await mutate(alice, "createThread", { threadId: "thr_alice_private", parentThreadId: null });
    await mutate(alice, "sendMessage", { threadId: "thr_alice_private", messageId: "m_secret", text: "alice secret" });
    await world.settle();

    const snap = await bob.request("/api/sync/threads/thr_alice_private/snapshot");
    expect(snap.status).toBeGreaterThanOrEqual(400);
    expect(await snap.text()).not.toContain("alice secret");
    const pull = await bob.request("/api/sync/threads/thr_alice_private/pull?sinceRev=0");
    expect(pull.status).toBeGreaterThanOrEqual(400);

    const write = await mutate(bob, "sendMessage", { threadId: "thr_alice_private", messageId: "m_evil", text: "pwn" });
    expect(write.status).toBeGreaterThanOrEqual(400);

    const bobUser = await bob.json("/api/sync/user/snapshot");
    expect(JSON.stringify(bobUser.body)).not.toContain("thr_alice_private");
    const aliceThread = await alice.json("/api/sync/threads/thr_alice_private/snapshot");
    expect(JSON.stringify(aliceThread.body)).not.toContain("pwn");
  });

  it("does not instantiate a Thread DO for threads nobody opened", async () => {
    const alice = await login("alice");
    await mutate(alice, "createThread", { threadId: "thr_never_opened", parentThreadId: null });
    expect(world.loadedThreads().some((k) => k.endsWith("thr_never_opened"))).toBe(false);
  });
});

describe("machine enrollment", () => {
  it("issues a single-use credential whose curl endpoint needs no session", async () => {
    const alice = await login("alice");
    const begun = await alice.json("/api/compute/machines", { body: { name: "home-server" } });
    expect(begun.status, JSON.stringify(begun.body)).toBe(200);
    expect(begun.body.command).toContain("curl");
    const path = /(\/enroll\/ste_[A-Za-z0-9_.-]+)/.exec(begun.body.command)?.[1];
    expect(path).toBeTruthy();

    const first = await app.fetch(new Request(`${ORIGIN}${path}`));
    expect(first.status).toBe(200);
    const compose = await first.text();
    expect(compose).toContain("services:");
    // Digest-pinned images only.
    expect(compose).toMatch(/@sha256:[0-9a-f]{64}/);

    // Single use: replay is indistinguishable from any bogus token.
    const replay = await app.fetch(new Request(`${ORIGIN}${path}`));
    expect(replay.status).toBe(404);
    expect((await app.fetch(new Request(`${ORIGIN}/enroll/ste_bogus.token`))).status).toBe(404);
    expect((await app.fetch(new Request(`${ORIGIN}/enroll/nonsense`))).status).toBe(404);
  });

  it("is not schedulable until connectivity is verified, and revocation removes it", async () => {
    const alice = await login("alice");
    const begun = await alice.json("/api/compute/machines", { body: { name: "box" } });
    const machineId = begun.body.machineId as string;
    await app.fetch(new Request(`${ORIGIN}${/(\/enroll\/ste_[A-Za-z0-9_.-]+)/.exec(begun.body.command)![1]}`));

    // Nothing is listening behind the (fake) tunnel, so the authenticated probe fails.
    const verify = await alice.json(`/api/compute/machines/${machineId}/verify`, { method: "POST", body: {} });
    expect(verify.status).toBe(200);
    expect(verify.body.ok).toBe(false);

    const revoked = await alice.json(`/api/compute/machines/${machineId}`, { method: "DELETE" });
    expect(revoked.status).toBe(200);
    expect(revoked.body.ok).toBe(true);
    const snap = await alice.json("/api/sync/user/snapshot");
    const row = snap.body.tables.machines.find((m: { id: string }) => m.id === machineId);
    expect(row.status).toBe("revoked");
  });

  it("does not let another tenant verify or revoke a machine", async () => {
    const alice = await login("alice");
    const bob = await login("bob");
    const begun = await alice.json("/api/compute/machines", { body: { name: "box" } });
    // Bob's request lands on Bob's own (empty) User DO: it can never reach Alice's machine.
    await bob.json(`/api/compute/machines/${begun.body.machineId}`, { method: "DELETE" });
    await bob.json(`/api/compute/machines/${begun.body.machineId}/verify`, { method: "POST", body: {} });
    const snap = await alice.json("/api/sync/user/snapshot");
    expect(snap.body.tables.machines.find((m: { id: string }) => m.id === begun.body.machineId).status).not.toBe("revoked");
  });
});

describe("external automation", () => {
  it("starts threads with a bearer credential until it is revoked", async () => {
    const alice = await login("alice");
    const created = await alice.json("/api/automation/credentials", { body: { label: "ci" } });
    expect(created.status).toBe(200);
    const { id, secret } = created.body as { id: string; secret: string };
    expect(secret).toMatch(/^sta_/);

    const listed = await alice.json("/api/automation/credentials");
    expect(JSON.stringify(listed.body)).not.toContain(secret);

    const start = (key: string, token = secret) =>
      app.fetch(
        new Request(`${ORIGIN}/api/automation/threads`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ prompt: "triage the nightly failure", idempotencyKey: key }),
        }),
      );
    const ok = await start("k1");
    expect(ok.status).toBe(201);
    const { threadId } = (await ok.json()) as { threadId: string };
    await world.settle();

    const snap = await alice.json("/api/sync/user/snapshot");
    expect(snap.body.tables.threads.map((t: { id: string }) => t.id)).toContain(threadId);

    expect((await start("k2", "sta_bogus")).status).toBe(401);
    expect((await app.fetch(new Request(`${ORIGIN}/api/automation/threads`, { method: "POST", body: "{}" }))).status).toBe(401);

    const bob = await login("bob");
    // Another tenant cannot revoke it ...
    await bob.request(`/api/automation/credentials/${id}`, { method: "DELETE" });
    expect((await start("k3")).status).toBe(201);
    // ... but the owner can, and revocation is immediate.
    await alice.request(`/api/automation/credentials/${id}`, { method: "DELETE" });
    expect((await start("k4")).status).toBe(401);
  });
});

describe("automation idempotency", () => {
  it("returns the same thread for a replayed idempotency key", async () => {
    const alice = await login("alice");
    const { secret } = (await alice.json("/api/automation/credentials", { body: { label: "ci" } })).body as { secret: string };
    const start = () =>
      app.fetch(
        new Request(`${ORIGIN}/api/automation/threads`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
          body: JSON.stringify({ prompt: "x", idempotencyKey: "same" }),
        }),
      );
    const a = (await (await start()).json()) as { threadId: string };
    const b = (await (await start()).json()) as { threadId: string };
    expect(b.threadId).toBe(a.threadId);
  });
});

describe("sandbox sleep and previews", () => {
  it("has no sandbox (and no preview) for a thread that only reasons", async () => {
    const alice = await login("alice");
    const { threadId } = await world.startThread("local:alice", "just thinking");
    await world.settle();
    const res = await alice.json(`/api/threads/${threadId}/preview`, { body: { port: 3000 } });
    expect(res.status).toBe(404);
    expect(world.allocations).toEqual([]);
  });

  it("issues ticketed preview URLs on the logical sandbox and never wakes a sleeping one", async () => {
    const alice = await login("alice");
    const { threadId } = await world.startThread("local:alice", "/exec true");
    await world.settle();
    expect(world.allocations.length).toBe(1);

    const issued = await alice.json(`/api/threads/${threadId}/preview`, { body: { port: 4321 } });
    expect(issued.status).toBe(200);
    const url = new URL(issued.body.url as string);
    expect(url.hostname).toMatch(/^sbx-[a-z0-9-]+-4321-preview\.test$/);
    expect(url.port).toBe("8788");
    const target = parsePreviewHost(url.hostname, new URL(PREVIEW_ORIGIN).hostname);
    expect(target).toMatchObject({ port: 4321 });
    expect(target!.sandboxId).toMatch(/^sbx-/);

    // Bad ticket → 401.
    expect((await handlePreviewRequest(cp, new Request(`${url.origin}/?ticket=nope`), target!)).status).toBe(401);
    // Good ticket is exchanged for a host-only cookie and removed from the URL.
    const exchange = await handlePreviewRequest(cp, new Request(url), target!);
    expect(exchange.status).toBe(302);
    expect(exchange.headers.get("location")).not.toContain("ticket=");
    const cookie = exchange.headers.get("set-cookie")!.split(";")[0]!;

    // Sleep through the API: compute is released.
    const slept = await alice.json(`/api/threads/${threadId}/sandbox/sleep`, { method: "POST", body: {} });
    expect(slept.body.released).toBe(true);

    const allocationsBefore = world.allocations.length;
    const asleep = await handlePreviewRequest(cp, new Request(`${url.origin}/`, { headers: { cookie } }), target!);
    expect(asleep.status).toBe(503);
    expect(world.allocations.length).toBe(allocationsBefore);
  });

  it("refuses a preview ticket minted for a different sandbox or port", async () => {
    const alice = await login("alice");
    const { threadId } = await world.startThread("local:alice", "/exec true");
    await world.settle();
    const issued = await alice.json(`/api/threads/${threadId}/preview`, { body: { port: 4321 } });
    const url = new URL(issued.body.url as string);
    const target = parsePreviewHost(url.hostname, new URL(PREVIEW_ORIGIN).hostname)!;
    const wrongPort = await handlePreviewRequest(cp, new Request(url), { ...target, port: 4322 });
    expect(wrongPort.status).toBe(401);
    const wrongSandbox = await handlePreviewRequest(cp, new Request(url), { ...target, sandboxId: "sbx-other" });
    expect(wrongSandbox.status).toBe(401);
  });
});

describe("webhooks", () => {
  it("accepts only correctly signed deliveries", async () => {
    const res = await app.fetch(
      new Request(`${ORIGIN}/webhooks/github`, {
        method: "POST",
        headers: { "x-github-delivery": "d1", "x-github-event": "pull_request", "x-hub-signature-256": "sha256=00" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(401);
  });

  it("auto-settles a thread blocked on a PR when the simulated merge webhook arrives", async () => {
    const alice = await login("alice");
    const { threadId } = await world.startThread("local:alice", "/pr acme/shop#42");
    await world.settle();
    const before = (await alice.json("/api/sync/user/snapshot")).body.tables.threads.find((t: { id: string }) => t.id === threadId);
    expect(before.section).toBe("attention");

    const res = await alice.json("/api/dev/simulate-webhook", {
      body: { kind: "pr_merged", owner: "acme", repo: "shop", number: 42 },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, deliveredThreads: 1, deduplicated: false });

    const after = (await alice.json("/api/sync/user/snapshot")).body.tables.threads.find((t: { id: string }) => t.id === threadId);
    expect(after.section).toBe("settled");

    // Another tenant's merge of the same PR number touches nothing of Alice's.
    const bob = await login("bob");
    const other = await bob.json("/api/dev/simulate-webhook", { body: { kind: "pr_merged", owner: "acme", repo: "shop", number: 42 } });
    expect(other.body.deliveredThreads).toBe(0);
  });

  it("is a no-op for a PR no thread is waiting on", async () => {
    const alice = await login("alice");
    const res = await alice.json("/api/dev/simulate-webhook", {
      body: { kind: "pr_merged", owner: "acme", repo: "shop", number: 7 },
    });
    expect(res.status).toBe(200);
    expect(res.body.deliveredThreads).toBe(0);
  });
});
