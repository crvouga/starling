import { DurableObject } from "cloudflare:workers";
import { connectCompute } from "../compute/connect.ts";
import { getClerkGitHubOAuthToken } from "../integrations/clerk/auth.ts";
import { GitHubClient } from "../integrations/github/client.ts";
import type { SyncServerMessage } from "../sync/schema.ts";
import { threadObjectName, clerkConfigFromEnv, type StarlingWorkerEnv } from "./env.ts";
import { wrapCloudflareR2, wrapCloudflareSql } from "./storage.ts";
import { ThreadRuntime } from "./thread-runtime.ts";
import { ThreadStore } from "./thread-store.ts";

/**
 * One Durable Object per thread: a thin Cloudflare adapter over `ThreadRuntime`. All behavior
 * (conversation, agent loop, streaming, recovery) lives in the runtime so the local host and the
 * simulation tests exercise exactly the same code. Hibernating WebSockets cost nothing while idle.
 */
export class Thread extends DurableObject<StarlingWorkerEnv> {
  readonly #runtime: ThreadRuntime;

  constructor(ctx: DurableObjectState, env: StarlingWorkerEnv) {
    super(ctx, env);
    const store = new ThreadStore(wrapCloudflareSql(ctx.storage.sql), {
      onPatch: (patch) => this.#runtime.emitPatch(patch),
    });
    this.#runtime = new ThreadRuntime({
      store,
      readMessages: (uid, id, offset, messageId) => env.THREADS.getByName(threadObjectName(uid, id)).readMessages(uid, id, offset, messageId),
      objects: wrapCloudflareR2(env.STORAGE),
      user: (userId) => {
        const stub = env.USERS.getByName(userId);
        return {
          applyThreadOp: async (op) => (await stub.applyThreadOp(op)) as never,
          inspectSheet: (id,credentialId) => stub.inspectSheet(id,credentialId),
          resolveModelEndpoint: (endpointId) => stub.resolveModelEndpoint(endpointId),
        getWorkspaceResources: async (id, resourceId) => stub.getWorkspaceResources(id,resourceId),
          getThreadResources: (id) => stub.getThreadResources(id),
          getThreadMeta: (threadId) => stub.getThreadMeta(threadId),
          resolveSandboxTarget: (sandboxId, generation) => stub.resolveSandboxTarget(sandboxId, generation),
        };
      },
      connect: (target, access) => connectCompute(env, target, access),
      ai: env.AI,
      github: async (userId) => {
        const token = await getClerkGitHubOAuthToken(userId, clerkConfigFromEnv(env));
        if (!token.ok) throw new Error(token.message);
        return new GitHubClient({ token: token.token, baseUrl: env.GITHUB_API_URL });
      },
      broadcast: (msg) => this.#broadcast(msg),
      setAlarm: async (atMs) => {
        if (atMs === null) await ctx.storage.deleteAlarm();
        else await ctx.storage.setAlarm(atMs);
      },
      keepAlive: (p) => ctx.waitUntil(p),
      config: {
        defaultModel: env.WORKERS_AI_MODEL,
        maxAgentSteps: env.MAX_AGENT_STEPS ? Number(env.MAX_AGENT_STEPS) : undefined,
        maxRunTokens: env.MAX_RUN_TOKENS ? Number(env.MAX_RUN_TOKENS) : undefined,
        webhookSecret: env.GITHUB_WEBHOOK_SECRET ?? "",
        appOrigin: env.APP_ORIGIN || "https://starling.codes",
      },
    });
    void ctx.blockConcurrencyWhile(() => this.#runtime.recoverOnStart());
  }

  readMessages(uid: string, id: string, offset: number, messageId?:string) {
    return this.#runtime.readMessages(uid, id, offset, messageId);
  }
  getSnapshot(params: { userId: string; threadId: string }) {
    return this.#runtime.getSnapshot(params);
  }
  pullSince(params: { userId: string; threadId: string; sinceRev: number }) {
    return this.#runtime.pullSince(params);
  }
  executeMutation(params: { actorUserId: string; threadId: string; mutationId: string; name: string; input: unknown }) {
    return this.#runtime.executeMutation(params);
  }
  applyCommand(params: { userId: string; command: unknown }) {
    return this.#runtime.applyCommand(params);
  }
  sleepSandbox(params: { userId: string; threadId: string }) {
    return this.#runtime.sleepSandbox(params);
  }

  override async alarm(): Promise<void> {
    await this.#runtime.alarm();
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const userId = request.headers.get("x-starling-user");
    const threadId = request.headers.get("x-starling-thread");
    if (!userId || !threadId) return new Response("Missing tenant headers", { status: 400 });
    try {
      await this.#runtime.authorize(userId, threadId);
    } catch {
      return new Response("Thread not found", { status: 404 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    await this.#runtime.handleSocketMessage(message, (m) => {
      try {
        ws.send(JSON.stringify(m));
      } catch {}
    });
  }

  override async webSocketClose(): Promise<void> {
    // Hibernated sockets are cleaned up by the runtime; closing a tab never stops a run.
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
