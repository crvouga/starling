#!/usr/bin/env node
/**
 * Idempotent Cloudflare bootstrap, run from CI before `wrangler deploy` (`npm run provision`).
 *
 * Ensures, for TARGET_ENV (production | staging):
 *  1. the R2 bucket exists
 *  2. an Access service token exists (the Worker authenticates to machine hostnames with it)
 *  3. an Access application on `*-<machines domain>` with one Service Auth policy for that token
 *
 * A service token's secret is only returned by Cloudflare at creation (or rotation). When it is
 * issued here, it is written to a 0600 file (default `.wrangler/provision-secrets.json`, which is
 * gitignored) for the workflow to feed to `wrangler secret bulk`. Secrets are never printed.
 *
 * Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, TARGET_ENV, optional MACHINES_DOMAIN,
 * ROTATE_ACCESS_TOKEN=1, PROVISION_SECRETS_OUT, CLOUDFLARE_API_BASE (tests).
 */

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CloudflareApi } from "../src/worker/machines/cloudflare-api.ts";

export type TargetEnv = "production" | "staging";

export interface TargetNames {
  readonly bucket: string;
  readonly machinesDomain: string;
  readonly serviceTokenName: string;
  readonly accessAppName: string;
}

export function namesFor(env: TargetEnv, machinesDomainOverride?: string): TargetNames {
  return env === "staging"
    ? {
        bucket: "starling-storage-staging",
        machinesDomain: machinesDomainOverride || "machines-staging.starling.codes",
        serviceTokenName: "starling-worker-staging",
        accessAppName: "Starling machines (staging, single-level)",
      }
    : {
        bucket: "starling-storage",
        machinesDomain: machinesDomainOverride || "machines.starling.codes",
        serviceTokenName: "starling-worker-production",
        accessAppName: "Starling machines (production, single-level)",
      };
}

export interface ProvisionOptions {
  readonly accountId: string;
  readonly apiToken: string;
  readonly env: TargetEnv;
  readonly machinesDomain?: string;
  readonly rotateAccessToken?: boolean;
  /** Where freshly issued Worker secrets are written (0600). */
  readonly secretsOut: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly log?: (line: string) => void;
}

export interface ProvisionReport {
  readonly bucket: { name: string; created: boolean };
  readonly accessToken: { name: string; created: boolean; secretIssued: boolean };
  readonly accessApp: { domain: string; created: boolean };
  /** Names only. */
  readonly secretNames: readonly string[];
}

export async function provision(options: ProvisionOptions): Promise<ProvisionReport> {
  const log = options.log ?? (() => {});
  const names = namesFor(options.env, options.machinesDomain);
  const api = new CloudflareApi({
    accountId: options.accountId,
    apiToken: options.apiToken,
    // DNS is not touched by the bootstrap; the zone id is only needed by runtime provisioning.
    zoneId: "unused",
    machinesDomain: names.machinesDomain,
    baseUrl: options.baseUrl,
    fetch: options.fetch,
  });

  const bucket = await api.ensureR2Bucket(names.bucket);
  log(`r2 bucket ${names.bucket}: ${bucket.created ? "created" : "exists"}`);

  const token = await api.ensureAccessServiceToken(names.serviceTokenName, { rotate: options.rotateAccessToken });
  const secretIssued = token.clientSecret !== null;
  log(`access service token ${names.serviceTokenName}: ${token.created ? "created" : "exists"}${secretIssued ? " (secret issued)" : ""}`);

  const secrets: Record<string, string> = {};
  if (token.clientSecret !== null) {
    secrets["MACHINES_ACCESS_CLIENT_ID"] = token.clientId;
    secrets["MACHINES_ACCESS_CLIENT_SECRET"] = token.clientSecret;
  } else if (existsSync(options.secretsOut)) {
    // A previous attempt may have issued the token and failed before configuring Access.
    // Keep that recoverable credential when retrying, but never reuse a different token's secret.
    const saved = JSON.parse(readFileSync(options.secretsOut, "utf8")) as Record<string, unknown>;
    if (saved["MACHINES_ACCESS_CLIENT_ID"] === token.clientId && typeof saved["MACHINES_ACCESS_CLIENT_SECRET"] === "string") {
      secrets["MACHINES_ACCESS_CLIENT_ID"] = token.clientId;
      secrets["MACHINES_ACCESS_CLIENT_SECRET"] = saved["MACHINES_ACCESS_CLIENT_SECRET"];
    }
  }
  mkdirSync(path.dirname(options.secretsOut), { recursive: true });
  writeFileSync(options.secretsOut, JSON.stringify(secrets), { mode: 0o600 });
  chmodSync(options.secretsOut, 0o600);
  if (token.clientSecret !== null && process.env["GITHUB_ACTIONS"] === "true") {
    // Masks the value in all later log output of this job.
    process.stdout.write(`::add-mask::${token.clientSecret}\n`);
  }

  // Cloudflare returns the secret only once. Persist it before the next API call so an
  // application/policy failure cannot leave an issued credential unrecoverable.
  const app = await api.ensureMachinesAccessApp({ name: names.accessAppName, serviceTokenId: token.id });
  log(`access app *-${names.machinesDomain}: ${app.created ? "created" : "exists"}`);

  return {
    bucket: { name: names.bucket, created: bucket.created },
    accessToken: { name: names.serviceTokenName, created: token.created, secretIssued },
    accessApp: { domain: `*-${names.machinesDomain}`, created: app.created },
    secretNames: Object.keys(secrets),
  };
}

async function main(): Promise<void> {
  const apiToken = process.env["CLOUDFLARE_API_TOKEN"];
  const accountId = process.env["CLOUDFLARE_ACCOUNT_ID"];
  if (!apiToken || !accountId) {
    console.error("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required.");
    process.exit(2);
  }
  const target = process.env["TARGET_ENV"] ?? "production";
  if (target !== "production" && target !== "staging") {
    console.error("TARGET_ENV must be 'production' or 'staging'.");
    process.exit(2);
  }
  try {
    const report = await provision({
      accountId,
      apiToken,
      env: target,
      machinesDomain: process.env["MACHINES_DOMAIN"],
      rotateAccessToken: process.env["ROTATE_ACCESS_TOKEN"] === "1",
      secretsOut: process.env["PROVISION_SECRETS_OUT"] ?? ".wrangler/provision-secrets.json",
      baseUrl: process.env["CLOUDFLARE_API_BASE"],
      log: (line) => console.log(line),
    });
    const out = process.env["GITHUB_OUTPUT"];
    if (out) {
      appendFileSync(
        out,
        `bucket=${report.bucket.name}\nmachines_access_secret_issued=${report.accessToken.secretIssued}\nsecret_names=${report.secretNames.join(",")}\n`,
      );
    }
  } catch (error) {
    // CloudflareApiError messages never contain credentials.
    console.error(error instanceof Error ? error.message : "provisioning failed");
    process.exit(1);
  }
}

if (import.meta.main) await main();
