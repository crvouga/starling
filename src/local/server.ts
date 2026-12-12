import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { createRandomIdGenerator, systemClock } from "../domain/types.ts";
import { createStarlingApp, handlePreviewRequest, parsePreviewHost } from "../worker/app.ts";
import type { SyncServerMessage } from "../sync/schema.ts";
import { createFakeGitHub } from "./fake-github.ts";
import { createLocalControlPlane, type LocalControlPlane } from "./host.ts";
import { acceptWebSocket } from "./websocket.ts";
import { World } from "./world.ts";

const API_PREFIXES = ["/api/", "/auth/", "/webhooks/", "/resources/", "/enroll/"];

export interface LocalServerOptions {
  readonly port: number;
  readonly previewPort: number;
  readonly world?: World;
  /** Serves the client for every non-API request (Vite middleware or built assets). */
  readonly fallback?: (req: IncomingMessage, res: ServerResponse) => void;
  /** Return true when the upgrade belongs to someone else (e.g. Vite HMR). */
  readonly ignoreUpgrade?: (req: IncomingMessage) => boolean;
  readonly host?: string;
}

export interface LocalServer {
  readonly cp: LocalControlPlane;
  readonly world: World;
  readonly appOrigin: string;
  readonly previewOrigin: string;
  readonly main: Server;
  readonly preview: Server;
  close(): Promise<void>;
}

function toWebRequest(req: IncomingMessage, origin: string, body: Buffer | undefined): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else if (value !== undefined) headers.set(key, value);
  }
  return new Request(new URL(req.url ?? "/", origin), {
    method: req.method,
    headers,
    body: body && body.length > 0 && req.method !== "GET" && req.method !== "HEAD" ? new Uint8Array(body) : undefined,
  });
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function writeWebResponse(res: ServerResponse, webRes: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  webRes.headers.forEach((value, key) => {
    if (key === "set-cookie") return;
    headers[key] = value;
  });
  const cookies = webRes.headers.getSetCookie();
  if (cookies.length > 0) headers["set-cookie"] = cookies;
  res.writeHead(webRes.status, headers);
  res.end(webRes.body ? Buffer.from(await webRes.arrayBuffer()) : undefined);
}

/** Listen, turning "port taken" into one readable error instead of an unhandled 'error' event. */
function listen(server: ReturnType<typeof createServer>, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) => {
      reject(
        err.code === "EADDRINUSE"
          ? new Error(
              `Port ${port} on ${host} is already in use (another Starling may be running). ` +
                `Stop it (\`ss -ltnp | grep :${port}\` shows the PID) or pass --port / --preview-port.`,
            )
          : err,
      );
    });
    server.listen(port, host, () => resolve());
  });
}

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

/**
 * When served on a loopback address, the same server is reachable as `localhost`, `127.0.0.1` and `[::1]`.
 * Browsers send whichever one is in the address bar as the Origin, so all of them must pass the CSRF check.
 */
export function loopbackAliases(host: string, port: number): string[] {
  const normalized = host === "::1" ? "[::1]" : host;
  if (!LOOPBACK_HOSTS.includes(normalized)) return [];
  return LOOPBACK_HOSTS.filter((h) => h !== normalized).map((h) => `http://${h}:${port}`);
}

/**
 * The local development/e2e host: the real Hono app over the in-process `World`, plus the pieces a
 * Worker gets from the platform (WebSocket hubs, the isolated preview origin, alarms via timers).
 */
export async function startLocalServer(options: LocalServerOptions): Promise<LocalServer> {
  const host = options.host ?? "127.0.0.1";
  const appOrigin = `http://${host}:${options.port}`;
  const previewDomain = "preview.localhost";
  const previewOrigin = `http://${previewDomain}:${options.previewPort}`;
  const world = options.world ?? new World({ realTimers: true, appOrigin, clock: systemClock, ids: createRandomIdGenerator, github: async () => createFakeGitHub(), allowLoopbackModelEndpoints: true });
  const cp = createLocalControlPlane(world, {
    appOrigin,
    additionalOrigins: loopbackAliases(host, options.port),
    previewOrigin,
  });
  const app = createStarlingApp(cp);

  const main = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", appOrigin).pathname;
      if (path === "/healthz" || API_PREFIXES.some((p) => path.startsWith(p))) {
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
        await writeWebResponse(res, await app.fetch(toWebRequest(req, appOrigin, body)));
      } else if (options.fallback) {
        options.fallback(req, res);
      } else {
        res.writeHead(404).end("Not found");
      }
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" }).end(err instanceof Error ? err.message : "Internal error");
    }
  });

  /** Sync sockets: authenticate with the session cookie, then bridge frames to the world's runtimes. */
  main.on("upgrade", async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (options.ignoreUpgrade?.(req)) return;
    const url = new URL(req.url ?? "/", appOrigin);
    const threadMatch = /^\/api\/sync\/threads\/([^/]+)\/ws$/.exec(url.pathname);
    if (url.pathname !== "/api/sync/user/ws" && !threadMatch) {
      socket.destroy();
      return;
    }
    const reject = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    const auth = await cp.authenticateRequest(toWebRequest(req, appOrigin, undefined));
    if (!auth.authenticated) return reject("401 Unauthorized");

    const bridge = (attach: (send: (m: SyncServerMessage) => void) => Promise<{ receive(text: string): unknown; close(): void }>) =>
      acceptWebSocket(req, socket, head, (peer) => {
        const ready = attach((m) => peer.send(JSON.stringify(m))).catch(() => {
          peer.close(1008);
          return null;
        });
        return {
          onMessage: (text) => void ready.then((conn) => conn && Promise.resolve(conn.receive(text)).catch(() => undefined)),
          onClose: () => void ready.then((conn) => conn?.close()),
        };
      });
    try {
      if (threadMatch) {
        const threadId = decodeURIComponent(threadMatch[1]!);
        // Authorize before upgrading so a foreign thread id is a clean 403, not a dropped socket.
        await world.thread(auth.userId, threadId).authorize(auth.userId, threadId);
        bridge((send) => world.attachThreadSocket(auth.userId, threadId, send));
      } else {
        bridge(async (send) => world.attachUserSocket(auth.userId, send));
      }
    } catch {
      reject("403 Forbidden");
    }
  });

  /** Isolated preview origin: `<logical-sandbox>-<port>-preview.localhost`, ticket → cookie, same rules as production. */
  const preview = createServer(async (req, res) => {
    try {
      const hostname = (req.headers.host ?? "").split(":")[0] ?? "";
      const target = parsePreviewHost(hostname, previewDomain);
      if (!target) {
        res.writeHead(400).end("Invalid preview host");
        return;
      }
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
      await writeWebResponse(res, await handlePreviewRequest(cp, toWebRequest(req, previewOrigin, body), target));
    } catch (err) {
      res.writeHead(502).end(err instanceof Error ? err.message : "Preview failed");
    }
  });
  preview.on("upgrade", (_req, socket) => socket.destroy()); // Preview WebSockets (HMR) are not proxied locally.

  await listen(main, options.port, host);
  await listen(preview, options.previewPort, host);

  return {
    cp,
    world,
    appOrigin,
    previewOrigin,
    main,
    preview,
    async close() {
      main.closeAllConnections();
      preview.closeAllConnections();
      await Promise.all([new Promise((r) => main.close(r)), new Promise((r) => preview.close(r))]);
      await world.dispose();
    },
  };
}
