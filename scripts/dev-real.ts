/**
 * Localhost against REAL development resources — the production Worker, not the simulation.
 *
 *   npm run Localhost            (this script)
 *   npm run Localhost:sim        (the in-process simulation: scripted AI, fake GitHub, no sign-in)
 *
 * What is real here:
 *   - The production Worker (`src/worker/index.ts`) in workerd via `wrangler dev`: User/Thread Durable Objects,
 *     SQLite, the sync protocol, the agent loop.
 *   - Sign-in: Clerk (development instance) with GitHub OAuth. GitHub API calls use your real GitHub token.
 *   - AI: Cloudflare Workers AI (always remote — billed to your Cloudflare account).
 *   - Sandboxes: Cloudflare Containers run locally in Docker from `container/Dockerfile`.
 * What is local: Durable Object / R2 state (persisted in `.wrangler/real-dev/state`).
 * Not available locally: GitHub webhooks (GitHub cannot reach localhost) and own-machine enrollment.
 *
 * One-time setup (the script checks each and tells you what is missing):
 *   1. Docker running.
 *   2. `npx wrangler login` (Workers AI needs your Cloudflare account).
 *   3. `.dev.vars` in the repo root with the Clerk DEVELOPMENT keys:
 *        CLERK_PUBLISHABLE_KEY=pk_test_...
 *        CLERK_SECRET_KEY=sk_test_...
 *      (Clerk Dashboard → app_3NDv5ePG46m06SIFWzAEdUqx9oY → Development → API keys.)
 *
 * Flags: --port <n> (default 8787), --fresh (wipe local state first).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(ROOT);

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const port = Number(flag("--port") ?? process.env.PORT ?? 8787);
const inspectorPort = port + 2;
const fresh = args.includes("--fresh");

const STATE_DIR = resolve(".wrangler/real-dev");
const WRANGLER = resolve("node_modules/.bin/wrangler");
const VITE = resolve("node_modules/.bin/vite");
const APP_ORIGIN = `http://localhost:${port}`;

function fail(lines: string[]): never {
  console.error(`\n  ✘ ${lines[0]}`);
  for (const line of lines.slice(1)) console.error(`    ${line}`);
  console.error("");
  process.exit(1);
}

function parseDotenv(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function portFree(p: number): Promise<boolean> {
  const s = createServer();
  return new Promise((r) => {
    s.once("error", () => r(false));
    s.listen(p, "127.0.0.1", () => s.close(() => r(true)));
  });
}

// ---------------------------------------------------------------------------
// Preflight: every missing piece is reported with the exact fix.
// ---------------------------------------------------------------------------
function preflight(): Record<string, string> {
  if (!existsSync(WRANGLER)) fail(["Dependencies are not installed.", "Run: npm ci"]);

  const docker = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" });
  if (docker.status !== 0) {
    fail(["Docker is not running (sandboxes run as local containers).", "Start Docker, then try again."]);
  }

  const who = spawnSync(WRANGLER, ["whoami"], { encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  const whoText = `${who.stdout}\n${who.stderr}`;
  if (who.status !== 0 || /not authenticated/i.test(whoText)) {
    fail([
      "Wrangler is not logged in to Cloudflare (Workers AI runs on your account).",
      "Run: npx wrangler login",
      "(or export CLOUDFLARE_API_TOKEN with Workers AI access)",
    ]);
  }

  const vars = { ...parseDotenv(resolve(".dev.vars")), ...pickEnv(["CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", "CLERK_JWT_KEY"]) };
  const pk = vars.CLERK_PUBLISHABLE_KEY?.trim();
  const sk = vars.CLERK_SECRET_KEY?.trim();
  if (!pk || !sk) {
    fail([
      "Clerk development keys are missing.",
      "Create .dev.vars in the repo root (it is gitignored) with:",
      "  CLERK_PUBLISHABLE_KEY=pk_test_...",
      "  CLERK_SECRET_KEY=sk_test_...",
      "Clerk Dashboard → app_3NDv5ePG46m06SIFWzAEdUqx9oY → Development instance → API keys.",
    ]);
  }
  if (!pk.startsWith("pk_test_") || !sk.startsWith("sk_test_")) {
    fail([
      "Use the Clerk DEVELOPMENT keys (pk_test_ / sk_test_), not production keys.",
      "Production instances only accept starling.codes, and local testing must never touch production users.",
    ]);
  }
  return vars;
}

function pickEnv(keys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) if (process.env[k]) out[k] = process.env[k]!;
  return out;
}

// ---------------------------------------------------------------------------
// Generated wrangler config: production config, pointed at localhost.
// ---------------------------------------------------------------------------
function writeConfig(userVars: Record<string, string>): string {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const base = JSON.parse(readFileSync("wrangler.jsonc", "utf8")) as Record<string, any>;

  const config: Record<string, any> = {
    ...base,
    name: "starling-localhost",
    main: resolve(base.main),
    assets: { ...base.assets, directory: resolve(base.assets.directory) },
    // Workers AI has no local emulator: always the real service on your account.
    ai: { binding: "AI", remote: true },
    vars: {
      ...base.vars,
      APP_ORIGIN,
      ADDITIONAL_APP_ORIGINS: `http://127.0.0.1:${port}`,
      PREVIEW_DOMAIN: "preview.localhost",
      PREVIEW_ORIGIN: `http://preview.localhost:${port}`,
      MACHINES_DOMAIN: "",
    },
    containers: (base.containers ?? []).map((c: any) => ({
      ...c,
      images: Object.fromEntries(
        Object.entries(c.images ?? {}).map(([k, img]: [string, any]) => [
          k,
          { ...img, dockerfile: resolve(img.dockerfile), build_context: resolve(img.build_context ?? ".") },
        ]),
      ),
    })),
  };
  delete config.routes;
  delete config.env;
  delete config.triggers;
  delete config.$schema;

  // Secrets: the user's Clerk keys, plus per-checkout random local secrets (kept across restarts).
  const secretsPath = resolve(STATE_DIR, "local-secrets.json");
  const local = existsSync(secretsPath)
    ? (JSON.parse(readFileSync(secretsPath, "utf8")) as Record<string, string>)
    : { GITHUB_WEBHOOK_SECRET: randomBytes(32).toString("hex"), PREVIEW_SIGNING_SECRET: randomBytes(32).toString("hex") };
  writeFileSync(secretsPath, JSON.stringify(local), { mode: 0o600 });

  const devVars = {
    ...local,
    CLERK_PUBLISHABLE_KEY: userVars.CLERK_PUBLISHABLE_KEY!,
    CLERK_SECRET_KEY: userVars.CLERK_SECRET_KEY!,
    ...(userVars.CLERK_JWT_KEY ? { CLERK_JWT_KEY: userVars.CLERK_JWT_KEY } : {}),
  };
  // wrangler reads `.dev.vars` next to the config file.
  writeFileSync(
    resolve(STATE_DIR, ".dev.vars"),
    Object.entries(devVars)
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .join("\n") + "\n",
    { mode: 0o600 },
  );

  const path = resolve(STATE_DIR, "wrangler.json");
  writeFileSync(path, JSON.stringify(config, null, 2), { mode: 0o600 });
  return path;
}

// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const userVars = preflight();
  for (const p of [port, inspectorPort]) {
    if (!(await portFree(p))) {
      fail([`Port ${p} is already in use.`, `Stop whatever holds it (ss -ltnp | grep :${p}) or pass --port <n>.`]);
    }
  }
  if (fresh) rmSync(resolve(STATE_DIR, "state"), { recursive: true, force: true });
  const configPath = writeConfig(userVars);

  console.log("\n  Building the web app…");
  const build = spawnSync(VITE, ["build", "--logLevel", "warn"], { stdio: "inherit" });
  if (build.status !== 0) fail(["`vite build` failed (see above)."]);

  const children: ChildProcess[] = [];
  const stopAll = () => {
    for (const c of children) {
      try {
        if (c.pid) process.kill(-c.pid, "SIGTERM");
      } catch {
        c.kill("SIGTERM");
      }
    }
  };
  process.once("SIGINT", stopAll);
  process.once("SIGTERM", stopAll);

  // Rebuild the SPA on change; reload the browser to pick it up.
  children.push(
    spawn(VITE, ["build", "--watch", "--logLevel", "warn", "--emptyOutDir", "false"], { stdio: "inherit", detached: true }),
  );

  console.log(`
  Starling Localhost — real development resources
  App:      ${APP_ORIGIN}
  Sign-in:  Clerk development instance (GitHub OAuth)
  AI:       Cloudflare Workers AI (${String((JSON.parse(readFileSync(configPath, "utf8")) as any).vars.WORKERS_AI_MODEL)})
  Compute:  Cloudflare Containers in local Docker (first sandbox builds the image; takes a few minutes)
  State:    ${resolve(STATE_DIR, "state")} (persists; --fresh to wipe)
  Frontend: rebuilt on save — reload the page
`);

  const wrangler = spawn(
    WRANGLER,
    [
      "dev",
      "--config",
      configPath,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      String(inspectorPort),
      "--persist-to",
      resolve(STATE_DIR, "state"),
      "--show-interactive-dev-session=false",
    ],
    { stdio: "inherit", detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
  );
  children.push(wrangler);
  const code = await new Promise<number>((r) => wrangler.once("exit", (c, sig) => r(c ?? (sig ? 0 : 1))));
  stopAll();
  process.exit(code);
}

void main();
