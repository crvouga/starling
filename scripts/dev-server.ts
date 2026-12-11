#!/usr/bin/env node
/**
 * Local development server (`npm run dev`, Playwright's web server).
 *
 * The real Hono app over the in-process `World` (real User/Thread runtimes and stores over SQLite,
 * real command execution in per-sandbox temp directories, simulated Workers AI), with Vite HMR
 * for the client. Nothing here talks to Cloudflare, GitHub or a model. State is in memory and
 * resets on restart. Sign in with "Continue in Localhost Dev Mode".
 *
 *   node scripts/dev-server.ts [--port 8787] [--preview-port 8788] [--built] [--no-open]
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { startLocalServer } from "../src/local/server.ts";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const port = Number(flag("--port") ?? process.env.PORT ?? 8787);
const previewPort = Number(flag("--preview-port") ?? process.env.PREVIEW_PORT ?? 8788);
const built = args.includes("--built");
// `--state-dir` is accepted for compatibility with older invocations; local state is in memory.

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function serveBuilt(distDir: string) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const urlPath = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    const candidate = resolve(distDir, `.${urlPath}`);
    const safe = candidate === distDir || candidate.startsWith(`${distDir}${sep}`);
    const file = safe && existsSync(candidate) && statSync(candidate).isFile() ? candidate : join(distDir, "index.html");
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  };
}

async function main() {
  type Vite = Awaited<ReturnType<(typeof import("vite"))["createServer"]>>;
  let vite: Vite | null = null;
  let fallback: (req: IncomingMessage, res: ServerResponse) => void;

  if (built) {
    const dist = resolve(process.cwd(), "dist");
    if (!existsSync(join(dist, "index.html"))) throw new Error("No build found. Run `npm run build` first.");
    fallback = serveBuilt(dist);
  } else {
    // Vite attaches after the server exists (its HMR socket shares our HTTP server).
    fallback = (req, res) => (vite ? void vite.middlewares(req, res) : res.writeHead(503).end("Starting…"));
  }

  const server = await startLocalServer({
    port,
    previewPort,
    fallback,
    // Vite's HMR socket shares our HTTP server; sync sockets are ours.
    ignoreUpgrade: (req) => String(req.headers["sec-websocket-protocol"] ?? "").includes("vite-hmr"),
  });
  if (!built) {
    const { createServer: createVite } = await import("vite");
    vite = await createVite({ server: { middlewareMode: true, ws: { server: server.main } }, appType: "spa" });
  }

  console.log(`\n  Starling local (${built ? "built assets" : "Vite HMR"})`);
  console.log(`  App:      ${server.appOrigin}`);
  console.log(`  Previews: ${server.previewOrigin}  (<sandbox>-<port>-preview.localhost)`);
  console.log("  Auth:     Localhost Dev Mode · AI: simulated (send `/exec <command>` to run a command in a sandbox)");
  console.log("  State:    in memory (resets on restart)\n");

  const shutdown = async () => {
    await vite?.close();
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error(`Failed to start Starling local: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
