import type { ClerkAuthConfig } from "../integrations/clerk/auth.ts";
import type { WorkersAiBinding } from "../integrations/workers-ai/agent.ts";
import type { ComputeHost } from "./compute-host.ts";
import type { ThreadDO } from "./thread-do.ts";
import type { UserDO } from "./user-do.ts";

/** Everything the Worker and its two app-owned Durable Objects can see. One deployment, one config. */
export interface StarlingWorkerEnv {
  ASSETS?: Fetcher;
  AI: WorkersAiBinding;
  STORAGE: R2Bucket;
  /** The one authoritative relational database per user. */
  USERS: DurableObjectNamespace<UserDO>;
  /** One per thread: conversation, agent loop, streaming, execution history. */
  THREADS: DurableObjectNamespace<ThreadDO>;
  /** Cloudflare-native container coordination objects (managed compute backend). */
  COMPUTE: DurableObjectNamespace<ComputeHost>;

  APP_ORIGIN: string;
  /** Comma-separated extra trusted browser origins (e.g. the workers.dev URL). */
  ADDITIONAL_APP_ORIGINS?: string;
  PREVIEW_DOMAIN: string;

  CLERK_APPLICATION_ID?: string;
  CLERK_PUBLISHABLE_KEY?: string;
  CLERK_SECRET_KEY?: string;
  CLERK_JWT_KEY?: string;
  GITHUB_API_URL?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  /** Comma-separated address spellings to register for HTTPS egress interception (`host`, `host:443`); default both. */
  HTTPS_INTERCEPT_ADDRESS_FORMATS?: string;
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
  MACHINES_DOMAIN?: string;
  MACHINES_CF_ACCOUNT_ID?: string;
  MACHINES_CF_ZONE_ID?: string;
  MACHINES_CF_API_TOKEN?: string;
  MACHINES_ACCESS_CLIENT_ID?: string;
  MACHINES_ACCESS_CLIENT_SECRET?: string;
  RUNTIME_IMAGE_REF?: string;
  OPENSANDBOX_IMAGE_REF?: string;
  CLOUDFLARED_IMAGE_REF?: string;
}

export function parseOriginList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.startsWith("https://"));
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
