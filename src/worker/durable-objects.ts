import {
  DirectoryBackup,
  DirectoryBackupGateway,
  Files,
  S3Gateway,
  type DirectoryBackupGatewayBinding,
} from "@cloudflare/sandbox";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { SnoozeRule } from "../domain/lifecycle.ts";
import type { ResourceAssociation, ResourceRole } from "../domain/resources.ts";
import type { CheckpointManifest, SandboxLifecycleSnapshot } from "../domain/sandbox.ts";
import { decideOutboundRequest } from "../domain/security.ts";
import type { MessageAttachment, ThreadSnapshot, ThreadSummary } from "../domain/thread.ts";
import type { ReasoningEffort, UserPreferences } from "../domain/types.ts";
import type { ParsedWebhookEffect } from "../integrations/github/webhooks.ts";
import { SandboxCore, type SandboxRuntimePort } from "./sandbox-core.ts";
import { wrapCloudflareR2, wrapCloudflareSql } from "./storage.ts";
import { ThreadCore, type ThreadBroadcastEvent } from "./thread-core.ts";
import {
  UserCore,
  type StoredProviderCredentials,
  type UserProfile,
  type UserUsageReport,
} from "./user-core.ts";

export { DirectoryBackupGateway, S3Gateway };

export interface StarlingWorkerEnv {
  ASSETS?: Fetcher;
  STORAGE: R2Bucket;
  USERS: DurableObjectNamespace<UserDO>;
  THREADS: DurableObjectNamespace<ThreadDO>;
  SANDBOXES: DurableObjectNamespace<SandboxDO>;
  APP_ORIGIN: string;
  PREVIEW_DOMAIN: string;
  OPENAI_SIWC_ISSUER?: string;
  OPENAI_SIWC_CLIENT_ID?: string;
  OPENAI_SIWC_CLIENT_SECRET?: string;
  GITHUB_API_URL?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  SESSION_SECRET?: string;
  ALLOW_LOCAL_DEV_LOGIN?: string;
  DEFAULT_INACTIVITY_TIMEOUT_MS?: string;
  DEFAULT_MAX_CONCURRENT_SANDBOXES?: string;
  DEFAULT_MONTHLY_BUDGET_USD?: string;
}

interface OutboundProps {
  readonly userId: string;
  readonly sandboxId: string;
}

/**
 * WorkerEntrypoint intercepting outbound HTTP/HTTPS traffic from Cloudflare Sandboxes.
 * - Enforces host allowlist & blocks private/metadata IPs.
 * - Injects OpenAI & GitHub credentials strictly over HTTPS in the Worker so
 *   untrusted repository code inside the container never sees raw secrets.
 */
export class Outbound extends WorkerEntrypoint<StarlingWorkerEnv, OutboundProps> {
  override async fetch(request: Request): Promise<Response> {
    const decision = decideOutboundRequest({
      urlString: request.url,
      allowOpenAiInjection: true,
      allowGitHubInjection: true,
    });
    if (decision.action === "deny") {
      return new Response(`Blocked by Starling sandbox egress policy: ${decision.reason}\n`, {
        status: 403,
      });
    }

    if (!decision.injectCredential) {
      return fetch(request);
    }

    const userStub = this.env.USERS.getByName(this.ctx.props.userId);
    const creds = await userStub.getCredentials();
    const headers = new Headers(request.headers);

    if (decision.injectCredential === "openai") {
      const token = creds.openaiSiwcAccessToken ?? creds.openaiApiKey;
      if (!token) {
        return new Response("No OpenAI credential configured for user\n", { status: 401 });
      }
      headers.set("Authorization", `Bearer ${token}`);
    } else if (decision.injectCredential === "github") {
      if (creds.githubToken) {
        headers.set("Authorization", `Bearer ${creds.githubToken}`);
      }
    }

    return fetch(new Request(request, { headers }));
  }
}

export class UserDO extends DurableObject<StarlingWorkerEnv> {
  readonly #core: UserCore;

  constructor(ctx: DurableObjectState, env: StarlingWorkerEnv) {
    super(ctx, env);
    this.#core = new UserCore(wrapCloudflareSql(ctx.storage.sql));
  }

  ensureProfile(params: {
    userId: string;
    login: string;
    name?: string | null;
    avatarUrl?: string | null;
  }): UserProfile {
    return this.#core.ensureProfile(params);
  }

  getProfile(fallbackUserId?: string): UserProfile {
    return this.#core.getProfile(fallbackUserId);
  }

  updatePreferences(patch: Partial<UserPreferences>): UserProfile {
    return this.#core.updatePreferences(patch);
  }

  getCredentials(): StoredProviderCredentials {
    return this.#core.getCredentials();
  }

  updateCredentials(patch: Partial<StoredProviderCredentials>): void {
    this.#core.updateCredentials(patch);
  }

  upsertThreadSummary(summary: ThreadSummary, resourceIds: readonly string[]): void {
    this.#core.upsertThreadSummary(summary, resourceIds);
  }

  listThreads(search?: string) {
    return this.#core.listThreads(search);
  }

  findThreadsByResourceIds(resourceIds: readonly string[]): string[] {
    return this.#core.findThreadsByResourceIds(resourceIds);
  }

  saveOAuthTransaction(
    state: string,
    provider: "github" | "openai_siwc",
    payload: Record<string, unknown>,
    expiresAtMs: number,
  ): void {
    this.#core.saveOAuthTransaction(state, provider, payload, expiresAtMs);
  }

  consumeOAuthTransaction(
    state: string,
    provider: "github" | "openai_siwc",
  ): Record<string, unknown> | null {
    return this.#core.consumeOAuthTransaction(state, provider);
  }

  recordWebhookDeliveryIfNew(deliveryId: string): boolean {
    return this.#core.recordWebhookDeliveryIfNew(deliveryId);
  }

  checkAndRegisterSandboxStart(sandboxId: string, threadId: string) {
    return this.#core.checkAndRegisterSandboxStart(sandboxId, threadId);
  }

  recordSandboxStopped(sandboxId: string): number {
    return this.#core.recordSandboxStopped(sandboxId);
  }

  getUsageReport(): UserUsageReport {
    return this.#core.getUsageReport();
  }
}

export class ThreadDO extends DurableObject<StarlingWorkerEnv> {
  readonly #core: ThreadCore;

  constructor(ctx: DurableObjectState, env: StarlingWorkerEnv) {
    super(ctx, env);
    this.#core = new ThreadCore(wrapCloudflareSql(ctx.storage.sql), {
      hooks: {
        onSummaryChanged: async (summary, resourceIds) => {
          const ownerId = this.#ownerUserId();
          if (!ownerId) return;
          await this.env.USERS.getByName(ownerId).upsertThreadSummary(summary, resourceIds);
        },
        onBroadcast: (event) => this.#broadcast(event),
        onScheduleAlarm: async (atMs) => {
          const existing = await this.ctx.storage.getAlarm();
          if (existing === null || atMs < existing) {
            await this.ctx.storage.setAlarm(atMs);
          }
        },
      },
    });
  }

  create(params: {
    threadId: string;
    userId: string;
    title: string;
    model: string;
    effort: ReasoningEffort;
    initialResources?: readonly ResourceAssociation[];
  }): ThreadSnapshot {
    this.ctx.storage.kv.put("ownerUserId", params.userId);
    return this.#core.create(params);
  }

  getSnapshot(actorUserId: string): ThreadSnapshot {
    return this.#core.getSnapshot(actorUserId);
  }

  submitMessage(params: {
    actorUserId: string;
    commandId: string;
    text: string;
    model?: string;
    effort?: ReasoningEffort;
    attachments?: readonly MessageAttachment[];
    mode?: "send" | "queue" | "steer";
  }) {
    return this.#core.submitMessage(params);
  }

  interruptActiveRun(actorUserId: string): ThreadSnapshot {
    return this.#core.interruptActiveRun(actorUserId);
  }

  resolveApproval(params: {
    actorUserId: string;
    approvalId: string;
    decision: "approved" | "denied";
  }): ThreadSnapshot {
    return this.#core.resolveApproval(params);
  }

  snooze(actorUserId: string, rule: SnoozeRule): ThreadSnapshot {
    return this.#core.snooze(actorUserId, rule);
  }

  unsnooze(actorUserId: string): ThreadSnapshot {
    return this.#core.unsnooze(actorUserId);
  }

  settleManually(params: {
    actorUserId: string;
    acknowledgedObligations: readonly string[];
    note?: string;
  }): ThreadSnapshot {
    return this.#core.settleManually(params);
  }

  reactivate(actorUserId: string): ThreadSnapshot {
    return this.#core.reactivate(actorUserId);
  }

  upsertResource(actorUserId: string, resource: ResourceAssociation): ThreadSnapshot {
    return this.#core.upsertResource(actorUserId, resource);
  }

  setResourceRole(actorUserId: string, resourceId: string, role: ResourceRole): ThreadSnapshot {
    return this.#core.setResourceRole(actorUserId, resourceId, role);
  }

  applyWebhookEffect(actorUserId: string, effect: ParsedWebhookEffect) {
    return this.#core.applyWebhookEffect(actorUserId, effect);
  }

  // Hibernating WebSocket upgrade for zero idle duration billing.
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
    if (typeof message === "string" && message === "ping") {
      ws.send(JSON.stringify({ type: "pong", timestampMs: Date.now() }));
    }
  }

  override async webSocketClose(): Promise<void> {
    // Hibernated socket cleaned up automatically; never stops active agent execution.
  }

  override async alarm(): Promise<void> {
    const ownerId = this.#ownerUserId();
    if (!ownerId) return;
    this.#core.onAlarm(ownerId);
  }

  #ownerUserId(): string | null {
    return this.ctx.storage.kv.get<string>("ownerUserId") ?? null;
  }

  #broadcast(event: ThreadBroadcastEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        // Ignore stale socket; hibernating runtime will reap it.
      }
    }
  }
}

interface SandboxDOState extends DurableObjectState {
  readonly exports: Cloudflare.Exports & {
    readonly DirectoryBackupGateway?: DirectoryBackupGatewayBinding;
  };
}

const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const TRUST_ENV = {
  CURL_CA_BUNDLE: CA_PATH,
  SSL_CERT_FILE: CA_PATH,
  NODE_EXTRA_CA_CERTS: CA_PATH,
};

export class SandboxDO extends DurableObject<StarlingWorkerEnv> {
  readonly #core: SandboxCore;
  readonly #container: Container | undefined;

  constructor(ctx: SandboxDOState, env: StarlingWorkerEnv) {
    super(ctx, env);
    this.#container = ctx.container;
    const runtime = this.#createRuntimePort(ctx);
    this.#core = new SandboxCore({
      sql: wrapCloudflareSql(ctx.storage.sql),
      r2: wrapCloudflareR2(env.STORAGE),
      runtime,
      onScheduleAlarm: async (atMs) => {
        const current = await this.ctx.storage.getAlarm();
        if (current === null || atMs < current) {
          await this.ctx.storage.setAlarm(atMs);
        }
      },
    });
  }

  initialize(params: { sandboxId: string; ownerUserId: string; inactivityTimeoutMs?: number }) {
    this.ctx.storage.kv.put("ownerUserId", params.ownerUserId);
    return this.#core.initialize(params);
  }

  getSnapshot(actorUserId: string): SandboxLifecycleSnapshot {
    return this.#core.getSnapshot(actorUserId);
  }

  ensureReady(actorUserId: string): Promise<SandboxLifecycleSnapshot> {
    return this.#core.ensureReady(actorUserId);
  }

  checkpointAndSleep(actorUserId: string, options?: { force?: boolean }) {
    return this.#core.checkpointAndSleep(actorUserId, options);
  }

  listCheckpoints(actorUserId: string): CheckpointManifest[] {
    return this.#core.listCheckpoints(actorUserId);
  }

  async forwardPort(port: number, request: Request): Promise<Response> {
    if (!this.#container || !this.#container.running) {
      return new Response("Sandbox preview is sleeping", { status: 503 });
    }
    const url = new URL(request.url);
    url.protocol = "http:";
    return this.#container.getTcpPort(port).fetch(new Request(url, request));
  }

  override async alarm(): Promise<void> {
    const ownerId = this.ctx.storage.kv.get<string>("ownerUserId");
    if (!ownerId) return;
    await this.#core.onAlarm(ownerId);
  }

  #createRuntimePort(ctx: SandboxDOState): SandboxRuntimePort {
    const container = ctx.container;
    const gateway = ctx.exports?.DirectoryBackupGateway;
    const backups =
      container && gateway
        ? new DirectoryBackup(container, gateway, {
            binding: "STORAGE",
            prefix: "directory-backups/",
          })
        : null;
    const files = container ? new Files(container) : null;

    return {
      isRunning: () => Boolean(container?.running),
      start: async ({ platformSnapshotId, inactivityTimeoutMs }) => {
        if (!container) throw new Error("Cloudflare Container binding unavailable");
        if (!container.running) {
          const images = (container as unknown as { images?: { sandbox?: unknown } }).images;
          if (platformSnapshotId) {
            (container as unknown as { start: (opts: unknown) => void }).start({
              containerSnapshot: { id: platformSnapshotId },
              instance: "basic",
              enableInternet: true,
            });
          } else {
            (container as unknown as { start: (opts: unknown) => void }).start({
              image: images?.sandbox,
              instance: "basic",
              enableInternet: true,
            });
          }
          const setTimeoutFn = (
            container as unknown as { setInactivityTimeout?: (ms: number) => Promise<void> }
          ).setInactivityTimeout;
          if (setTimeoutFn) await setTimeoutFn.call(container, inactivityTimeoutMs);
        }
      },
      destroy: async () => {
        if (container?.running) await container.destroy();
      },
      exec: async (argv, options) => {
        if (!container || !container.running) throw new Error("Sandbox container is not running");
        const execFn = (
          container as unknown as {
            exec: (
              cmd: readonly string[],
              opts?: Record<string, unknown>,
            ) => Promise<{ output: () => Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array }> }>;
          }
        ).exec;
        const proc = await execFn.call(container, argv, {
          cwd: options?.cwd ?? "/workspace",
          env: { ...TRUST_ENV, ...(options?.env ?? {}) },
        });
        const out = await proc.output();
        const dec = new TextDecoder();
        return {
          exitCode: out.exitCode,
          stdout: dec.decode(out.stdout),
          stderr: dec.decode(out.stderr),
        };
      },
      createDirectoryBackup: backups
        ? async (dir) => {
            const record = await backups.backup({ dir, gitignore: true });
            return { id: record.id, sizeBytes: record.size ?? 0 };
          }
        : undefined,
      readStartupConfig: files
        ? async () => {
            try {
              const res = await files.readFile("/workspace/starling.json");
              return await res.text();
            } catch {
              return null;
            }
          }
        : undefined,
      writeStartupConfig: files
        ? async (cfg) => {
            await files.writeFile("/workspace/starling.json", cfg);
          }
        : undefined,
    };
  }
}
