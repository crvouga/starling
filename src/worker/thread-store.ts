import { DEFAULT_WORKERS_AI_MODEL } from "../domain/ai-config.ts";
import { outboxBackoffMs, type ThreadToUserOp, type UserToThreadCommand } from "../domain/ops.ts";
import { redactSecrets } from "../domain/security.ts";
import {
  createRandomIdGenerator,
  systemClock,
  type Clock,
  type IdGenerator,
  type ReasoningEffort,
} from "../domain/types.ts";
import { findQueuedMessageId, interpretUserMessage, MUTATION_REGISTRY } from "../sync/mutations.ts";
import {
  ensureMessageAttribution,
  REPLICATED_TABLE_SCHEMAS,
  sanitizeRowForReplication,
  SYNC_SCHEMA_VERSION,
  THREAD_SOURCE_DDL,
  THREAD_SOURCE_TABLES,
  threadSource,
  type SyncPatch,
  type SyncRowOp,
  type SyncSnapshot,
  type ThreadSourceTable,
} from "../sync/schema.ts";
import type { SqlStoragePort } from "./storage.ts";

type Row = Record<string, unknown>;

const THREAD_PRIVATE_DDL = `
  CREATE TABLE IF NOT EXISTS thread_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    thread_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    model TEXT NOT NULL,
    effort TEXT NOT NULL,
    state_seq INTEGER NOT NULL DEFAULT 0,
    verified INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS thread_outbox (
    op_id TEXT PRIMARY KEY,
    op_json TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at_ms INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_thread_outbox_due ON thread_outbox(next_attempt_at_ms);
  CREATE TABLE IF NOT EXISTS thread_processed_commands (
    op_id TEXT PRIMARY KEY,
    processed_at_ms INTEGER NOT NULL
  );
  -- At most one logical sandbox session per thread; lease generation is the fencing token.
  CREATE TABLE IF NOT EXISTS thread_sandbox_session (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    sandbox_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    lease_expires_at_ms INTEGER NOT NULL,
    last_activity_ms INTEGER NOT NULL,
    idle_release_ms INTEGER NOT NULL,
    dirty INTEGER NOT NULL DEFAULT 0,
    release_attempts INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS _server_revisions (
    rev INTEGER PRIMARY KEY AUTOINCREMENT,
    mutation_id TEXT,
    ops_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _server_processed_mutations (
    mutation_id TEXT PRIMARY KEY,
    rev INTEGER NOT NULL,
    result_json TEXT NOT NULL,
    processed_at_ms INTEGER NOT NULL
  );
`;

const MAX_RETAINED_REVISIONS = 300;
const DEFAULT_SNAPSHOT_MESSAGES = 200;
const MAX_TIMELINE_OUTPUT_CHARS = 8_000;
const RUN_ACTIVE_SQL = "('running', 'queued', 'waiting_approval', 'waiting_input')";

export interface ThreadMeta {
  readonly threadId: string;
  readonly ownerUserId: string;
  readonly title: string;
  readonly model: string;
  readonly effort: ReasoningEffort;
  readonly verified: boolean;
}

export type SendPlan =
  | { readonly action: "started_run"; readonly runId: string; readonly effort: ReasoningEffort; readonly model: string }
  | { readonly action: "queued" }
  | { readonly action: "steered"; readonly runId: string };

export interface SendOutcome {
  readonly deduplicated: boolean;
  readonly patch: SyncPatch | null;
  readonly plan: SendPlan | null;
  /** Typed operations the Thread DO must deliver to the User DO (already enqueued durably). */
  readonly enqueuedOps: readonly ThreadToUserOp[];
}

export interface TimelineInput {
  readonly id: string;
  readonly runId?: string;
  readonly kind: "reasoning" | "command_execution" | "file_change" | "tool_call" | "resource_event" | "checkpoint" | "recovery" | "error";
  readonly title: string;
  readonly status: "running" | "completed" | "failed" | "waiting_approval";
  readonly summary?: string;
  readonly output?: string;
  readonly resourceId?: string;
}

/**
 * Per-thread SQLite store backing the Thread Durable Object: conversation history, runs, queue,
 * tool-call timeline, a durable outbox of typed operations for the User DO, and the sandbox
 * session. It holds NO relational application metadata (titles, hierarchy, resources, lifecycle,
 * billing) as independently mutable state — those live in the User DO and are only mirrored here
 * as read-only cache (title/model/effort) needed to run the agent.
 *
 * Change tracking is explicit (touched primary keys), so streaming/agent activity never scans
 * whole tables and token deltas never touch SQLite at all.
 */
export class ThreadStore {
  readonly #sql: SqlStoragePort;
  readonly #clock: Clock;
  readonly #ids: IdGenerator;
  readonly #onPatch: ((patch: SyncPatch) => void) | undefined;
  readonly #touched = new Map<ThreadSourceTable, Set<string>>();

  constructor(
    sql: SqlStoragePort,
    options?: { clock?: Clock; ids?: IdGenerator; onPatch?: (patch: SyncPatch) => void },
  ) {
    this.#sql = sql;
    this.#clock = options?.clock ?? systemClock;
    this.#ids = options?.ids ?? createRandomIdGenerator();
    this.#onPatch = options?.onPatch;
    this.#sql.exec(THREAD_SOURCE_DDL);
    ensureMessageAttribution(this.#sql);
    this.#sql.exec(THREAD_PRIVATE_DDL);
  }

  // ===========================================================================
  // Identity
  // ===========================================================================

  initialize(params: {
    threadId: string;
    ownerUserId: string;
    title: string;
    model: string;
    effort: ReasoningEffort;
  }): ThreadMeta {
    const existing = this.getMeta();
    if (existing) {
      if (existing.ownerUserId !== params.ownerUserId || existing.threadId !== params.threadId) {
        throw new Error("Thread tenant mismatch");
      }
      return existing;
    }
    this.#sql.exec(
      "INSERT INTO thread_meta (id, thread_id, owner_user_id, title, model, effort, verified) VALUES (1, ?, ?, ?, ?, ?, 1)",
      params.threadId,
      params.ownerUserId,
      params.title,
      params.model,
      params.effort,
    );
    return this.getMeta()!;
  }

  getMeta(): ThreadMeta | null {
    const r = this.#sql
      .exec<{
        thread_id: string;
        owner_user_id: string;
        title: string;
        model: string;
        effort: ReasoningEffort;
        verified: number;
      }>("SELECT thread_id, owner_user_id, title, model, effort, verified FROM thread_meta WHERE id = 1")
      .toArray()[0];
    return r
      ? {
          threadId: r.thread_id,
          ownerUserId: r.owner_user_id,
          title: r.title,
          model: r.model,
          effort: r.effort,
          verified: r.verified === 1,
        }
      : null;
  }

  /** Refreshes the read-only mirror of user-owned metadata (never authoritative here). */
  cacheUserMeta(meta: { title: string; model: string; effort: ReasoningEffort }): void {
    this.#sql.exec("UPDATE thread_meta SET title = ?, model = ?, effort = ? WHERE id = 1", meta.title, meta.model, meta.effort);
  }

  // ===========================================================================
  // Revisioned change log
  // ===========================================================================

  getCurrentRev(): number {
    return (
      this.#sql.exec<{ m: number | null }>("SELECT MAX(rev) AS m FROM _server_revisions").toArray()[0]?.m ?? 0
    );
  }

  #touch(table: ThreadSourceTable, pk: string): void {
    let set = this.#touched.get(table);
    if (!set) this.#touched.set(table, (set = new Set()));
    set.add(pk);
  }

  #commit<T>(ackedMutationId: string | undefined, fn: () => T): { value: T; patch: SyncPatch | null } {
    this.#touched.clear();
    const value = fn();
    const ops: SyncRowOp[] = [];
    for (const [table, pks] of this.#touched) {
      const pkCol = REPLICATED_TABLE_SCHEMAS[table].pkColumn;
      for (const pk of pks) {
        const row = this.#sql.exec<Row>(`SELECT * FROM ${table} WHERE ${pkCol} = ?`, pk).toArray()[0];
        ops.push(
          row
            ? { table, op: "upsert", pk, row: sanitizeRowForReplication(table, row) }
            : { table, op: "delete", pk },
        );
      }
    }
    this.#touched.clear();
    if (ops.length === 0 && !ackedMutationId) return { value, patch: null };
    const nowMs = this.#clock.now();
    this.#sql.exec(
      "INSERT INTO _server_revisions (mutation_id, ops_json, created_at_ms) VALUES (?, ?, ?)",
      ackedMutationId ?? null,
      JSON.stringify(ops),
      nowMs,
    );
    const rev = this.getCurrentRev();
    if (rev > MAX_RETAINED_REVISIONS) {
      this.#sql.exec("DELETE FROM _server_revisions WHERE rev <= ?", rev - MAX_RETAINED_REVISIONS);
    }
    const patch: SyncPatch = {
      source: threadSource(this.getMeta()?.threadId ?? ""),
      rev,
      ops,
      ackedMutationId,
      createdAtMs: nowMs,
    };
    this.#onPatch?.(patch);
    return { value, patch };
  }

  getSnapshot(maxMessages = DEFAULT_SNAPSHOT_MESSAGES): SyncSnapshot {
    const meta = this.getMeta();
    const total =
      this.#sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM messages").toArray()[0]?.c ?? 0;
    const messages = this.#sql
      .exec<Row>("SELECT * FROM (SELECT * FROM messages ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC", maxMessages)
      .toArray();
    const tables: SyncSnapshot["tables"] = {};
    for (const table of THREAD_SOURCE_TABLES) {
      const rows = table === "messages" ? messages : this.#sql.exec<Row>(`SELECT * FROM ${table}`).toArray();
      tables[table] = rows.map((r) => sanitizeRowForReplication(table, r));
    }
    return {
      source: threadSource(meta?.threadId ?? ""),
      schemaVersion: SYNC_SCHEMA_VERSION,
      userId: meta?.ownerUserId ?? "",
      rev: this.getCurrentRev(),
      bounded: total > messages.length,
      tables,
    };
  }

  pullSince(sinceRev: number):
    | { readonly mode: "patches"; readonly currentRev: number; readonly patches: SyncPatch[] }
    | { readonly mode: "snapshot"; readonly snapshot: SyncSnapshot } {
    const currentRev = this.getCurrentRev();
    if (sinceRev < 0 || sinceRev > currentRev) return { mode: "snapshot", snapshot: this.getSnapshot() };
    if (sinceRev === currentRev) return { mode: "patches", currentRev, patches: [] };
    const minRetained =
      this.#sql.exec<{ m: number | null }>("SELECT MIN(rev) AS m FROM _server_revisions").toArray()[0]?.m ?? null;
    if (minRetained === null || sinceRev + 1 < minRetained) {
      return { mode: "snapshot", snapshot: this.getSnapshot() };
    }
    const source = threadSource(this.getMeta()?.threadId ?? "");
    const rows = this.#sql
      .exec<{ rev: number; mutation_id: string | null; ops_json: string; created_at_ms: number }>(
        "SELECT rev, mutation_id, ops_json, created_at_ms FROM _server_revisions WHERE rev > ? ORDER BY rev ASC",
        sinceRev,
      )
      .toArray();
    return {
      mode: "patches",
      currentRev,
      patches: rows.map((r) => ({
        source,
        rev: r.rev,
        ops: JSON.parse(r.ops_json) as SyncRowOp[],
        ackedMutationId: r.mutation_id ?? undefined,
        createdAtMs: r.created_at_ms,
      })),
    };
  }

  // ===========================================================================
  // Conversation: user messages, queue, steering
  // ===========================================================================

  #nextSeq(table: ThreadSourceTable): number {
    return (this.#sql.exec<{ m: number | null }>(`SELECT MAX(seq) AS m FROM ${table}`).toArray()[0]?.m ?? 0) + 1;
  }

  #activeRun(): { id: string; status: string } | null {
    return (
      this.#sql
        .exec<{ id: string; status: string }>(
          `SELECT id, status FROM runs WHERE status IN ${RUN_ACTIVE_SQL} ORDER BY seq DESC LIMIT 1`,
        )
        .toArray()[0] ?? null
    );
  }

  hasActiveRun(): boolean {
    return this.#activeRun() !== null;
  }

  /**
   * Appends a user (or delivered) message and decides run/queue/steer in ONE transaction. User-owned
   * side effects (title, mentioned resources, spending reservation, state report) are enqueued
   * durably for the User DO; nothing here mutates relational metadata directly.
   */
  sendMessage(params: {
    mutationId: string;
    messageId: string;
    runId?: string;
    queuedId?: string;
    text: string;
    effort?: ReasoningEffort;
    mode?: "send" | "queue" | "steer";
    attachments?: unknown;
    delivery?: Pick<Extract<UserToThreadCommand, { kind: "deliver_message" }>, "origin" | "fromThreadId">;
  }): SendOutcome {
    const meta = this.getMeta();
    if (!meta) throw new Error("Thread is not initialized");

    const prior = this.#sql
      .exec<{ rev: number; result_json: string }>(
        "SELECT rev, result_json FROM _server_processed_mutations WHERE mutation_id = ?",
        params.mutationId,
      )
      .toArray()[0];
    if (prior) {
      return {
        deduplicated: true,
        patch: this.#patchAtRev(prior.rev),
        plan: (JSON.parse(prior.result_json) as { plan: SendPlan | null }).plan,
        enqueuedOps: [],
      };
    }

    const nowMs = this.#clock.now();
    const parsed = interpretUserMessage({
      text: params.text,
      effort: params.effort ?? meta.effort,
      model: meta.model,
      nowMs,
    });
    const ops: ThreadToUserOp[] = [];
    let plan: SendPlan | null = null;

    const { patch } = this.#commit(params.mutationId, () => {
      const active = this.#activeRun();
      const newRunId = params.runId ?? `run_${params.mutationId}`;
      const messageRunId = active && params.mode === "steer" ? active.id
        : active || params.mode === "queue" ? null : newRunId;
      this.#sql.exec(
        `INSERT OR REPLACE INTO messages (
          id, thread_id, seq, role, text, run_id, streaming, attachments_json, inline_resource_ids_json, created_at_ms,
          origin, from_thread_id
        ) VALUES (?, ?, ?, 'user', ?, ?, 0, ?, ?, ?, ?, ?)`,
        params.messageId,
        meta.threadId,
        this.#nextSeq("messages"),
        parsed.safeText,
        messageRunId,
        params.attachments ? JSON.stringify(params.attachments) : null,
        parsed.mentionResources.length > 0 ? JSON.stringify(parsed.mentionResources.map((r) => r.id)) : null,
        nowMs,
        params.delivery?.origin ?? "user",
        params.delivery?.fromThreadId ?? null,
      );
      this.#touch("messages", params.messageId);

      if (active && params.mode === "steer") {
        plan = { action: "steered", runId: active.id };
        const tlId = `tl_steer_${params.messageId}`;
        this.#sql.exec(
          `INSERT OR REPLACE INTO timeline_items (
            id, thread_id, seq, run_id, kind, title, status, summary, output, diff, file_path, resource_id, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, 'resource_event', 'Steered active turn', 'completed', ?, NULL, NULL, NULL, NULL, ?, ?)`,
          tlId,
          meta.threadId,
          this.#nextSeq("timeline_items"),
          active.id,
          parsed.safeText.slice(0, 140),
          nowMs,
          nowMs,
        );
        this.#touch("timeline_items", tlId);
      } else if (active || params.mode === "queue") {
        plan = { action: "queued" };
        const qId = params.queuedId ?? `qcmd_${params.messageId}`;
        this.#sql.exec(
          `INSERT OR REPLACE INTO queued_commands (
            id, thread_id, seq, command_id, text, effort, attachments_json, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          qId,
          meta.threadId,
          this.#nextSeq("queued_commands"),
          params.mutationId,
          parsed.safeText,
          parsed.effort,
          JSON.stringify(params.attachments ?? []),
          nowMs,
        );
        this.#touch("queued_commands", qId);
      } else {
        plan = { action: "started_run", runId: newRunId, effort: parsed.effort, model: parsed.model };
        if (parsed.model !== meta.model) {
          this.#sql.exec("UPDATE thread_meta SET model = ? WHERE id = 1", parsed.model);
        }
        this.#startRunRow(newRunId, meta.threadId, nowMs);
      }
    });

    // User-owned effects, durable and idempotent (op ids derive from the mutation id).
    for (const res of parsed.mentionResources) {
      ops.push({
        kind: "associate_resource",
        opId: `assoc:${params.mutationId}:${res.id}`,
        threadId: meta.threadId,
        resource: res,
      });
    }
    if (meta.title === "New thread" && parsed.titleCandidate.length > 0) {
      ops.push({
        kind: "set_title",
        opId: `title:${meta.threadId}`,
        threadId: meta.threadId,
        title: parsed.titleCandidate,
      });
      this.#sql.exec("UPDATE thread_meta SET title = ? WHERE id = 1", parsed.titleCandidate);
    }
    if (plan !== null) ops.push(this.buildStateReport());
    for (const op of ops) this.enqueueOp(op);

    const result = { plan };
    this.#sql.exec(
      "INSERT OR REPLACE INTO _server_processed_mutations (mutation_id, rev, result_json, processed_at_ms) VALUES (?, ?, ?, ?)",
      params.mutationId,
      patch?.rev ?? this.getCurrentRev(),
      JSON.stringify(result),
      nowMs,
    );
    return { deduplicated: false, patch, plan, enqueuedOps: ops };
  }

  /** Renames the thread (a generated title). The User DO owns the title everyone sees; this tells it. */
  setTitle(title: string, opId: string): void {
    this.#sql.exec("UPDATE thread_meta SET title = ? WHERE id = 1", title);
    this.enqueueOp({ kind: "set_title", opId, threadId: this.getMeta()!.threadId, title });
  }

  #patchAtRev(rev: number): SyncPatch | null {
    const r = this.#sql
      .exec<{ rev: number; mutation_id: string | null; ops_json: string; created_at_ms: number }>(
        "SELECT rev, mutation_id, ops_json, created_at_ms FROM _server_revisions WHERE rev = ?",
        rev,
      )
      .toArray()[0];
    return r
      ? {
          source: threadSource(this.getMeta()?.threadId ?? ""),
          rev: r.rev,
          ops: JSON.parse(r.ops_json) as SyncRowOp[],
          ackedMutationId: r.mutation_id ?? undefined,
          createdAtMs: r.created_at_ms,
        }
      : null;
  }

  #startRunRow(runId: string, threadId: string, nowMs: number): void {
    this.#sql.exec(
      `INSERT OR REPLACE INTO runs (
        id, thread_id, seq, status, error_code, error_message, started_at_ms, updated_at_ms, completed_at_ms
      ) VALUES (?, ?, ?, 'running', NULL, NULL, ?, ?, NULL)`,
      runId,
      threadId,
      this.#nextSeq("runs"),
      nowMs,
      nowMs,
    );
    this.#touch("runs", runId);
  }

  /** Interrupt: cancels every active run row. The DO aborts the in-memory runner separately. */
  interrupt(mutationId: string): { patch: SyncPatch | null; cancelledRunIds: string[] } {
    const nowMs = this.#clock.now();
    const active = this.#sql
      .exec<{ id: string }>(`SELECT id FROM runs WHERE status IN ${RUN_ACTIVE_SQL}`)
      .toArray()
      .map((r) => r.id);
    const { patch } = this.#commit(mutationId, () => {
      for (const id of active) {
        this.#sql.exec(
          "UPDATE runs SET status = 'cancelled', updated_at_ms = ?, completed_at_ms = ? WHERE id = ?",
          nowMs,
          nowMs,
          id,
        );
        this.#touch("runs", id);
      }
    });
    if (active.length > 0) this.enqueueOp(this.buildStateReport({ awaitingUserFeedback: true }));
    return { patch, cancelledRunIds: active };
  }

  /**
   * Drops one queued follow-up and its transcript message, so the agent never sees it.
   * A no-op (still acked) if the runner already promoted it.
   */
  cancelQueued(mutationId: string, queuedId: string): { patch: SyncPatch | null; cancelled: boolean } {
    const meta = this.getMeta();
    const queued = this.#sql
      .exec<{ text: string; created_at_ms: number }>(
        "SELECT text, created_at_ms FROM queued_commands WHERE id = ?",
        queuedId,
      )
      .toArray()[0];
    const exists = queued !== undefined;
    const { patch } = this.#commit(mutationId, () => {
      if (!queued || !meta) return;
      const messageId = findQueuedMessageId(this.#sql, meta.threadId, queued);
      if (messageId) {
        this.#sql.exec("DELETE FROM messages WHERE id = ?", messageId);
        this.#touch("messages", messageId);
      }
      this.#sql.exec("DELETE FROM queued_commands WHERE id = ?", queuedId);
      this.#touch("queued_commands", queuedId);
    });
    if (exists) this.enqueueOp(this.buildStateReport());
    return { patch, cancelled: exists };
  }

  resolveApproval(
    mutationId: string,
    params: { approvalId: string; decision: "approved" | "denied" },
  ): { patch: SyncPatch | null; runId: string | null } {
    const nowMs = this.#clock.now();
    const row = this.#sql
      .exec<{ run_id: string }>("SELECT run_id FROM approvals WHERE id = ?", params.approvalId)
      .toArray()[0];
    const { patch } = this.#commit(mutationId, () => {
      if (!row) return;
      this.#sql.exec(
        "UPDATE approvals SET status = ?, resolved_at_ms = ? WHERE id = ?",
        params.decision,
        nowMs,
        params.approvalId,
      );
      this.#touch("approvals", params.approvalId);
      this.#sql.exec(
        "UPDATE runs SET status = ?, updated_at_ms = ?, completed_at_ms = ? WHERE id = ?",
        params.decision === "approved" ? "running" : "cancelled",
        nowMs,
        params.decision === "denied" ? nowMs : null,
        row.run_id,
      );
      this.#touch("runs", row.run_id);
    });
    if (row) this.enqueueOp(this.buildStateReport());
    return { patch, runId: row?.run_id ?? null };
  }

  // ===========================================================================
  // Agent run lifecycle (driven by the Thread DO's runner)
  // ===========================================================================

  getRunStatus(runId: string): string | null {
    return this.#sql.exec<{ status: string }>("SELECT status FROM runs WHERE id = ?", runId).toArray()[0]?.status ?? null;
  }

  recentMessages(offset: number, messageId?:string) {
    return this.#sql.exec<{ id:string; origin?:import("../domain/thread.ts").ThreadMessage["origin"]; fromThreadId?:string; role: "assistant" | "user"; content: string; truncated: number }>(
      `SELECT id, role, origin, from_thread_id AS fromThreadId, substr(text,1,1500) AS content, length(text) > 1500 AS truncated FROM messages
       WHERE role IN ('user','assistant') AND (? IS NULL OR id = ?) ORDER BY seq DESC LIMIT 20 OFFSET ?`, messageId ?? null, messageId ?? null, offset,
    ).toArray().reverse();
  }

  history(limit = 60): { role: "user" | "assistant" | "system"; content: string }[] {
    return this.#sql
      .exec<{ role: "user" | "assistant" | "system"; text: string }>(
        "SELECT role, text FROM (SELECT role, text, seq FROM messages ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC",
        limit,
      )
      .toArray()
      .map((m) => ({ role: m.role, content: m.text }));
  }

  appendAssistantMessage(params: { runId: string; messageId: string; text: string; resourceIds?:string[] }): SyncPatch | null {
    const meta = this.getMeta()!;
    const nowMs = this.#clock.now();
    const { patch } = this.#commit(undefined, () => {
      this.#sql.exec(
        `INSERT OR REPLACE INTO messages (
          id, thread_id, seq, role, text, run_id, streaming, attachments_json, inline_resource_ids_json, created_at_ms
        ) VALUES (?, ?, ?, 'assistant', ?, ?, 0, NULL, ?, ?)`,
        params.messageId,
        meta.threadId,
        this.#nextSeq("messages"),
        redactSecrets(params.text),
        params.runId,
        params.resourceIds?.length ? JSON.stringify(params.resourceIds) : null,
        nowMs,
      );
      this.#touch("messages", params.messageId);
    });
    return patch;
  }

  upsertTimelineItem(item: TimelineInput): SyncPatch | null {
    const meta = this.getMeta()!;
    const nowMs = this.#clock.now();
    const existing = this.#sql
      .exec<{ seq: number; created_at_ms: number }>("SELECT seq, created_at_ms FROM timeline_items WHERE id = ?", item.id)
      .toArray()[0];
    const { patch } = this.#commit(undefined, () => {
      this.#sql.exec(
        `INSERT OR REPLACE INTO timeline_items (
          id, thread_id, seq, run_id, kind, title, status, summary, output, diff, file_path, resource_id, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
        item.id,
        meta.threadId,
        existing?.seq ?? this.#nextSeq("timeline_items"),
        item.runId ?? null,
        item.kind,
        item.title,
        item.status,
        item.summary ? redactSecrets(item.summary).slice(0, 500) : null,
        item.output ? redactSecrets(item.output).slice(0, MAX_TIMELINE_OUTPUT_CHARS) : null,
        item.resourceId ?? null,
        existing?.created_at_ms ?? nowMs,
        nowMs,
      );
      this.#touch("timeline_items", item.id);
    });
    return patch;
  }

  /** Terminal transition for a run, plus the next queued command (if any) promoted in the same commit. */
  finishRun(params: {
    runId: string;
    status: "completed" | "failed" | "cancelled";
    errorCode?: string;
    errorMessage?: string;
    /** Promote the oldest queued command into a new run (default true). */
    promoteNext?: boolean;
  }): { patch: SyncPatch | null; next: { runId: string; text: string; effort: ReasoningEffort } | null } {
    const meta = this.getMeta()!;
    const nowMs = this.#clock.now();
    let next: { runId: string; text: string; effort: ReasoningEffort } | null = null;
    const { patch } = this.#commit(undefined, () => {
      this.#sql.exec(
        `UPDATE runs SET status = ?, error_code = ?, error_message = ?, updated_at_ms = ?, completed_at_ms = ?
         WHERE id = ? AND status IN ${RUN_ACTIVE_SQL}`,
        params.status,
        params.errorCode ?? null,
        params.errorMessage ? redactSecrets(params.errorMessage) : null,
        nowMs,
        nowMs,
        params.runId,
      );
      this.#touch("runs", params.runId);
      // Steps still marked in progress can't finish once their run is over (interrupted by a
      // restart, failed or stopped): close them so they stop spinning and keep their duration.
      const unfinished = this.#sql
        .exec<{ id: string }>(
          "SELECT id FROM timeline_items WHERE run_id = ? AND status IN ('running', 'waiting_approval')",
          params.runId,
        )
        .toArray();
      for (const { id } of unfinished) {
        this.#sql.exec(
          "UPDATE timeline_items SET status = 'failed', summary = ?, updated_at_ms = ? WHERE id = ?",
          params.status === "cancelled" ? "Stopped" : params.errorCode === "RUN_INTERRUPTED" ? "Interrupted" : "Didn't finish",
          nowMs,
          id,
        );
        this.#touch("timeline_items", id);
      }
      if (params.status !== "cancelled" && params.promoteNext !== false) {
        const q = this.#sql
          .exec<{ id: string; text: string; effort: ReasoningEffort }>(
            "SELECT id, text, effort FROM queued_commands ORDER BY seq ASC LIMIT 1",
          )
          .toArray()[0];
        if (q) {
          this.#sql.exec("DELETE FROM queued_commands WHERE id = ?", q.id);
          this.#touch("queued_commands", q.id);
          const runId = this.#ids.next("run");
          this.#startRunRow(runId, meta.threadId, nowMs);
          next = { runId, text: q.text, effort: q.effort };
        }
      }
    });
    this.enqueueOp(this.buildStateReport());
    return { patch, next };
  }

  /**
   * Cancellation/recovery after a Durable Object restart: any run still marked active has no
   * runner (in-memory state is gone). They are failed deterministically so the thread surfaces a
   * clear, retryable failure instead of a phantom "working" state.
   */
  recoverOrphanedRuns(): { failed: string[]; next: { runId: string; text: string; effort: ReasoningEffort } | null } {
    const orphans = this.#sql
      .exec<{ id: string }>(`SELECT id FROM runs WHERE status IN ${RUN_ACTIVE_SQL} ORDER BY seq ASC`)
      .toArray()
      .map((r) => r.id);
    let next: { runId: string; text: string; effort: ReasoningEffort } | null = null;
    orphans.forEach((id, i) => {
      const out = this.finishRun({
        runId: id,
        status: "failed",
        errorCode: "RUN_INTERRUPTED",
        errorMessage: "The agent run was interrupted by a platform restart. Send a message to continue.",
        // Only the last orphan promotes the queue, so no promoted run is itself orphaned.
        promoteNext: i === orphans.length - 1,
      });
      if (out.next) next = out.next;
    });
    // Steps left "running" by runs that already ended (before steps were closed with their run).
    const stale = this.#sql
      .exec<{ id: string }>(
        `SELECT t.id FROM timeline_items t LEFT JOIN runs r ON r.id = t.run_id
         WHERE t.status IN ('running', 'waiting_approval') AND (r.id IS NULL OR r.status NOT IN ${RUN_ACTIVE_SQL})`,
      )
      .toArray();
    if (stale.length > 0) {
      const nowMs = this.#clock.now();
      this.#commit(undefined, () => {
        for (const { id } of stale) {
          this.#sql.exec(
            "UPDATE timeline_items SET status = 'failed', summary = 'Interrupted', updated_at_ms = ? WHERE id = ?",
            nowMs,
            id,
          );
          this.#touch("timeline_items", id);
        }
      });
    }
    return { failed: orphans, next };
  }

  /** Mirrors the thread's agent state to the User DO (which derives lifecycle). Monotonic by `stateSeq`. */
  buildStateReport(override?: { awaitingUserFeedback?: boolean }): Extract<ThreadToUserOp, { kind: "report_state" }> {
    const meta = this.getMeta()!;
    const latest = this.#sql
      .exec<{ id: string; status: Extract<ThreadToUserOp, { kind: "report_state" }>["runStatus"]; error_code: string | null; error_message: string | null }>(
        "SELECT id, status, error_code, error_message FROM runs ORDER BY seq DESC LIMIT 1",
      )
      .toArray()[0];
    const queued = this.#sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM queued_commands").toArray()[0]?.c ?? 0;
    const pending =
      this.#sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM approvals WHERE status = 'pending'").toArray()[0]?.c ?? 0;
    const completedAny =
      (this.#sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM runs WHERE status = 'completed'").toArray()[0]?.c ?? 0) > 0;
    this.#sql.exec("UPDATE thread_meta SET state_seq = state_seq + 1 WHERE id = 1");
    const seq = this.#sql.exec<{ s: number }>("SELECT state_seq AS s FROM thread_meta WHERE id = 1").toArray()[0]!.s;
    const status = latest?.status ?? "completed";
    return {
      kind: "report_state",
      opId: `state:${meta.threadId}:${seq}`,
      threadId: meta.threadId,
      runId: latest?.id ?? null,
      runStatus: status,
      queuedCount: queued,
      pendingApprovals: pending,
      awaitingUserFeedback: override?.awaitingUserFeedback ?? (status === "completed" || status === "cancelled"),
      hasCompletedWork: completedAny,
      errorCode: latest?.error_code ?? null,
      errorMessage: latest?.error_message ?? null,
      providerFailureKind: status === "failed" ? providerKindForCode(latest?.error_code ?? null) : null,
      stateSeq: seq,
    };
  }

  // ===========================================================================
  // Commands delivered by the User DO (idempotent by opId)
  // ===========================================================================

  commandSeen(opId: string): boolean {
    return this.#sql.exec("SELECT 1 AS x FROM thread_processed_commands WHERE op_id = ?", opId).toArray().length > 0;
  }

  markCommandProcessed(opId: string): void {
    const nowMs = this.#clock.now();
    this.#sql.exec(
      "INSERT OR IGNORE INTO thread_processed_commands (op_id, processed_at_ms) VALUES (?, ?)",
      opId,
      nowMs,
    );
    this.#sql.exec("DELETE FROM thread_processed_commands WHERE processed_at_ms < ?", nowMs - 14 * 24 * 60 * 60 * 1_000);
  }

  deliverMessage(command: Extract<UserToThreadCommand, { kind: "deliver_message" }>): SendOutcome {
    return this.sendMessage({
      mutationId: command.opId,
      messageId: command.messageId,
      delivery: command,
      text: command.text,
      effort: command.effort,
      mode: "send",
    });
  }

  /** One-time cutover import of conversation rows from the legacy single-DO layout. */
  importLegacyRows(table: ThreadSourceTable, rows: readonly Row[]): void {
    const meta = this.getMeta();
    if (!meta) throw new Error("Thread is not initialized");
    const schema = REPLICATED_TABLE_SCHEMAS[table];
    this.#commit(undefined, () => {
      for (const raw of rows) {
        const clean = sanitizeRowForReplication(table, raw);
        clean.thread_id = meta.threadId;
        if (table === "runs" && ["running", "queued", "waiting_approval", "waiting_input"].includes(String(clean.status))) {
          // No runner survives the cutover: surface a clear, retryable failure instead of a phantom run.
          clean.status = "failed";
          clean.error_code = "RUN_INTERRUPTED";
          clean.error_message = "The agent run was interrupted by the platform upgrade. Send a message to continue.";
          clean.completed_at_ms = this.#clock.now();
        }
        if (table === "messages") clean.streaming = 0;
        const cols = schema.columns;
        this.#sql.exec(
          `INSERT OR IGNORE INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          ...cols.map((c) => clean[c] ?? null),
        );
        this.#touch(table, String(clean[schema.pkColumn]));
      }
    });
  }

  // ===========================================================================
  // Durable outbox of typed operations for the User DO
  // ===========================================================================

  enqueueOp(op: ThreadToUserOp): void {
    const nowMs = this.#clock.now();
    this.#sql.exec(
      "INSERT OR IGNORE INTO thread_outbox (op_id, op_json, attempts, next_attempt_at_ms, created_at_ms) VALUES (?, ?, 0, ?, ?)",
      op.opId,
      JSON.stringify(op),
      nowMs,
      nowMs,
    );
  }

  /** Due ops in creation order (order matters: state reports are monotonic, leases are sequential). */
  dueOps(limit = 25): ThreadToUserOp[] {
    return this.#sql
      .exec<{ op_json: string }>(
        "SELECT op_json FROM thread_outbox WHERE next_attempt_at_ms <= ? ORDER BY created_at_ms ASC, rowid ASC LIMIT ?",
        this.#clock.now(),
        limit,
      )
      .toArray()
      .map((r) => JSON.parse(r.op_json) as ThreadToUserOp);
  }

  settleOp(opId: string, delivered: boolean): void {
    if (delivered) {
      this.#sql.exec("DELETE FROM thread_outbox WHERE op_id = ?", opId);
      return;
    }
    const row = this.#sql.exec<{ attempts: number }>("SELECT attempts FROM thread_outbox WHERE op_id = ?", opId).toArray()[0];
    if (!row) return;
    this.#sql.exec(
      "UPDATE thread_outbox SET attempts = attempts + 1, next_attempt_at_ms = ? WHERE op_id = ?",
      this.#clock.now() + outboxBackoffMs(row.attempts + 1),
      opId,
    );
  }

  pendingOpCount(): number {
    return this.#sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM thread_outbox").toArray()[0]?.c ?? 0;
  }

  nextOutboxAtMs(): number | null {
    return this.#sql.exec<{ m: number | null }>("SELECT MIN(next_attempt_at_ms) AS m FROM thread_outbox").toArray()[0]?.m ?? null;
  }

  // ===========================================================================
  // Sandbox session (the thread's view of its logical sandbox lease)
  // ===========================================================================

  getSandboxSession(): {
    sandboxId: string;
    generation: number;
    leaseExpiresAtMs: number;
    lastActivityMs: number;
    idleReleaseMs: number;
    dirty: boolean;
    releaseAttempts: number;
  } | null {
    const r = this.#sql
      .exec<{
        sandbox_id: string;
        generation: number;
        lease_expires_at_ms: number;
        last_activity_ms: number;
        idle_release_ms: number;
        dirty: number;
        release_attempts: number;
      }>("SELECT * FROM thread_sandbox_session WHERE id = 1")
      .toArray()[0];
    return r
      ? {
          sandboxId: r.sandbox_id,
          generation: r.generation,
          leaseExpiresAtMs: r.lease_expires_at_ms,
          lastActivityMs: r.last_activity_ms,
          idleReleaseMs: r.idle_release_ms,
          dirty: r.dirty === 1,
          releaseAttempts: r.release_attempts,
        }
      : null;
  }

  saveSandboxSession(s: {
    sandboxId: string;
    generation: number;
    leaseExpiresAtMs: number;
    idleReleaseMs: number;
    dirty?: boolean;
  }): void {
    const nowMs = this.#clock.now();
    this.#sql.exec(
      `INSERT INTO thread_sandbox_session (id, sandbox_id, generation, lease_expires_at_ms, last_activity_ms, idle_release_ms, dirty, release_attempts)
       VALUES (1, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(id) DO UPDATE SET sandbox_id = excluded.sandbox_id, generation = excluded.generation,
         lease_expires_at_ms = excluded.lease_expires_at_ms, last_activity_ms = excluded.last_activity_ms,
         idle_release_ms = excluded.idle_release_ms,
         dirty = CASE WHEN excluded.generation != thread_sandbox_session.generation THEN excluded.dirty ELSE thread_sandbox_session.dirty END,
         release_attempts = CASE WHEN excluded.generation != thread_sandbox_session.generation THEN 0 ELSE thread_sandbox_session.release_attempts END`,
      s.sandboxId,
      s.generation,
      s.leaseExpiresAtMs,
      nowMs,
      s.idleReleaseMs,
      s.dirty ? 1 : 0,
    );
  }

  touchSandboxSession(params: { dirty: boolean; leaseExpiresAtMs?: number }): void {
    this.#sql.exec(
      `UPDATE thread_sandbox_session SET last_activity_ms = ?, dirty = CASE WHEN ? = 1 THEN 1 ELSE dirty END,
         lease_expires_at_ms = COALESCE(?, lease_expires_at_ms) WHERE id = 1`,
      this.#clock.now(),
      params.dirty ? 1 : 0,
      params.leaseExpiresAtMs ?? null,
    );
  }

  markSandboxClean(): void {
    this.#sql.exec("UPDATE thread_sandbox_session SET dirty = 0, release_attempts = 0 WHERE id = 1");
  }

  recordReleaseFailure(): number {
    this.#sql.exec("UPDATE thread_sandbox_session SET release_attempts = release_attempts + 1 WHERE id = 1");
    return this.getSandboxSession()?.releaseAttempts ?? 0;
  }

  clearSandboxSession(): void {
    this.#sql.exec("DELETE FROM thread_sandbox_session WHERE id = 1");
  }

  /** Earliest wall-clock moment the thread needs the alarm (outbox retry, idle release, watchdog). */
  nextAlarmAtMs(runnerActive: boolean): number | null {
    const c: number[] = [];
    const outbox = this.nextOutboxAtMs();
    if (outbox !== null) c.push(outbox);
    const s = this.getSandboxSession();
    if (s && !runnerActive) c.push(s.lastActivityMs + s.idleReleaseMs);
    if (runnerActive || this.hasActiveRun()) c.push(this.#clock.now() + 60_000);
    return c.length === 0 ? null : Math.min(...c);
  }

  /** Helper for tests/tools that need a fresh server-side mutation id. */
  newMutationId(): string {
    return this.#ids.next("mut");
  }
}

/** Map persisted run error codes back to the lifecycle's provider-failure kinds. */
export function providerKindForCode(code: string | null): "auth" | "rate_limit" | "quota" | "provider_error" | null {
  if (!code) return null;
  if (["MONTHLY_BUDGET_EXCEEDED", "RUN_TOKEN_BUDGET_EXCEEDED", "MAX_STEPS_EXCEEDED", "CONCURRENCY_LIMIT_REACHED"].includes(code)) {
    return "quota";
  }
  if (code === "WORKERS_AI_ERROR") return "provider_error";
  return null;
}

