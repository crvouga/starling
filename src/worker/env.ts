import type { ClerkAuthConfig } from "../integrations/clerk/auth.ts";
import type { WorkersAiBinding } from "../integrations/workers-ai/agent.ts";
import type { ComputeHost } from "./compute-host.ts";
import type { Thread } from "./thread.ts";
import type { User } from "./user.ts";

/** Everything the Worker and its two app-owned Durable Objects can see. One deployment, one config. */
export interface StarlingWorkerEnv {
  ASSETS?: Fetcher;
  AI: WorkersAiBinding;
  STORAGE: R2Bucket;
  /** The one authoritative relational database per user. */
  USERS: DurableObjectNamespace<User>;
  /** One per thread: conversation, agent loop, streaming, execution history. */
  THREADS: DurableObjectNamespace<Thread>;
  /** Cloudflare-native container coordination objects (managed compute backend). */
  COMPUTE: DurableObjectNamespace<ComputeHost>;

  APP_ORIGIN: string;
  /** Comma-separated extra trusted browser origins (e.g. the workers.dev URL). */
  ADDITIONAL_APP_ORIGINS?: string;
  /** Hostname suffix: `preview.starling.codes` produces `<sandbox>-<port>-preview.starling.codes`. */
  PREVIEW_DOMAIN: string;
  /** Full preview origin when it is not `https://<PREVIEW_DOMAIN>` (local dev: `http://preview.localhost:8787`). */
  PREVIEW_ORIGIN?: string;

  CLERK_APPLICATION_ID?: string;
  CLERK_PUBLISHABLE_KEY?: string;
  CLERK_SECRET_KEY?: string;
  CLERK_JWT_KEY?: string;
  GITHUB_API_URL?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  /** Comma-separated address spellings to register for HTTPS egress interception (`host`, `host:443`); default both. */
  HTTPS_INTERCEPT_ADDRESS_FORMATS?: string;
  /** Base64 encoded 32-byte AES key, configured as a Worker secret. Seals Sheet grants and model endpoint API keys. */
  STARLING_VAULT_KEY?: string;
  /** Development only: "true" lets users add model endpoints on localhost (a model server on the dev machine). */
  MODEL_ENDPOINTS_ALLOW_LOOPBACK?: string;
  PREVIEW_SIGNING_SECRET?: string;
  ALLOW_LOCAL_DEV_LOGIN?: string;

  WORKERS_AI_MODEL?: string;
  DEFAULT_INACTIVITY_TIMEOUT_MS?: string;
  DEFAULT_MAX_CONCURRENT_SANDBOXES?: string;
  DEFAULT_MONTHLY_BUDGET_USD?: string;
  MAX_MONTHLY_BUDGET_USD?: string;
  MAX_AGENT_STEPS?: string;
  MAX_RUN_TOKENS?: string;

  // User-owned machines (optional: managed Cloudflare compute works without any of these).
  /** Hostname suffix: `machines.starling.codes` produces `<machine>-machines.starling.codes`. */
  MACHINES_DOMAIN?: string;
  MACHINES_CF_ACCOUNT_ID?: string;
  MACHINES_CF_ZONE_ID?: string;
  MACHINES_CF_API_TOKEN?: string;
  MACHINES_ACCESS_CLIENT_ID?: string;
  MACHINES_ACCESS_CLIENT_SECRET?: string;
  RUNTIME_IMAGE_REF?: string;
  OPENSANDBOX_IMAGE_REF?: string;
  OPENSANDBOX_EXECD_IMAGE_REF?: string;
  CLOUDFLARED_IMAGE_REF?: string;
}

/** `http://` is only accepted for loopback (local `wrangler dev`); everything else must be `https://`. */
const LOOPBACK_HTTP_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export function parseOriginList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.startsWith("https://") || LOOPBACK_HTTP_ORIGIN.test(o));
}

export function clerkConfigFromEnv(env: StarlingWorkerEnv): ClerkAuthConfig {
  return {
    publishableKey: env.CLERK_PUBLISHABLE_KEY ?? null,
    secretKey: env.CLERK_SECRET_KEY ?? null,
    jwtKey: env.CLERK_JWT_KEY ?? null,
    authorizedParties: env.APP_ORIGIN ? [env.APP_ORIGIN, ...parseOriginList(env.ADDITIONAL_APP_ORIGINS)] : undefined,
  };
}

/** Durable Object name for a thread: tenant-scoped so a thread id can never address another user's object. */
export function threadObjectName(userId: string, threadId: string): string {
  return `${userId}:${threadId}`;
}
