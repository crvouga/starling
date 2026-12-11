/**
 * User-owned machine enrollment: credential, one-liner, provisioning and revocation.
 *
 * Flow: Settings -> Connect Machine -> `UserStore.beginEnrollment` with the hash from
 * `createEnrollmentCredential` -> user runs `buildEnrollCommand(...)` on a Docker host -> the
 * unauthenticated `GET /enroll/:token` (`handleEnrollRequest`) reaches the owning User Durable Object, which
 * calls `redeemAndProvision` -> the response IS the compose file (served exactly once).
 *
 * The machine only ever receives a tunnel token and an OpenSandbox API key. Cloudflare account
 * credentials, GitHub tokens and storage credentials never leave the control plane.
 */

import {
  CloudflareApi,
  CloudflareApiError,
  machineHostname,
  type TunnelInfo,
} from "./machines/cloudflare-api.ts";
import {
  assertImageRefs,
  generateMachineCompose,
  isDigestPinnedRef as isPinned,
  type MachineImageRefs,
  type MachineLimits,
} from "./machines/compose.ts";

export { CloudflareApi, CloudflareApiError, machineHostname };
export type { AccessAppResult, AccessServiceTokenResult, CloudflareApiConfig, TunnelInfo } from "./machines/cloudflare-api.ts";
export {
  DEFAULT_MACHINE_LIMITS,
  generateMachineCompose,
  isDigestPinnedRef,
  MachineComposeError,
  type MachineComposeInput,
  type MachineImageRefs,
  type MachineLimits,
  type ServiceLimits,
} from "./machines/compose.ts";

// ===========================================================================
// Enrollment credential
// ===========================================================================

export const DEFAULT_ENROLLMENT_TTL_MS = 15 * 60_000;
const MAX_ENROLLMENT_TTL_MS = 24 * 3_600_000;
const TOKEN_PREFIX = "ste_";
const TOKEN_PATTERN = /^ste_([A-Za-z0-9_-]{1,700})\.([A-Za-z0-9_-]{43})$/;

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array | null {
  try {
    const bin = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function randomBase64Url(byteLength: number): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface EnrollmentCredential {
  /** Shown to the user once inside the enroll command. Never stored. */
  readonly token: string;
  /** SHA-256 hex of the secret part; the only thing stored (`UserStore.beginEnrollment`). */
  readonly tokenHash: string;
  readonly expiresAtMs: number;
}

/**
 * Token = `ste_<base64url(userId)>.<base64url(32 random bytes)>`. The userId prefix only routes
 * the unauthenticated request to the right User Durable Object; it grants nothing without the secret.
 */
export async function createEnrollmentCredential(
  userId: string,
  now: number,
  ttlMs: number = DEFAULT_ENROLLMENT_TTL_MS,
): Promise<EnrollmentCredential> {
  if (!userId) throw new Error("userId is required");
  if (!(ttlMs > 0 && ttlMs <= MAX_ENROLLMENT_TTL_MS)) throw new Error("Invalid enrollment ttl");
  const secret = randomBase64Url(32);
  return {
    token: `${TOKEN_PREFIX}${toBase64Url(new TextEncoder().encode(userId))}.${secret}`,
    tokenHash: await sha256Hex(secret),
    expiresAtMs: now + ttlMs,
  };
}

export function parseEnrollmentToken(token: string): { userId: string; secret: string } | null {
  const m = TOKEN_PATTERN.exec(token);
  if (!m) return null;
  const bytes = fromBase64Url(m[1]!);
  if (!bytes || bytes.length === 0) return null;
  let userId: string;
  try {
    userId = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  // Canonical encoding only, so one user id has exactly one valid prefix.
  if (toBase64Url(new TextEncoder().encode(userId)) !== m[1]) return null;
  return { userId, secret: m[2]! };
}

/**
 * Compose reads the file from stdin (`-f -`; the file sets `name:` so the project name does not
 * depend on the working directory), which keeps the two secrets off the local disk. The stdin
 * form is preferred over download-then-run: no secret-bearing file is left behind.
 */
export function buildEnrollCommand(appOrigin: string, token: string): string {
  const url = new URL(appOrigin);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new Error("Enrollment requires an https app origin");
  }
  if (!parseEnrollmentToken(token)) throw new Error("Malformed enrollment token");
  const proto = url.protocol === "https:" ? "=https" : "=http";
  return `curl -fsSL --proto '${proto}' --tlsv1.2 '${url.origin}/enroll/${token}' | docker compose -f - up -d`;
}

// ===========================================================================
// Provisioning
// ===========================================================================

export type MachineInfraApi = Pick<
  CloudflareApi,
  | "createTunnel"
  | "getTunnelToken"
  | "putTunnelIngress"
  | "createDnsRecord"
  | "findDnsRecordId"
  | "deleteDnsRecord"
  | "disconnectTunnel"
  | "deleteTunnel"
  | "hostnameFor"
>;

/** The subset of `UserStore` that provisioning needs. */
export interface MachineStoreLike {
  redeemEnrollment(tokenHash: string): { machineId: string } | null;
  attachMachineAccess(params: { machineId: string; tunnelId: string; endpoint: string; apiKey: string }): void;
  revokeMachine(machineId: string): unknown;
}

export class MachineProvisioningError extends Error {
  override readonly name = "MachineProvisioningError";
  readonly step: string;
  /** Whether created Cloudflare resources were fully removed (ids are not secret). */
  readonly cleanup: "complete" | "incomplete";
  readonly orphan: { readonly tunnelId?: string; readonly dnsRecordId?: string };
  constructor(step: string, cleanup: "complete" | "incomplete", orphan: { tunnelId?: string; dnsRecordId?: string }) {
    super(`Machine provisioning failed at '${step}' (cleanup ${cleanup})`);
    this.step = step;
    this.cleanup = cleanup;
    this.orphan = orphan;
  }
}

/** Every Worker setting user-owned machines need, end to end (enroll, provision, verify). */
export const MACHINE_SETTINGS = [
  "MACHINES_CF_API_TOKEN",
  "MACHINES_CF_ACCOUNT_ID",
  "MACHINES_CF_ZONE_ID",
  "MACHINES_DOMAIN",
  "MACHINES_ACCESS_CLIENT_ID",
  "MACHINES_ACCESS_CLIENT_SECRET",
  "CLOUDFLARED_IMAGE_REF",
  "OPENSANDBOX_IMAGE_REF",
  "OPENSANDBOX_EXECD_IMAGE_REF",
  "RUNTIME_IMAGE_REF",
] as const;

export type MachineSettingName = (typeof MACHINE_SETTINGS)[number];

/** Names (never values) of machine settings that are absent, or image refs that are not digest-pinned. */
export function missingMachineSettings(env: Partial<Record<MachineSettingName, string>>): MachineSettingName[] {
  return MACHINE_SETTINGS.filter((name) => (name.endsWith("_IMAGE_REF") ? !isPinned(env[name]) : !env[name]?.trim()));
}

/**
 * The deployment lacks what machine enrollment needs (Cloudflare credentials or pinned image refs).
 * Raised before a token is minted so the user never gets a command that cannot work. `missing`
 * holds config names only, never values.
 */
export class MachinesNotConfiguredError extends Error {
  override readonly name = "MachinesNotConfiguredError";
  readonly missing: readonly string[];
  constructor(missing: readonly string[]) {
    super(
      `Connecting your own machines is not set up on this deployment${missing.length ? ` (missing: ${missing.join(", ")})` : ""}.`,
    );
    this.missing = missing;
  }
}

/** Matches `MachinesNotConfiguredError` by message, since class identity does not survive Durable Object RPC. */
export const isMachinesNotConfiguredMessage = (message: string): boolean =>
  message.startsWith("Connecting your own machines is not set up on this deployment");

export const OPENSANDBOX_ORIGIN_SERVICE = "http://opensandbox:8080";

/**
 * Disconnect connectors -> delete tunnel (requires no connections) -> delete DNS. Already-deleted
 * resources (HTTP 404) are fine, so this is safe to retry. Remaining errors are collected and
 * thrown after all steps ran.
 */
export async function revokeMachineInfra(params: {
  api: Pick<MachineInfraApi, "findDnsRecordId" | "deleteDnsRecord" | "disconnectTunnel" | "deleteTunnel">;
  tunnelId?: string | null;
  dnsRecordId?: string | null;
  /** Used to find the DNS record when its id was not kept. */
  hostname?: string;
}): Promise<void> {
  const failures: CloudflareApiError[] = [];
  const tolerant = async (step: () => Promise<unknown>): Promise<void> => {
    try {
      await step();
    } catch (error) {
      if (error instanceof CloudflareApiError && error.notFound) return;
      failures.push(error instanceof CloudflareApiError ? error : new CloudflareApiError("revoke", 0, [], "unexpected error"));
    }
  };
  if (params.tunnelId) {
    const tunnelId = params.tunnelId;
    await tolerant(() => params.api.disconnectTunnel(tunnelId));
    await tolerant(() => params.api.deleteTunnel(tunnelId));
  }
  let dnsRecordId = params.dnsRecordId ?? null;
  if (!dnsRecordId && params.hostname) {
    const hostname = params.hostname;
    await tolerant(async () => {
      dnsRecordId = await params.api.findDnsRecordId(hostname);
    });
  }
  if (dnsRecordId) {
    const id = dnsRecordId;
    await tolerant(() => params.api.deleteDnsRecord(id));
  }
  if (failures.length > 0) throw failures[0];
}

/**
 * Creates tunnel + ingress + DNS + API key and returns the compose YAML. Called when the
 * enrollment token is redeemed (the token is already consumed at that point).
 *
 * Failure policy (simplest correct): created Cloudflare resources are deleted and the pending
 * machine is revoked, so a consumed token never leaves a half-working machine; the user simply
 * generates a new command. Image refs are validated before anything is created.
 */
export async function provisionMachine(params: {
  store: Pick<MachineStoreLike, "attachMachineAccess" | "revokeMachine">;
  api: MachineInfraApi;
  machineId: string;
  imageRefs: MachineImageRefs;
  limits?: MachineLimits;
}): Promise<string> {
  assertImageRefs(params.imageRefs);
  const hostname = params.api.hostnameFor(params.machineId);
  let tunnel: TunnelInfo | null = null;
  let dnsRecordId: string | null = null;
  let step = "createTunnel";
  try {
    tunnel = await params.api.createTunnel(`starling-${hostname.split(".")[0]}`);
    step = "putTunnelIngress";
    await params.api.putTunnelIngress(tunnel.id, hostname, OPENSANDBOX_ORIGIN_SERVICE);
    step = "createDnsRecord";
    dnsRecordId = (await params.api.createDnsRecord(hostname, tunnel.id)).id;
    step = "getTunnelToken";
    const tunnelToken = tunnel.token ?? (await params.api.getTunnelToken(tunnel.id));
    step = "generateCompose";
    const apiKey = randomBase64Url(32);
    const compose = generateMachineCompose({
      tunnelToken,
      apiKey,
      endpointHostname: hostname,
      imageRefs: params.imageRefs,
      limits: params.limits,
    });
    step = "attachMachineAccess";
    params.store.attachMachineAccess({
      machineId: params.machineId,
      tunnelId: tunnel.id,
      endpoint: `https://${hostname}`,
      apiKey,
    });
    return compose;
  } catch {
    let cleanup: "complete" | "incomplete" = "complete";
    try {
      await revokeMachineInfra({
        api: params.api,
        tunnelId: tunnel?.id,
        dnsRecordId,
        hostname: tunnel && !dnsRecordId ? hostname : undefined,
      });
    } catch {
      cleanup = "incomplete";
    }
    try {
      params.store.revokeMachine(params.machineId);
    } catch {
      cleanup = "incomplete";
    }
    // The underlying error is deliberately dropped: it may carry request detail from a failed
    // call that handled secrets. `step` and the non-secret ids are enough to diagnose.
    throw new MachineProvisioningError(step, cleanup, {
      tunnelId: tunnel?.id,
      dnsRecordId: dnsRecordId ?? undefined,
    });
  }
}

/** Redeem (single-use) then provision. Returns the compose YAML, or null for an invalid/used/expired token. */
export async function redeemAndProvision(
  deps: {
    store: MachineStoreLike;
    api: MachineInfraApi;
    imageRefs: MachineImageRefs;
    limits?: MachineLimits;
  },
  tokenHash: string,
): Promise<string | null> {
  const redeemed = deps.store.redeemEnrollment(tokenHash);
  if (!redeemed) return null;
  return provisionMachine({
    store: deps.store,
    api: deps.api,
    machineId: redeemed.machineId,
    imageRefs: deps.imageRefs,
    limits: deps.limits,
  });
}

// ===========================================================================
// /enroll/:token (framework-free)
// ===========================================================================

/** Stub-like handle for the owning User Durable Object: `enroll` = `redeemAndProvision` with its configured deps. */
export interface EnrollmentUser {
  enroll(tokenHash: string): Promise<string | null>;
}

const BASE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

function notFound(): Response {
  return new Response("not found\n", { status: 404, headers: { ...BASE_HEADERS, "content-type": "text/plain; charset=utf-8" } });
}

/**
 * Every invalid, expired, used or revoked token yields the identical 404. The only distinct
 * failure is 502 when a *valid* token was redeemed but provisioning failed. The compose body is
 * never logged.
 */
export async function handleEnrollRequest(params: {
  request: Request;
  token: string;
  resolveUser: (userId: string) => EnrollmentUser | Promise<EnrollmentUser>;
}): Promise<Response> {
  if (params.request.method !== "GET") return notFound();
  const parsed = parseEnrollmentToken(params.token);
  if (!parsed) return notFound();
  const tokenHash = await sha256Hex(parsed.secret);
  let compose: string | null;
  try {
    const user = await params.resolveUser(parsed.userId);
    compose = await user.enroll(tokenHash);
  } catch (error) {
    if (error instanceof MachineProvisioningError) {
      return new Response("provisioning failed; generate a new command in Settings\n", {
        status: 502,
        headers: { ...BASE_HEADERS, "content-type": "text/plain; charset=utf-8" },
      });
    }
    return notFound();
  }
  if (compose === null) return notFound();
  return new Response(compose, {
    status: 200,
    headers: { ...BASE_HEADERS, "content-type": "text/yaml; charset=utf-8" },
  });
}

// ===========================================================================
// Connectivity probe
// ===========================================================================

export interface MachineProbeResult {
  readonly ok: boolean;
  readonly arch?: "amd64" | "arm64";
  readonly runtimeVersion?: string;
  readonly reason?: string;
}

/**
 * Tiny authenticated probe through Tunnel + Access + OpenSandbox auth. Architecture and runtime
 * version are only reported if the server happens to include them (UNVERIFIED); the full probe
 * lives with the OpenSandbox adapter.
 */
export async function verifyMachineConnectivity(params: {
  fetchImpl?: typeof fetch;
  endpoint: string;
  apiKey: string;
  access: { clientId: string; clientSecret: string };
  timeoutMs?: number;
}): Promise<MachineProbeResult> {
  const doFetch = params.fetchImpl ?? ((i, init) => fetch(i, init));
  let res: Response;
  try {
    res = await doFetch(`${params.endpoint.replace(/\/+$/, "")}/v1/sandboxes?pageSize=1`, {
      method: "GET",
      redirect: "manual",
      headers: {
        "OPEN-SANDBOX-API-KEY": params.apiKey,
        "CF-Access-Client-Id": params.access.clientId,
        "CF-Access-Client-Secret": params.access.clientSecret,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(params.timeoutMs ?? 10_000),
    });
  } catch {
    return { ok: false, reason: "Machine unreachable (request failed or timed out)" };
  }
  if (res.status >= 300 && res.status < 400) return { ok: false, reason: "Cloudflare Access rejected the service token" };
  if (res.status === 530 || res.status === 502 || res.status === 504) {
    return { ok: false, reason: "Tunnel is not connected; is the compose stack running?" };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, reason: "Machine rejected credentials" };
  if (!res.ok) return { ok: false, reason: `Unexpected response (HTTP ${res.status})` };
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const info = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const arch = info["arch"] === "amd64" || info["arch"] === "arm64" ? info["arch"] : undefined;
  const runtimeVersion = typeof info["runtimeVersion"] === "string" ? info["runtimeVersion"] : undefined;
  return { ok: true, arch, runtimeVersion };
}
