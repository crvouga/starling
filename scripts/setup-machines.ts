#!/usr/bin/env node
/**
 * Interactive, idempotent setup for "Connect machine" (user-owned compute).
 *
 *   npm run setup:machines                    # production
 *   npm run setup:machines -- --env staging
 *   npm run setup:machines -- --reconfigure   # replace the Cloudflare token even if one is stored
 *
 * Each step checks first and only acts when something is missing, so it is safe to re-run:
 *
 *   1. Signs in to `gh` if needed; reads what the live site reports (`/healthz` → machines).
 *   2. Checks the deploy prerequisites in the GitHub environment.
 *   3. Machine images: pins the OpenSandbox server, execd, and cloudflared images to digests if unset.
 *   4. Cloudflare token: opens the Create Token page prefilled, reads the token without echo, and
 *      proves it by doing exactly what enrollment does (create a tunnel + ingress + DNS record),
 *      then deletes those test resources. Stores it as MACHINES_CF_API_TOKEN and the zone id as
 *      MACHINES_CF_ZONE_ID in the GitHub environment.
 *   5. Deploys and waits for the run.
 *   6. Confirms the live site reports machines ready (offers to re-issue the Access service
 *      token when that is the only thing missing).
 *
 * The token only travels over stdin (to `gh`) and HTTPS (to Cloudflare); it is never printed or
 * written to disk.
 */

import { randomBytes } from "node:crypto";
import { CloudflareApi } from "../src/worker/machines/cloudflare-api.ts";
import { namesFor, type TargetEnv } from "./provision-cloudflare.ts";
import { ask, askHidden, c, fail, ok, openUrl, parseJson, run, skip, sleep, step } from "./lib/interactive.ts";

const ZONE_NAME = "starling.codes";
const WORKFLOW = "main.yml";
const CF_API = "https://api.cloudflare.com/client/v4";
const RECONFIGURE = process.argv.includes("--reconfigure");

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i === -1 ? undefined : process.argv[i + 1];
}

const envArg = argValue("--env") ?? "production";
if (envArg !== "production" && envArg !== "staging") fail("--env must be production or staging.");
const ENV: TargetEnv = envArg;
const ORIGIN = ENV === "staging" ? "https://staging.starling.codes" : "https://starling.codes";
const NAMES = namesFor(ENV);

// ---------------------------------------------------------------------------
// Live state
// ---------------------------------------------------------------------------

interface MachinesHealth {
  readonly ready: boolean;
  readonly missing: readonly string[];
}

/** What the deployed Worker reports; null when the site is unreachable or predates the report. */
async function liveMachines(): Promise<MachinesHealth | null> {
  try {
    const res = await fetch(`${ORIGIN}/healthz`, { signal: AbortSignal.timeout(15_000) });
    const body = (await res.json()) as { machines?: MachinesHealth };
    return body.machines ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// GitHub settings
// ---------------------------------------------------------------------------

interface RepoSettings {
  readonly secrets: ReadonlySet<string>;
  /** name -> value, environment overriding repository (as in Actions). */
  readonly vars: ReadonlyMap<string, string>;
  readonly envVars: ReadonlySet<string>;
}

function readSettings(slug: string): RepoSettings {
  const list = <T>(kind: "secret" | "variable", scoped: boolean, fields: string): T[] => {
    const args = ["gh", kind, "list", "-R", slug, "--json", fields, ...(scoped ? ["--env", ENV] : [])];
    const res = run(args);
    if (!res.ok) fail(`Could not read GitHub ${kind}s:\n${res.stderr}`);
    return parseJson<T[]>(res.stdout) ?? [];
  };
  const secrets = new Set([
    ...list<{ name: string }>("secret", false, "name").map((s) => s.name),
    ...list<{ name: string }>("secret", true, "name").map((s) => s.name),
  ]);
  const envVarRows = list<{ name: string; value: string }>("variable", true, "name,value");
  const vars = new Map<string, string>();
  for (const v of list<{ name: string; value: string }>("variable", false, "name,value")) vars.set(v.name, v.value);
  for (const v of envVarRows) vars.set(v.name, v.value);
  return { secrets, vars, envVars: new Set(envVarRows.map((v) => v.name)) };
}

function setVariable(slug: string, name: string, value: string, scope: "env" | "repo"): void {
  const res = run(["gh", "variable", "set", name, "-R", slug, "--body", value, ...(scope === "env" ? ["--env", ENV] : [])]);
  if (!res.ok) fail(`Could not set ${name}:\n${res.stderr}`);
}

function checkDeployPrerequisites(settings: RepoSettings): void {
  const has = (name: string) => settings.secrets.has(name) || settings.vars.has(name);
  const missing = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLERK_SECRET_KEY", "VITE_CLERK_PUBLISHABLE_KEY"].filter(
    (n) => !has(n),
  );
  if (missing.length > 0) {
    fail(
      `The '${ENV}' GitHub environment cannot deploy yet (missing: ${missing.join(", ")}).\n` +
        `  Clerk keys: npm run setup:github-auth. Cloudflare deploy token/account: docs/DEPLOYMENT.md §1.3.`,
    );
  }
  ok(`'${ENV}' environment has the deploy credentials`);
}

// ---------------------------------------------------------------------------
// Machine images
// ---------------------------------------------------------------------------

const DIGEST_REF = /@sha256:[0-9a-f]{64}$/;
const IMAGES = [
  { variable: "CLOUDFLARED_IMAGE_REF", repo: "cloudflare/cloudflared" },
  { variable: "OPENSANDBOX_IMAGE_REF", repo: "opensandbox/server" },
  { variable: "OPENSANDBOX_EXECD_IMAGE_REF", repo: "opensandbox/execd" },
] as const;

async function dockerHubDigest(repo: string, tag: string): Promise<string | null> {
  try {
    const auth = await fetch(
      `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`,
      { signal: AbortSignal.timeout(15_000) },
    );
    const { token } = (await auth.json()) as { token?: string };
    const res = await fetch(`https://registry-1.docker.io/v2/${repo}/manifests/${encodeURIComponent(tag)}`, {
      method: "HEAD",
      headers: {
        Authorization: `Bearer ${token ?? ""}`,
        Accept: [
          "application/vnd.oci.image.index.v1+json",
          "application/vnd.docker.distribution.manifest.list.v2+json",
          "application/vnd.oci.image.manifest.v1+json",
          "application/vnd.docker.distribution.manifest.v2+json",
        ].join(", "),
      },
      signal: AbortSignal.timeout(15_000),
    });
    const digest = res.headers.get("docker-content-digest");
    return res.ok && digest && /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : null;
  } catch {
    return null;
  }
}

async function ensureImageRefs(slug: string, settings: RepoSettings): Promise<void> {
  for (const image of IMAGES) {
    const current = settings.vars.get(image.variable) ?? "";
    if (DIGEST_REF.test(current)) {
      skip(`${image.variable} pinned (${current.slice(current.indexOf("@") + 1, current.indexOf("@") + 20)}…)`);
      continue;
    }
    const tag = (await ask(`  ${image.variable} is not pinned. Tag of ${image.repo} to pin [latest]:`)) || "latest";
    const digest = await dockerHubDigest(image.repo, tag);
    if (!digest) fail(`Could not resolve docker.io/${image.repo}:${tag} to a digest. Check the tag and re-run.`);
    const ref = `docker.io/${image.repo}@${digest}`;
    setVariable(slug, image.variable, ref, settings.envVars.has(image.variable) ? "env" : "repo");
    ok(`${image.variable} = ${ref}`);
  }
}

// ---------------------------------------------------------------------------
// Cloudflare token
// ---------------------------------------------------------------------------

function tokenTemplateUrl(): string {
  // `dns` is a documented template key; Cloudflare Tunnel's key is not documented, so it may be
  // reported as "could not apply" and then has to be added by hand (the check below catches it).
  const permissions = [
    { key: "dns", type: "edit" },
    { key: "argotunnel", type: "edit" },
  ];
  const query =
    `permissionGroupKeys=${encodeURIComponent(JSON.stringify(permissions))}` +
    `&name=${encodeURIComponent(`Starling machines (${ENV})`)}`;
  return `https://dash.cloudflare.com/?to=/:account/api-tokens&${query}`;
}

type TokenCheck =
  | { readonly ok: true; readonly zoneId: string; readonly accountId: string }
  | { readonly ok: false; readonly problem: string };

interface ZoneRow {
  readonly id: string;
  readonly account?: { readonly id?: string };
}

/**
 * Proves the token can do what enrollment does: create a tunnel, configure its ingress, read its
 * token, and create a proxied DNS record in the machines domain. Everything created is deleted.
 */
async function checkToken(token: string): Promise<TokenCheck> {
  let zone: ZoneRow | undefined;
  try {
    const res = await fetch(`${CF_API}/zones?name=${ZONE_NAME}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, problem: "Cloudflare rejected the token. Copy the whole value and try again." };
    }
    zone = ((await res.json()) as { result?: ZoneRow[] }).result?.[0];
  } catch {
    return { ok: false, problem: "Could not reach the Cloudflare API. Check your connection and try again." };
  }
  if (!zone?.id || !zone.account?.id) {
    return {
      ok: false,
      problem: `The token cannot see the ${ZONE_NAME} zone. Add  Zone → DNS → Edit  with Zone resources = ${ZONE_NAME}.`,
    };
  }

  const api = new CloudflareApi({
    accountId: zone.account.id,
    apiToken: token,
    zoneId: zone.id,
    machinesDomain: NAMES.machinesDomain,
  });
  const probe = `setup-check-${randomBytes(4).toString("hex")}`;
  const hostname = api.hostnameFor(probe);
  let tunnelId: string | null = null;
  let recordId: string | null = null;
  let stage: "tunnel" | "dns" = "tunnel";
  try {
    const tunnel = await api.createTunnel(`starling-${probe}`);
    tunnelId = tunnel.id;
    await api.putTunnelIngress(tunnel.id, hostname, "http_status:404");
    if (!tunnel.token) await api.getTunnelToken(tunnel.id);
    stage = "dns";
    recordId = (await api.createDnsRecord(hostname, tunnel.id)).id;
    return { ok: true, zoneId: zone.id, accountId: zone.account.id };
  } catch (error) {
    const detail = error instanceof Error ? ` (${error.message})` : "";
    return {
      ok: false,
      problem:
        stage === "tunnel"
          ? `The token cannot manage tunnels. Add  Account → Cloudflare Tunnel → Edit${detail}.`
          : `The token cannot create DNS records in ${ZONE_NAME}. Add  Zone → DNS → Edit  for ${ZONE_NAME}${detail}.`,
    };
  } finally {
    if (recordId) {
      const id = recordId;
      await api.deleteDnsRecord(id).catch(() => console.log(c.red(`! Delete test DNS record ${hostname} by hand.`)));
    }
    if (tunnelId) {
      const id = tunnelId;
      await api.deleteTunnel(id).catch(() => console.log(c.red(`! Delete test tunnel starling-${probe} by hand.`)));
    }
  }
}

async function ensureMachinesToken(slug: string, settings: RepoSettings, live: MachinesHealth | null): Promise<void> {
  const stored = settings.secrets.has("MACHINES_CF_API_TOKEN");
  if (stored && !RECONFIGURE) {
    skip("MACHINES_CF_API_TOKEN already stored in GitHub (use --reconfigure to replace it)");
    if (live && !live.missing.includes("MACHINES_CF_API_TOKEN")) return;
    console.log(c.dim("  It is not live yet; the deploy below picks it up."));
    return;
  }

  console.log(`  Cloudflare opens with a new API token prefilled. Make sure it has exactly these two rows:`);
  console.log(`    ${c.bold("Account")} → ${c.bold("Cloudflare Tunnel")} → ${c.bold("Edit")}`);
  console.log(`    ${c.bold("Zone")} → ${c.bold("DNS")} → ${c.bold("Edit")}    (Zone resources: ${ZONE_NAME})`);
  console.log(c.dim(`  If Cloudflare says it could not apply a permission, add that row yourself.`));
  console.log(c.dim(`  Then: Continue to summary → Create Token → copy the token.`));
  openUrl(tokenTemplateUrl());

  for (let attempt = 1; ; attempt++) {
    const token = await askHidden("  Paste the token (hidden; Enter alone reopens the page):");
    if (!token) {
      openUrl(tokenTemplateUrl());
      continue;
    }
    console.log(c.dim("  Checking it: creating and deleting a test tunnel and DNS record…"));
    const check = await checkToken(token);
    if (!check.ok) {
      console.log(c.red(`! ${check.problem}`));
      if (attempt >= 5) fail("Giving up after 5 attempts. Re-run when the token is ready.");
      console.log(c.dim("  Edit the token at https://dash.cloudflare.com/profile/api-tokens (or create a new one), then paste it again."));
      continue;
    }
    ok("Token can create tunnels and DNS records");

    const secret = run(["gh", "secret", "set", "MACHINES_CF_API_TOKEN", "-R", slug, "--env", ENV], { input: token });
    if (!secret.ok) fail(`Could not store MACHINES_CF_API_TOKEN:\n${secret.stderr}`);
    ok(`MACHINES_CF_API_TOKEN stored in the '${ENV}' environment`);

    if (settings.vars.get("MACHINES_CF_ZONE_ID") === check.zoneId) {
      skip("MACHINES_CF_ZONE_ID already set");
    } else {
      setVariable(slug, "MACHINES_CF_ZONE_ID", check.zoneId, "env");
      ok(`MACHINES_CF_ZONE_ID = ${check.zoneId}`);
    }
    return;
  }
}

// ---------------------------------------------------------------------------
// Deploy
// ---------------------------------------------------------------------------

async function deploy(slug: string, options: { rotateAccessToken?: boolean } = {}): Promise<void> {
  const startedAt = Date.now();
  const args = ["gh", "workflow", "run", WORKFLOW, "-R", slug, "--ref", "main", "-f", `target_environment=${ENV}`];
  if (options.rotateAccessToken) args.push("-f", "rotate_access_token=true");
  const dispatch = run(args);
  if (!dispatch.ok) fail(`Could not start the deploy:\n${dispatch.stderr}`);

  let runId: string | null = null;
  for (let i = 0; i < 30 && !runId; i++) {
    await sleep(2_000);
    const res = run([
      "gh", "run", "list", "-R", slug, "--workflow", WORKFLOW, "--event", "workflow_dispatch",
      "--limit", "10", "--json", "databaseId,createdAt",
    ]);
    const mine = (parseJson<{ databaseId: number; createdAt: string }[]>(res.stdout) ?? []).find(
      (r) => Date.parse(r.createdAt) >= startedAt - 30_000,
    );
    runId = mine ? String(mine.databaseId) : null;
  }
  if (!runId) fail("Started the deploy but could not find its run. Check GitHub Actions, then re-run this script.");
  ok(`Deploy started (${runId}); it waits behind any deploy already running`);
  openUrl(`https://github.com/${slug}/actions/runs/${runId}`);
  const watched = run(["gh", "run", "watch", runId, "-R", slug, "--exit-status", "--interval", "10"], { inherit: true });
  if (!watched.ok) fail("The deploy failed. Fix it (link above), then re-run this script; it resumes where it left off.");
  ok("Deploy finished");
}

async function waitForReady(): Promise<MachinesHealth | null> {
  let last: MachinesHealth | null = null;
  for (let i = 0; i < 12; i++) {
    last = await liveMachines();
    if (last?.ready) return last;
    await sleep(10_000);
  }
  return last;
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log(c.bold(`Starling · personal machines setup (${ENV})`));

  step(1, "Check what is live");
  if (!run(["gh", "auth", "status"]).ok) {
    console.log("Signing in to GitHub CLI…");
    if (!run(["gh", "auth", "login", "-w"], { inherit: true }).ok) fail("GitHub CLI sign-in failed.");
  }
  const repo = run(["gh", "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
  if (!repo.ok) fail("Run this from the Starling checkout (gh could not resolve the repo).");
  const slug = repo.stdout.trim();
  const live = await liveMachines();
  if (live?.ready && !RECONFIGURE) {
    ok(`${ORIGIN} already supports personal machines. Nothing to do (use --reconfigure to replace the token).`);
    console.log(`  Open Settings → Connect machine and run the command on your Docker host:`);
    openUrl(ORIGIN);
    return;
  }
  console.log(
    live
      ? c.dim(`  Live site is missing: ${live.missing.join(", ")}`)
      : c.dim(`  ${ORIGIN} does not report machine readiness yet (older deploy); setting everything up.`),
  );

  step(2, "Deploy prerequisites");
  const settings = readSettings(slug);
  checkDeployPrerequisites(settings);

  step(3, "Machine images");
  await ensureImageRefs(slug, settings);

  step(4, "Cloudflare token for machines");
  await ensureMachinesToken(slug, settings, live);

  step(5, "Deploy");
  await deploy(slug);

  step(6, "Verify");
  let state = await waitForReady();
  const accessOnly =
    state && !state.ready && state.missing.every((n) => n === "MACHINES_ACCESS_CLIENT_ID" || n === "MACHINES_ACCESS_CLIENT_SECRET");
  if (accessOnly) {
    console.log("  The Worker has no Access service token (it authenticates to your machines with it).");
    const answer = (await ask("  Issue a new one and deploy again? [Y/n]")).toLowerCase();
    if (answer === "n" || answer === "no") fail("Stopped. Re-run this script to finish.");
    await deploy(slug, { rotateAccessToken: true });
    state = await waitForReady();
  }
  if (!state?.ready) {
    fail(
      state
        ? `Deployed, but the site still lacks: ${state.missing.join(", ")}. Re-run with --reconfigure, or see docs/DEPLOYMENT.md.`
        : `Deployed, but ${ORIGIN}/healthz does not report machines. Make sure the deploy included this repo's latest main.`,
    );
  }
  ok(`${ORIGIN} supports personal machines`);
  console.log(`  Open Settings → Connect machine and run the command on your Docker host:`);
  openUrl(ORIGIN);
}

await main();
