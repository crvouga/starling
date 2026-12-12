import { Workspace, referenceTarget } from "../domain/workspace.ts";
import type { ExecutionPort } from "../compute/port.ts";
import { DEFAULT_WORKERS_AI_MODEL, WORKERS_AI_RUN_LIMITS } from "../domain/ai-config.ts";
import type { ExecutionTarget, MachineAccess } from "../domain/compute.ts";
import { parseMessageMentions } from "../domain/mentions.ts";
import { redactSecrets } from "../domain/security.ts";
import type { QuotaDecision } from "../domain/cost.ts";
import {
  MAX_OUTBOX_ATTEMPTS,
  outboxBackoffMs,
  UserToThreadCommandSchema,
  type ThreadToUserOp,
  type ThreadToUserResult,
} from "../domain/ops.ts";
import { createRandomIdGenerator, systemClock, type Clock, type ReasoningEffort } from "../domain/types.ts";
import type { GitHubClient } from "../integrations/github/client.ts";
import { endpointHost, parseEndpointModelRef } from "../domain/model-endpoints.ts";
import { createModelEndpointBinding } from "../integrations/model-endpoint/client.ts";
import { runWorkersAiAgentTurn, type ModelProvider, type WorkersAiBinding } from "../integrations/workers-ai/agent.ts";
import { generateThreadTitle } from "../integrations/workers-ai/thread-title.ts";
import { MUTATION_REGISTRY } from "../sync/mutations.ts";
import type { SyncPatch, SyncServerMessage, SyncSnapshot } from "../sync/schema.ts";
import { createThreadToolRegistry } from "./agent-runtime.ts";
import { SandboxSession } from "./sandbox-session.ts";
import type { ObjectStorePort } from "./storage.ts";
import { ThreadStore, type ThreadMeta } from "./thread-store.ts";
import type { ModelEndpointResult, ResolvedModelEndpoint } from "./user-runtime.ts";

/**
 * Operations whose result the caller needs immediately (a lease, a spend reservation, a denial).
 * They are sent directly and retried by the caller with the same `opId`; everything else is written
 * to the durable outbox first so a crash between "decided" and "told the User DO" loses nothing.
 */
const DIRECT_OPS = new Set<ThreadToUserOp["kind"]>([
  "acquire_lease",
  "renew_lease",
  "commit_checkpoint",
  "reserve_run",
  "model_manage",
  "thread_manage",
  "resource_update",
  "send_to_thread",
  "create_child_thread",
]);

const STREAM_BATCH_MS = 50;
/** Upper bound on a sub-agent's result relayed to its parent thread. */
const MAX_CHILD_REPORT_CHARS = 12_000;
const WATCHDOG_MS = 60_000;

export interface UserApi {
  applyThreadOp(op: ThreadToUserOp): Promise<ThreadToUserResult>;
  resolveSandboxTarget(sandboxId: string, generation?: number): Promise<(ExecutionTarget & { generation: number; access: MachineAccess | null }) | null>;
  inspectSheet(threadId:string,credentialId:string):Promise<unknown>;
  /** Decrypts one of the owner's model endpoints for a run; failures come back as values. */
  resolveModelEndpoint(endpointId: string): Promise<ModelEndpointResult<{ endpoint: ResolvedModelEndpoint }>>;
  getWorkspaceResources(threadId:string,resourceId?:string):Promise<import("../domain/workspace.ts").Resource[]>;
  getThreadResources(threadId: string): Promise<readonly import("../domain/resources.ts").ResourceAssociation[]>;
  getThreadMeta(threadId: string): Promise<{
    id: string;
    userId: string;
    title: string;
    model: string;
    effort: ReasoningEffort;
    section: string;
    reasonCode: string;
    parentThreadId?: string | null;
  } | null>;
}

/**
 * Everything the thread runtime needs from its host. The Cloudflare Durable Object, the local
 * development host and the simulation tests each supply these; the logic itself is identical.
 */
export interface ThreadRuntimePorts {
  readonly readMessages: (userId: string, threadId: string, offset: number, messageId?:string) => Promise<ReturnType<ThreadStore["recentMessages"]>>;
  readonly store: ThreadStore;
  readonly objects: ObjectStorePort;
  /** The owning user's authoritative object (typed operations in, tenant verification out). */
  readonly user: (userId: string) => UserApi;
  readonly connect: (target: ExecutionTarget, access: MachineAccess | null) => ExecutionPort;
  readonly ai: WorkersAiBinding;
  /** Replaces `fetch` for calls to users' model endpoints (tests). */
  readonly modelEndpointFetch?: typeof fetch;
  readonly github: (userId: string) => Promise<GitHubClient>;
  readonly broadcast: (message: SyncServerMessage) => void;
  /** Schedules (or clears, with null) the single wake-up the runtime needs. */
  readonly setAlarm: (atMs: number | null) => Promise<void>;
  /** Keeps the host alive for a long-running promise (Durable Object `waitUntil`). */
  readonly keepAlive: (promise: Promise<unknown>) => void;
  readonly config: {
    readonly defaultModel?: string;
    readonly maxAgentSteps?: number;
    readonly maxRunTokens?: number;
    readonly webhookSecret: string;
    readonly appOrigin: string;
  };
  readonly clock?: Clock;
}

interface RunNext {
  readonly runId: string;
  readonly effort?: ReasoningEffort;
  readonly model?: string;
}

// Keep explicit message overrides separate from cached defaults. The User DO resolves the
// current selection atomically with the reservation, including for already-open threads.
function nextRun(runId: string, text: string, effort?: ReasoningEffort): RunNext {
  const directives = parseMessageMentions(redactSecrets(text.trim()));
  return { runId, model: directives.model, effort: directives.effort ?? effort };
}

/**
 * The thread's whole behavior: conversation, agent loop, streaming, queue, execution history,
 * cancellation and crash recovery — and nothing relational: titles, hierarchy, resources,
 * lifecycle, billing and scheduling live in the User DO and are changed only through typed,
 * idempotent operations (`ThreadToUserOp`).
 *
 * Token deltas are broadcast in >=50 ms batches and are never written to SQLite; only completed
 * messages and tool-call milestones are persisted.
 */
export class ThreadRuntime {
  readonly #p: ThreadRuntimePorts;
  readonly #store: ThreadStore;
  readonly #clock: Clock;
  readonly #ids = createRandomIdGenerator();
  #session: SandboxSession | null = null;
  #runner: Promise<void> | null = null;
  #handoff: RunNext | null = null;
  #abort: AbortController | null = null;
  #holdDepth = 0;
  #held: SyncPatch[] = [];
  #flushing: Promise<void> | null = null;
  #crashed = false;
  /** Only the latest title request may rename the thread: an older answer arriving later is dropped. */
  #titleSeq = 0;

  constructor(ports: ThreadRuntimePorts) {
    this.#p = ports;
    this.#store = ports.store;
    this.#clock = ports.clock ?? systemClock;
  }

  /** The store's patch hook must call this: patches are held back while the User DO is being told. */
  emitPatch(patch: SyncPatch): void {
    if (this.#holdDepth > 0) this.#held.push(patch);
    else this.#p.broadcast({ type: "patch", patch });
  }

  /** A fresh process has no runner: any run still marked active belongs to a previous incarnation. */
  async recoverOnStart(): Promise<void> {
    if (!this.#store.getMeta()) return;
    this.#recover();
    // Tell the User DO right away (best effort); the outbox + alarm retry covers a failure here.
    await this.#flushOutbox().catch(() => undefined);
    await this.#armAlarm();
  }

  /**
   * Simulates process death (tests, fault injection): the runner stops and nothing in this
   * instance writes to storage or talks to the User DO again. Durable state is untouched.
   */
  crash(): void {
    this.#crashed = true;
    this.#abort?.abort();
  }

  /** Resolves when the active agent loop (if any) has finished. For tests and graceful drains. */
  async idle(): Promise<void> {
    while (this.#runner) await this.#runner;
  }

  get sandboxSession(): SandboxSession {
    return this.#getSession();
  }

  // ---------------------------------------------------------------------------
  // Entry points (RPC / HTTP / WebSocket all land here)
  // ---------------------------------------------------------------------------

  async getSnapshot(params: { userId: string; threadId: string }): Promise<SyncSnapshot> {
    await this.#ensureInit(params.userId, params.threadId);
    return this.#store.getSnapshot();
  }

  async pullSince(params: { userId: string; threadId: string; sinceRev: number }) {
    await this.#ensureInit(params.userId, params.threadId);
    return this.#store.pullSince(params.sinceRev);
  }

  /** Verifies tenancy (and initializes on first use). Throws for unknown or foreign threads. */
  async authorize(userId: string, threadId: string): Promise<void> {
    await this.#ensureInit(userId, threadId);
  }

  async executeMutation(params: {
    actorUserId: string;
    threadId: string;
    mutationId: string;
    name: string;
    input: unknown;
  }): Promise<{ deduplicated: boolean; patch: SyncPatch | null; result: Record<string, unknown> }> {
    const meta = await this.#ensureInit(params.actorUserId, params.threadId);
    if (!await this.#p.user(params.actorUserId).getThreadMeta(params.threadId)) throw new Error("Thread not found");
    // Wait for explicit regeneration so the UI knows when it finishes, even if the title is
    // unchanged. Do not hold transcript broadcasts while the model is answering.
    if (params.name === "regenerateThreadTitle") {
      const input = MUTATION_REGISTRY.regenerateThreadTitle.inputSchema.parse(params.input);
      this.#assertThread(meta, input.threadId);
      const key = `regen:${params.mutationId}`;
      if (this.#store.commandSeen(key)) return { deduplicated: true, patch: null, result: {} };
      try {
        await this.#generateTitle(key);
      } catch (err) {
        const reason = redactSecrets(err instanceof Error ? err.message : String(err));
        console.warn("thread title: regeneration failed", reason);
        // This is a completed title attempt, not a transport failure to replay indefinitely.
        return { deduplicated: false, patch: null, result: { error: `Couldn't regenerate the title: ${reason}` } };
      }
      if (!this.#crashed) this.#store.markCommandProcessed(key);
      return { deduplicated: false, patch: null, result: {} };
    }
    return this.#held$(async () => {
      switch (params.name) {
        case "sendMessage": {
          const input = MUTATION_REGISTRY.sendMessage.inputSchema.parse(params.input);
          this.#assertThread(meta, input.threadId);
          const out = this.#store.sendMessage({
            mutationId: params.mutationId,
            messageId: input.messageId,
            runId: input.runId,
            queuedId: input.queuedId,
            text: input.text,
            effort: input.effort,
            mode: input.mode,
            attachments: input.attachments,
          });
          if (!out.deduplicated && out.plan?.action === "started_run") {
            this.#startRunner(nextRun(out.plan.runId, input.text, input.effort));
          }
          await this.#flushOutbox();
          if (out.enqueuedOps.some((op) => op.kind === "set_title")) this.#titleInBackground(`auto:${params.mutationId}`);
          return { deduplicated: out.deduplicated, patch: out.patch, result: { plan: out.plan } };
        }
        case "interruptRun": {
          const input = MUTATION_REGISTRY.interruptRun.inputSchema.parse(params.input);
          this.#assertThread(meta, input.threadId);
          const out = this.#store.interrupt(params.mutationId);
          if (out.cancelledRunIds.length > 0) this.#abort?.abort();
          await this.#flushOutbox();
          return { deduplicated: false, patch: out.patch, result: { cancelled: out.cancelledRunIds } };
        }
        case "cancelQueuedCommand": {
          const input = MUTATION_REGISTRY.cancelQueuedCommand.inputSchema.parse(params.input);
          this.#assertThread(meta, input.threadId);
          const out = this.#store.cancelQueued(params.mutationId, input.queuedId);
          await this.#flushOutbox();
          return { deduplicated: false, patch: out.patch, result: { cancelled: out.cancelled } };
        }
        case "resolveApproval": {
          const input = MUTATION_REGISTRY.resolveApproval.inputSchema.parse(params.input);
          this.#assertThread(meta, input.threadId);
          const out = this.#store.resolveApproval(params.mutationId, input);
          await this.#flushOutbox();
          return { deduplicated: false, patch: out.patch, result: { runId: out.runId } };
        }
        default:
          throw new Error(`Mutation '${params.name}' is not a thread mutation`);
      }
    });
  }

  /** Delivery endpoint for the User DO's durable outbox. Idempotent by `opId`. */
  async applyCommand(params: { userId: string; command: unknown }): Promise<{ ok: true; duplicate: boolean }> {
    const command = UserToThreadCommandSchema.parse(params.command);
    await this.#ensureInit(params.userId, command.threadId);
    if (this.#store.commandSeen(command.opId)) return { ok: true, duplicate: true };
    await this.#held$(async () => {
      switch (command.kind) {
        case "deliver_message": {
          const out = this.#store.deliverMessage(command);
          if (!out.deduplicated && out.plan?.action === "started_run") {
            this.#startRunner(nextRun(out.plan.runId, command.text, command.effort));
          }
          if (out.enqueuedOps.some((op) => op.kind === "set_title")) this.#titleInBackground(`auto:${command.opId}`);
          break;
        }
        case "interrupt": {
          const out = this.#store.interrupt(`cmd:${command.opId}`);
          if (out.cancelledRunIds.length > 0) this.#abort?.abort();
          break;
        }
        case "import_legacy": {
          this.#store.importLegacyRows(command.table, command.rows);
          break;
        }
        case "lease_fenced": {
          const s = this.#store.getSandboxSession();
          if (s && s.sandboxId === command.sandboxId && s.generation <= command.generation) {
            this.#getSession().forget();
          }
          break;
        }
      }
      this.#store.markCommandProcessed(command.opId);
      await this.#flushOutbox();
    });
    return { ok: true, duplicate: false };
  }

  /** User-requested "checkpoint & sleep": checkpoint then release the compute. No effect on the conversation. */
  async sleepSandbox(params: { userId: string; threadId: string }): Promise<{ released: boolean }> {
    await this.#ensureInit(params.userId, params.threadId);
    if (this.#runner) return { released: false };
    const released = await this.#getSession().release("idle");
    await this.#flushOutbox();
    await this.#armAlarm();
    return { released };
  }

  /** Alarm: outbox retry, orphan watchdog, idle release. Never a poll or heartbeat. */
  async alarm(): Promise<void> {
    if (!this.#store.getMeta()) return;
    await this.#flushOutbox();
    if (!this.#runner && this.#store.hasActiveRun()) this.#recover();
    const s = this.#store.getSandboxSession();
    if (
      s &&
      !this.#runner &&
      this.#clock.now() - s.lastActivityMs >= s.idleReleaseMs &&
      s.releaseAttempts < MAX_OUTBOX_ATTEMPTS
    ) {
      await this.#getSession().release("idle");
      await this.#flushOutbox();
    }
    await this.#armAlarm();
  }

  /** WebSocket protocol shared by every host. */
  async handleSocketMessage(message: string, reply: (m: SyncServerMessage) => void): Promise<void> {
    if (message === "ping") {
      reply({ type: "pong", timestampMs: this.#clock.now() });
      return;
    }
    const meta = this.#store.getMeta();
    if (!meta) return;
    let parsed: { type?: string; sinceRev?: number; mutationId?: string; name?: string; input?: unknown };
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (parsed.type === "pull") {
      const res = this.#store.pullSince(parsed.sinceRev ?? 0);
      if (res.mode === "snapshot") reply({ type: "snapshot", snapshot: res.snapshot });
      else for (const patch of res.patches) reply({ type: "patch", patch });
    } else if (parsed.type === "mutate" && parsed.mutationId && parsed.name) {
      try {
        const out = await this.executeMutation({
          actorUserId: meta.ownerUserId,
          threadId: meta.threadId,
          mutationId: parsed.mutationId,
          name: parsed.name,
          input: parsed.input,
        });
        if (out.deduplicated && out.patch) reply({ type: "patch", patch: out.patch });
      } catch (err) {
        reply({ type: "mutation_rejected", mutationId: parsed.mutationId, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Initialization (tenant verification against the User DO, once)
  // ---------------------------------------------------------------------------

  async readMessages(userId: string, threadId: string, offset: number, messageId?:string) {
    await this.#ensureInit(userId, threadId);
    return this.#store.recentMessages(offset,messageId);
  }

  async #ensureInit(userId: string, threadId: string): Promise<ThreadMeta> {
    const existing = this.#store.getMeta();
    if (existing) {
      if (existing.ownerUserId !== userId || existing.threadId !== threadId) throw new Error("Thread tenant mismatch");
      return existing;
    }
    const authoritative = await this.#p.user(userId).getThreadMeta(threadId);
    if (!authoritative || authoritative.userId !== userId) throw new Error("Thread not found");
    return this.#store.initialize({
      threadId,
      ownerUserId: userId,
      title: authoritative.title,
      model: authoritative.model,
      effort: authoritative.effort,
    });
  }

  #assertThread(meta: ThreadMeta, threadId: string): void {
    if (meta.threadId !== threadId) throw new Error("Mutation addressed to a different thread");
  }

  // ---------------------------------------------------------------------------
  // Sandbox session
  // ---------------------------------------------------------------------------

  #getSession(): SandboxSession {
    if (this.#session) return this.#session;
    const meta = this.#store.getMeta()!;
    this.#session = new SandboxSession({
      userId: meta.ownerUserId,
      threadId: meta.threadId,
      store: this.#store,
      objects: this.#p.objects,
      callUser: (op) => this.#callUser(op),
      connect: this.#p.connect,
      resolveTarget: async (sandboxId, generation) => {
        const resolved = await this.#p.user(meta.ownerUserId).resolveSandboxTarget(sandboxId, generation);
        if (!resolved || resolved.generation !== generation) return null;
        const { access, generation: _generation, ...target } = resolved;
        return { target, access };
      },
      newId: (prefix) => this.#ids.next(prefix),
      clock: this.#clock,
      onEvent: (event) => {
        if (event.kind === "checkpointed") return;
        this.#store.upsertTimelineItem({
          id: `env_${event.kind}_${this.#clock.now()}`,
          kind: event.kind === "recovered" ? "recovery" : "checkpoint",
          title: event.kind === "restored" ? "Workspace restored" : event.kind === "recovered" ? "Recovered" : "Workspace saved",
          status: "completed",
          summary: event.detail,
        });
      },
    });
    return this.#session;
  }

  // ---------------------------------------------------------------------------
  // Durable delivery to the User DO
  // ---------------------------------------------------------------------------

  async #callUser(op: ThreadToUserOp): Promise<ThreadToUserResult> {
    if (this.#crashed) throw new Error("Thread runtime has crashed");
    const meta = this.#store.getMeta();
    if (!meta) throw new Error("Thread is not initialized");
    const user = this.#p.user(meta.ownerUserId);
    if (DIRECT_OPS.has(op.kind)) return user.applyThreadOp(op);
    this.#store.enqueueOp(op);
    try {
      const res = await user.applyThreadOp(op);
      this.#store.settleOp(op.opId, true);
      return res;
    } catch {
      this.#store.settleOp(op.opId, false);
      await this.#armAlarm();
      return { status: "ok" };
    }
  }

  /** Delivers due outbox entries in order; stops at the first failure so ordering is preserved. */
  #flushOutbox(): Promise<void> {
    if (this.#flushing || this.#crashed) return this.#flushing ?? Promise.resolve();
    const meta = this.#store.getMeta();
    if (!meta) return Promise.resolve();
    const user = this.#p.user(meta.ownerUserId);
    this.#flushing = (async () => {
      await null; // start asynchronously so the assignment below always precedes the cleanup in `finally`
      try {
        for (let guard = 0; guard < 8; guard++) {
          const due = this.#store.dueOps(25);
          if (due.length === 0) return;
          for (const op of due) {
            try {
              await user.applyThreadOp(op);
              this.#store.settleOp(op.opId, true);
            } catch {
              this.#store.settleOp(op.opId, false);
              return;
            }
          }
        }
      } finally {
        // Synchronous with the last due-check: no window where a new op sees a finished flush as in flight.
        this.#flushing = null;
      }
    })();
    return this.#flushing;
  }

  // ---------------------------------------------------------------------------
  // Agent runner
  // ---------------------------------------------------------------------------

  #recover(): void {
    const { failed, next } = this.#store.recoverOrphanedRuns();
    // A run interrupted by a restart never reported its usage; settle with zero so the User DO releases
    // the run's budget reservation (same opId as the normal path, so a late duplicate is a no-op).
    const meta = this.#store.getMeta();
    if (meta) {
      for (const runId of failed) {
        this.#store.enqueueOp({
          kind: "settle_run",
          opId: `settle:${runId}`,
          threadId: meta.threadId,
          runId,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          stepsExecuted: 0,
        });
      }
    }
    if (next) this.#startRunner(nextRun(next.runId, next.text, next.effort));
  }

  #startRunner(first: RunNext): void {
    if (this.#runner) {
      // The active loop picks queued runs itself. A run started while the loop is winding down
      // (its last run already finished, post-turn work still in flight) is handed over explicitly,
      // otherwise it would stay "running" with no runner until the watchdog fails it.
      this.#handoff = first;
      return;
    }
    const loop = (async () => {
      let current: RunNext | null = first;
      while (current) {
        current = await this.#runOne(current);
        if (!current && this.#handoff && !this.#crashed) {
          current = this.#handoff;
          this.#handoff = null;
        }
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        this.#runner = null;
        this.#abort = null;
        // A hand-off that raced the loop's exit (between its last check and this cleanup).
        const pending = this.#handoff;
        this.#handoff = null;
        if (pending && !this.#crashed) this.#startRunner(pending);
        else void this.#armAlarm();
      });
    this.#runner = loop;
    this.#p.keepAlive(loop);
  }

  async #runOne(run: RunNext): Promise<RunNext | null> {
    const meta = this.#store.getMeta()!;
    const abort = new AbortController();
    this.#abort = abort;
    let effort = run.effort ?? meta.effort;
    let model = run.model || meta.model || this.#p.config.defaultModel || DEFAULT_WORKERS_AI_MODEL;
    const maxSteps = this.#p.config.maxAgentSteps ?? WORKERS_AI_RUN_LIMITS.maxStepsPerRun;
    const maxTokens = this.#p.config.maxRunTokens ?? WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun;
    const runStartedAtMs = this.#clock.now();

    // Spend is reserved by the User DO BEFORE any inference; the agent cannot influence this decision.
    let denied: { code: string; message: string } | null = null;
    try {
      const res = await this.#callUser({
        kind: "reserve_run",
        opId: `reserve:${run.runId}`,
        threadId: meta.threadId,
        runId: run.runId,
        model: run.model,
        maxTokens,
      });
      if (res.status === "denied") denied = { code: res.code, message: res.message };
      if (res.status === "ok" && typeof res.value?.model === "string") {
        model = res.value.model;
        const level = res.value.effort;
        if (level === "low" || level === "medium" || level === "high" || level === "xhigh") {
          effort = run.effort ?? level;
          const cached = this.#store.getMeta();
          if (cached && (cached.model !== model || cached.effort !== level)) {
            this.#store.cacheUserMeta({ title: cached.title, model, effort: level });
          }
        }
      }
    } catch {
      denied = { code: "CONTROL_PLANE_UNAVAILABLE", message: "Could not reserve spend with the control plane. Try again shortly." };
    }
    if (denied) return this.#finish(run.runId, { status: "failed", errorCode: denied.code, errorMessage: denied.message });

    // A model on the user's own endpoint: decrypt its key for this run only, and never fall back to
    // Workers AI (that would bill this deployment and send the conversation somewhere else).
    const model$ = await this.#modelFor(meta.ownerUserId, model);
    const preflightFailure = model$.ok ? null : { code: model$.code, message: model$.message };
    const { ai, provider, fallbackModels } = model$.ok ? model$ : { ai: this.#p.ai, provider: undefined, fallbackModels: undefined };

    const usage = { input: 0, cached: 0, output: 0 };
    // Per serving model: a run that falls back to another model is billed at that model's price.
    const usageByModel = new Map<string, { inputTokens: number; cachedInputTokens: number; outputTokens: number }>();
    const assistantMessageId = `assistant_${run.runId}_main`;
    const createdAtMs = this.#clock.now();
    let accumulated = "";
    let lastBroadcastAt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sendDelta = (streaming: boolean) => {
      lastBroadcastAt = this.#clock.now();
      this.#p.broadcast({
        type: "stream_delta",
        threadId: meta.threadId,
        messageId: assistantMessageId,
        runId: run.runId,
        text: accumulated,
        streaming,
        createdAtMs,
      });
    };

    const session = this.#getSession();
    const published = new Set<string>();
    const registry = createThreadToolRegistry({
      onPublished: id => published.add(id),
      userId: meta.ownerUserId,
      threadId: meta.threadId,
      session,
      objects: this.#p.objects,
      callUser: (op) => this.#callUser(op),
      inspectSheet: credentialId => this.#p.user(meta.ownerUserId).inspectSheet(meta.threadId,credentialId),
      queryResources: async (query, targetThreadId) => {
        const target = query.reference ? referenceTarget(query.reference) : undefined;
        const id = target?.threadId ?? targetThreadId ?? meta.threadId;
        const user = this.#p.user(meta.ownerUserId);
        if ((await user.getThreadMeta(id))?.userId !== meta.ownerUserId) throw new Error("Unknown thread");
        const nodes = await user.getWorkspaceResources(id,target?.kind === "attachment" ? target.id : undefined);
        const messageId = target?.kind === "message" ? target.id : undefined;
        const messages = messageId || query.type === "message" || query.depth
          ? id === meta.threadId ? this.#store.recentMessages(0,messageId)
            : await this.#p.readMessages(meta.ownerUserId,id,0,messageId)
          : [];
        const workspace = new Workspace(nodes,id,messages.map(m=>({...m,text:m.content})));
        return workspace.query(query).map(node => ({...node, relationships:node.relationships.slice(0,50),
          relationshipCount:node.relationships.length}));
      },
      resources: async (id = meta.threadId) => {
        const user = this.#p.user(meta.ownerUserId);
        if (id !== meta.threadId && (await user.getThreadMeta(id))?.userId !== meta.ownerUserId) throw new Error("Unknown thread");
        return user.getThreadResources(id);
      },
      threadStatus: async (threadId, includeMessages, offset = 0) => {
        const target = await this.#p.user(meta.ownerUserId).getThreadMeta(threadId);
        if (target?.userId !== meta.ownerUserId) return { threadId, status: "not_found" as const };
        const messages = !includeMessages ? undefined : threadId === meta.threadId
          ? this.#store.recentMessages(offset)
          : await this.#p.readMessages(meta.ownerUserId, threadId, offset);
        return { threadId, title: target.title, parentThreadId: target.parentThreadId, model: target.model,
          section: target.section, statusLabel: target.reasonCode, messages };
      },
      github: () => this.#p.github(meta.ownerUserId),
      newId: (prefix) => this.#ids.next(prefix),
      now: () => this.#clock.now(),
      webhookSecret: this.#p.config.webhookSecret,
      appOrigin: this.#p.config.appOrigin,
    });

    let result: Awaited<ReturnType<typeof runWorkersAiAgentTurn>>;
    try {
      if (preflightFailure) throw Object.assign(new Error(preflightFailure.message), { code: preflightFailure.code });
      result = await runWorkersAiAgentTurn({
        ai,
        provider,
        fallbackModels,
        model,
        threadId: meta.threadId,
        effort,
        history: this.#store.history(),
        toolRegistry: registry,
        toolContext: { actorUserId: meta.ownerUserId, threadId: meta.threadId, threadOwnerUserId: meta.ownerUserId },
        checkQuota: (stepIndex, runTokensUsed): QuotaDecision => {
          if (stepIndex >= maxSteps) {
            return { allowed: false, code: "MAX_STEPS_EXCEEDED", message: `Run reached its ${maxSteps}-step limit.` };
          }
          if (runTokensUsed >= maxTokens) {
            return { allowed: false, code: "RUN_TOKEN_BUDGET_EXCEEDED", message: `Run reached its ${maxTokens}-token budget.` };
          }
          return { allowed: true };
        },
        signal: abort.signal,
        maxSteps,
        onTextDelta: (delta) => {
          accumulated += delta;
          const wait = STREAM_BATCH_MS - (this.#clock.now() - lastBroadcastAt);
          if (wait <= 0) sendDelta(true);
          else if (timer === null) {
            timer = setTimeout(() => {
              timer = null;
              sendDelta(true);
            }, wait);
          }
        },
        onStepEvent: (ev) => {
          if (ev.kind === "compacted") return;
          if (ev.kind === "retrying") {
            this.#store.upsertTimelineItem({
              id: `ai_${run.runId}_${ev.callId ?? "retry"}`,
              runId: run.runId,
              kind: "recovery",
              title: `${provider?.label ?? "Workers AI"} busy`,
              status: ev.ok === undefined ? "running" : ev.ok ? "completed" : "failed",
              summary: ev.summary,
            });
            return;
          }
          this.#store.upsertTimelineItem({
            id: `tool_${run.runId}_${ev.callId ?? this.#clock.now()}`,
            runId: run.runId,
            kind: "tool_call",
            title: ev.toolName ?? "Tool",
            status: ev.kind === "tool_start" ? "running" : ev.ok ? "completed" : "failed",
            summary: ev.summary,
            output: ev.kind === "tool_end" ? ev.output : undefined,
          });
        },
        onUsageStep: (u, servedBy) => {
          usage.input += u.inputTokens;
          usage.cached += u.cachedInputTokens;
          usage.output += u.outputTokens;
          const m = usageByModel.get(servedBy) ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
          m.inputTokens += u.inputTokens;
          m.cachedInputTokens += u.cachedInputTokens;
          m.outputTokens += u.outputTokens;
          usageByModel.set(servedBy, m);
        },
      });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      result = {
        status: "failed",
        finalText: "",
        stepsExecuted: 0,
        compacted: false,
        usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
        errorCode: typeof code === "string" ? code : (provider?.errorCode ?? "WORKERS_AI_ERROR"),
        errorMessage: redactSecrets(err instanceof Error ? err.message : String(err)),
      };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    if (this.#crashed) return null;
    if (abort.signal.aborted) result = { ...result, status: "cancelled" };

    // Usage settles the reservation (durable, idempotent), whatever the outcome.
    const elapsedSec = Math.max(0.05, (this.#clock.now() - runStartedAtMs) / 1000);
    const doDurationGbSec = Math.round(elapsedSec * 0.128 * 1_000_000) / 1_000_000;
    this.#store.enqueueOp({
      kind: "settle_run",
      opId: `settle:${run.runId}`,
      threadId: meta.threadId,
      runId: run.runId,
      model,
      usageByModel:
        usageByModel.size > 1 || (usageByModel.size === 1 && !usageByModel.has(model))
          ? [...usageByModel].map(([m, u]) => ({ model: m, ...u }))
          : undefined,
      stepsExecuted: result.stepsExecuted,
      inputTokens: usage.input,
      cachedInputTokens: usage.cached,
      outputTokens: usage.output,
      doRequests: 1 + result.stepsExecuted,
      doDurationGbSec,
      doSqliteRowsWritten: 4 + result.stepsExecuted * 2,
      doSqliteRowsRead: 10 + result.stepsExecuted * 4,
    });

    let next: RunNext | null = null;
    await this.#held$(async () => {
      if (result.status === "completed") {
        this.#store.appendAssistantMessage({
          runId: run.runId,
          messageId: assistantMessageId,
          text: result.finalText || accumulated || "Done.",
          resourceIds: [...published],
        });
        next = this.#finishNow(run.runId, { status: "completed" });
      } else if (result.status === "cancelled") {
        this.#store.finishRun({ runId: run.runId, status: "cancelled" });
      } else if (result.status === "quota_exceeded" && result.wrappedUp) {
        // A run paused at its step/token limit that reported its progress is a reply, not a failure:
        // the report says what was done and that "continue" resumes.
        this.#store.appendAssistantMessage({
          runId: run.runId,
          messageId: assistantMessageId,
          text: result.finalText,
          resourceIds: [...published],
        });
        next = this.#finishNow(run.runId, { status: "completed" });
      } else {
        // What the agent said in steps that finished (and what it published) stays visible next to
        // the error. Text from a stream that broke mid-answer is not kept: it would read as a reply.
        const said = result.finalText.trim();
        if (said || published.size > 0) {
          this.#store.appendAssistantMessage({
            runId: run.runId,
            messageId: assistantMessageId,
            text: said || "Published files before the run stopped.",
            resourceIds: [...published],
          });
        }
        next = this.#finishNow(run.runId, {
          status: "failed",
          errorCode: result.errorCode ?? (result.status === "quota_exceeded" ? "RUN_TOKEN_BUDGET_EXCEEDED" : (provider?.errorCode ?? "WORKERS_AI_ERROR")),
          errorMessage: result.errorMessage ?? `${provider?.label ?? "Workers AI"} execution failed`,
        });
      }
      await this.#flushOutbox();
    });

    // Persist workspace state at the end of the turn (no-op for threads that never executed anything).
    if (session.hasSession()) {
      await session.checkpointIfDirty().catch(() => undefined);
      await this.#flushOutbox();
    }

    if (result.status !== "cancelled") {
      await this.#reportToParent(
        run.runId,
        result.status === "completed"
          ? { ok: true, text: result.finalText || accumulated || "Done." }
          : { ok: false, text: result.errorMessage ?? "The sub-agent run failed." },
      );
    }
    return next;
  }

  /**
   * Sub-agents: a child thread relays the outcome of every finished run back to the thread that
   * spawned it (durably, through the outbox), so the parent agent continues with the result.
   */
  async #reportToParent(runId: string, outcome: { ok: boolean; text: string }): Promise<void> {
    const meta = this.#store.getMeta();
    if (!meta || this.#crashed) return;
    let authoritative: Awaited<ReturnType<UserApi["getThreadMeta"]>> = null;
    try {
      authoritative = await this.#p.user(meta.ownerUserId).getThreadMeta(meta.threadId);
    } catch {
      return;
    }
    const parentThreadId = authoritative?.parentThreadId;
    if (!parentThreadId) return;
    const body =
      outcome.text.length > MAX_CHILD_REPORT_CHARS
        ? `${outcome.text.slice(0, MAX_CHILD_REPORT_CHARS)}…[truncated]`
        : outcome.text;
    const title = authoritative?.title ?? meta.title;
    this.#store.enqueueOp({
      kind: "send_to_thread",
      opId: `child_report:${runId}`,
      fromThreadId: meta.threadId,
      targetThreadId: parentThreadId,
      origin: "child_thread",
      text: `<sub_agent_result thread_id="${meta.threadId}" title="${title.replace(/"/g, "'")}" status="${outcome.ok ? "completed" : "failed"}">\n${body}\n</sub_agent_result>`,
    });
    await this.#flushOutbox();
  }

  #finishNow(runId: string, outcome: { status: "completed" | "failed"; errorCode?: string; errorMessage?: string }): RunNext | null {
    const out = this.#store.finishRun({ runId, ...outcome });
    return out.next ? nextRun(out.next.runId, out.next.text, out.next.effort) : null;
  }

  async #finish(runId: string, outcome: { status: "failed"; errorCode: string; errorMessage: string }): Promise<RunNext | null> {
    let next: RunNext | null = null;
    await this.#held$(async () => {
      next = this.#finishNow(runId, outcome);
      await this.#flushOutbox();
    });
    return next;
  }

  // ---------------------------------------------------------------------------
  // Patch hold + alarm
  // ---------------------------------------------------------------------------

  /**
   * Has the model title the thread from its conversation so far, without holding up the caller.
   * The first message's opening line stays the title until then, and stays if the model fails.
   */
  #titleInBackground(key: string): void {
    this.#p.keepAlive(this.#generateTitle(key).catch((err) => {
      console.warn("thread title: generation failed", err instanceof Error ? err.message : String(err));
    }));
  }

  /**
   * The binding a model runs on: Workers AI, or the owner's endpoint for `endpoint:<id>/<model>`.
   * Failures (endpoint removed, key unreadable, owner unreachable) come back with a code and a fix.
   */
  async #modelFor(
    ownerUserId: string,
    model: string,
  ): Promise<
    | { ok: true; ai: WorkersAiBinding; provider?: ModelProvider; fallbackModels?: readonly string[] }
    | { ok: false; code: string; message: string }
  > {
    const ref = parseEndpointModelRef(model);
    if (!ref) return { ok: true, ai: this.#p.ai };
    let resolved: Awaited<ReturnType<UserApi["resolveModelEndpoint"]>>;
    try {
      resolved = await this.#p.user(ownerUserId).resolveModelEndpoint(ref.endpointId);
    } catch {
      return { ok: false, code: "CONTROL_PLANE_UNAVAILABLE", message: "Could not load this thread's model endpoint. Try again shortly." };
    }
    if (!resolved.ok) return { ok: false, code: resolved.code ?? "MODEL_ENDPOINT_ERROR", message: resolved.error };
    const { baseUrl, apiKey } = resolved.endpoint;
    return {
      ok: true,
      ai: createModelEndpointBinding({ baseUrl, apiKey, fetch: this.#p.modelEndpointFetch }),
      provider: { label: endpointHost(baseUrl), errorCode: "MODEL_ENDPOINT_ERROR" },
      fallbackModels: [],
    };
  }

  async #generateTitle(key: string): Promise<void> {
    const seq = ++this.#titleSeq;
    const meta = this.#store.getMeta();
    if (!meta) return;
    // A thread on the user's own endpoint is titled by that endpoint too; Workers AI never sees it.
    const target = await this.#modelFor(meta.ownerUserId, meta.model);
    if (!target.ok) throw new Error(target.message);
    const title = target.provider
      ? await generateThreadTitle({ ai: target.ai, model: meta.model, conversation: this.#store.history(20), plainText: true })
      : await generateThreadTitle({
          ai: this.#p.ai,
          model: this.#p.config.defaultModel,
          conversation: this.#store.history(20),
          threadId: meta.threadId,
        });
    if (this.#crashed || seq !== this.#titleSeq) return;
    if (!title) throw new Error("The model returned an empty title. Please try again.");
    if (title === this.#store.getMeta()?.title) return;
    await this.#held$(async () => {
      this.#store.setTitle(title, `title:${meta.threadId}:${key}`);
      await this.#flushOutbox();
      await this.#armAlarm();
    });
  }

  /** Holds patch broadcast while the User DO is told, so clients see both sources move together. */
  async #held$<T>(fn: () => Promise<T>): Promise<T> {
    this.#holdDepth++;
    try {
      return await fn();
    } finally {
      if (--this.#holdDepth === 0) {
        for (const patch of this.#held.splice(0)) this.#p.broadcast({ type: "patch", patch });
      }
    }
  }

  async #armAlarm(): Promise<void> {
    if (!this.#store.getMeta()) return;
    const now = this.#clock.now();
    let at = this.#store.nextAlarmAtMs(this.#runner !== null);
    const s = this.#store.getSandboxSession();
    if (s && s.releaseAttempts > 0 && this.#runner === null) {
      // Back off after a failed release rather than spinning; the lease TTL bounds the cost meanwhile.
      const retryAt = now + outboxBackoffMs(s.releaseAttempts);
      at = at === null ? retryAt : Math.max(at, retryAt);
    }
    if (at === null) return this.#p.setAlarm(null);
    // While a run is active the watchdog fires within a minute even with no other work pending.
    return this.#p.setAlarm(Math.max(at, now + (this.#runner ? WATCHDOG_MS : 0)));
  }
}
