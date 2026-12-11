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
 * Setup is automatic. Every run:
 *   1. Installs dependencies when package-lock.json changed (`npm ci`).
 *   2. Checks Docker (tries to start Docker Desktop if it is installed but stopped).
 *   3. Logs in to Cloudflare if needed (`wrangler login` opens your browser) — Workers AI runs on your account.
 *   4. Fetches the Clerk DEVELOPMENT keys into `.dev.vars` if they are missing (`clerk env pull`; runs
 *      `clerk auth login` in your browser first if needed). You can also write them by hand:
 *        CLERK_PUBLISHABLE_KEY=pk_test_...
 *        CLERK_SECRET_KEY=sk_test_...
 *   5. Makes sure the Clerk development instance signs in to GitHub with its OWN OAuth app (Clerk's shared
 *      dev credentials cannot grant repo access). If it has none, opens GitHub's prefilled "New OAuth App"
 *      page and saves the Client ID / secret you paste into Clerk (`clerk config patch --instance dev`).
 *
 * Starting Localhost takes its port: whatever still listens there (nearly always an earlier Localhost,
 * often from another checkout) is named and stopped first, together with its frontend watcher.
 *
 * Sandboxes: while Localhost runs, the images Wrangler built are pinned so a Docker image prune cannot
 * delete them, and network sidecars that failed starts left behind are removed at startup. On hosts with
 * Tailscale or WireGuard (`net.ipv4.conf.all.src_valid_mark=1`), Wrangler reaches Docker through
 * `scripts/lib/docker-compat.ts`, without which no sandbox can start.
 *
 * Flags: --port <n> (default 8787), --fresh (wipe local state first).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dockerSocketPath, needsDockerCompat, startDockerCompat } from "./lib/docker-compat.ts";
import { freePort } from "./lib/ports.ts";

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
const CLERK_APP_ID = "app_3NDv5ePG46m06SIFWzAEdUqx9oY";
const DEV_VARS = resolve(".dev.vars");
const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

function step(text: string): void {
  console.log(`  • ${text}`);
}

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

// ---------------------------------------------------------------------------
// Setup: each step fixes itself when it can, and otherwise prints the exact fix.
// ---------------------------------------------------------------------------
/** Where local dev keeps the HeroUI Pro license token (outside every checkout, mode 600). */
const HEROUI_TOKEN_FILE = resolve(homedir(), ".config/starling/heroui-auth-token");
/** Present only when the licensed package (not the unlicensed stub) is installed. */
const HEROUI_PRO_COMPONENTS = resolve("node_modules/@heroui-pro/react/dist/components");

function herouiToken(): string | undefined {
  if (process.env.HEROUI_AUTH_TOKEN) return process.env.HEROUI_AUTH_TOKEN;
  try {
    return readFileSync(HEROUI_TOKEN_FILE, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

async function ensureDependencies(): Promise<void> {
  const lock = readFileSync("package-lock.json");
  const stamp = createHash("sha256").update(lock).update(process.versions.modules).digest("hex");
  const stampFile = resolve("node_modules/.starling-install");
  const current = existsSync(stampFile) ? readFileSync(stampFile, "utf8") : "";
  if (current === stamp && existsSync(WRANGLER) && existsSync(VITE) && existsSync(HEROUI_PRO_COMPONENTS)) return;
  // The chat UI is HeroUI Pro; its postinstall downloads the licensed build with this token.
  let token = herouiToken();
  if (!token && interactive) {
    // GitHub Actions secrets are write-only (no API returns their value), so the token cannot be fetched
    // from there. Ask once and keep it outside every checkout, so no later run or worktree asks again.
    step("HeroUI Pro token not found (the chat UI is built on @heroui-pro/react). Paste it once; it is saved to");
    step(`${HEROUI_TOKEN_FILE} (mode 600) and reused by every checkout.`);
    token = (await askHidden("HeroUI Pro token:")) || undefined;
    if (token) {
      mkdirSync(dirname(HEROUI_TOKEN_FILE), { recursive: true, mode: 0o700 });
      writeFileSync(HEROUI_TOKEN_FILE, token, { mode: 0o600 });
      step("Saved the HeroUI Pro token.");
    }
  }
  if (!token) {
    fail([
      "HeroUI Pro token not found (the chat UI is built on @heroui-pro/react).",
      `Save it once with: (umask 077; mkdir -p ~/.config/starling && printf %s "<token>" > ${HEROUI_TOKEN_FILE})`,
      "or export HEROUI_AUTH_TOKEN. (GitHub Actions secrets are write-only, so it cannot be read back from there.)",
    ]);
  }
  step("Installing dependencies (npm ci)…");
  const r = spawnSync("npm", ["ci", "--no-audit", "--no-fund"], {
    stdio: "inherit",
    env: { ...process.env, HEROUI_AUTH_TOKEN: token },
  });
  if (r.status !== 0) fail(["`npm ci` failed (see above)."]);
  if (!existsSync(HEROUI_PRO_COMPONENTS)) {
    fail(["@heroui-pro/react installed without its licensed build. Check the token, then rerun."]);
  }
  writeFileSync(stampFile, stamp);
}

function dockerRunning(): boolean {
  return spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" }).status === 0;
}

async function ensureDocker(): Promise<void> {
  if (dockerRunning()) return;
  if (spawnSync("docker", ["--version"]).status !== 0) {
    fail(["Docker is not installed (sandboxes run as local containers).", "Install Docker, then run this again."]);
  }
  step("Docker is not running — trying to start it…");
  if (process.platform === "darwin") spawnSync("open", ["-a", "Docker"]);
  else spawnSync("systemctl", ["--user", "start", "docker-desktop"], { stdio: "ignore" });
  for (let i = 0; i < 60 && !dockerRunning(); i++) await new Promise((r) => setTimeout(r, 2000));
  if (!dockerRunning()) {
    fail([
      "Docker is still not running.",
      process.platform === "linux" ? "Start it with: sudo systemctl start docker" : "Start Docker Desktop.",
      "Then run this again.",
    ]);
  }
}

/**
 * Removes egress sidecars that failed sandbox starts left behind. workerd names a sandbox's sidecar
 * `<container>-proxy`; one whose container does not exist is leftover. Live sandboxes keep theirs.
 */
function removeOrphanSidecars(): void {
  const listed = spawnSync("docker", ["ps", "-a", "--filter", "name=-starling-localhost-", "--format", "{{.Names}}"], {
    encoding: "utf8",
  });
  if (listed.status !== 0) return;
  const names = new Set(listed.stdout.split("\n").filter(Boolean));
  const orphans = [...names].filter((n) => n.endsWith("-proxy") && !names.has(n.slice(0, -"-proxy".length)));
  if (orphans.length === 0) return;
  step(`Removing ${orphans.length} leftover sandbox network sidecar(s)…`);
  spawnSync("docker", ["rm", "-f", ...orphans], { stdio: "ignore" });
}

const PIN_LABEL = "starling.localhost-image-pin";

/**
 * Keeps the sandbox images Wrangler builds (and the egress sidecar's) from being deleted while
 * Localhost runs. Wrangler builds them once at startup, so an `image prune` that runs while no
 * sandbox is up (a disk-GC timer, say) would otherwise break every later sandbox start. A created,
 * never-started container per image is what makes `docker image prune --all` skip it. The pins go
 * when Localhost stops.
 */
function pinSandboxImages(): () => void {
  const label = `${PIN_LABEL}=${port}`;
  const removePins = () => {
    const pins = spawnSync("docker", ["ps", "-aq", "--filter", `label=${label}`], { encoding: "utf8" }).stdout;
    const ids = pins.split("\n").filter(Boolean);
    if (ids.length > 0) spawnSync("docker", ["rm", "-f", ...ids], { stdio: "ignore" });
  };
  removePins();
  const pinned = new Set<string>();
  const pin = () => {
    // By image ID: the sidecar image is pulled by digest and has no tag to name it by.
    const listed = spawnSync("docker", ["images", "--no-trunc", "--format", "{{.ID}} {{.Repository}}"], { encoding: "utf8" });
    if (listed.status !== 0) return;
    for (const line of listed.stdout.split("\n")) {
      const [id, repository = ""] = line.split(" ");
      const wanted = repository.startsWith("cloudflare-dev/computehost-") || repository === "cloudflare/proxy-everything";
      if (!id || !wanted || pinned.has(id)) continue;
      const name = `starling-localhost-${port}-pin-${id.replace(/^sha256:/, "").slice(0, 12)}`;
      const made = spawnSync("docker", ["create", "--name", name, "--label", label, id], { stdio: "ignore" });
      if (made.status === 0) pinned.add(id);
    }
  };
  const timer = setInterval(pin, 15_000);
  pin();
  return () => {
    clearInterval(timer);
    removePins();
  };
}

/**
 * Runs a CLI's browser OAuth login (`wrangler login`, `clerk auth login`). Those CLIs listen on
 * `localhost:<port>` on THIS machine for the redirect. When the browser runs elsewhere (a remote dev box,
 * T3 Code, SSH), the redirect lands on the browser's own localhost and fails. So while the login runs we
 * read the terminal: paste the `http://localhost:<port>/...` address the browser ended up on and we
 * deliver it to the CLI here.
 */
async function browserLogin(label: string, cmd: string, args: string[]): Promise<void> {
  step(`Logging in to ${label} — approve it in your browser.`);
  console.log(
    "    Browser on another machine (remote dev box, T3 Code, SSH)? After approving, copy the address the\n" +
      "    browser lands on (http://localhost:…, it will fail to load) and paste it here, then press Enter.\n",
  );
  const child = spawn(cmd, args, {
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (raw) => {
    const text = raw.trim();
    if (!text) return;
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      console.log("    That is not a URL. Paste the full http://localhost:… address from the browser.");
      return;
    }
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !url.port) {
      console.log("    Expected an http://localhost:<port>/… address (the page the login redirected to).");
      return;
    }
    const local = `http://127.0.0.1:${url.port}${url.pathname}${url.search}`;
    fetch(local, { redirect: "manual" })
      .then((res) => console.log(`    Delivered the login callback here (HTTP ${res.status}).`))
      .catch((err: unknown) =>
        console.log(
          `    Could not deliver it: ${err instanceof Error ? err.message : String(err)}. ` +
            "Is the login still waiting? Paste the newest address.",
        ),
      );
  });
  await new Promise<void>((done) => child.once("exit", () => done()));
  rl.close();
}

function wranglerLoggedIn(): boolean {
  const who = spawnSync(WRANGLER, ["whoami"], {
    encoding: "utf8",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  return who.status === 0 && !/not authenticated/i.test(`${who.stdout}\n${who.stderr}`);
}

async function ensureCloudflare(): Promise<void> {
  if (wranglerLoggedIn()) return;
  if (!interactive) {
    fail(["Not logged in to Cloudflare (Workers AI runs on your account).", "Run: npx wrangler login"]);
  }
  await browserLogin("Cloudflare (Workers AI runs on your account)", WRANGLER, ["login"]);
  if (!wranglerLoggedIn()) fail(["Cloudflare login did not complete.", "Run: npx wrangler login"]);
}

/** The Clerk CLI: a global `clerk` if installed, otherwise the latest via npx. */
function clerkCommand(): [string, string[]] {
  const global = spawnSync("clerk", ["--version"], { stdio: "ignore" }).status === 0;
  return global ? ["clerk", []] : ["npx", ["-y", "clerk@latest"]];
}

function clerk(args: string[]) {
  const [cmd, base] = clerkCommand();
  return spawnSync(cmd, [...base, ...args], { encoding: "utf8" });
}

function pullClerkDevKeys(): { pk?: string; sk?: string; authRequired: boolean } {
  const r = clerk(["env", "pull", "--app", CLERK_APP_ID, "--instance", "dev", "--print"]);
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  const lines = out.split(/\r?\n/);
  const find = (suffix: string) =>
    lines
      .map((l) => l.trim().match(/^(?:export\s+)?([A-Z0-9_]+)=(.*)$/))
      .find((m) => m && m[1]!.endsWith(suffix))?.[2]
      ?.replace(/^["']|["']$/g, "");
  return {
    pk: find("CLERK_PUBLISHABLE_KEY"),
    sk: find("CLERK_SECRET_KEY"),
    authRequired: /auth_required|not (logged in|authenticated)/i.test(out),
  };
}

function writeDevVars(updates: Record<string, string>): void {
  // Keep every other line (comments, other vars); replace only the keys being written.
  const existing = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, "utf8").split(/\r?\n/) : [];
  const isUpdated = (line: string) =>
    Object.keys(updates).some((k) => new RegExp(`^\\s*(export\\s+)?${k}=`).test(line));
  const kept = existing.filter((line) => !isUpdated(line));
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();
  const lines = [...kept, ...Object.entries(updates).map(([k, v]) => `${k}=${v}`)];
  writeFileSync(DEV_VARS, `${lines.join("\n")}\n`, { mode: 0o600 });
}

async function ensureClerkKeys(): Promise<Record<string, string>> {
  let vars = { ...parseDotenv(DEV_VARS), ...pickEnv(["CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", "CLERK_JWT_KEY"]) };
  if (!vars.CLERK_PUBLISHABLE_KEY?.trim() || !vars.CLERK_SECRET_KEY?.trim()) {
    step("Fetching Clerk development keys…");
    let pulled = pullClerkDevKeys();
    if ((!pulled.pk || !pulled.sk) && pulled.authRequired && interactive) {
      const [cmd, base] = clerkCommand();
      await browserLogin("Clerk", cmd, [...base, "auth", "login"]);
      pulled = pullClerkDevKeys();
    }
    if (!pulled.pk || !pulled.sk) {
      fail([
        "Could not fetch the Clerk development keys.",
        "Log in with: npx -y clerk@latest auth login   (then run this again)",
        "or write .dev.vars by hand (Clerk → " + CLERK_APP_ID + " → Development → API keys):",
        "  CLERK_PUBLISHABLE_KEY=pk_test_...",
        "  CLERK_SECRET_KEY=sk_test_...",
      ]);
    }
    writeDevVars({ CLERK_PUBLISHABLE_KEY: pulled.pk, CLERK_SECRET_KEY: pulled.sk });
    step("Saved Clerk development keys to .dev.vars (gitignored).");
    vars = { ...parseDotenv(DEV_VARS), ...pickEnv(["CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", "CLERK_JWT_KEY"]) };
  }
  const pk = vars.CLERK_PUBLISHABLE_KEY!.trim();
  const sk = vars.CLERK_SECRET_KEY!.trim();
  if (!pk.startsWith("pk_test_") || !sk.startsWith("sk_test_")) {
    fail([
      "Use the Clerk DEVELOPMENT keys (pk_test_ / sk_test_), not production keys.",
      "Production instances only accept starling.codes, and local testing must never touch production users.",
      "Fix .dev.vars, or delete those two lines to fetch the development keys automatically.",
    ]);
  }
  return vars;
}

function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((done) =>
    rl.question(`    ${question} `, (answer) => {
      rl.close();
      done(answer.trim());
    }),
  );
}

/** Reads a value without echoing it. */
function askHidden(question: string): Promise<string> {
  return new Promise((done) => {
    const stdin = process.stdin;
    process.stdout.write(`    ${question} `);
    let value = "";
    stdin.setRawMode?.(true);
    stdin.resume();
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode?.(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          done(value.trim());
          return;
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** `generous-tortoise-1971.clerk.accounts.dev` from `pk_test_<base64("<host>$")>`. */
function clerkFrontendApi(publishableKey: string): string | null {
  try {
    const host = Buffer.from(publishableKey.replace(/^pk_(test|live)_/, ""), "base64").toString("utf8");
    return host.replace(/\$$/, "") || null;
  } catch {
    return null;
  }
}

/**
 * Clerk's shared development GitHub credentials sign you in but never release a GitHub token (and cannot
 * request repo scopes), so every GitHub feature fails. Give the dev instance its own OAuth app once.
 */
async function ensureGitHubOAuthApp(publishableKey: string): Promise<void> {
  const pulled = clerk(["config", "pull", "--app", CLERK_APP_ID, "--instance", "dev", "--keys", "connection_oauth_github"]);
  let current: { enabled?: boolean; client_id?: string } | undefined;
  try {
    const text = String(pulled.stdout ?? "");
    current = (JSON.parse(text.slice(text.indexOf("{"))) as { connection_oauth_github?: typeof current })
      .connection_oauth_github;
  } catch {
    step("Could not read the Clerk GitHub connection; skipping that check.");
    return;
  }
  if (current?.enabled && current.client_id) return;

  const frontendApi = clerkFrontendApi(publishableKey);
  const callbackUrl = frontendApi ? `https://${frontendApi}/v1/oauth_callback` : "<your Clerk dev Frontend API>/v1/oauth_callback";
  const newAppUrl =
    "https://github.com/settings/applications/new?" +
    new URLSearchParams({
      "oauth_application[name]": "Starling (localhost)",
      "oauth_application[url]": APP_ORIGIN,
      "oauth_application[callback_url]": callbackUrl,
    }).toString();

  if (!interactive) {
    step("WARNING: Clerk dev uses shared GitHub credentials, so GitHub features will not work.");
    console.log(`    Create an OAuth app (${newAppUrl}) and run this in a terminal to save it.`);
    return;
  }
  step("Clerk dev signs in to GitHub with shared credentials, which cannot access repos. One-time fix:");
  console.log(`    1. Open (fields are prefilled) and click "Register application":\n       ${newAppUrl}`);
  console.log(`       Callback URL: ${callbackUrl}`);
  console.log('    2. Click "Generate a new client secret", then paste both values here.\n');
  const clientId = await ask("Client ID:");
  const clientSecret = await askHidden("Client secret (hidden):");
  if (!clientId || !clientSecret) {
    step("Skipped. GitHub features will not work until the Clerk dev instance has its own OAuth app.");
    return;
  }
  // The secret goes through a private temp file, never argv (visible in the process list).
  const dir = mkdtempSync(resolve(tmpdir(), "starling-clerk-"));
  const body = resolve(dir, "patch.json");
  try {
    writeFileSync(
      body,
      JSON.stringify({ connection_oauth_github: { enabled: true, client_id: clientId, client_secret: clientSecret } }),
      { mode: 0o600 },
    );
    const args = ["config", "patch", "--app", CLERK_APP_ID, "--instance", "dev", "--file", body, "--yes"];
    const dry = clerk([...args, "--dry-run"]);
    if (dry.status !== 0) fail(["Clerk rejected the GitHub OAuth app (dry run). Check the Client ID and secret."]);
    const applied = clerk(args);
    if (applied.status !== 0) fail(["Could not save the GitHub OAuth app in Clerk."]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  step(`Saved GitHub OAuth app ${clientId} to the Clerk dev instance. In the app, click "Re-authorize" once.`);
}

async function setup(): Promise<Record<string, string>> {
  console.log("\n  Starling Localhost — setup");
  await ensureDependencies();
  await ensureDocker();
  await ensureCloudflare();
  const vars = await ensureClerkKeys();
  await ensureGitHubOAuthApp(vars.CLERK_PUBLISHABLE_KEY!);
  step("Docker, Cloudflare, Clerk and GitHub are ready.");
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
  const userVars = await setup();
  for (const p of [port, inspectorPort]) {
    // Localhost takes its port: whatever still holds it (nearly always an earlier Localhost) is stopped.
    if (!(await freePort(p, step))) {
      fail([
        `Port ${p} is in use and could not be freed.`,
        `Stop whatever holds it (ss -ltnp | grep :${p}) or pass --port <n>.`,
      ]);
    }
  }
  if (fresh) rmSync(resolve(STATE_DIR, "state"), { recursive: true, force: true });
  const configPath = writeConfig(userVars);

  console.log("\n  Building the web app…");
  const build = spawnSync(VITE, ["build", "--logLevel", "warn"], { stdio: "inherit" });
  if (build.status !== 0) fail(["`vite build` failed (see above)."]);

  removeOrphanSidecars();
  // Hosts with Tailscale or WireGuard break the sandbox network sidecar; Wrangler talks to Docker
  // through a socket that fixes each sidecar as it is created (see scripts/lib/docker-compat.ts).
  const wranglerEnv: NodeJS.ProcessEnv = { ...process.env, WRANGLER_SEND_METRICS: "false" };
  const upstream = needsDockerCompat() ? dockerSocketPath() : null;
  const compat = upstream ? await startDockerCompat(resolve(tmpdir(), `starling-docker-${port}.sock`), upstream) : null;
  if (compat) {
    step("This host sets net.ipv4.conf.all.src_valid_mark=1 (Tailscale/WireGuard) — patching sandbox networking.");
    wranglerEnv.WRANGLER_DOCKER_HOST = `unix://${compat.path}`;
  }

  const unpinImages = pinSandboxImages();

  const children: ChildProcess[] = [];
  let stopped = false;
  const stopAll = () => {
    if (stopped) return;
    stopped = true;
    unpinImages();
    compat?.close();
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
    { stdio: "inherit", detached: true, env: wranglerEnv },
  );
  children.push(wrangler);
  const code = await new Promise<number>((r) => wrangler.once("exit", (c, sig) => r(c ?? (sig ? 0 : 1))));
  stopAll();
  process.exit(code);
}

void main();
