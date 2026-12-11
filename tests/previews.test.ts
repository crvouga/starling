import { afterEach, describe, expect, it } from "vitest";
import { signPreviewTicket } from "../src/domain/security.ts";
import { World } from "../src/local/world.ts";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { handlePreviewRequest, parseAutomationSecretUserId, parsePreviewHost } from "../src/worker/app.ts";

let world: World;
afterEach(async () => {
  await world?.dispose();
});

const ALICE = "user_alice";
const SECRET = "preview-secret";
const DOMAIN = "preview.test";
const PORT = 18_431;
type Row = Record<string, unknown>;

/** What the Worker's `resolvePreview` does, wired to the world's compute. */
const cp = () => ({
  previewSigningSecret: SECRET,
  resolvePreview: async (userId: string, sandboxId: string) => {
    const t = world.userStore(userId).resolveSandboxTarget(sandboxId);
    if (!t) return null;
    const port = world.connect({ backend: t.backend, environmentId: t.environmentId, machineId: t.machineId }, t.access);
    return { fetch: (p: number, req: Request) => port.fetchPort(p, req) };
  },
});

const SERVER = `require("http").createServer((q,r)=>{r.end("pid:"+process.pid+" path:"+q.url)}).listen(${PORT},"127.0.0.1")`;

async function startPreviewThread(): Promise<{ threadId: string; sandboxId: string }> {
  const { threadId } = await world.startThread(ALICE, `/exec printf '%s' '${SERVER.replaceAll("'", "'\\''")}' > server.js`);
  await world.settle();
  await world.thread(ALICE, threadId).sandboxSession.use((p) => p.startProcess({ name: "web", command: "node server.js", port: PORT }));
  const sandboxId = String((await world.threadSnapshot(ALICE, threadId), world.userSnapshot(ALICE).tables.threads!.find((t) => t.id === threadId)!.sandbox_id));
  // The preview server needs a moment to bind.
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return { threadId, sandboxId };
}

const ticketFor = (sandboxId: string, port = PORT, expMs = Date.now() + 60_000, userId = ALICE) =>
  signPreviewTicket({ userId, sandboxId, port, expMs }, SECRET);

async function open(sandboxId: string, ticket: string | null, cookie?: string, path = "/") {
  const url = `https://${sandboxId}-${PORT}-${DOMAIN}${path}${ticket ? `?ticket=${ticket}` : ""}`;
  return handlePreviewRequest(cp(), new Request(url, { headers: cookie ? { cookie } : {} }), { sandboxId, port: PORT });
}

describe("preview routing", () => {
  it("agent-started servers create a persistent preview link without a ticket and update when stopped", async () => {
    const ai = createScriptedAi((input) => {
      if (input.messages.at(-1)?.role === "tool") return { text: "Done" };
      const prompt = String(input.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");
      return { toolCalls: prompt.includes("Stop")
        ? [{ name: "process_stop", args: { name: "web-preview" } }]
        : [{ name: "process_start", args: { name: "web-preview", command: `node -e '${SERVER}'`, port: PORT } }] };
    });
    world = new World({ ai });
    const { threadId } = await world.startThread(ALICE, "Start the web server");
    await world.settle();
    const preview = () => world.userSnapshot(ALICE).tables.resources!.find((r) => r.type === "preview")!;
    expect(preview()).toMatchObject({ thread_id: threadId, display_name: "web-preview", state: "running", url: null });
    const metadata = JSON.parse(String(preview().metadata_json));
    expect(metadata).toMatchObject({ port: PORT, sandboxId: expect.stringMatching(/^sbx-/) });
    expect(preview().id).toBe(`preview:${metadata.sandboxId}:${PORT}`);
    expect(JSON.stringify(preview())).not.toContain("ticket=");
    await world.send(ALICE, threadId, "Stop the web server");
    await world.settle();
    expect(preview().state).toBe("stopped");
  });

  it("parses logical-sandbox hostnames and rejects anything else", () => {
    expect(parsePreviewHost("sbx-abc123-3000-preview.test", DOMAIN)).toEqual({ sandboxId: "sbx-abc123", port: 3000 });
    expect(parsePreviewHost("sbx-abc123-80-preview.test", DOMAIN)).toBeNull();
    expect(parsePreviewHost("evil.com", DOMAIN)).toBeNull();
    expect(parsePreviewHost("sbx-1-3000-preview.test.evil.com", DOMAIN)).toBeNull();
  });

  it("serves a running sandbox over an isolated origin, stays stable across compute changes, and never wakes a sleeping sandbox", async () => {
    world = new World();
    const { threadId, sandboxId } = await startPreviewThread();

    // Ticket in the URL is exchanged for a host-only cookie and stripped from the address bar.
    const ticket = await ticketFor(sandboxId);
    const first = await open(sandboxId, ticket);
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).not.toContain("ticket=");
    const cookie = first.headers.get("set-cookie")!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    const cookiePair = cookie.split(";")[0]!;

    const served = await open(sandboxId, null, cookiePair, "/page?x=1");
    expect(served.status).toBe(200);
    const body1 = await served.text();
    expect(body1).toContain("path:/page?x=1");
    const pid1 = /pid:(\d+)/.exec(body1)![1];

    // Sleep: compute is released and a preview request must NOT allocate anything.
    await world.thread(ALICE, threadId).sleepSandbox({ userId: ALICE, threadId });
    const allocationsBefore = world.allocations.length;
    const asleep = await open(sandboxId, null, cookiePair);
    expect(asleep.status).toBe(503);
    expect(world.allocations.length).toBe(allocationsBefore);

    // The thread wakes on its next execution; the SAME preview URL now reaches the new compute.
    await world.send(ALICE, threadId, "/exec true");
    await world.settle();
    expect(world.allocations.length).toBe(allocationsBefore + 1);
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    const again = await open(sandboxId, null, cookiePair);
    expect(again.status).toBe(200);
    const pid2 = /pid:(\d+)/.exec(await again.text())![1];
    expect(pid2).not.toBe(pid1); // the dev server was restarted on different compute from the checkpoint
  }, 60_000);

  it("rejects missing, forged, expired and mis-scoped tickets", async () => {
    world = new World();
    const { sandboxId } = await startPreviewThread();
    expect((await open(sandboxId, null)).status).toBe(401);
    expect((await open(sandboxId, "garbage.sig")).status).toBe(401);
    expect((await open(sandboxId, await ticketFor(sandboxId, PORT, Date.now() - 1000))).status).toBe(401);
    expect((await open(sandboxId, await ticketFor(sandboxId, PORT + 1))).status).toBe(401);
    expect((await open(sandboxId, await ticketFor("sbx-other"))).status).toBe(401);
    // A valid ticket for ANOTHER user resolves inside that user's (empty) tenant, never Alice's sandbox.
    expect((await open(sandboxId, await ticketFor(sandboxId, PORT, Date.now() + 60_000, "user_mallory"))).status).toBe(302);
    const mallory = await handlePreviewRequest(
      cp(),
      new Request(`https://${sandboxId}-${PORT}-${DOMAIN}/`, { headers: { cookie: `starling_preview=${await ticketFor(sandboxId, PORT, Date.now() + 60_000, "user_mallory")}` } }),
      { sandboxId, port: PORT },
    );
    expect(mallory.status).toBe(503);
  }, 60_000);
});

describe("automation credentials", () => {
  it("route by embedded user id, verify only the exact secret, and stop working when revoked", async () => {
    world = new World();
    const { id, secret } = await world.user(ALICE).createAutomationCredential({ label: "ci" });
    expect(parseAutomationSecretUserId(secret)).toBe(ALICE);
    expect(await world.user(ALICE).verifyAutomationSecret(secret)).toBe(true);
    expect(await world.user(ALICE).verifyAutomationSecret(secret.slice(0, -1) + (secret.endsWith("0") ? "1" : "0"))).toBe(false);
    // The same secret presented to another user's object is meaningless.
    expect(await world.user("user_bob").verifyAutomationSecret(secret)).toBe(false);
    world.user(ALICE).revokeAutomationCredential(id);
    expect(await world.user(ALICE).verifyAutomationSecret(secret)).toBe(false);
    expect(world.user(ALICE).listAutomationCredentials()[0]).toMatchObject({ id, revoked: true });
    void ({} as Row);
  });
});
