import { request as httpRequest } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startLocalServer, type LocalServer } from "../src/local/server.ts";

/** The real HTTP + RFC 6455 path the browser uses against `npm run dev`, with no Vite and no Cloudflare. */

let server: LocalServer;
const PORT = 18_927;
const origin = () => server.appOrigin;

beforeAll(async () => {
  server = await startLocalServer({ port: PORT, previewPort: PORT + 1 });
});
afterAll(async () => {
  await server.close();
});

async function login(name: string): Promise<string> {
  const res = await fetch(`${origin()}/auth/local`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: origin() },
    body: JSON.stringify({ login: name }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

async function post(cookie: string, path: string, body: unknown) {
  const res = await fetch(`${origin()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: origin(), cookie },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

interface Socket {
  messages: any[];
  send(m: unknown): void;
  waitFor(pred: (m: any) => boolean, ms?: number): Promise<any>;
  close(): void;
}

function connect(path: string, cookie: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}`, { headers: { cookie } } as never);
    const messages: any[] = [];
    const waiters: { pred: (m: any) => boolean; ok: (m: any) => void }[] = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      messages.push(m);
      for (const w of [...waiters]) if (w.pred(m)) (waiters.splice(waiters.indexOf(w), 1), w.ok(m));
    };
    ws.onerror = () => reject(new Error("socket rejected"));
    ws.onopen = () =>
      resolve({
        messages,
        send: (m) => ws.send(typeof m === "string" ? m : JSON.stringify(m)),
        waitFor: (pred, ms = 5_000) =>
          new Promise((ok, no) => {
            const hit = messages.find(pred);
            if (hit) return ok(hit);
            waiters.push({ pred, ok });
            setTimeout(() => no(new Error("timed out waiting for message")), ms);
          }),
        close: () => ws.close(),
      });
  });
}

describe("local server", () => {
  it("serves health and refuses unauthenticated sockets", async () => {
    expect((await fetch(`${origin()}/healthz`)).status).toBe(200);
    await expect(connect("/api/sync/user/ws", "")).rejects.toThrow();
  });

  it("pushes user-source patches over the user socket and answers pull/ping", async () => {
    const cookie = await login("wsuser");
    const sock = await connect("/api/sync/user/ws", cookie);
    sock.send("ping");
    await sock.waitFor((m) => m.type === "pong");

    await post(cookie, "/api/sync/mutate", { mutationId: "ws-1", name: "createThread", input: { threadId: "thr_ws_1", parentThreadId: null } });
    const patch = await sock.waitFor((m) => m.type === "patch" && JSON.stringify(m).includes("thr_ws_1"));
    expect(patch.type).toBe("patch");

    sock.send({ type: "pull", sinceRev: 0 });
    await sock.waitFor((m) => m.type === "snapshot" || m.type === "patch");
    sock.close();
  });

  it("streams a thread's own revisions over its thread socket and keeps tenants apart", async () => {
    const cookie = await login("wsowner");
    await post(cookie, "/api/sync/mutate", { mutationId: "ws-2", name: "createThread", input: { threadId: "thr_ws_2", parentThreadId: null } });
    const sock = await connect("/api/sync/threads/thr_ws_2/ws", cookie);
    await post(cookie, "/api/sync/mutate", { mutationId: "ws-3", name: "sendMessage", input: { threadId: "thr_ws_2", messageId: "m_ws", text: "hi" } });
    await sock.waitFor((m) => JSON.stringify(m).includes("Simulated reply"), 10_000);
    sock.close();

    const other = await login("wsother");
    await expect(connect("/api/sync/threads/thr_ws_2/ws", other)).rejects.toThrow();
  });

  it("answers preview hosts on the isolated origin and rejects ticketless requests", async () => {
    // fetch() cannot override Host, so speak HTTP directly.
    const status = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port: PORT + 1, path: "/", headers: { host } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject).end();
      });
    expect(await status(`sbx-abc-3000.preview.localhost:${PORT + 1}`)).toBe(401);
    expect(await status("evil.example")).toBe(400);
  });
});
