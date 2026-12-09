#!/usr/bin/env node
/**
 * Interactive, idempotent setup for "Sign in with GitHub" on the Clerk PRODUCTION instance.
 *
 *   npm run setup:github-auth                 # converge to the desired state, skipping what is done
 *   npm run setup:github-auth -- --reconfigure  # also replace the GitHub OAuth credentials
 *
 * Every step inspects the current state first and only acts when something is missing or
 * different, so it is safe to re-run at any point (after a failure, a Ctrl+C, or on a
 * finished setup, where it changes nothing):
 *
 *   1. Signs in to the Clerk CLI and `gh` if needed.
 *   2. Reads the production Clerk keys.
 *   3. GitHub connection: skipped when Clerk production already has GitHub enabled with
 *      credentials. Otherwise reuses an OAuth app you name (paste its Client ID) or opens
 *      GitHub's "New OAuth App" page prefilled, then saves the credentials in Clerk.
 *   4. GitHub `production` environment: sets VITE_CLERK_PUBLISHABLE_KEY / CLERK_SECRET_KEY
 *      only when they differ.
 *   5. Deploy: skipped when the site already serves the production key; joins a deploy that is
 *      already running instead of starting another; waits for it to finish.
 *   6. Clerk domain: triggers Clerk's DNS check and waits until the frontend API is live.
 *   7. Verifies the end state (site key, frontend API, GitHub enabled).
 *
 * GitHub scopes are requested in the app itself (see `onReauthorizeGitHub` in src/web/App.tsx);
 * Clerk's config API has no scopes field. DNS records are created by scripts/ensure-dns.ts in
 * the deploy workflow. Secrets only travel over stdin / HTTPS and are never echoed or stored.
 */

import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";

const APP_ID = "app_3NDv5ePG46m06SIFWzAEdUqx9oY";
const DOMAIN = "starling.codes";
const HOMEPAGE = `https://${DOMAIN}`;
const ENVIRONMENT = "production";
const WORKFLOW = "main.yml";
const CLERK = ["npx", "-y", "clerk@latest"] as const;
const RECONFIGURE = process.argv.includes("--reconfigure");

const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
};

interface RunResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

function run(
  cmd: readonly string[],
  opts: { input?: string; inherit?: boolean; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): RunResult {
  const [bin, ...args] = cmd;
  const res = spawnSync(bin as string, args, {
    input: opts.input,
    encoding: "utf8",
    env: opts.env ?? process.env,
    timeout: opts.timeoutMs,
    stdio: opts.inherit ? "inherit" : ["pipe", "pipe", "pipe"],
  });
  return { ok: res.status === 0, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/**
 * Environment for every Clerk CLI call (see `prepareKeyring` for why it may be altered).
 */
let clerkEnv: NodeJS.ProcessEnv = process.env;

function clerk(args: readonly string[], opts: { inherit?: boolean; timeoutMs?: number } = {}): RunResult {
  return run([...CLERK, ...args], { ...opts, env: clerkEnv });
}

function openUrl(url: string): void {
  const opener =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    spawn(opener, [url], { stdio: "ignore", detached: true }).unref();
  } catch {
    // The URL is always printed too.
  }
  console.log(`  ${c.cyan(url)}`);
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(`${question} `)).trim();
  } finally {
    rl.close();
  }
}

async function pause(message: string): Promise<void> {
  await ask(c.dim(`↵ ${message}`));
}

/** Reads a value without echoing it. */
function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(`${question} `);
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
          resolve(value.trim());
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

function step(n: number, title: string): void {
  console.log(`\n${c.bold(`${n}. ${title}`)}`);
}

function ok(message: string): void {
  console.log(c.green(`✓ ${message}`));
}

function skip(message: string): void {
  console.log(c.dim(`• ${message}`));
}

function fail(message: string): never {
  console.error(`\n${c.red("✗")} ${message}`);
  process.exit(1);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function parseJson<T>(text: string): T | null {
  const start = text.indexOf("{");
  const startArr = text.indexOf("[");
  const from = start === -1 ? startArr : startArr === -1 ? start : Math.min(start, startArr);
  if (from === -1) return null;
  try {
    return JSON.parse(text.slice(from)) as T;
  } catch {
    return null;
  }
}

function keyringLocked(): boolean {
  const res = run([
    "gdbus",
    "call",
    "--session",
    "--dest",
    "org.freedesktop.secrets",
    "--object-path",
    "/org/freedesktop/secrets/aliases/default",
    "--method",
    "org.freedesktop.DBus.Properties.Get",
    "org.freedesktop.Secret.Collection",
    "Locked",
  ]);
  return res.ok && res.stdout.includes("true");
}

/**
 * The Clerk CLI saves its token in the OS keyring. A locked GNOME keyring makes it block
 * forever on an unlock dialog that appears on the machine's own screen (invisible over SSH /
 * remote sessions). So: unlock it right here with the login password (never stored or echoed),
 * and if that is skipped or fails, point the CLI at a dead D-Bus address so the keyring call
 * fails immediately and the CLI uses its credentials file instead of hanging.
 */
async function prepareKeyring(): Promise<void> {
  if (process.platform !== "linux" || !keyringLocked()) return;
  console.log(c.dim("  Your login keyring is locked; the Clerk CLI would hang waiting to unlock it."));
  const password = await askHidden("  Linux login password to unlock it (Enter to skip):");
  if (password) {
    run(["gnome-keyring-daemon", "--unlock"], { input: `${password}\n` });
    if (!keyringLocked()) {
      ok("Keyring unlocked");
      return;
    }
    console.log(c.red("! Could not unlock the keyring (wrong password?)."));
  }
  clerkEnv = { ...process.env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/starling-no-keyring" };
  console.log(c.dim("  Continuing without the keyring: the Clerk token will go in ~/.config/clerk."));
}

async function ensureLoggedIn(): Promise<void> {
  await prepareKeyring();
  if (clerk(["whoami"]).ok) {
    ok("Clerk CLI signed in");
  } else {
    console.log("Opening Clerk sign-in in your browser…");
    const login = clerk(["auth", "login", "-y"], { inherit: true, timeoutMs: 5 * 60_000 });
    if (!login.ok) {
      fail("Clerk sign-in failed or timed out. Re-run and enter your login password if asked.");
    }
  }
  if (!run(["gh", "auth", "status"]).ok) {
    console.log("Signing in to GitHub CLI…");
    if (!run(["gh", "auth", "login", "-w"], { inherit: true }).ok) fail("GitHub CLI sign-in failed.");
  }
  ok("GitHub CLI signed in");
}

function pullProdKeys(): { publishableKey: string; secretKey: string; frontendApi: string } {
  const res = clerk(["env", "pull", "--app", APP_ID, "--instance", "prod", "--print"]);
  if (!res.ok) fail(`Could not read production keys from Clerk:\n${res.stderr || res.stdout}`);
  const pick = (re: RegExp) => res.stdout.match(re)?.[1]?.trim().replace(/^["']|["']$/g, "");
  const publishableKey = pick(/^[A-Z_]*PUBLISHABLE_KEY=(pk_live_\S+)/m);
  const secretKey = pick(/^CLERK_SECRET_KEY=(sk_live_\S+)/m);
  if (!publishableKey || !secretKey) {
    fail(
      "Clerk did not return pk_live_/sk_live_ keys. Finish creating the production instance in the Clerk dashboard first.",
    );
  }
  const frontendApi = Buffer.from(publishableKey.slice("pk_live_".length), "base64")
    .toString("utf8")
    .replace(/\$$/, "");
  return { publishableKey, secretKey, frontendApi };
}

interface GitHubConnection {
  enabled?: boolean;
  client_id?: string;
  client_secret?: string;
}

function readGitHubConnection(): GitHubConnection {
  const res = clerk(["config", "pull", "--app", APP_ID, "--instance", "prod", "--keys", "connection_oauth_github"]);
  const parsed = parseJson<{ connection_oauth_github?: GitHubConnection }>(res.stdout);
  return parsed?.connection_oauth_github ?? {};
}

async function ensureGitHubConnection(callbackUrl: string): Promise<void> {
  const current = readGitHubConnection();
  const configured = Boolean(current.enabled && current.client_id && current.client_secret);
  if (configured && !RECONFIGURE) {
    skip(`GitHub connection already configured in Clerk (client ${current.client_id}); use --reconfigure to replace it`);
    return;
  }

  console.log(
    "  Paste the Client ID of an existing Starling GitHub OAuth app to reuse it, or press Enter to create one.",
  );
  let clientId = await ask("  Client ID (Enter = create new):");
  if (clientId) {
    console.log("  Generate a client secret for it (an app can have several):");
    openUrl("https://github.com/settings/developers");
  } else {
    const params = new URLSearchParams({
      "oauth_application[name]": "Starling",
      "oauth_application[url]": HOMEPAGE,
      "oauth_application[description]": "Starling: thread-first agent workspace",
      "oauth_application[callback_url]": callbackUrl,
    });
    console.log("  GitHub opens prefilled. Click “Register application”, then “Generate a new client secret”.");
    openUrl(`https://github.com/settings/applications/new?${params.toString()}`);
    await pause("press Enter once the app is registered");
    clientId = await ask("  Client ID (shown on the app page):");
  }
  if (!clientId) fail("Client ID is required.");
  const clientSecret = await askHidden("  Client secret (hidden):");
  if (!clientSecret) fail("Client secret is required.");

  const body = JSON.stringify({
    connection_oauth_github: { enabled: true, client_id: clientId, client_secret: clientSecret },
  });
  const args = ["config", "patch", "--app", APP_ID, "--instance", "prod", "--yes"];
  const dry = clerk([...args, "--dry-run", "--json", body]);
  if (!dry.ok) fail(`Clerk rejected the GitHub config (dry run):\n${dry.stderr || dry.stdout}`);
  const applied = clerk([...args, "--json", body]);
  if (!applied.ok) fail(`Could not update Clerk:\n${applied.stderr || applied.stdout}`);
  ok(`GitHub connection saved in Clerk (client ${clientId})`);
}

function ensureRepoSettings(slug: string, publishableKey: string, secretKey: string): void {
  const vars = run(["gh", "variable", "list", "-R", slug, "--env", ENVIRONMENT, "--json", "name,value"]);
  const existing = (parseJson<{ name: string; value: string }[]>(vars.stdout) ?? []).find(
    (v) => v.name === "VITE_CLERK_PUBLISHABLE_KEY",
  );
  if (existing?.value === publishableKey) {
    skip("VITE_CLERK_PUBLISHABLE_KEY already set");
  } else {
    const v = run([
      "gh", "variable", "set", "VITE_CLERK_PUBLISHABLE_KEY", "-R", slug, "--env", ENVIRONMENT, "--body", publishableKey,
    ]);
    if (!v.ok) fail(`Could not set VITE_CLERK_PUBLISHABLE_KEY:\n${v.stderr}`);
    ok("VITE_CLERK_PUBLISHABLE_KEY updated");
  }
  // Secret values are write-only on GitHub, so setting is the only idempotent option (same value in, same value out).
  const s = run(["gh", "secret", "set", "CLERK_SECRET_KEY", "-R", slug, "--env", ENVIRONMENT], {
    input: secretKey,
  });
  if (!s.ok) fail(`Could not set CLERK_SECRET_KEY:\n${s.stderr}`);
  ok("CLERK_SECRET_KEY set");
}

async function liveSiteKey(): Promise<string | null> {
  try {
    const res = await fetch(`${HOMEPAGE}/api/me`, { signal: AbortSignal.timeout(15_000) });
    const body = (await res.json()) as { clerkPublishableKey?: string | null };
    return body.clerkPublishableKey ?? null;
  } catch {
    return null;
  }
}

function activeRunId(slug: string): string | null {
  const res = run([
    "gh", "run", "list", "-R", slug, "--workflow", WORKFLOW, "--limit", "10", "--json", "databaseId,status",
  ]);
  const runs = parseJson<{ databaseId: number; status: string }[]>(res.stdout) ?? [];
  const active = runs.find((r) => r.status === "in_progress" || r.status === "queued" || r.status === "pending");
  return active ? String(active.databaseId) : null;
}

async function ensureDeployed(slug: string, publishableKey: string): Promise<void> {
  if ((await liveSiteKey()) === publishableKey) {
    skip("Site already serves the production Clerk key; no deploy needed");
    return;
  }
  let runId = activeRunId(slug);
  if (runId) {
    console.log(`  A deploy is already running (${runId}); waiting for it instead of starting another.`);
  } else {
    const dispatch = run(["gh", "workflow", "run", WORKFLOW, "-R", slug, "-f", `target_environment=${ENVIRONMENT}`]);
    if (!dispatch.ok) fail(`Could not start the Deploy workflow:\n${dispatch.stderr}`);
    for (let i = 0; i < 15 && !runId; i++) {
      await sleep(2_000);
      runId = activeRunId(slug);
    }
    if (!runId) fail("Started the Deploy workflow but could not find its run.");
    ok(`Deploy started (${runId})`);
  }
  openUrl(`https://github.com/${slug}/actions/runs/${runId}`);
  const watched = run(["gh", "run", "watch", runId, "-R", slug, "--exit-status"], { inherit: true });
  if (!watched.ok) fail(`The deploy failed. Fix it, then re-run this script (it resumes here).`);
  ok("Deploy finished");
  // A deploy that was already running may predate the key change; make sure the site now has it.
  if ((await liveSiteKey()) !== publishableKey) {
    fail("The deploy finished but the site still serves a different Clerk key. Re-run this script to deploy again.");
  }
}

interface DomainStatus {
  dns?: { status?: string };
  ssl?: { status?: string };
}

async function frontendApiHealthy(frontendApi: string): Promise<boolean> {
  try {
    const res = await fetch(`https://${frontendApi}/v1/environment`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return false;
    const env = (await res.json()) as { user_settings?: { social?: Record<string, { enabled?: boolean }> } };
    return env.user_settings?.social?.oauth_github?.enabled === true;
  } catch {
    return false;
  }
}

async function ensureClerkDomain(frontendApi: string): Promise<void> {
  if (await frontendApiHealthy(frontendApi)) {
    skip(`Clerk frontend API https://${frontendApi} is live with GitHub enabled`);
    return;
  }
  const base = `/v1/platform/applications/${APP_ID}/domains/${DOMAIN}`;
  console.log("  Triggering Clerk's DNS check and waiting for verification (up to 15 minutes)…");
  const deadline = Date.now() + 15 * 60_000;
  let lastLine = "";
  let triggerAt = 0;
  while (Date.now() < deadline) {
    if (Date.now() >= triggerAt) {
      clerk(["api", "--platform", `${base}/dns_check`, "-X", "POST", "--yes"]);
      triggerAt = Date.now() + 90_000;
    }
    const status = parseJson<DomainStatus>(clerk(["api", "--platform", `${base}/status`]).stdout);
    const line = `dns=${status?.dns?.status ?? "?"} ssl=${status?.ssl?.status ?? "?"}`;
    if (line !== lastLine) {
      console.log(c.dim(`  ${line}`));
      lastLine = line;
    }
    if (await frontendApiHealthy(frontendApi)) {
      ok(`Clerk frontend API https://${frontendApi} is live`);
      return;
    }
    await sleep(15_000);
  }
  fail(
    `Clerk has not finished verifying ${DOMAIN} (last: ${lastLine}). Re-run this script to keep waiting; if DNS never verifies, the deploy's ensure-dns step is the place to look.`,
  );
}

async function main(): Promise<void> {
  console.log(c.bold("Starling · GitHub sign-in setup (Clerk production)"));

  step(1, "Sign in to the CLIs");
  await ensureLoggedIn();

  step(2, "Read production Clerk keys");
  const keys = pullProdKeys();
  const callbackUrl = `https://${keys.frontendApi}/v1/oauth_callback`;
  ok(`${keys.publishableKey.slice(0, 18)}…  (${keys.frontendApi})`);

  step(3, "GitHub connection in Clerk");
  await ensureGitHubConnection(callbackUrl);

  step(4, "Production keys in GitHub (production environment)");
  const repo = run(["gh", "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
  if (!repo.ok) fail("Run this from the Starling checkout (gh could not resolve the repo).");
  const slug = repo.stdout.trim();
  ensureRepoSettings(slug, keys.publishableKey, keys.secretKey);

  step(5, "Deploy");
  await ensureDeployed(slug, keys.publishableKey);

  step(6, "Clerk domain verification");
  await ensureClerkDomain(keys.frontendApi);

  step(7, "Verify");
  const live = (await liveSiteKey()) === keys.publishableKey;
  const fapi = await frontendApiHealthy(keys.frontendApi);
  if (!live || !fapi) {
    fail(`Not ready: site serves production key = ${live}, Clerk frontend API live with GitHub = ${fapi}.`);
  }
  ok(`${HOMEPAGE} is ready. Open it and click “Continue with GitHub”.`);
}

await main();
