import type { ThreadSnapshot } from "../domain/thread.ts";
import {
  DEFAULT_USER_PREFERENCES,
  createRandomIdGenerator,
} from "../domain/types.ts";
import { verifyPreviewTicket } from "../domain/security.ts";
import { GitHubClient } from "../integrations/github/client.ts";
import { isAuthorizedIssueAutomation } from "../integrations/github/webhooks.ts";
import { getSiwcFeatureStatus } from "../integrations/openai/siwc.ts";
import { createStarlingApp } from "./app.ts";
import type { InspectionPayload, StarlingControlPlane } from "./control-plane.ts";
import {
  DirectoryBackupGateway,
  Outbound,
  S3Gateway,
  SandboxDO,
  ThreadDO,
  UserDO,
  type StarlingWorkerEnv,
} from "./durable-objects.ts";

export { DirectoryBackupGateway, Outbound, S3Gateway, SandboxDO, ThreadDO, UserDO };

const ids = createRandomIdGenerator();

function buildCloudflareControlPlane(env: StarlingWorkerEnv): StarlingControlPlane {
  const appOrigin = env.APP_ORIGIN || "https://starling.codes";
  const previewDomain = env.PREVIEW_DOMAIN || "preview.starling.codes";
  const openaiSiwcIssuer = env.OPENAI_SIWC_ISSUER || "https://auth.openai.com";
  const openaiSiwcClientId = env.OPENAI_SIWC_CLIENT_ID ?? null;
  const openaiSiwcStatus = getSiwcFeatureStatus({
    issuer: openaiSiwcIssuer,
    clientId: openaiSiwcClientId,
    redirectUri: `${appOrigin}/auth/openai/callback`,
  });

  const sessionSecret = env.SESSION_SECRET ?? "dev-ephemeral-secret-configure-in-production";

  return {
    appOrigin,
    previewOrigin: `https://${previewDomain}`,
    sessionSecret,
    githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET ?? "",
    githubClientId: env.GITHUB_CLIENT_ID ?? null,
    githubClientSecret: env.GITHUB_CLIENT_SECRET ?? null,
    openaiSiwcStatus,
    openaiSiwcIssuer,
    openaiSiwcClientId,
    openaiSiwcClientSecret: env.OPENAI_SIWC_CLIENT_SECRET ?? null,
    allowLocalDevLogin: env.ALLOW_LOCAL_DEV_LOGIN === "true",

    async ensureUser(params) {
      return env.USERS.getByName(params.userId).ensureProfile(params);
    },
    async getUserProfile(userId) {
      return env.USERS.getByName(userId).getProfile(userId);
    },
    async updatePreferences(userId, patch) {
      return env.USERS.getByName(userId).updatePreferences(patch);
    },
    async getUserCredentials(userId) {
      return env.USERS.getByName(userId).getCredentials();
    },
    async updateUserCredentials(userId, patch) {
      await env.USERS.getByName(userId).updateCredentials(patch);
    },
    async getUsage(userId) {
      return env.USERS.getByName(userId).getUsageReport();
    },
    async saveOAuthTx(userId, state, provider, payload, expiresAtMs) {
      await env.USERS.getByName(userId).saveOAuthTransaction(state, provider, payload, expiresAtMs);
    },
    async consumeOAuthTx(userId, state, provider) {
      return env.USERS.getByName(userId).consumeOAuthTransaction(state, provider);
    },
    async listThreads(userId, search) {
      return env.USERS.getByName(userId).listThreads(search);
    },
    async createThread(params) {
      const profile = await env.USERS.getByName(params.userId).getProfile(params.userId);
      const threadId = ids.next("thr");
      const stub = env.THREADS.getByName(threadId);
      let snap: ThreadSnapshot = await stub.create({
        threadId,
        userId: params.userId,
        title: params.title ?? "New thread",
        model: params.model ?? profile.preferences.defaultModel ?? DEFAULT_USER_PREFERENCES.defaultModel,
        effort: params.effort ?? profile.preferences.defaultEffort ?? DEFAULT_USER_PREFERENCES.defaultEffort,
      });
      if (params.initialMessage && params.initialMessage.trim().length > 0) {
        const res = await stub.submitMessage({
          actorUserId: params.userId,
          commandId: params.commandId ?? ids.next("cmd"),
          text: params.initialMessage,
          model: snap.model,
          effort: snap.effort,
          attachments: params.attachments,
        });
        snap = res.snapshot as ThreadSnapshot;
      }
      return snap;
    },
    async getThread(userId, threadId) {
      return env.THREADS.getByName(threadId).getSnapshot(userId);
    },
    async submitMessage(params) {
      return env.THREADS.getByName(params.threadId).submitMessage({
        actorUserId: params.userId,
        commandId: params.commandId,
        text: params.text,
        model: params.model,
        effort: params.effort,
        attachments: params.attachments,
        mode: params.mode,
      });
    },
    async interruptThread(userId, threadId) {
      return env.THREADS.getByName(threadId).interruptActiveRun(userId);
    },
    async resolveApproval(params) {
      return env.THREADS.getByName(params.threadId).resolveApproval({
        actorUserId: params.userId,
        approvalId: params.approvalId,
        decision: params.decision,
      });
    },
    async snoozeThread(userId, threadId, rule) {
      return env.THREADS.getByName(threadId).snooze(userId, rule);
    },
    async unsnoozeThread(userId, threadId) {
      return env.THREADS.getByName(threadId).unsnooze(userId);
    },
    async settleThread(params) {
      return env.THREADS.getByName(params.threadId).settleManually({
        actorUserId: params.userId,
        acknowledgedObligations: params.acknowledgedObligations,
        note: params.note,
      });
    },
    async reactivateThread(userId, threadId) {
      return env.THREADS.getByName(threadId).reactivate(userId);
    },
    async attachResource(userId, threadId, resource) {
      return env.THREADS.getByName(threadId).upsertResource(userId, resource);
    },
    async setResourceRole(userId, threadId, resourceId, role) {
      return env.THREADS.getByName(threadId).setResourceRole(userId, resourceId, role);
    },
    async inspectThreadSurface(userId, threadId, surface): Promise<InspectionPayload> {
      const snap = await env.THREADS.getByName(threadId).getSnapshot(userId);
      const sandboxRes = snap.resources.find((r) => r.type === "sandbox");
      const sandboxId = sandboxRes?.metadata.sandboxId ?? "";
      const checkpoints = sandboxId
        ? await env.SANDBOXES.getByName(sandboxId).listCheckpoints(userId).catch(() => [])
        : [];
      return {
        surface,
        threadId,
        pullRequests: snap.resources.filter((r) => r.type === "github_pr"),
        issues: snap.resources.filter((r) => r.type === "github_issue"),
        checks: snap.resources.filter((r) => r.type === "github_check" || r.type === "github_release"),
        artifacts: {
          checkpoints,
          items: snap.resources.filter((r) => r.type === "artifact"),
        },
        changes: { files: [] },
        logs: { streams: [] },
      };
    },
    async controlMockingbird() {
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
      // Fan out to installation owner UserDO keyed by repository owner login.
      const repoObj = params.rawPayload.repository as { owner?: { id?: number; login?: string } } | undefined;
      const ownerUserId = repoObj?.owner?.id ? `gh:${repoObj.owner.id}` : null;
      if (!ownerUserId) return { deliveredThreads: 0, deduplicated: false };

      const userStub = env.USERS.getByName(ownerUserId);
      const isNew = await userStub.recordWebhookDeliveryIfNew(params.deliveryId);
      if (!isNew) return { deliveredThreads: 0, deduplicated: true };

      const threadIds = await userStub.findThreadsByResourceIds(params.effect.lookupResourceIds);
      for (const tid of threadIds) {
        await env.THREADS.getByName(tid).applyWebhookEffect(ownerUserId, params.effect);
      }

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
          const stub = env.THREADS.getByName(newId);
          await stub.create({
            threadId: newId,
            userId: ownerUserId,
            title: `${candidate.repoFullName}#${candidate.issueNumber}: ${candidate.title}`,
            model: profile.preferences.defaultModel,
            effort: profile.preferences.defaultEffort,
            initialResources: [candidate.issueResource],
          });
          await stub.submitMessage({
            actorUserId: ownerUserId,
            commandId: `webhook:${params.deliveryId}`,
            text: `Investigate and resolve this issue:\n\n${candidate.untrustedPromptEnvelope}`,
          });
          automatedThreadId = newId;
        }
      }

      return { deliveredThreads: threadIds.length, deduplicated: false, automatedThreadId };
    },
    async listGitHubRepos(userId) {
      const creds = await env.USERS.getByName(userId).getCredentials();
      if (!creds.githubToken) return [];
      const gh = new GitHubClient({ token: creds.githubToken, baseUrl: env.GITHUB_API_URL });
      return gh.listRepositories();
    },
    async listGitHubIssues(userId, owner, repo) {
      const creds = await env.USERS.getByName(userId).getCredentials();
      if (!creds.githubToken) return [];
      const gh = new GitHubClient({ token: creds.githubToken, baseUrl: env.GITHUB_API_URL });
      return gh.listIssues(owner, repo);
    },
    async listGitHubPulls(userId, owner, repo) {
      const creds = await env.USERS.getByName(userId).getCredentials();
      if (!creds.githubToken) return [];
      const gh = new GitHubClient({ token: creds.githubToken, baseUrl: env.GITHUB_API_URL });
      return gh.listPullRequests(owner, repo);
    },
    async proxyPreviewRequest(sandboxId, port, request) {
      return env.SANDBOXES.getByName(sandboxId).forwardPort(port, request);
    },
    async connectThreadWebSocket(_userId, threadId, request) {
      return env.THREADS.getByName(threadId).fetch(request);
    },
  };
}

export default {
  async fetch(request: Request, env: StarlingWorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const previewDomain = (env.PREVIEW_DOMAIN || "preview.starling.codes").toLowerCase();

    // Isolated subdomain preview origin: <sandboxId>-<port>.preview.starling.codes
    // Strictly refuses IDE session cookies and verifies only short-lived preview tickets.
    if (url.hostname.toLowerCase().endsWith(`.${previewDomain}`)) {
      const sub = url.hostname.toLowerCase().slice(0, -(`.${previewDomain}`).length);
      const match = /^([a-z0-9_-]+)-(\d{4,5})$/.exec(sub);
      if (!match) return new Response("Invalid preview host", { status: 400 });
      const sandboxId = match[1]!;
      const port = Number(match[2]);
      const ticket = url.searchParams.get("ticket") ?? request.headers.get("x-starling-preview-ticket") ?? "";
      const verified = await verifyPreviewTicket(
        ticket,
        env.SESSION_SECRET ?? "dev-ephemeral-secret-configure-in-production",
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
      url.pathname === "/healthz"
    ) {
      return app.fetch(request);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Starling Worker running", { status: 200 });
  },
} satisfies ExportedHandler<StarlingWorkerEnv>;
