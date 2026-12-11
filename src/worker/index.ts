import { inspectWorkspace } from "../compute/workspace-view.ts";
import { readWorkspaceText } from "../compute/workspace-file.ts";
import { connectCompute } from "../compute/connect.ts";
import { DEFAULT_WORKERS_AI_MODEL } from "../domain/ai-config.ts";
import {
  authenticateClerkRequest,
  getClerkGitHubOAuthToken,
  isClerkConfigured,
  REQUIRED_GITHUB_OAUTH_SCOPES,
  resolveClerkUserIdentity,
} from "../integrations/clerk/auth.ts";
import { classifyGitHubError, GitHubClient } from "../integrations/github/client.ts";
import { isAuthorizedIssueAutomation } from "../integrations/github/webhooks.ts";
import { mutationTarget } from "../sync/mutations.ts";
import { createStarlingApp, handlePreviewRequest, parsePreviewHost, readLocalDevCookie } from "./app.ts";
import { ComputeHost, Outbound } from "./compute-host.ts";
import type { StarlingControlPlane } from "./control-plane.ts";
import { clerkConfigFromEnv, parseOriginList, threadObjectName, type StarlingWorkerEnv } from "./env.ts";
import { MachineProvisioningError, missingMachineSettings } from "./machines.ts";
import { wrapCloudflareR2 } from "./storage.ts";
import { Thread } from "./thread.ts";
import { loadUpload, storeUpload } from "./uploads.ts";
import { User } from "./user.ts";

export { ComputeHost, Outbound, Thread, User };

function buildCloudflareControlPlane(env: StarlingWorkerEnv): StarlingControlPlane {
  const appOrigin = env.APP_ORIGIN || "https://starling.codes";
  const previewDomain = env.PREVIEW_DOMAIN || "preview.starling.codes";
  const previewSigningSecret = env.PREVIEW_SIGNING_SECRET ?? "dev-ephemeral-preview-secret-configure-in-production";
  const allowLocalDevLogin = env.ALLOW_LOCAL_DEV_LOGIN === "true";
  const additionalOrigins = parseOriginList(env.ADDITIONAL_APP_ORIGINS);
  const clerkConfig = clerkConfigFromEnv(env);
  const clerkActive = isClerkConfigured(clerkConfig);
  const user = (userId: string) => env.USERS.getByName(userId);
  const thread = (userId: string, threadId: string) => env.THREADS.getByName(threadObjectName(userId, threadId));

  /** Thread sockets carry the tenant in headers set here, never from the client. */
  const threadSocketRequest = (userId: string, threadId: string, request: Request) => {
    const headers = new Headers(request.headers);
    headers.set("x-starling-user", userId);
    headers.set("x-starling-thread", threadId);
    return new Request(request, { headers });
  };

  async function existingWorkspace(userId: string, threadId: string) {
    const sandboxId = await user(userId).sandboxIdForThread(threadId);
    if (!sandboxId) return null;
    const assignment = await user(userId).resolveSandboxTarget(sandboxId);
    if (!assignment) return null;
    const port = connectCompute(
      env,
      { backend: assignment.backend, environmentId: assignment.environmentId, machineId: assignment.machineId }, assignment.access);
    return port;
  }

  return {
    appOrigin,
    additionalOrigins,
    previewOrigin: env.PREVIEW_ORIGIN || `https://${previewDomain}`,
    workersAiModel: env.WORKERS_AI_MODEL || DEFAULT_WORKERS_AI_MODEL,
    machinesMissingSettings: missingMachineSettings(env),
    previewSigningSecret,
    githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET ?? "",
    clerkPublishableKey: clerkConfig.publishableKey ?? null,
    clerkSecretKey: clerkConfig.secretKey ?? null,
    allowLocalDevLogin,

    async authenticateRequest(request) {
      if (clerkActive) {
        const verified = await authenticateClerkRequest(request, clerkConfig);
        if (!verified.authenticated) return { authenticated: false, reason: verified.reason };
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
          return { authenticated: true, userId: verified.userId, authMode: "clerk" };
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

    ensureUser: async (params) => user(params.userId).ensureProfile(params),
    getUserProfile: async (userId) => user(userId).getProfile(userId),
    getUsage: async (userId) => user(userId).getUsageReport(),

    getUserSnapshot: async (userId) => user(userId).getSyncSnapshot(),
    pullUserSince: async (userId, sinceRev) => user(userId).pullSyncSince(sinceRev),
    connectUserSocket: async (userId, request) => user(userId).fetch(request),

    getThreadSnapshot: async (userId, threadId) => thread(userId, threadId).getSnapshot({ userId, threadId }),
    pullThreadSince: async (userId, threadId, sinceRev) => thread(userId, threadId).pullSince({ userId, threadId, sinceRev }),
    connectThreadSocket: async (userId, threadId, request) =>
      thread(userId, threadId).fetch(threadSocketRequest(userId, threadId, request)),

    async executeSyncMutation({ userId, mutationId, name, input }) {
      const target = mutationTarget(name, input);
      if (target.source === "user") {
        return user(userId).executeSyncMutation({ actorUserId: userId, mutationId, name: name as never, input });
      }
      return thread(userId, target.threadId).executeMutation({
        actorUserId: userId,
        threadId: target.threadId,
        mutationId,
        name,
        input,
      });
    },

    beginMachineEnrollment: async (userId, name) => user(userId).beginMachineEnrollment({ name }),
    verifyMachine: async (userId, machineId) => user(userId).verifyMachine(machineId),
    revokeMachine: async (userId, machineId) => user(userId).revokeMachine(machineId),
    async enrollMachine(userId, tokenHash) {
      try {
        return await user(userId).enroll(tokenHash);
      } catch (error) {
        // Class identity does not survive an RPC boundary; keep the one distinguishable failure.
        if (error instanceof Error && error.message.startsWith("Machine provisioning failed")) {
          throw new MachineProvisioningError("rpc", "incomplete", {});
        }
        throw error;
      }
    },
    sleepSandbox: async (userId, threadId) => thread(userId, threadId).sleepSandbox({ userId, threadId }),

    getThreadSandboxId: async (userId, threadId) => user(userId).sandboxIdForThread(threadId),
    async resolvePreview(userId, sandboxId) {
      const assignment = await user(userId).resolveSandboxTarget(sandboxId);
      if (!assignment) return null;
      const port = connectCompute(
        env,
        { backend: assignment.backend, environmentId: assignment.environmentId, machineId: assignment.machineId },
        assignment.access,
      );
      return { fetch: (p, request) => port.fetchPort(p, request) };
    },

    createAutomationCredential: async (userId, label) => user(userId).createAutomationCredential({ label }),
    listAutomationCredentials: async (userId) => user(userId).listAutomationCredentials(),
    revokeAutomationCredential: async (userId, id) => user(userId).revokeAutomationCredential(id),
    verifyAutomationSecret: async (userId, secret) => user(userId).verifyAutomationSecret(secret),
    createAutomatedThread: async (userId, params) =>
      user(userId).createAutomatedThread({ ...params, origin: "automation" }),

    saveUpload: (userId, params) => storeUpload(wrapCloudflareR2(env.STORAGE), userId, params),
    readUpload: (userId, uploadId) => loadUpload(wrapCloudflareR2(env.STORAGE), userId, uploadId),

    async inspectThreadWorkspace(userId, threadId, target) {
      const port = await existingWorkspace(userId, threadId);
      return port && inspectWorkspace(port, target);
    },
    async readThreadFile(userId, threadId, path) {
      const port = await existingWorkspace(userId, threadId);
      if (!port) return null;
      return readWorkspaceText(port, path);
    },
    getThreadResource: async (userId, threadId, resourceId) => user(userId).getThreadResource(threadId, resourceId),

    async handleGitHubWebhook(params) {
      const ownerUserId = params.targetUserId ?? null;
      if (!ownerUserId) return { deliveredThreads: 0, deduplicated: false };
      const stub = user(ownerUserId);
      if (!(await stub.recordWebhookDeliveryIfNew(params.deliveryId))) return { deliveredThreads: 0, deduplicated: true };

      const applied = await stub.applyGitHubWebhook(params.effect);
      let automatedThreadId: string | undefined;
      const candidate = params.effect.automatedIssueCandidate;
      if (candidate) {
        const profile = await stub.getProfile(ownerUserId);
        if (
          isAuthorizedIssueAutomation({
            repoFullName: candidate.repoFullName,
            authorLogin: candidate.authorLogin,
            enabledRepos: profile.preferences.issueAutomationRepos,
            trustedActors: profile.preferences.issueAutomationTrustedActors,
          })
        ) {
          automatedThreadId = (
            await stub.createAutomatedThread({
              opId: `wh_${params.deliveryId}`,
              title: `${candidate.repoFullName}#${candidate.issueNumber}: ${candidate.title}`,
              prompt: `Investigate and resolve this issue:\n\n${candidate.untrustedPromptEnvelope}`,
              origin: "webhook",
              resource: candidate.issueResource,
            })
          ).threadId;
        }
      }
      return { deliveredThreads: applied.deliveredThreads, deduplicated: false, automatedThreadId };
    },

    async listGitHubRepos(userId) {
      const tokenRes = await getClerkGitHubOAuthToken(userId, clerkConfig, { requiredScopes: ["repo"] });
      if (!tokenRes.ok) return { repos: [], authError: tokenRes.message };
      try {
        const gh = new GitHubClient({ token: tokenRes.token, baseUrl: env.GITHUB_API_URL });
        return { repos: await gh.listRepositories(), authError: null };
      } catch (err) {
        const classified = classifyGitHubError(err);
        return { repos: [], authError: classified ? classified.message : err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

/** Daily scheduled retention sweep of old artifacts (`triggers.crons` in `wrangler.jsonc`). */
async function sweepExpiredR2Artifacts(storage: R2Bucket, nowMs: number): Promise<number> {
  const retentionCutoffMs = nowMs - 30 * 24 * 60 * 60 * 1_000;
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const page = await storage.list({ prefix: "tenants/", cursor, limit: 500 });
    const expiredKeys = page.objects
      .filter((o) => o.key.includes("/artifacts/") && o.uploaded.getTime() < retentionCutoffMs)
      .map((o) => o.key);
    if (expiredKeys.length > 0) {
      await storage.delete(expiredKeys);
      deleted += expiredKeys.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return deleted;
}

const API_PREFIXES = ["/api/", "/auth/", "/webhooks/", "/resources/", "/enroll/"];

export default {
  async fetch(request: Request, env: StarlingWorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const cp = buildCloudflareControlPlane(env);

    // Keep resource identity and preview namespace in one DNS label for Universal SSL.
    const previewDomain = env.PREVIEW_DOMAIN || "preview.starling.codes";
    if (url.hostname.toLowerCase().endsWith(`-${previewDomain.toLowerCase()}`)) {
      const target = parsePreviewHost(url.hostname, previewDomain);
      if (!target) return new Response("Invalid preview host", { status: 400 });
      return handlePreviewRequest(cp, request, target);
    }

    if (url.pathname === "/healthz" || API_PREFIXES.some((p) => url.pathname.startsWith(p))) {
      return createStarlingApp(cp).fetch(request);
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Starling Worker running", { status: 200 });
  },

  async scheduled(_controller: ScheduledController, env: StarlingWorkerEnv): Promise<void> {
    await sweepExpiredR2Artifacts(env.STORAGE, Date.now());
  },
} satisfies ExportedHandler<StarlingWorkerEnv>;
