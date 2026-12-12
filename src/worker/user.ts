import { DurableObject } from "cloudflare:workers";
import { DEFAULT_WORKERS_AI_MODEL } from "../domain/ai-config.ts";
import type { ResourceAssociation } from "../domain/resources.ts";
import type { ParsedWebhookEffect } from "../integrations/github/webhooks.ts";
import type { SyncMutationName } from "../sync/mutations.ts";
import type { SyncServerMessage } from "../sync/schema.ts";
import { threadObjectName, type StarlingWorkerEnv } from "./env.ts";
import { CloudflareApi, MachinesNotConfiguredError, missingMachineSettings } from "./machines.ts";
import { wrapCloudflareSql } from "./storage.ts";
import { UserRuntime } from "./user-runtime.ts";
import { UserStore } from "./user-store.ts";

/**
 * The one authoritative relational database for a user, keyed by Clerk user id: a thin Cloudflare
 * adapter over `UserRuntime` (threads and hierarchy/status, resources, sandboxes, machines, leases,
 * checkpoint references, preferences, usage and spend limits, automation credentials, durable
 * command outbox). It never runs an agent loop and never carries a token stream.
 */
export class User extends DurableObject<StarlingWorkerEnv> {
  readonly #rt: UserRuntime;

  constructor(ctx: DurableObjectState, env: StarlingWorkerEnv) {
    super(ctx, env);
    const store = new UserStore(wrapCloudflareSql(ctx.storage.sql), {
      defaultModel: env.WORKERS_AI_MODEL || DEFAULT_WORKERS_AI_MODEL,
      defaultMonthlyBudgetUsd: parseBudgetEnv(env.DEFAULT_MONTHLY_BUDGET_USD),
      maxMonthlyBudgetUsd: parseBudgetEnv(env.MAX_MONTHLY_BUDGET_USD),
      hooks: { onPatch: (patch) => this.#broadcast({ type: "patch", patch }) },
    });
    this.#rt = new UserRuntime({
      store,
      sheets: { vaultKey: env.STARLING_VAULT_KEY },
      modelEndpoints: {
        vaultKey: env.STARLING_VAULT_KEY,
        allowLoopback: env.MODEL_ENDPOINTS_ALLOW_LOOPBACK === "true",
      },
      threads: (userId, threadId) => env.THREADS.getByName(threadObjectName(userId, threadId)),
      broadcast: (m) => this.#broadcast(m),
      setAlarm: async (atMs) => {
        if (atMs === null) await ctx.storage.deleteAlarm();
        else await ctx.storage.setAlarm(atMs);
      },
      keepAlive: (p) => ctx.waitUntil(p),
      cloudflareApi: () => {
        const { MACHINES_CF_API_TOKEN, MACHINES_CF_ACCOUNT_ID, MACHINES_CF_ZONE_ID, MACHINES_DOMAIN } = env;
        if (!MACHINES_CF_API_TOKEN || !MACHINES_CF_ACCOUNT_ID || !MACHINES_CF_ZONE_ID || !MACHINES_DOMAIN) {
          const cloudflareSettings = ["MACHINES_CF_API_TOKEN", "MACHINES_CF_ACCOUNT_ID", "MACHINES_CF_ZONE_ID", "MACHINES_DOMAIN"];
          throw new MachinesNotConfiguredError(missingMachineSettings(env).filter((n) => cloudflareSettings.includes(n)));
        }
        return new CloudflareApi({
          accountId: MACHINES_CF_ACCOUNT_ID,
          apiToken: MACHINES_CF_API_TOKEN,
          zoneId: MACHINES_CF_ZONE_ID,
          machinesDomain: MACHINES_DOMAIN,
        });
      },
      config: {
        appOrigin: env.APP_ORIGIN,
        imageRefs: {
          cloudflared: env.CLOUDFLARED_IMAGE_REF ?? "",
          opensandbox: env.OPENSANDBOX_IMAGE_REF ?? "",
          execd: env.OPENSANDBOX_EXECD_IMAGE_REF ?? "",
          runtime: env.RUNTIME_IMAGE_REF ?? "",
        },
        accessClientId: env.MACHINES_ACCESS_CLIENT_ID,
        accessClientSecret: env.MACHINES_ACCESS_CLIENT_SECRET,
      },
    });
  }

  inspectSheet(threadId:string,credentialId:string) { return this.#rt.inspectSheet(threadId,credentialId); }
  sheetAction(request: Parameters<UserRuntime["sheetAction"]>[0]) { return this.#rt.sheetAction(request); }
  listModelEndpoints() { return this.#rt.listModelEndpoints(); }
  discoverModelEndpointModels(input: unknown) { return this.#rt.discoverModelEndpointModels(input); }
  createModelEndpoint(input: unknown) { return this.#rt.createModelEndpoint(input); }
  updateModelEndpoint(id: string, input: unknown) { return this.#rt.updateModelEndpoint(id, input); }
  testModelEndpoint(id: string, input: unknown) { return this.#rt.testModelEndpoint(id, input); }
  deleteModelEndpoint(id: string) { return this.#rt.deleteModelEndpoint(id); }
  resolveModelEndpoint(id: string) { return this.#rt.resolveModelEndpoint(id); }
  ensureProfile(...a: Parameters<UserRuntime["ensureProfile"]>) { return this.#rt.ensureProfile(...a); }
  getProfile(...a: Parameters<UserRuntime["getProfile"]>) { return this.#rt.getProfile(...a); }
  getUsageReport() { return this.#rt.getUsageReport(); }
  getSyncSnapshot() { return this.#rt.getSyncSnapshot(); }
  pullSyncSince(sinceRev: number) { return this.#rt.pullSyncSince(sinceRev); }
  getThreadMeta(threadId: string) { return this.#rt.getThreadMeta(threadId); }
  listThreadGitHubRepos(threadId: string) { return this.#rt.listThreadGitHubRepos(threadId); }
  getWorkspaceResources(threadId:string, resourceId?:string) { return this.#rt.getWorkspaceResources(threadId,resourceId); }

  getThreadResources(threadId: string): readonly ResourceAssociation[] {
    return this.#rt.getThreadResources(threadId);
  }

  getThreadResource(threadId: string, resourceId: string): ResourceAssociation | null {
    return this.#rt.getThreadResource(threadId, resourceId);
  }
  executeSyncMutation(p: { actorUserId: string; mutationId: string; name: SyncMutationName; input: unknown }) {
    return this.#rt.executeSyncMutation(p);
  }
  applyThreadOp(op: unknown) { return this.#rt.applyThreadOp(op); }
  createAutomatedThread(p: Parameters<UserRuntime["createAutomatedThread"]>[0]) { return this.#rt.createAutomatedThread(p); }
  recordWebhookDeliveryIfNew(id: string) { return this.#rt.recordWebhookDeliveryIfNew(id); }
  applyGitHubWebhook(effect: ParsedWebhookEffect) { return this.#rt.applyGitHubWebhook(effect); }
  beginMachineEnrollment(p: { name: string }) { return this.#rt.beginMachineEnrollment(p); }
  enroll(tokenHash: string) { return this.#rt.enroll(tokenHash); }
  verifyMachine(machineId: string) { return this.#rt.verifyMachine(machineId); }
  revokeMachine(machineId: string) { return this.#rt.revokeMachine(machineId); }
  resolveSandboxTarget(sandboxId: string, generation?: number) { return this.#rt.resolveSandboxTarget(sandboxId, generation); }
  sandboxIdForThread(threadId: string) { return this.#rt.sandboxIdForThread(threadId); }
  createAutomationCredential(p: { label: string }) { return this.#rt.createAutomationCredential(p); }
  verifyAutomationSecret(secret: string) { return this.#rt.verifyAutomationSecret(secret); }
  revokeAutomationCredential(id: string) { return this.#rt.revokeAutomationCredential(id); }
  listAutomationCredentials() { return this.#rt.listAutomationCredentials(); }

  override async alarm(): Promise<void> {
    await this.#rt.alarm();
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    this.#rt.handleSocketMessage(message, (m) => {
      try {
        ws.send(JSON.stringify(m));
      } catch {}
    });
  }

  override async webSocketClose(): Promise<void> {
    // Hibernated sockets are cleaned up by the runtime.
  }

  #broadcast(msg: SyncServerMessage): void {
    const payload = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {}
    }
  }
}

function parseBudgetEnv(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}
