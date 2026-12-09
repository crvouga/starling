#!/usr/bin/env node
/**
 * Interactive one-shot setup for "Sign in with GitHub" on the Clerk PRODUCTION instance.
 *
 *   npm run setup:github-auth
 *
 * It opens every page prefilled (nothing to type except the two values GitHub only shows
 * in its own UI), then wires everything up:
 *
 *   1. Signs in to the Clerk CLI and `gh` if needed.
 *   2. Opens GitHub's "New OAuth App" page prefilled (name, homepage, Clerk callback URL).
 *      You click "Register application", then paste the Client ID, then click
 *      "Generate a new client secret" and paste it (input hidden).
 *   3. Pushes the credentials + all required scopes into Clerk (production instance).
 *   4. Saves the production Clerk keys to the GitHub `production` environment
 *      (VITE_CLERK_PUBLISHABLE_KEY variable, CLERK_SECRET_KEY secret).
 *   5. Triggers the Deploy workflow, which also creates the Clerk DNS records in Cloudflare.
 *
 * Secrets are only ever passed over stdin / HTTPS, never echoed or written to disk.
 */

import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { REQUIRED_GITHUB_OAUTH_SCOPES } from "../src/integrations/clerk/auth.ts";

const APP_ID = "app_3NDv5ePG46m06SIFWzAEdUqx9oY";
const HOMEPAGE = "https://starling.codes";
const ENVIRONMENT = "production";
const CLERK = ["npx", "-y", "clerk@latest"] as const;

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

/** Clerk CLI invocation that never touches the OS keyring when it is locked. */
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

/** Reads a value without echoing it (for the GitHub client secret). */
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

function fail(message: string): never {
  console.error(`\n${c.red("✗")} ${message}`);
  process.exit(1);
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
      console.log(c.green("✓ Keyring unlocked"));
      return;
    }
    console.log(c.red("! Could not unlock the keyring (wrong password?)."));
  }
  clerkEnv = { ...process.env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/starling-no-keyring" };
  console.log(c.dim("  Continuing without the keyring: the Clerk token will go in ~/.config/clerk."));
}

async function ensureLoggedIn(): Promise<void> {
  await prepareKeyring();
  const whoami = clerk(["whoami"]);
  if (whoami.ok) {
    console.log(c.green("✓ Clerk CLI signed in"));
  } else {
    console.log("Opening Clerk sign-in in your browser…");
    const login = clerk(["auth", "login", "-y"], { inherit: true, timeoutMs: 5 * 60_000 });
    if (!login.ok) {
      fail(
        "Clerk sign-in failed or timed out. If it stalled after the browser step, the keyring is the likely cause: re-run and enter your login password when asked.",
      );
    }
  }
  if (!run(["gh", "auth", "status"]).ok) {
    console.log("Signing in to GitHub CLI…");
    if (!run(["gh", "auth", "login", "-w"], { inherit: true }).ok) fail("GitHub CLI sign-in failed.");
  }
  console.log(c.green("✓ GitHub CLI signed in"));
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

/** Finds a property key in a (possibly nested) JSON schema whose name matches `re`. */
function findKey(node: unknown, re: RegExp): string | null {
  if (typeof node !== "object" || node === null) return null;
  const props = (node as { properties?: Record<string, unknown> }).properties;
  if (props) {
    for (const key of Object.keys(props)) if (re.test(key)) return key;
    for (const child of Object.values(props)) {
      const hit = findKey(child, re);
      if (hit) return hit;
    }
  }
  return null;
}

function configureClerk(clientId: string, clientSecret: string): boolean {
  const schemaRes = clerk([
    "config",
    "schema",
    "--app",
    APP_ID,
    "--instance",
    "prod",
    "--keys",
    "connection_oauth_github",
  ]);
  let schema: unknown = {};
  try {
    schema = JSON.parse(schemaRes.stdout);
  } catch {
    // Fall back to the documented field names below.
  }
  const idKey = findKey(schema, /^client_?id$/i) ?? "client_id";
  const secretKey = findKey(schema, /^client_?secret$/i) ?? "client_secret";
  const scopesKey = findKey(schema, /scopes?$/i);

  const github: Record<string, unknown> = {
    enabled: true,
    [idKey]: clientId,
    [secretKey]: clientSecret,
  };
  if (scopesKey) github[scopesKey] = [...REQUIRED_GITHUB_OAUTH_SCOPES];
  const body = JSON.stringify({ connection_oauth_github: github });

  const args = ["config", "patch", "--app", APP_ID, "--instance", "prod", "--yes"];
  const dry = clerk([...args, "--dry-run", "--json", body]);
  if (!dry.ok) fail(`Clerk rejected the GitHub config (dry run):\n${dry.stderr || dry.stdout}`);
  const applied = clerk([...args, "--json", body]);
  if (!applied.ok) fail(`Could not update Clerk:\n${applied.stderr || applied.stdout}`);
  console.log(c.green("✓ GitHub connection saved in Clerk (production)"));
  return scopesKey !== null;
}

/** Clerk's config API has no scopes field, so they are added in the dashboard's "Scopes" box. */
async function addScopesInDashboard(): Promise<void> {
  const apps = clerk(["apps", "list", "--json"]);
  let instanceId = "";
  try {
    const parsed = JSON.parse(apps.stdout) as unknown;
    const list = (Array.isArray(parsed) ? parsed : []) as {
      application_id?: string;
      instances?: { instance_id?: string; environment_type?: string }[];
    }[];
    instanceId =
      list
        .find((a) => a.application_id === APP_ID)
        ?.instances?.find((i) => i.environment_type === "production")?.instance_id ?? "";
  } catch {
    // Fall back to the generic dashboard page below.
  }
  const url = instanceId
    ? `https://dashboard.clerk.com/apps/${APP_ID}/instances/${instanceId}/user-authentication/sso-connections/builtin/oauth_github`
    : `https://dashboard.clerk.com/apps/${APP_ID}`;
  console.log("  Clerk's API cannot set GitHub scopes, so add them in the “Scopes” box on this page:");
  console.log(
    `  ${c.bold(REQUIRED_GITHUB_OAUTH_SCOPES.join("   "))}   ${c.dim("(user:email and read:user may already be there)")}`,
  );
  openUrl(url);
  await pause("press Enter after you have added the scopes and saved");
}

async function main(): Promise<void> {
  console.log(c.bold("Starling · GitHub sign-in setup (Clerk production)"));

  step(1, "Sign in to the CLIs");
  await ensureLoggedIn();

  step(2, "Read production Clerk keys");
  const keys = pullProdKeys();
  const callbackUrl = `https://${keys.frontendApi}/v1/oauth_callback`;
  console.log(c.green(`✓ ${keys.publishableKey.slice(0, 18)}…  (${keys.frontendApi})`));

  step(3, "Create the GitHub OAuth App");
  const params = new URLSearchParams({
    "oauth_application[name]": "Starling",
    "oauth_application[url]": HOMEPAGE,
    "oauth_application[description]": "Starling: thread-first agent workspace",
    "oauth_application[callback_url]": callbackUrl,
  });
  const newAppUrl = `https://github.com/settings/applications/new?${params.toString()}`;
  console.log("  GitHub page opens prefilled. Click “Register application”.");
  openUrl(newAppUrl);
  await pause("press Enter once the app is registered");
  const clientId = await ask("  Client ID (shown on the app page):");
  if (!clientId) fail("Client ID is required.");
  console.log("  Now click “Generate a new client secret” on that same page.");
  const clientSecret = await askHidden("  Client secret (hidden):");
  if (!clientSecret) fail("Client secret is required.");

  step(4, "Configure Clerk");
  const scopesSet = configureClerk(clientId, clientSecret);
  if (!scopesSet) await addScopesInDashboard();

  step(5, "Save production keys to GitHub (production environment)");
  const repo = run(["gh", "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
  if (!repo.ok) fail("Run this from the Starling checkout (gh could not resolve the repo).");
  const slug = repo.stdout.trim();
  const v = run(
    ["gh", "variable", "set", "VITE_CLERK_PUBLISHABLE_KEY", "-R", slug, "--env", ENVIRONMENT, "--body", keys.publishableKey],
  );
  if (!v.ok) fail(`Could not set VITE_CLERK_PUBLISHABLE_KEY:\n${v.stderr}`);
  const s = run(["gh", "secret", "set", "CLERK_SECRET_KEY", "-R", slug, "--env", ENVIRONMENT], {
    input: keys.secretKey,
  });
  if (!s.ok) fail(`Could not set CLERK_SECRET_KEY:\n${s.stderr}`);
  // A stale dev-instance JWT key would make production tokens fail verification.
  run(["gh", "secret", "delete", "CLERK_JWT_KEY", "-R", slug, "--env", ENVIRONMENT]);
  console.log(c.green("✓ VITE_CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY updated"));

  step(6, "Deploy (also creates the Clerk DNS records in Cloudflare)");
  const dispatch = run(
    ["gh", "workflow", "run", "main.yml", "-R", slug, "-f", `target_environment=${ENVIRONMENT}`],
  );
  if (!dispatch.ok) fail(`Could not start the Deploy workflow:\n${dispatch.stderr}`);
  console.log(c.green("✓ Deploy started"));
  openUrl(`https://github.com/${slug}/actions/workflows/main.yml`);

  console.log(
    `\n${c.bold("Done.")} Once the deploy is green (DNS can take a few minutes to verify in Clerk), open ${HOMEPAGE} and click “Continue with GitHub”.`,
  );
}

await main();
