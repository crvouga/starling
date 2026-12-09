import { DEFAULT_WORKERS_AI_MODEL } from "../domain/ai-config.ts";
import { verifyPreviewTicket } from "../domain/security.ts";
import { createRandomIdGenerator } from "../domain/types.ts";
import {
  authenticateClerkRequest,
  getClerkGitHubOAuthToken,
  isClerkConfigured,
  REQUIRED_GITHUB_OAUTH_SCOPES,
  resolveClerkUserIdentity,
  type ClerkAuthConfig,
} from "../integrations/clerk/auth.ts";
import { classifyGitHubError, GitHubClient } from "../integrations/github/client.ts";
import { isAuthorizedIssueAutomation } from "../integrations/github/webhooks.ts";
import { createStarlingApp, readLocalDevCookie } from "./app.ts";
import type { StarlingControlPlane } from "./control-plane.ts";
import {
  DirectoryBackupGateway,
  Outbound,
  parseOriginList,
  S3Gateway,
  SandboxDO,
  UserDO,
  type StarlingWorkerEnv,
} from "./durable-objects.ts";

export { DirectoryBackupGateway, Outbound, S3Gateway, SandboxDO, UserDO };

const ids = createRandomIdGenerator();

function buildCloudflareControlPlane(env: StarlingWorkerEnv): StarlingControlPlane {
  const appOrigin = env.APP_ORIGIN || "https://starling.codes";
  const previewDomain = env.PREVIEW_DOMAIN || "preview.starling.codes";
  const workersAiModel = env.WORKERS_AI_MODEL || DEFAULT_WORKERS_AI_MODEL;
  const previewSigningSecret =
    env.PREVIEW_SIGNING_SECRET ?? "dev-ephemeral-preview-secret-configure-in-production";
  const allowLocalDevLogin = env.ALLOW_LOCAL_DEV_LOGIN === "true";

  const additionalOrigins = parseOriginList(env.ADDITIONAL_APP_ORIGINS);
  const clerkConfig: ClerkAuthConfig = {
    publishableKey: env.CLERK_PUBLISHABLE_KEY ?? null,
    secretKey: env.CLERK_SECRET_KEY ?? null,
    jwtKey: env.CLERK_JWT_KEY ?? null,
    authorizedParties: [appOrigin, ...additionalOrigins],
  };
  const clerkActive = isClerkConfigured(clerkConfig);

  return {
    appOrigin,
    additionalOrigins,
    previewOrigin: `https://${previewDomain}`,
    workersAiModel,
    previewSigningSecret,
    githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET ?? "",
    clerkPublishableKey: clerkConfig.publishableKey ?? null,
    clerkSecretKey: clerkConfig.secretKey ?? null,
    allowLocalDevLogin,

    async authenticateRequest(request) {
      if (clerkActive) {
        const verified = await authenticateClerkRequest(request, clerkConfig);
        if (!verified.authenticated) {
          return { authenticated: false, reason: verified.reason };
        }
        try {
          const identity = await resolveClerkUserIdentity(verified.userId, clerkConfig);
          return {
            authenticated: true,
            userId: identity.userId,
            authMode: "clerk",
            login: identity.login,
            name: identity.name,
            avatarUrl: identity.avatarUrl,
            githubConnected: identity.githubConnected,
            githubLogin: identity.githubLogin,
            approvedScopes: identity.approvedScopes,
            missingGitHubScopes: identity.missingScopes,
          };
        } catch {
          return {
            authenticated: true,
            userId: verified.userId,
            authMode: "clerk",
          };
        }
      }

      if (allowLocalDevLogin) {
        const local = await readLocalDevCookie(request, previewSigningSecret);
        if (local) {
          return {
            authenticated: true,
            userId: local.userId,
            authMode: "local_dev",
            login: local.login,
            githubConnected: true,
            githubLogin: local.login,
            approvedScopes: REQUIRED_GITHUB_OAUTH_SCOPES,
            missingGitHubScopes: [],
          };
        }
      }
      return { authenticated: false };
    },

    async ensureUser(params) {
      return env.USERS.getByName(params.userId).ensureProfile(params);
    },
    async getUserProfile(userId) {
      return env.USERS.getByName(userId).getProfile(userId);
    },
    async getUsage(userId) {
      return env.USERS.getByName(userId).getUsageReport();
    },

    // Single SQLite-to-SQLite Sync Protocol (routed strictly by verified Clerk user ID)
    async getSyncSnapshot(userId) {
      return env.USERS.getByName(userId).getSyncSnapshot();
    },
    async pullSyncSince(userId, sinceRev) {
      return env.USERS.getByName(userId).pullSyncSince(sinceRev);
    },
    async executeSyncMutation(params) {
      return env.USERS.getByName(params.userId).executeSyncMutation({
        actorUserId: params.userId,
        mutationId: params.mutationId,
        name: params.name,
        input: params.input,
        clientNowMs: params.clientNowMs,
      });
    },
    async connectSyncWebSocket(userId, request) {
      return env.USERS.getByName(userId).fetch(request);
    },

    async getThread(userId, threadId) {
      return env.USERS.getByName(userId).getThread(threadId);
    },
    async controlEmulator() {
      return { ok: true };
    },
    async controlSandbox(userId, sandboxId, action) {
      const stub = env.SANDBOXES.getByName(sandboxId);
      if (action === "wake") return stub.ensureReady(userId);
      if (action === "sleep" || action === "checkpoint") {
        const res = await stub.checkpointAndSleep(userId);
        return res.snapshot;
      }
      return stub.getSnapshot(userId);
    },

    async handleGitHubWebhook(params) {
      const ownerUserId = params.targetUserId ?? null;
      if (!ownerUserId) return { deliveredThreads: 0, deduplicated: false };

      const userStub = env.USERS.getByName(ownerUserId);
      const isNew = await userStub.recordWebhookDeliveryIfNew(params.deliveryId);
      if (!isNew) return { deliveredThreads: 0, deduplicated: true };

      const applied = await userStub.applyGitHubWebhook(params.effect);

      let automatedThreadId: string | undefined;
      if (params.effect.automatedIssueCandidate) {
        const profile = await userStub.getProfile(ownerUserId);
        const candidate = params.effect.automatedIssueCandidate;
        if (
          isAuthorizedIssueAutomation({
            repoFullName: candidate.repoFullName,
            authorLogin: candidate.authorLogin,
            enabledRepos: profile.preferences.issueAutomationRepos,
            trustedActors: profile.preferences.issueAutomationTrustedActors,
          })
        ) {
          const newId = ids.next("thr");
          await userStub.createAutomatedIssueThread({
            actorUserId: ownerUserId,
            deliveryId: params.deliveryId,
            threadId: newId,
            title: `${candidate.repoFullName}#${candidate.issueNumber}: ${candidate.title}`,
            prompt: `Investigate and resolve this issue:\n\n${candidate.untrustedPromptEnvelope}`,
            issueResource: candidate.issueResource,
          });
          automatedThreadId = newId;
        }
      }

      return {
        deliveredThreads: applied.deliveredThreads,
        deduplicated: false,
        automatedThreadId,
      };
    },

    async listGitHubRepos(userId) {
      const tokenRes = await getClerkGitHubOAuthToken(userId, clerkConfig, {
        requiredScopes: ["repo"],
      });
      if (!tokenRes.ok) {
        return { repos: [], authError: tokenRes.message };
      }
      try {
        const gh = new GitHubClient({ token: tokenRes.token, baseUrl: env.GITHUB_API_URL });
        return { repos: await gh.listRepositories(), authError: null };
      } catch (err) {
        const classified = classifyGitHubError(err);
        return {
          repos: [],
          authError: classified ? classified.message : err instanceof Error ? err.message : String(err),
        };
      }
    },

    async proxyPreviewRequest(sandboxId, port, request) {
      return env.SANDBOXES.getByName(sandboxId).forwardPort(port, request);
    },
  };
}

/**
 * Daily scheduled R2 artifact/checkpoint retention sweep (`triggers.crons` in `wrangler.jsonc`).
 */
async function sweepExpiredR2Artifacts(storage: R2Bucket, nowMs: number): Promise<number> {
  const retentionCutoffMs = nowMs - 30 * 24 * 60 * 60 * 1_000;
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const page = await storage.list({ prefix: "tenants/", cursor, limit: 500 });
    const expiredKeys: string[] = [];
    for (const obj of page.objects) {
      if (obj.key.includes("/artifacts/") && obj.uploaded.getTime() < retentionCutoffMs) {
        expiredKeys.push(obj.key);
      }
    }
    if (expiredKeys.length > 0) {
      await storage.delete(expiredKeys);
      deleted += expiredKeys.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return deleted;
}

export default {
  async fetch(request: Request, env: StarlingWorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const previewDomain = (env.PREVIEW_DOMAIN || "preview.starling.codes").toLowerCase();

    // Isolated subdomain preview origin: <sandboxId>-<port>.preview.starling.codes
    if (url.hostname.toLowerCase().endsWith(`.${previewDomain}`)) {
      const sub = url.hostname.toLowerCase().slice(0, -`.${previewDomain}`.length);
      const match = /^([a-z0-9_-]+)-(\d{4,5})$/.exec(sub);
      if (!match) return new Response("Invalid preview host", { status: 400 });
      const sandboxId = match[1]!;
      const port = Number(match[2]);
      const ticket =
        url.searchParams.get("ticket") ?? request.headers.get("x-starling-preview-ticket") ?? "";
      const verified = await verifyPreviewTicket(
        ticket,
        env.PREVIEW_SIGNING_SECRET ?? "dev-ephemeral-preview-secret-configure-in-production",
        sandboxId,
        port,
        Date.now(),
      );
      if (!verified.ok) return new Response(verified.reason, { status: 401 });
      return env.SANDBOXES.getByName(sandboxId).forwardPort(port, request);
    }

    const cp = buildCloudflareControlPlane(env);
    const app = createStarlingApp(cp);

    if (
      url.pathname.startsWith("/api/") ||
      url.pathname.startsWith("/auth/") ||
      url.pathname.startsWith("/webhooks/") ||
      url.pathname.startsWith("/preview/") ||
      url.pathname.startsWith("/resources/") ||
      url.pathname === "/healthz"
    ) {
      return app.fetch(request);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Starling Worker running", { status: 200 });
  },

  async scheduled(_controller: ScheduledController, env: StarlingWorkerEnv): Promise<void> {
    await sweepExpiredR2Artifacts(env.STORAGE, Date.now());
  },
} satisfies ExportedHandler<StarlingWorkerEnv>;
