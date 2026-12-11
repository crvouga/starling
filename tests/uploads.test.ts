import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseMessageMentions, buildResourcesFromMentions, stripMessageMentions } from "../src/domain/mentions.ts";
import {
  canonicalizeAgentResource,
  canonicalResourceId,
  dedupeResourcesForDisplay,
  describeResource,
  type ResourceAssociation,
} from "../src/domain/resources.ts";
import { MAX_UPLOAD_BYTES, formatUploadRef, isUploadId, newUploadId, sanitizeUploadName, uploadObjectKey } from "../src/domain/uploads.ts";
import { createLocalControlPlane } from "../src/local/host.ts";
import { World } from "../src/local/world.ts";
import { createThreadToolRegistry } from "../src/worker/agent-runtime.ts";
import { createStarlingApp } from "../src/worker/app.ts";
import { InMemoryObjectStore } from "../src/worker/storage.ts";
import { storeUpload } from "../src/worker/uploads.ts";

const ORIGIN = "https://app.test";

let world: World;
let app: ReturnType<typeof createStarlingApp>;

beforeEach(() => {
  world = new World({ appOrigin: ORIGIN });
  app = createStarlingApp(
    createLocalControlPlane(world, { appOrigin: ORIGIN, previewOrigin: "http://preview.test:8788", previewSigningSecret: "test-secret" }),
  );
});
afterEach(async () => {
  await world.dispose();
});

async function login(name: string): Promise<string> {
  const res = await app.fetch(
    new Request(`${ORIGIN}/auth/local`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ login: name }),
    }),
  );
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

async function upload(cookie: string | null, name: string, body: BodyInit, type = "application/pdf"): Promise<Response> {
  return app.fetch(
    new Request(`${ORIGIN}/api/uploads?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { ...(cookie ? { cookie } : {}), origin: ORIGIN, "content-type": type },
      body,
    }),
  );
}

const download = (cookie: string | null, id: string) =>
  app.fetch(new Request(`${ORIGIN}/api/uploads/${id}`, { headers: cookie ? { cookie } : {} }));

describe("Uploads: files dropped into the chat input", () => {
  it("stores a file under the signed-in tenant's R2 prefix and serves it back as a download", async () => {
    const alice = await login("alice");
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    const res = await upload(alice, "My Report (final).pdf", bytes);
    expect(res.status).toBe(201);
    const record = (await res.json()) as { id: string; name: string; size: number; contentType: string };
    expect(isUploadId(record.id)).toBe(true);
    expect(record).toMatchObject({ name: "My_Report_final_.pdf", size: 5, contentType: "application/pdf" });

    // Keyed by tenant: nothing is stored outside the user's own prefix.
    const keys = (await world.objects.list()).objects.map((o) => o.key);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(new RegExp(`^tenants/[^/]+/uploads/${record.id}$`));

    const file = await download(alice, record.id);
    expect(file.status).toBe(200);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    expect(file.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(file.headers.get("content-security-policy")).toContain("sandbox");
    expect(file.headers.get("cache-control")).toContain("no-store");
  });

  it("never lets another tenant, or a signed-out caller, read or overwrite an upload", async () => {
    const alice = await login("alice");
    const bob = await login("bob");
    const record = (await (await upload(alice, "secret.txt", "alice only", "text/plain")).json()) as { id: string };

    expect((await download(bob, record.id)).status).toBe(404);
    expect((await download(null, record.id)).status).toBe(401);
    expect((await upload(null, "x.txt", "x", "text/plain")).status).toBe(401);

    // Bob's own upload gets its own key, under his own prefix.
    const mine = (await (await upload(bob, "secret.txt", "bob only", "text/plain")).json()) as { id: string };
    expect(mine.id).not.toBe(record.id);
    expect(await (await download(alice, record.id)).text()).toBe("alice only");
    expect(await (await download(bob, mine.id)).text()).toBe("bob only");
    const prefixes = new Set((await world.objects.list()).objects.map((o) => o.key.split("/")[1]));
    expect(prefixes.size).toBe(2);
  });

  it("rejects empty files, missing names and files over the size limit", async () => {
    const alice = await login("alice");
    expect((await upload(alice, "empty.txt", new Uint8Array(0))).status).toBe(400);
    expect((await upload(alice, "  ", "x")).status).toBe(400);
    const tooBig = await app.fetch(
      new Request(`${ORIGIN}/api/uploads?name=big.bin`, {
        method: "POST",
        headers: { cookie: alice, origin: ORIGIN, "content-length": String(MAX_UPLOAD_BYTES + 1) },
        body: "x",
      }),
    );
    expect(tooBig.status).toBe(413);
    expect((await world.objects.list()).objects).toHaveLength(0);
  });

  it("refuses cross-site uploads and malformed ids", async () => {
    const alice = await login("alice");
    const cross = await app.fetch(
      new Request(`${ORIGIN}/api/uploads?name=a.txt`, {
        method: "POST",
        headers: { cookie: alice, origin: "https://evil.test", "content-type": "text/plain" },
        body: "x",
      }),
    );
    expect(cross.status).toBe(403);
    expect((await download(alice, "..%2F..%2Fsomething")).status).toBe(404);
    expect(() => uploadObjectKey("alice", "../x")).toThrow();
  });

  it("attaches an uploaded file to the thread and previews it on its resource page, for its owner only", async () => {
    const alice = await login("alice");
    const bob = await login("bob");
    const record = (await (await upload(alice, "notes.txt", "line one <b>bold</b>", "text/plain")).json()) as { id: string; name: string };
    const mutate = (cookie: string, name: string, input: unknown) =>
      app.fetch(
        new Request(`${ORIGIN}/api/sync/mutate`, {
          method: "POST",
          headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ mutationId: `m_${Math.random().toString(36).slice(2)}`, name, input }),
        }),
      );
    expect((await mutate(alice, "createThread", { threadId: "thr_up", parentThreadId: null })).status).toBe(200);
    expect(
      (await mutate(alice, "sendMessage", { threadId: "thr_up", messageId: "m1", text: `summarize @upload:${record.id}/${record.name}` })).status,
    ).toBe(200);
    await world.settle();

    const resourceId = `artifact:upload:${record.id}`;
    const page = await app.fetch(new Request(`${ORIGIN}/resources/thr_up/${encodeURIComponent(resourceId)}`, { headers: { cookie: alice } }));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("line one &lt;b&gt;bold&lt;/b&gt;");
    expect(html).not.toContain("<b>bold</b>");
    expect(html).toContain(`/api/uploads/${record.id}`);
    expect(html).toContain("Uploaded file · 20 B · text/plain");

    const other = await app.fetch(new Request(`${ORIGIN}/resources/thr_up/${encodeURIComponent(resourceId)}`, { headers: { cookie: bob } }));
    expect(other.status).toBeGreaterThanOrEqual(400);
  });

  it("makes names safe for mentions and keys", () => {
    expect(sanitizeUploadName("../../etc/pass wd")).toBe("pass_wd");
    expect(sanitizeUploadName("C:\\Users\\me\\Résumé (1).docx")).toBe("Résumé_1_.docx");
    expect(sanitizeUploadName("...")).toBe("file");
    expect(sanitizeUploadName("a".repeat(500)).length).toBe(120);
    expect(newUploadId()).not.toBe(newUploadId());
  });

  it("turns an @upload: mention into an attached file resource that opens the tenant-scoped download", () => {
    const id = newUploadId();
    const text = `please read @upload:${formatUploadRef(id, "spec v2.pdf")} and fix it`;
    const parsed = parseMessageMentions(text);
    expect(parsed.uploads).toEqual([{ id, name: "spec_v2.pdf" }]);
    expect(stripMessageMentions(text)).toBe("please read and fix it");
    const [resource] = buildResourcesFromMentions({ parsed, nowMs: 1 });
    expect(resource).toMatchObject({
      type: "artifact",
      displayName: "spec_v2.pdf",
      subtitle: "Uploaded file",
      metadata: { artifactKey: `upload:${id}` },
    });
    expect(resource!.url).toBeUndefined();
    // A malformed id is ignored rather than becoming a resource.
    expect(parseMessageMentions("@upload:not-an-id/x.txt").uploads).toEqual([]);
  });
});

function resource(partial: Partial<ResourceAssociation> & Pick<ResourceAssociation, "id" | "type" | "displayName">): ResourceAssociation {
  return {
    subtitle: "",
    state: "active",
    resolution: "resolved",
    role: "informational",
    source: "agent_tool",
    availableActions: [],
    metadata: {},
    lastSyncedAtMs: 0,
    staleAfterMs: null,
    version: 1,
    ...partial,
  };
}

describe("Resources: what each entity is, and one row per GitHub entity", () => {
  it("describes every resource by its kind, adding detail that is not already said", () => {
    expect(describeResource({ type: "github_repo", subtitle: "GitHub Repository" })).toBe("GitHub Repository");
    expect(describeResource({ type: "github_repo", subtitle: "main" })).toBe("Repository · main");
    expect(describeResource({ type: "github_pr", subtitle: "Add uploads" })).toBe("Pull request · Add uploads");
    expect(describeResource({ type: "sandbox", subtitle: "Development environment" })).toBe("Workspace · Development environment");
    expect(describeResource({ type: "preview", subtitle: "Port 3000" })).toBe("Preview · Port 3000");
    expect(describeResource({ type: "artifact", subtitle: "" })).toBe("File");
    expect(describeResource({ type: "url", subtitle: "https://example.com" })).toBe("Link · https://example.com");
  });

  it("gives the agent's spelling of a repository, PR or issue the same id as the user's mention", () => {
    const repoId = canonicalResourceId({ type: "github_repo", owner: "crvouga", repo: "starling" });
    for (const input of [
      { id: "crvouga/starling", displayName: "crvouga/starling" },
      { id: "repo-1", displayName: "crvouga/starling", url: "https://github.com/crvouga/starling" },
      { id: "x", displayName: "https://github.com/CRVOUGA/starling.git" },
    ]) {
      expect(canonicalizeAgentResource({ ...input, type: "github_repo" })).toEqual({
        id: repoId,
        metadata: expect.objectContaining({ owner: expect.any(String), repo: expect.any(String) }),
      });
    }
    expect(
      canonicalizeAgentResource({ id: "pr", type: "github_pr", displayName: "x", url: "https://github.com/crvouga/starling/pull/31" }),
    ).toEqual({
      id: canonicalResourceId({ type: "github_pr", owner: "crvouga", repo: "starling", number: 31 }),
      metadata: { owner: "crvouga", repo: "starling", number: 31 },
    });
    expect(canonicalizeAgentResource({ id: "crvouga/starling#7", type: "github_issue", displayName: "Bug" }).id).toBe(
      canonicalResourceId({ type: "github_issue", owner: "crvouga", repo: "starling", number: 7 }),
    );
    // Not recognisable: left exactly as the agent named it.
    expect(canonicalizeAgentResource({ id: "notes", type: "url", displayName: "notes" })).toEqual({ id: "notes", metadata: {} });
    expect(canonicalizeAgentResource({ id: "weird", type: "github_repo", displayName: "no slash" })).toEqual({ id: "weird", metadata: {} });
  });

  it("collapses the two rows an older thread holds for one repository, keeping the newest", () => {
    const rows = [
      resource({ id: "github:repo:crvouga/starling", type: "github_repo", displayName: "crvouga/starling", source: "user", version: 1, subtitle: "GitHub Repository" }),
      resource({ id: "sandbox:s1", type: "sandbox", displayName: "Workspace" }),
      resource({ id: "crvouga/starling", type: "github_repo", displayName: "CRVOUGA/Starling", version: 5, subtitle: "main" }),
      resource({ id: "preview:s1:3000", type: "preview", displayName: "web", subtitle: "Port 3000" }),
      resource({ id: "preview:s1:3001", type: "preview", displayName: "web", subtitle: "Port 3001" }),
    ];
    const out = dedupeResourcesForDisplay(rows);
    expect(out.map((r) => r.id)).toEqual(["crvouga/starling", "sandbox:s1", "preview:s1:3000", "preview:s1:3001"]);
  });
});

describe("Agent: upload_to_sandbox", () => {
  function registryFor(objects: InMemoryObjectStore, userId: string) {
    const written = new Map<string, Uint8Array>();
    const execs: string[][] = [];
    const port = {
      exec: async (argv: string[]) => (execs.push(argv), { exitCode: 0, stdout: "", stderr: "" }),
      writeFile: async (path: string, content: Uint8Array | string) => {
        written.set(path, typeof content === "string" ? new TextEncoder().encode(content) : content);
      },
    };
    const registry = createThreadToolRegistry({
      userId,
      threadId: "thr_1",
      session: { sandboxId: "sbx_1", use: async (fn: (p: typeof port) => Promise<unknown>) => fn(port) } as never,
      objects,
      callUser: async () => ({}) as never,
      threadStatus: async (threadId) => ({ threadId }),
      github: async () => {
        throw new Error("unused");
      },
      newId: (prefix) => `${prefix}_1`,
      now: () => 1,
      webhookSecret: "secret",
      appOrigin: ORIGIN,
    });
    return { registry, written, execs };
  }
  const ctx = (userId: string) => ({ actorUserId: userId, threadId: "thr_1", threadOwnerUserId: userId });

  it("copies the user's own upload into /workspace/uploads and refuses another tenant's", async () => {
    const objects = new InMemoryObjectStore();
    const record = await storeUpload(objects, "alice", { name: "data set.csv", contentType: "text/csv", body: new TextEncoder().encode("a,b\n1,2").buffer as ArrayBuffer });
    const { registry, written } = registryFor(objects, "alice");
    const out = (await registry.invoke("upload_to_sandbox", { uploadId: record.id }, ctx("alice"))) as { path: string; size: number };
    expect(out).toMatchObject({ path: "/workspace/uploads/data_set.csv", size: 7 });
    expect(new TextDecoder().decode(written.get("/workspace/uploads/data_set.csv"))).toBe("a,b\n1,2");

    const { registry: bobs, written: bobWritten } = registryFor(objects, "bob");
    await expect(bobs.invoke("upload_to_sandbox", { uploadId: record.id }, ctx("bob"))).rejects.toThrow(/not found/);
    expect(bobWritten.size).toBe(0);
  });

  it("only writes inside /workspace", async () => {
    const objects = new InMemoryObjectStore();
    const record = await storeUpload(objects, "alice", { name: "a.txt", body: new TextEncoder().encode("x").buffer as ArrayBuffer });
    const { registry, written } = registryFor(objects, "alice");
    for (const path of ["/etc/passwd", "/workspace/../etc/passwd"]) {
      await expect(registry.invoke("upload_to_sandbox", { uploadId: record.id, path }, ctx("alice"))).rejects.toThrow(/inside \/workspace/);
    }
    expect(written.size).toBe(0);
  });
});
