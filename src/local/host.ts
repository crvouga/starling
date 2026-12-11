import { inspectWorkspace } from "../compute/workspace-view.ts";
import { readWorkspaceText } from "../compute/workspace-file.ts";
import { DEFAULT_WORKERS_AI_MODEL } from "../domain/ai-config.ts";
import { REQUIRED_GITHUB_OAUTH_SCOPES } from "../integrations/clerk/auth.ts";
import { isAuthorizedIssueAutomation, parseGitHubWebhookEvent } from "../integrations/github/webhooks.ts";
import { mutationTarget } from "../sync/mutations.ts";
import { buildSimulatedGitHubWebhook, readLocalDevCookie } from "../worker/app.ts";
import type {
  LocalWebhookSimulationInput,
  LocalWebhookSimulationResult,
  StarlingControlPlane,
} from "../worker/control-plane.ts";
import { loadUpload, storeUpload } from "../worker/uploads.ts";
import { World } from "./world.ts";

export interface LocalHostOptions {
  readonly appOrigin?: string;
  /** Other origins that may make state-changing API calls (e.g. `localhost` when serving on 127.0.0.1). */
  readonly additionalOrigins?: readonly string[];
  readonly previewOrigin?: string;
  readonly previewSigningSecret?: string;
  readonly githubWebhookSecret?: string;
  readonly workersAiModel?: string;
  readonly allowLocalDevLogin?: boolean;
}

export interface LocalControlPlane extends StarlingControlPlane {
  readonly world: World;
}

/**
 * The Worker's control plane over an in-process `World`: the same runtimes, stores and sync
 * protocol the Durable Objects host, with zero Cloudflare. Used by the development server and by
 * HTTP-level tests. WebSocket upgrades are not representable as a `Response` in Node, so the
 * socket methods answer 426 and the development server attaches sockets to the world itself.
 */
export function createLocalControlPlane(world: World, options: LocalHostOptions = {}): LocalControlPlane {
  const appOrigin = options.appOrigin ?? "http://127.0.0.1:8787";
  const previewSigningSecret = options.previewSigningSecret ?? "starling-local-preview-secret";
  const allowLocalDevLogin = options.allowLocalDevLogin ?? true;
  const user = (userId: string) => world.user(userId);

  const upgradeRequired = () => new Response("WebSocket upgrades are handled by the local server", { status: 426 });

  async function handleGitHubWebhook(params: Parameters<StarlingControlPlane["handleGitHubWebhook"]>[0]) {
    const ownerUserId = params.targetUserId ?? null;
    if (!ownerUserId) return { deliveredThreads: 0, deduplicated: false };
    const rt = user(ownerUserId);
    if (!rt.recordWebhookDeliveryIfNew(params.deliveryId)) return { deliveredThreads: 0, deduplicated: true };
    const applied = rt.applyGitHubWebhook(params.effect);
    let automatedThreadId: string | undefined;
    const candidate = params.effect.automatedIssueCandidate;
    if (candidate) {
      const profile = rt.getProfile(ownerUserId);
      if (
        isAuthorizedIssueAutomation({
          repoFullName: candidate.repoFullName,
          authorLogin: candidate.authorLogin,
          enabledRepos: profile.preferences.issueAutomationRepos,
          trustedActors: profile.preferences.issueAutomationTrustedActors,
        })
      ) {
        automatedThreadId = rt.createAutomatedThread({
          opId: `wh_${params.deliveryId}`,
          title: `${candidate.repoFullName}#${candidate.issueNumber}: ${candidate.title}`,
          prompt: `Investigate and resolve this issue:\n\n${candidate.untrustedPromptEnvelope}`,
          origin: "webhook",
          resource: candidate.issueResource,
        }).threadId;
      }
    }
    await world.settle().catch(() => undefined);
    return { deliveredThreads: applied.deliveredThreads, deduplicated: false, automatedThreadId };
  }

  async function deliverSimulated(
    userId: string,
    built: { eventName: string; deliveryId: string; payload: Record<string, unknown> },
    kind?: LocalWebhookSimulationInput["kind"],
  ): Promise<LocalWebhookSimulationResult> {
    const effect = parseGitHubWebhookEvent({
      eventName: built.eventName,
      deliveryId: built.deliveryId,
      payload: built.payload,
      receivedAtMs: world.clock.now(),
    });
    if (!effect) {
      return { ok: true, kind, eventName: built.eventName, deliveryId: built.deliveryId, deliveredThreads: 0, deduplicated: false };
    }
    const result = await handleGitHubWebhook({
      deliveryId: built.deliveryId,
      eventName: built.eventName,
      effect,
      rawPayload: built.payload,
      targetUserId: userId,
    });
    return { ok: true, kind, eventName: built.eventName, deliveryId: built.deliveryId, ...result };
  }

  async function existingWorkspace(userId: string, threadId: string) {
    const sandboxId = user(userId).sandboxIdForThread(threadId);
    if (!sandboxId) return null;
    const assignment = user(userId).resolveSandboxTarget(sandboxId);
    if (!assignment) return null;
    const port = world.connect({ backend: assignment.backend, environmentId: assignment.environmentId, machineId: assignment.machineId }, assignment.access);
    return port;
  }

  return {
    world,
    appOrigin,
    additionalOrigins: options.additionalOrigins ?? [],
    previewOrigin: options.previewOrigin ?? "http://preview.localhost:8788",
    workersAiModel: options.workersAiModel ?? DEFAULT_WORKERS_AI_MODEL,
    previewSigningSecret,
    githubWebhookSecret: options.githubWebhookSecret ?? "starling-local-webhook-secret",
    clerkPublishableKey: null,
    clerkSecretKey: null,
    allowLocalDevLogin,

    async authenticateRequest(request) {
      if (!allowLocalDevLogin) return { authenticated: false };
      const local = await readLocalDevCookie(request, previewSigningSecret);
      if (!local) return { authenticated: false };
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
    },

    ensureUser: async (params) => user(params.userId).ensureProfile(params),
    getUserProfile: async (userId) => user(userId).getProfile(userId),
    getUsage: async (userId) => user(userId).getUsageReport(),

    getUserSnapshot: async (userId) => user(userId).getSyncSnapshot(),
    pullUserSince: async (userId, sinceRev) => user(userId).pullSyncSince(sinceRev),
    connectUserSocket: async () => upgradeRequired(),

    getThreadSnapshot: (userId, threadId) => world.threadSnapshot(userId, threadId),
    pullThreadSince: (userId, threadId, sinceRev) => world.thread(userId, threadId).pullSince({ userId, threadId, sinceRev }),
    connectThreadSocket: async () => upgradeRequired(),

    async executeSyncMutation({ userId, mutationId, name, input }) {
      // `World.mutate` routes by the mutation's declared source, exactly like the Worker.
      mutationTarget(name, input);
      return world.mutate(userId, name, input, mutationId);
    },

    beginMachineEnrollment: async (userId, name) => user(userId).beginMachineEnrollment({ name }),
    verifyMachine: async (userId, machineId) => user(userId).verifyMachine(machineId),
    revokeMachine: async (userId, machineId) => user(userId).revokeMachine(machineId),
    enrollMachine: async (userId, tokenHash) => user(userId).enroll(tokenHash),
    async sleepSandbox(userId, threadId) {
      const out = await world.thread(userId, threadId).sleepSandbox({ userId, threadId });
      await world.settle().catch(() => undefined);
      return out;
    },

    getThreadSandboxId: async (userId, threadId) => user(userId).sandboxIdForThread(threadId),
    async resolvePreview(userId, sandboxId) {
      const assignment = user(userId).resolveSandboxTarget(sandboxId);
      if (!assignment) return null;
      const port = world.connect(
        { backend: assignment.backend, environmentId: assignment.environmentId, machineId: assignment.machineId },
        assignment.access,
      );
      return { fetch: (p, request) => port.fetchPort(p, request) };
    },

    createAutomationCredential: async (userId, label) => user(userId).createAutomationCredential({ label }),
    listAutomationCredentials: async (userId) => user(userId).listAutomationCredentials(),
    revokeAutomationCredential: async (userId, id) => user(userId).revokeAutomationCredential(id),
    verifyAutomationSecret: async (userId, secret) => user(userId).verifyAutomationSecret(secret),
    async createAutomatedThread(userId, params) {
      return user(userId).createAutomatedThread({ ...params, origin: "automation" });
    },

    saveUpload: (userId, params) => storeUpload(world.objects, userId, params),
    readUpload: (userId, uploadId) => loadUpload(world.objects, userId, uploadId),

    async inspectThreadWorkspace(userId, threadId, target) {
      const port = await existingWorkspace(userId, threadId);
      return port && inspectWorkspace(port, target);
    },
    async readThreadFile(userId, threadId, path) {
      const port = await existingWorkspace(userId, threadId);
      if (!port) return null;
      return readWorkspaceText(port, path);
    },
    async getThreadResource(userId, threadId, resourceId) {
      return user(userId).getThreadResource(threadId, resourceId);
    },

    handleGitHubWebhook,

    // Local development has no GitHub: the repository picker is empty, never an error.
    listGitHubRepos: async () => ({ repos: [], authError: null }),

    simulateLocalWebhook(userId, input) {
      return deliverSimulated(userId, buildSimulatedGitHubWebhook(input), input.kind);
    },
    async simulateRawWebhook(userId, input) {
      const deliveryId = `dev_raw_${world.clock.now()}_${Math.random().toString(36).slice(2, 8)}`;
      return deliverSimulated(userId, { eventName: input.eventName, deliveryId, payload: input.payload });
    },
  };
}
