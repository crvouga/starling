import { createClerkClient, verifyToken } from "@clerk/backend";
import { constantTimeEqual, hmacSha256Hex } from "../../domain/security.ts";

/**
 * Canonical Clerk application ID selected in the Clerk Dashboard.
 * Runtime keys are supplied via environment variables / Cloudflare Worker secrets
 * (`CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, optional `CLERK_JWT_KEY`) and
 * never committed to source control.
 */
export const CLERK_APPLICATION_ID = "app_3NDv5ePG46m06SIFWzAEdUqx9oY";

/**
 * Required GitHub OAuth App scopes configured under Clerk -> SSO Connections -> GitHub
 * (using Custom OAuth Credentials — Clerk's shared dev credentials do not support custom scopes).
 */
export const REQUIRED_GITHUB_OAUTH_SCOPES = [
  "repo",
  "workflow",
  "read:org",
  "read:user",
  "user:email",
] as const;

export type RequiredGitHubScope = (typeof REQUIRED_GITHUB_OAUTH_SCOPES)[number];

export interface ClerkAuthConfig {
  readonly secretKey?: string | null;
  readonly publishableKey?: string | null;
  readonly jwtKey?: string | null;
  readonly authorizedParties?: readonly string[];
}

export interface ClerkAuthenticatedIdentity {
  readonly userId: string;
  readonly login: string;
  readonly name: string | null;
  readonly avatarUrl: string | null;
  readonly githubConnected: boolean;
  readonly githubLogin: string | null;
  readonly githubProviderUserId: string | null;
  readonly approvedScopes: readonly string[];
  readonly missingScopes: readonly string[];
}

export type ClerkGitHubTokenResult =
  | {
      readonly ok: true;
      readonly token: string;
      readonly scopes: readonly string[];
      readonly expiresAtMs: number | null;
    }
  | {
      readonly ok: false;
      readonly code:
        | "not_configured"
        | "not_connected"
        | "revoked"
        | "expired"
        | "missing_scope"
        | "shared_credentials_unsupported"
        | "error";
      readonly message: string;
      readonly missingScopes?: readonly string[];
    };

export interface ClerkBackendDeps {
  readonly createClientImpl?: typeof createClerkClient;
  readonly verifyTokenImpl?: typeof verifyToken;
}

export function isClerkConfigured(config: ClerkAuthConfig): boolean {
  return Boolean(config.secretKey?.trim() && config.publishableKey?.trim());
}

/** WebSocket upgrade routes (browsers cannot set Authorization headers on them): the user hub and per-thread hubs. */
export function isSyncSocketPath(pathname: string): boolean {
  return pathname === "/api/sync/user/ws" || /^\/api\/sync\/threads\/[^/]+\/ws$/.test(pathname);
}

/**
 * Extracts a Clerk session JWT from either `Authorization: Bearer <token>` or,
 * for WebSocket upgrade routes where browsers cannot set custom Authorization headers,
 * `?token=<jwt>`.
 */
export function extractSessionToken(request: Request): string | null {
  const authHeader = request.headers.get("authorization");
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (token) return token;
  }
  try {
    const url = new URL(request.url);
    if (isSyncSocketPath(url.pathname)) {
      const qsToken = url.searchParams.get("token")?.trim();
      if (qsToken) return qsToken;
    }
  } catch {
    // Ignore invalid request URLs
  }
  return null;
}

/**
 * Authenticates an incoming HTTP or WebSocket request using Clerk's official backend SDK.
 * Always verifies cryptographic JWT signatures before allowing any Durable Object access.
 */
export async function authenticateClerkRequest(
  request: Request,
  config: ClerkAuthConfig,
  deps?: ClerkBackendDeps,
): Promise<{ authenticated: true; userId: string } | { authenticated: false; reason: string }> {
  if (!config.secretKey?.trim() || !config.publishableKey?.trim()) {
    return { authenticated: false, reason: "Clerk is not configured on this server" };
  }

  const authorizedParties =
    config.authorizedParties && config.authorizedParties.length > 0
      ? [...config.authorizedParties]
      : undefined;

  // WebSocket upgrades carry the Clerk session token via `?token=` because browser
  // WebSocket constructors do not support custom Authorization headers.
  const explicitToken = extractSessionToken(request);
  const url = safeParseUrl(request.url);
  if (explicitToken && url && isSyncSocketPath(url.pathname)) {
    try {
      const verifyFn = deps?.verifyTokenImpl ?? verifyToken;
      const payload = await verifyFn(explicitToken, {
        secretKey: config.secretKey,
        jwtKey: config.jwtKey ?? undefined,
        authorizedParties,
      });
      if (typeof payload.sub === "string" && payload.sub.length > 0) {
        return { authenticated: true, userId: payload.sub };
      }
      return { authenticated: false, reason: "Token missing subject claim" };
    } catch (err) {
      return {
        authenticated: false,
        reason: err instanceof Error ? err.message : "Invalid Clerk session token",
      };
    }
  }

  try {
    const factory = deps?.createClientImpl ?? createClerkClient;
    const clerk = factory({
      secretKey: config.secretKey,
      publishableKey: config.publishableKey,
      jwtKey: config.jwtKey ?? undefined,
    });
    const state = await clerk.authenticateRequest(request, {
      authorizedParties,
    });
    if (!state.isAuthenticated) {
      return { authenticated: false, reason: state.reason ?? "Unauthenticated" };
    }
    const auth = state.toAuth();
    if (!auth || !("userId" in auth) || !auth.userId) {
      return { authenticated: false, reason: "Clerk session has no userId" };
    }
    return { authenticated: true, userId: auth.userId };
  } catch (err) {
    return {
      authenticated: false,
      reason: err instanceof Error ? err.message : "Clerk authentication failed",
    };
  }
}

/**
 * Fetches normalized identity + GitHub OAuth account metadata for an authenticated Clerk user.
 * Never returns or logs raw OAuth access tokens.
 */
export async function resolveClerkUserIdentity(
  userId: string,
  config: ClerkAuthConfig,
  deps?: ClerkBackendDeps,
): Promise<ClerkAuthenticatedIdentity> {
  if (!config.secretKey?.trim() || !config.publishableKey?.trim()) {
    throw new Error("Clerk backend credentials are not configured");
  }
  const factory = deps?.createClientImpl ?? createClerkClient;
  const clerk = factory({
    secretKey: config.secretKey,
    publishableKey: config.publishableKey,
    jwtKey: config.jwtKey ?? undefined,
  });

  const user = await clerk.users.getUser(userId);
  const githubAccount = user.externalAccounts.find(
    (acct) => acct.provider === "oauth_github" || acct.provider === "github",
  );
  const approvedScopes = parseScopes(githubAccount?.approvedScopes);
  const missingScopes = findMissingScopes(approvedScopes, REQUIRED_GITHUB_OAUTH_SCOPES);

  const githubLogin = githubAccount?.username ?? null;
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(" ").trim() || null;
  const login = githubLogin ?? user.username ?? user.id;

  return {
    userId: user.id,
    login,
    name: fullName,
    avatarUrl: user.imageUrl ?? githubAccount?.imageUrl ?? null,
    githubConnected: Boolean(githubAccount),
    githubLogin,
    githubProviderUserId: githubAccount?.providerUserId ?? null,
    approvedScopes,
    missingScopes,
  };
}

/**
 * Retrieves the authenticated user's GitHub OAuth access token strictly server-side from Clerk.
 *
 * Security invariants:
 * - Never persist this token into synced SQLite tables, browser state, agent prompts, or logs.
 * - Never inject this token into untrusted sandbox filesystems or environment variables.
 * - Classify missing scopes, expired credentials, revoked authorization, and shared-credential errors.
 */
export async function getClerkGitHubOAuthToken(
  userId: string,
  config: ClerkAuthConfig,
  options?: {
    readonly requiredScopes?: readonly string[];
    readonly nowMs?: number;
    readonly deps?: ClerkBackendDeps;
  },
): Promise<ClerkGitHubTokenResult> {
  if (!config.secretKey?.trim() || !config.publishableKey?.trim()) {
    return {
      ok: false,
      code: "not_configured",
      message: "Clerk backend credentials are not configured.",
    };
  }

  try {
    const factory = options?.deps?.createClientImpl ?? createClerkClient;
    const clerk = factory({
      secretKey: config.secretKey,
      publishableKey: config.publishableKey,
      jwtKey: config.jwtKey ?? undefined,
    });
    const response = await clerk.users.getUserOauthAccessToken(userId, "github");
    const entry = response.data[0];

    if (!entry || !entry.token) {
      return {
        ok: false,
        code: "not_connected",
        message:
          "No GitHub OAuth access token found for this account. Sign in with GitHub to authorize repository access.",
      };
    }

    const nowMs = options?.nowMs ?? Date.now();
    const expiresAtMs =
      typeof entry.expiresAt === "number"
        ? entry.expiresAt > 1e12
          ? entry.expiresAt
          : entry.expiresAt * 1000
        : null;
    if (expiresAtMs !== null && expiresAtMs <= nowMs) {
      return {
        ok: false,
        code: "expired",
        message: "GitHub OAuth token has expired. Re-authorize with GitHub via Clerk.",
      };
    }

    const grantedScopes = (entry.scopes ?? [])
      .flatMap((s) => s.split(/[\s,]+/))
      .map((s) => s.trim())
      .filter(Boolean);

    if (options?.requiredScopes && options.requiredScopes.length > 0 && grantedScopes.length > 0) {
      const missingScopes = findMissingScopes(grantedScopes, options.requiredScopes);
      if (missingScopes.length > 0) {
        return {
          ok: false,
          code: "missing_scope",
          message: `GitHub authorization is missing required scope(s): ${missingScopes.join(", ")}. Re-authorize with GitHub.`,
          missingScopes,
        };
      }
    }

    return {
      ok: true,
      token: entry.token,
      scopes: grantedScopes,
      expiresAtMs,
    };
  } catch (err) {
    const rawMsg = extractClerkErrorMessage(err);
    const lower = rawMsg.toLowerCase();
    if (lower.includes("shared_credentials")) {
      return {
        ok: false,
        code: "shared_credentials_unsupported",
        message:
          "Clerk GitHub connection is using shared development credentials. Configure custom GitHub OAuth App credentials in Clerk Dashboard with scopes: repo, workflow, read:org, read:user, user:email.",
      };
    }
    if (lower.includes("revok") || lower.includes("invalid_grant") || lower.includes("401")) {
      return {
        ok: false,
        code: "revoked",
        message: "GitHub authorization was revoked. Sign out and sign in with GitHub again.",
      };
    }
    if (lower.includes("not found") || lower.includes("no external account") || lower.includes("404")) {
      return {
        ok: false,
        code: "not_connected",
        message: "GitHub account is not linked to this Clerk user.",
      };
    }
    return {
      ok: false,
      code: "error",
      message: `Failed to retrieve GitHub OAuth token from Clerk: ${rawMsg}`,
    };
  }
}

/**
 * Generates a tamper-proof webhook callback URL binding incoming GitHub repository webhooks
 * back to the owning Clerk user's Durable Object without any shared cross-user index database.
 */
export async function buildSignedWebhookCallbackUrl(params: {
  appOrigin: string;
  clerkUserId: string;
  webhookSecret: string;
}): Promise<string> {
  const sig = await hmacSha256Hex(params.webhookSecret, `wh_user:${params.clerkUserId}`);
  const url = new URL("/webhooks/github", params.appOrigin);
  url.searchParams.set("u", params.clerkUserId);
  url.searchParams.set("sig", sig);
  return url.toString();
}

/**
 * Verifies the `?u=<clerkUserId>&sig=<hmac>` webhook routing token in constant time.
 */
export async function verifySignedWebhookUserParam(params: {
  requestUrl: string;
  webhookSecret: string;
}): Promise<string | null> {
  const url = safeParseUrl(params.requestUrl);
  if (!url) return null;
  const userId = url.searchParams.get("u")?.trim();
  const providedSig = url.searchParams.get("sig")?.trim();
  if (!userId || !providedSig || !params.webhookSecret) return null;
  const expectedSig = await hmacSha256Hex(params.webhookSecret, `wh_user:${userId}`);
  const enc = new TextEncoder();
  if (!constantTimeEqual(enc.encode(providedSig), enc.encode(expectedSig))) {
    return null;
  }
  return userId;
}

export function parseScopes(raw: string | readonly string[] | null | undefined): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  return Array.from(
    new Set(
      items
        .flatMap((entry) => String(entry).split(/[\s,]+/))
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

export function findMissingScopes(
  granted: readonly string[],
  required: readonly string[],
): string[] {
  const grantedSet = new Set(granted.map((s) => s.toLowerCase()));
  return required.filter((scope) => {
    const lower = scope.toLowerCase();
    if (grantedSet.has(lower)) return true ? false : true;
    // `user` scope implies `read:user` and `user:email` in GitHub OAuth
    if ((lower === "read:user" || lower === "user:email") && grantedSet.has("user")) {
      return false;
    }
    return true;
  });
}

function safeParseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function extractClerkErrorMessage(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const maybeErrors = (err as { errors?: Array<{ code?: string; longMessage?: string; message?: string }> }).errors;
    if (Array.isArray(maybeErrors) && maybeErrors.length > 0) {
      return maybeErrors
        .map((e) => [e.code, e.longMessage ?? e.message].filter(Boolean).join(": "))
        .join("; ");
    }
  }
  return err instanceof Error ? err.message : String(err);
}
