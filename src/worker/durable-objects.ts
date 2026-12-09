import {
  DirectoryBackup,
  DirectoryBackupGateway,
  Files,
  S3Gateway,
  type DirectoryBackupGatewayBinding,
} from "@cloudflare/sandbox";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { DEFAULT_WORKERS_AI_MODEL, WORKERS_AI_RUN_LIMITS } from "../domain/ai-config.ts";
import {
  canonicalResourceId,
  type ResourceAssociation,
} from "../domain/resources.ts";
import type { CheckpointManifest, SandboxLifecycleSnapshot } from "../domain/sandbox.ts";
import { decideOutboundRequest } from "../domain/security.ts";
import type { ThreadSnapshot } from "../domain/thread.ts";
import { AgentToolRegistry } from "../integrations/agent/tools.ts";
import {
  buildSignedWebhookCallbackUrl,
  getClerkGitHubOAuthToken,
  type ClerkAuthConfig,
} from "../integrations/clerk/auth.ts";
import {
  deploymentToResource,
  GitHubClient,
  issueToResource,
  pullRequestToResource,
  releaseToResource,
} from "../integrations/github/client.ts";
import type { ParsedWebhookEffect } from "../integrations/github/webhooks.ts";
import {
  runWorkersAiAgentTurn,
  type WorkersAiBinding,
  type WorkersAiChatMessage,
} from "../integrations/workers-ai/agent.ts";
import type { SyncMutationName } from "../sync/mutations.ts";
import type { SyncPatch, SyncServerMessage, SyncSnapshot } from "../sync/schema.ts";
import { SandboxCore, type SandboxRuntimePort } from "./sandbox-core.ts";
import { wrapCloudflareR2, wrapCloudflareSql } from "./storage.ts";
import { UserStore, type UserProfile, type UserUsageReport } from "./user-store.ts";

export { DirectoryBackupGateway, S3Gateway };

export interface StarlingWorkerEnv {
  ASSETS?: Fetcher;
  AI: WorkersAiBinding;
  STORAGE: R2Bucket;
  USERS: DurableObjectNamespace<UserDO>;
  SANDBOXES: DurableObjectNamespace<SandboxDO>;
  APP_ORIGIN: string;
  /** Comma-separated extra trusted browser origins (e.g. the workers.dev URL). */
  ADDITIONAL_APP_ORIGINS?: string;
  PREVIEW_DOMAIN: string;
  CLERK_APPLICATION_ID?: string;
  CLERK_PUBLISHABLE_KEY?: string;
  CLERK_SECRET_KEY?: string;
  CLERK_JWT_KEY?: string;
  WORKERS_AI_MODEL?: string;
  GITHUB_API_URL?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  PREVIEW_SIGNING_SECRET?: string;
  ALLOW_LOCAL_DEV_LOGIN?: string;
  DEFAULT_INACTIVITY_TIMEOUT_MS?: string;
  DEFAULT_MAX_CONCURRENT_SANDBOXES?: string;
  DEFAULT_MONTHLY_BUDGET_USD?: string;
  MAX_AGENT_STEPS?: string;
  MAX_RUN_TOKENS?: string;
}

interface OutboundProps {
  readonly userId: string;
  readonly sandboxId: string;
}

export function parseOriginList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.startsWith("https://"));
}

function getClerkConfigFromEnv(env: StarlingWorkerEnv): ClerkAuthConfig {
  return {
    publishableKey: env.CLERK_PUBLISHABLE_KEY ?? null,
    secretKey: env.CLERK_SECRET_KEY ?? null,
    jwtKey: env.CLERK_JWT_KEY ?? null,
    authorizedParties: env.APP_ORIGIN
      ? [env.APP_ORIGIN, ...parseOriginList(env.ADDITIONAL_APP_ORIGINS)]
      : undefined,
  };
}

/**
 * WorkerEntrypoint intercepting outbound HTTP/HTTPS traffic from Cloudflare Sandboxes.
 * - Enforces host allowlist & blocks private/metadata IPs.
 * - Retrieves GitHub OAuth tokens on-demand server-side from Clerk and injects
 *   `Authorization: Bearer <token>` strictly over HTTPS so untrusted repository code
 *   inside the container never sees raw GitHub credentials.
 * - AI inference never leaves the Worker: Cloudflare Workers AI runs exclusively via `env.AI`.
 */
export class Outbound extends WorkerEntrypoint<StarlingWorkerEnv, OutboundProps> {
  override async fetch(request: Request): Promise<Response> {
    const decision = decideOutboundRequest({
      urlString: request.url,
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

    const headers = new Headers(request.headers);
    if (decision.injectCredential === "github") {
      const tokenRes = await getClerkGitHubOAuthToken(
        this.ctx.props.userId,
        getClerkConfigFromEnv(this.env),
      );
      if (!tokenRes.ok) {
        return new Response(`GitHub authorization unavailable (${tokenRes.code}): ${tokenRes.message}\n`, {
          status: 401,
        });
      }
      headers.set("Authorization", `Bearer ${tokenRes.token}`);
    }

    return fetch(new Request(request, { headers }));
  }
}

/**
 * Single authoritative per-user SQLite Durable Object (`UserDO`), keyed strictly by Clerk user ID.
 * Owns:
 *  - All normalized replicated tables (threads, messages, timeline, runs, approvals, resources, deliverables, profile)
 *  - Private server-only operational tables (webhook dedup, active sandboxes, usage counters — ZERO credentials!)
 *  - Monotonic revision log & Hibernating WebSocket sync hub
 *  - Native Cloudflare Workers AI coding agent execution loop
 */
export class UserDO extends DurableObject<StarlingWorkerEnv> {
  readonly #store: UserStore;
  readonly #activeRuns = new Map<string, AbortController>();

  constructor(ctx: DurableObjectState, env: StarlingWorkerEnv) {
    super(ctx, env);
    this.#store = new UserStore(wrapCloudflareSql(ctx.storage.sql), {
      defaultModel: env.WORKERS_AI_MODEL || DEFAULT_WORKERS_AI_MODEL,
      hooks: {
        onPatch: (patch) => this.#broadcast({ type: "patch", patch }),
        onScheduleAlarm: async (atMs) => {
          const existing = await this.ctx.storage.getAlarm();
          if (existing === null || atMs < existing) {
            await this.ctx.storage.setAlarm(atMs);
          }
        },
      },
    });
  }

  ensureProfile(params: {
    userId: string;
    login: string;
    name?: string | null;
    avatarUrl?: string | null;
    githubConnected?: boolean;
    githubLogin?: string | null;
  }): UserProfile {
    return this.#store.ensureProfile(params);
  }

  getProfile(fallbackUserId?: string): UserProfile {
    return this.#store.getProfile(fallbackUserId);
  }

  recordWebhookDeliveryIfNew(deliveryId: string): boolean {
    return this.#store.recordWebhookDeliveryIfNew(deliveryId);
  }

  getUsageReport(): UserUsageReport {
    return this.#store.getUsageReport();
  }

  getSyncSnapshot(): SyncSnapshot {
    return this.#store.getSnapshot();
  }

  pullSyncSince(sinceRev: number) {
    return this.#store.pullSince(sinceRev);
  }

  getThread(threadId: string): ThreadSnapshot | null {
    return this.#store.getThread(threadId);
  }

  executeSyncMutation(params: {
    actorUserId: string;
    mutationId: string;
    name: SyncMutationName;
    input: unknown;
    clientNowMs?: number;
  }): { deduplicated: boolean; patch: SyncPatch | null; result: Record<string, unknown> } {
    const out = this.#store.executeClientMutation(params);
    if (!out.deduplicated) {
      if (params.name === "interruptRun") {
        const inp = params.input as { threadId?: string };
        if (inp.threadId) {
          this.#activeRuns.get(inp.threadId)?.abort();
          this.#activeRuns.delete(inp.threadId);
        }
      } else if (
        (params.name === "createThread" || params.name === "sendMessage") &&
        out.result.action === "started_run" &&
        typeof out.result.threadId === "string" &&
        typeof out.result.runId === "string" &&
        this.env.AI
      ) {
        const threadId = out.result.threadId;
        const runId = out.result.runId;
        this.ctx.waitUntil(this.#executeWorkersAiRun(params.actorUserId, threadId, runId));
      }
    }
    return out;
  }

  applyGitHubWebhook(effect: ParsedWebhookEffect): {
    deliveredThreads: number;
    threadIds: string[];
  } {
    const threadIds = this.#store.findThreadsByResourceIds(effect.lookupResourceIds);
    for (const tid of threadIds) {
      this.#store.applyWebhookEffect(tid, effect);
    }
    return { deliveredThreads: threadIds.length, threadIds };
  }

  createAutomatedIssueThread(params: {
    actorUserId: string;
    deliveryId: string;
    threadId: string;
    title: string;
    prompt: string;
    issueResource: ResourceAssociation;
  }): void {
    this.#store.executeClientMutation({
      actorUserId: params.actorUserId,
      mutationId: `wh_create_${params.deliveryId}`,
      name: "createThread",
      input: {
        threadId: params.threadId,
        title: params.title,
        initialMessage: params.prompt,
        messageId: `msg_wh_${params.deliveryId}`,
        runId: `run_wh_${params.deliveryId}`,
      },
    });
    this.#store.upsertResource(params.threadId, params.issueResource);
    if (this.env.AI) {
      this.ctx.waitUntil(
        this.#executeWorkersAiRun(
          params.actorUserId,
          params.threadId,
          `run_wh_${params.deliveryId}`,
        ),
      );
    }
  }

  async #requireGitHubClient(actorUserId: string): Promise<GitHubClient> {
    const tokenRes = await getClerkGitHubOAuthToken(actorUserId, getClerkConfigFromEnv(this.env));
    if (!tokenRes.ok) {
      throw new Error(tokenRes.message);
    }
    return new GitHubClient({
      token: tokenRes.token,
      baseUrl: this.env.GITHUB_API_URL,
    });
  }

  async #executeWorkersAiRun(
    actorUserId: string,
    threadId: string,
    runId: string,
  ): Promise<void> {
    const abort = new AbortController();
    this.#activeRuns.set(threadId, abort);

    const snap = this.#store.getThread(threadId);
    if (!snap) return;

    const model = this.env.WORKERS_AI_MODEL || DEFAULT_WORKERS_AI_MODEL;
    const maxSteps = Number(this.env.MAX_AGENT_STEPS || WORKERS_AI_RUN_LIMITS.maxStepsPerRun);
    const maxTokens = Number(this.env.MAX_RUN_TOKENS || WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun);
    const sandboxId = `sbx_${threadId.replace(/[^a-z0-9]/gi, "").slice(-10)}`;

    const ensureSandbox = async () => {
      const quota = this.#store.checkAndRegisterSandboxStart(sandboxId, threadId);
      if (!quota.allowed) throw new Error(quota.message);
      const sbx = this.env.SANDBOXES.getByName(sandboxId);
      await sbx.initialize({ sandboxId, ownerUserId: actorUserId });
      await sbx.ensureReady(actorUserId);
      this.#store.upsertResource(threadId, {
        id: canonicalResourceId({ type: "sandbox", sandboxId }),
        type: "sandbox",
        displayName: `Sandbox ${sandboxId}`,
        subtitle: "Cloudflare Sandbox",
        state: "ready",
        resolution: "resolved",
        role: "informational",
        source: "agent_tool",
        availableActions: [
          { kind: "open_external", label: "Open sandbox log" },
          { kind: "sleep_sandbox", label: "Checkpoint & sleep" },
        ],
        metadata: { sandboxId },
        lastSyncedAtMs: Date.now(),
        staleAfterMs: null,
        version: Date.now(),
      });
      return sbx;
    };

    const toolRegistry = new AgentToolRegistry({
      exec_command: async (input) => {
        const sbx = await ensureSandbox();
        return sbx.execCommand(actorUserId, input.argv, input.cwd);
      },
      sandbox_provision: async () => {
        const sbx = await ensureSandbox();
        return sbx.getSnapshot(actorUserId);
      },
      resource_associate: async (input) => {
        const nowMs = Date.now();
        const res: ResourceAssociation = {
          id: input.id,
          type: input.type as ResourceAssociation["type"],
          displayName: input.displayName,
          subtitle: input.subtitle ?? input.type,
          state: input.state,
          resolution: "resolved",
          role: input.role,
          source: "agent_tool",
          url: input.url,
          availableActions: [{ kind: "open_external", label: "Open in new tab" }],
          metadata: {},
          lastSyncedAtMs: nowMs,
          staleAfterMs: null,
          version: nowMs,
        };
        this.#store.upsertResource(threadId, res);
        return { associated: res.id };
      },
      resource_remove: async (input) => {
        this.#store.executeClientMutation({
          actorUserId,
          mutationId: `tool_rm_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
          name: "removeResource",
          input: { threadId, resourceId: input.resourceId },
        });
        return { removed: input.resourceId };
      },
      github_repos: async (input) => {
        const gh = await this.#requireGitHubClient(actorUserId);
        return { repos: await gh.listRepositories(input.perPage) };
      },
      github_repo_create: async (input) => {
        const gh = await this.#requireGitHubClient(actorUserId);
        const created = await gh.createRepository(input);
        this.#store.upsertResource(threadId, {
          id: canonicalResourceId({ type: "github_repo", owner: created.owner, repo: created.name }),
          type: "github_repo",
          displayName: created.fullName,
          subtitle: created.description ?? "GitHub repository",
          state: "active",
          resolution: "resolved",
          role: "informational",
          source: "agent_tool",
          url: created.htmlUrl,
          availableActions: [{ kind: "open_external", label: "Open on GitHub" }],
          metadata: { owner: created.owner, repo: created.name, branch: created.defaultBranch },
          lastSyncedAtMs: Date.now(),
          staleAfterMs: null,
          version: Date.now(),
        });
        return created;
      },
      github_branch_create: async (input) => {
        const gh = await this.#requireGitHubClient(actorUserId);
        return gh.createBranch(input);
      },
      github_inspect: async (input) => {
        const gh = await this.#requireGitHubClient(actorUserId);
        if (input.kind === "pull_request") {
          const pr = await gh.getPullRequest(input.owner, input.repo, Number(input.numberOrRef));
          this.#store.upsertResource(
            threadId,
            pullRequestToResource({
              owner: input.owner,
              repo: input.repo,
              pr,
              role: "blocking",
              source: "agent_tool",
              nowMs: Date.now(),
            }),
          );
          return pr;
        }
        if (input.kind === "checks") {
          return { checks: await gh.listCheckRuns(input.owner, input.repo, String(input.numberOrRef)) };
        }
        const issues = await gh.listIssues(input.owner, input.repo, "all");
        return issues.find((i) => i.number === Number(input.numberOrRef)) ?? null;
      },
      github_pr_create: async (input) => {
        const gh = await this.#requireGitHubClient(actorUserId);
        const pr = await gh.createPullRequest(input);
        this.#store.upsertResource(
          threadId,
          pullRequestToResource({
            owner: input.owner,
            repo: input.repo,
            pr,
            role: "blocking",
            source: "agent_tool",
            nowMs: Date.now(),
          }),
        );
        return pr;
      },
      github_issue_manage: async (input) => {
        const gh = await this.#requireGitHubClient(actorUserId);
        if (input.action === "create") {
          const issue = await gh.createIssue({
            owner: input.owner,
            repo: input.repo,
            title: input.title ?? "Issue",
            body: input.body,
            labels: input.labels,
          });
          this.#store.upsertResource(
            threadId,
            issueToResource({
              owner: input.owner,
              repo: input.repo,
              issue,
              role: "blocking",
              source: "agent_tool",
              nowMs: Date.now(),
            }),
          );
          return issue;
        }
        if (input.action === "comment" && input.issueNumber && input.body) {
          await gh.createIssueComment(input.owner, input.repo, input.issueNumber, input.body);
          return { commented: true };
        }
        const updated = await gh.updateIssueState({
          owner: input.owner,
          repo: input.repo,
          issueNumber: input.issueNumber!,
          state: input.action === "close" ? "closed" : "open",
          stateReason: input.stateReason,
        });
        this.#store.upsertResource(
          threadId,
          issueToResource({
            owner: input.owner,
            repo: input.repo,
            issue: updated,
            role: "blocking",
            source: "agent_tool",
            nowMs: Date.now(),
          }),
        );
        return updated;
      },
      github_workflow_runs: async (input) => {
        const gh = await this.#requireGitHubClient(actorUserId);
        return { runs: await gh.listWorkflowRuns(input) };
      },
      github_webhooks: async (input) => {
        const gh = await this.#requireGitHubClient(actorUserId);
        if (input.action === "list") {
          return { webhooks: await gh.listWebhooks(input.owner, input.repo) };
        }
        const secret = this.env.GITHUB_WEBHOOK_SECRET ?? "";
        const callbackUrl =
          input.callbackUrl ??
          (await buildSignedWebhookCallbackUrl({
            appOrigin: this.env.APP_ORIGIN || "https://starling.codes",
            clerkUserId: actorUserId,
            webhookSecret: secret,
          }));
        return gh.ensureRepositoryWebhook({
          owner: input.owner,
          repo: input.repo,
          callbackUrl,
          secret,
          events: input.events,
        });
      },
      github_deployments: async (input) => {
        const gh = await this.#requireGitHubClient(actorUserId);
        const nowMs = Date.now();
        const deployments =
          input.kind === "releases"
            ? []
            : await gh.listDeployments(input.owner, input.repo, input.perPage);
        const releases =
          input.kind === "deployments"
            ? []
            : await gh.listReleases(input.owner, input.repo, input.perPage);
        for (const dep of deployments.slice(0, 3)) {
          this.#store.upsertResource(
            threadId,
            deploymentToResource({
              owner: input.owner,
              repo: input.repo,
              deployment: dep,
              role: "informational",
              source: "agent_tool",
              nowMs,
            }),
          );
        }
        for (const rel of releases.slice(0, 3)) {
          this.#store.upsertResource(
            threadId,
            releaseToResource({
              owner: input.owner,
              repo: input.repo,
              release: rel,
              role: "informational",
              source: "agent_tool",
              nowMs,
            }),
          );
        }
        return { deployments, releases };
      },
      thread_status: async (input) => {
        const target = this.#store.getThread(input.targetThreadId);
        return target
          ? {
              threadId: target.id,
              section: target.lifecycle.section,
              statusLabel: target.lifecycle.reason,
            }
          : { threadId: input.targetThreadId, status: "not_found" };
      },
    });

    const history: WorkersAiChatMessage[] = snap.messages.map((m) => ({
      role: m.role === "assistant" ? "assistant" : m.role === "system" ? "system" : "user",
      content: m.text,
    }));

    const assistantMsgId = `assistant_${runId}_main`;
    const msgCreatedAtMs = Date.now();
    let accumulated = "";
    let lastBroadcastAt = 0;

    const result = await runWorkersAiAgentTurn({
      ai: this.env.AI,
      model,
      threadId,
      effort: snap.effort,
      history,
      toolRegistry,
      toolContext: {
        actorUserId,
        threadId,
        threadOwnerUserId: snap.userId,
      },
      checkQuota: (stepIndex, runTokensUsed) =>
        this.#store.checkInferenceQuota({
          stepIndex,
          runTokensUsed,
          maxStepsPerRun: maxSteps,
          maxTotalTokensPerRun: maxTokens,
        }),
      signal: abort.signal,
      maxSteps,
      onTextDelta: (delta) => {
        accumulated += delta;
        const now = Date.now();
        if (now - lastBroadcastAt >= 50) {
          lastBroadcastAt = now;
          this.#broadcast({
            type: "stream_delta",
            threadId,
            messageId: assistantMsgId,
            runId,
            text: accumulated,
            streaming: true,
            createdAtMs: msgCreatedAtMs,
          });
        }
      },
      onStepEvent: (ev) => {
        const nowMs = Date.now();
        if (ev.kind === "tool_start") {
          this.#store.upsertTimelineItem(threadId, {
            id: `tool_${runId}_${ev.callId ?? nowMs}`,
            runId,
            kind: "tool_call",
            title: ev.toolName ?? "Tool",
            status: "running",
            summary: ev.summary,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
          });
        } else if (ev.kind === "tool_end") {
          this.#store.upsertTimelineItem(threadId, {
            id: `tool_${runId}_${ev.callId ?? nowMs}`,
            runId,
            kind: "tool_call",
            title: ev.toolName ?? "Tool",
            status: ev.ok ? "completed" : "failed",
            summary: ev.summary,
            output: ev.output,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
          });
        }
      },
      onUsageStep: (usage) => {
        this.#store.applyAgentEvent(threadId, runId, {
          type: "token_usage_updated",
          inputTokens: usage.inputTokens,
          cachedInputTokens: usage.cachedInputTokens,
          outputTokens: usage.outputTokens,
        });
      },
    });

    if (this.#activeRuns.get(threadId) === abort) {
      this.#activeRuns.delete(threadId);
    }

    if (result.status === "completed") {
      this.#store.recordAssistantMessage({
        threadId,
        runId,
        messageId: assistantMsgId,
        text: result.finalText || accumulated || "Done.",
        streaming: false,
      });
      this.#store.completeRun({
        threadId,
        runId,
        status: "completed",
        awaitingUserFeedback: true,
      });
      const queued = this.#store.dequeueNextCommand(threadId);
      if (queued) {
        this.ctx.waitUntil(this.#executeWorkersAiRun(actorUserId, threadId, queued.runId));
      }
    } else if (result.status === "cancelled") {
      this.#store.completeRun({ threadId, runId, status: "cancelled" });
    } else {
      this.#store.applyAgentEvent(threadId, runId, {
        type: "provider_error",
        code: result.errorCode ?? "WORKERS_AI_ERROR",
        message: result.errorMessage ?? "Workers AI execution failed",
        kind: result.status === "quota_exceeded" ? "quota" : "provider_error",
        recoverable: true,
      });
      this.#store.completeRun({
        threadId,
        runId,
        status: "failed",
        errorCode: result.errorCode,
        errorMessage: result.errorMessage,
      });
    }
  }

  // Hibernating WebSocket hub for SQLite-to-SQLite reactive sync.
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
    if (message === "ping") {
      ws.send(JSON.stringify({ type: "pong", timestampMs: Date.now() } satisfies SyncServerMessage));
      return;
    }
    try {
      const parsed = JSON.parse(message) as {
        type?: string;
        sinceRev?: number;
        mutationId?: string;
        name?: SyncMutationName;
        input?: unknown;
        clientNowMs?: number;
      };
      if (parsed.type === "pull") {
        const res = this.#store.pullSince(parsed.sinceRev ?? 0);
        if (res.mode === "snapshot") {
          ws.send(JSON.stringify({ type: "snapshot", snapshot: res.snapshot } satisfies SyncServerMessage));
        } else {
          for (const patch of res.patches) {
            ws.send(JSON.stringify({ type: "patch", patch } satisfies SyncServerMessage));
          }
        }
      } else if (parsed.type === "mutate" && parsed.mutationId && parsed.name) {
        const profile = this.#store.getProfile();
        try {
          const out = this.executeSyncMutation({
            actorUserId: profile.userId,
            mutationId: parsed.mutationId,
            name: parsed.name,
            input: parsed.input,
            clientNowMs: parsed.clientNowMs,
          });
          if (out.deduplicated && out.patch) {
            ws.send(JSON.stringify({ type: "patch", patch: out.patch } satisfies SyncServerMessage));
          }
        } catch (err) {
          ws.send(
            JSON.stringify({
              type: "mutation_rejected",
              mutationId: parsed.mutationId,
              error: err instanceof Error ? err.message : String(err),
            } satisfies SyncServerMessage),
          );
        }
      }
    } catch {}
  }

  override async webSocketClose(): Promise<void> {
    // Hibernated socket cleaned up automatically; never stops active agent runs.
  }

  override async alarm(): Promise<void> {
    this.#store.onAlarm();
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

  async execCommand(
    actorUserId: string,
    argv: readonly string[],
    cwd?: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    this.#core.getSnapshot(actorUserId);
    if (!this.#container || !this.#container.running) {
      await this.#core.ensureReady(actorUserId);
    }
    if (!this.#container || !this.#container.running) {
      throw new Error("Sandbox container is not running");
    }
    const execFn = (
      this.#container as unknown as {
        exec: (
          cmd: readonly string[],
          opts?: Record<string, unknown>,
        ) => Promise<{
          output: () => Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array }>;
        }>;
      }
    ).exec;
    const proc = await execFn.call(this.#container, argv, {
      cwd: cwd ?? "/workspace",
      env: TRUST_ENV,
    });
    const out = await proc.output();
    const dec = new TextDecoder();
    return {
      exitCode: out.exitCode,
      stdout: dec.decode(out.stdout),
      stderr: dec.decode(out.stderr),
    };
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
            ) => Promise<{
              output: () => Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array }>;
            }>;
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
