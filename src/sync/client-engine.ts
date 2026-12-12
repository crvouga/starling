import { DEFAULT_WORKERS_AI_MODEL } from "../domain/ai-config.ts";
import type { SqlStoragePort } from "../worker/storage.ts";
import { MUTATION_REGISTRY, type SyncMutationName } from "./mutations.ts";
import type { QueryDefinition } from "./primitives.ts";
import {
  applyRowOpToSql,
  assertTableReplicable,
  CLIENT_SYNC_META_DDL,
  ensureMessageAttribution,
  isThreadSource,
  REPLICATED_SCHEMA_DDL,
  REPLICATED_TABLE_SCHEMAS,
  REPLICATED_TABLES,
  sanitizeRowForReplication,
  SYNC_SCHEMA_VERSION,
  THREAD_SOURCE_TABLES,
  threadIdOfSource,
  threadSource,
  USER_SOURCE_TABLES,
  type ReplicatedTable,
  type SyncPatch,
  type SyncServerMessage,
  type SyncSnapshot,
  type SyncSource,
} from "./schema.ts";

export interface PendingMutationRecord {
  readonly mutationId: string;
  readonly seq: number;
  readonly name: SyncMutationName;
  readonly input: unknown;
  readonly createdAtMs: number;
  readonly status: "pending" | "inflight";
  /** The authoritative source that will acknowledge this mutation. */
  readonly source: SyncSource;
}

export interface StreamDeltaOverlay {
  readonly threadId: string;
  readonly messageId: string;
  readonly runId: string;
  readonly text: string;
  readonly streaming: boolean;
  readonly createdAtMs: number;
}

export interface SnapshotApplyResult {
  readonly touchedTables: ReplicatedTable[];
  readonly rev: number;
}

export interface PatchApplyResult {
  readonly status: "applied" | "duplicate" | "gap";
  readonly touchedTables: ReplicatedTable[];
  /** Current revision of `patch.source` after this call. */
  readonly rev: number;
}

/** Run statuses that still have a runner; any other status means the run is over. */
const ACTIVE_RUN_STATUSES = new Set(["running", "queued", "waiting_approval", "waiting_input"]);

const SERVER_TOUCHED_DDL = `
  CREATE TABLE IF NOT EXISTS _sync_server_touched (
    source TEXT NOT NULL,
    table_name TEXT NOT NULL,
    row_pk TEXT NOT NULL,
    max_seq INTEGER NOT NULL,
    PRIMARY KEY (source, table_name, row_pk)
  );
`;

function ownedTables(source: SyncSource): readonly ReplicatedTable[] {
  return isThreadSource(source) ? THREAD_SOURCE_TABLES : USER_SOURCE_TABLES;
}

function revKey(source: SyncSource): string {
  return `rev:${source}`;
}

function assertSyncSource(source: unknown): asserts source is SyncSource {
  if (source !== "user" && !(typeof source === "string" && isThreadSource(source))) {
    throw new Error(`Invalid sync source '${String(source)}'`);
  }
}

/**
 * Runtime-agnostic local SQLite replica engine.
 * Runs identically inside:
 *  - Browser SQLite WASM Web Worker (`@sqlite.org/sqlite-wasm` + `opfs-sahpool`)
 *  - Deterministic Node `node:sqlite` property & simulation tests
 *
 * ONE database replicates TWO kinds of authoritative source, each with its own independent
 * monotonic revision (`rev:user`, `rev:thread:<id>` in `_sync_meta`):
 *  - `user`:        relational application metadata (always synced)
 *  - `thread:<id>`: one conversation (loaded on demand, rows stay cached after unsubscribe)
 *
 * Guarantees:
 *  - Atomic local mutation enqueue + optimistic apply in ONE SQLite transaction.
 *  - Snapshots and patches only ever touch the tables (and, for threads, the rows) of THEIR source.
 *  - Authoritative patches NEVER silently overwrite pending optimistic work: the materialized tables
 *    are rebuilt from `_sync_base_rows` and every still-pending mutation (from any source) is replayed.
 *  - An `ackedMutationId` acknowledges the pending mutation no matter which source stream delivers it.
 *  - Thread-source optimistic effects are previews only: rows a thread patch touched win over a
 *    pending preview, and the preview disappears when the server acknowledges.
 *  - Duplicate and out-of-order patches are handled idempotently; revision gaps are reported to the caller.
 *  - Cross-user auth changes or schema upgrades wipe stale local replicas automatically.
 */
export class LocalReplicaEngine {
  readonly #sql: SqlStoragePort;
  readonly #defaultModel: string;
  #userId: string | null = null;
  readonly #streamOverlays = new Map<string, StreamDeltaOverlay>();

  constructor(sql: SqlStoragePort, options?: { defaultModel?: string }) {
    this.#sql = sql;
    this.#defaultModel = options?.defaultModel ?? DEFAULT_WORKERS_AI_MODEL;
    this.#initSchema();
  }

  #initSchema(): void {
    this.#sql.exec(REPLICATED_SCHEMA_DDL);
    ensureMessageAttribution(this.#sql);
    this.#sql.exec(CLIENT_SYNC_META_DDL);
    this.#sql.exec(SERVER_TOUCHED_DDL);
  }

  #runInTx<T>(fn: () => T): T {
    this.#sql.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#sql.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.#sql.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  initializeForUser(userId: string): { reset: boolean; lastRev: number; hasUserSnapshot: boolean } {
    this.#userId = userId;
    const storedVersion = this.#getMeta("schema_version");
    const storedUser = this.#getMeta("user_id");

    const schemaMismatch =
      storedVersion !== null && storedVersion !== String(SYNC_SCHEMA_VERSION);
    const userChanged = storedUser !== null && storedUser !== userId;

    if (schemaMismatch || userChanged) {
      if (schemaMismatch) {
        this.#streamOverlays.clear();
        this.#runInTx(() => {
          for (const table of REPLICATED_TABLES) {
            this.#sql.exec(`DROP TABLE IF EXISTS ${table}`);
          }
          this.#sql.exec("DELETE FROM _sync_base_rows");
          // Versions 4–6 share a mutation format. Replay unsent work over the fresh snapshot.
          if (storedUser !== userId || !["4", "5"].includes(storedVersion) || SYNC_SCHEMA_VERSION !== 6) {
            this.#sql.exec("DELETE FROM _sync_mutations");
          }
          this.#sql.exec("DELETE FROM _sync_server_touched");
          this.#sql.exec("DELETE FROM _sync_meta");
        });
        this.#sql.exec(REPLICATED_SCHEMA_DDL);
      } else {
        this.wipeAllData();
      }
      this.#runInTx(() => {
        this.#setMeta("schema_version", String(SYNC_SCHEMA_VERSION));
        this.#setMeta("user_id", userId);
      });
      return { reset: true, lastRev: 0, hasUserSnapshot: false };
    }

    if (storedUser === null) {
      this.#runInTx(() => {
        this.#setMeta("schema_version", String(SYNC_SCHEMA_VERSION));
        this.#setMeta("user_id", userId);
      });
    }
    const userRev = this.getRev("user");
    return { reset: false, lastRev: userRev ?? 0, hasUserSnapshot: userRev !== null };
  }

  wipeAllData(): void {
    this.#streamOverlays.clear();
    this.#runInTx(() => {
      for (const table of REPLICATED_TABLES) {
        this.#sql.exec(`DELETE FROM ${table}`);
      }
      this.#sql.exec("DELETE FROM _sync_base_rows");
      this.#sql.exec("DELETE FROM _sync_mutations");
      this.#sql.exec("DELETE FROM _sync_server_touched");
      this.#sql.exec("DELETE FROM _sync_meta");
    });
  }

  /** Revision of one source, or `null` when that source has never been loaded into this replica. */
  getRev(source: SyncSource): number | null {
    const raw = this.#getMeta(revKey(source));
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  /** Revision of the `user` source (0 until its first snapshot). */
  getLastRev(): number {
    return this.getRev("user") ?? 0;
  }

  /** Every source that has been loaded into this replica (the user source and any cached threads). */
  getKnownSources(): SyncSource[] {
    return this.#sql
      .exec<{ key: string }>("SELECT key FROM _sync_meta WHERE key LIKE 'rev:%' ORDER BY key ASC")
      .toArray()
      .map((r) => r.key.slice("rev:".length) as SyncSource);
  }

  getUserId(): string | null {
    return this.#userId;
  }

  getPendingMutations(): PendingMutationRecord[] {
    return this.#sql
      .exec<{
        mutation_id: string;
        seq: number;
        name: string;
        input_json: string;
        created_at_ms: number;
        status: "pending" | "inflight";
      }>("SELECT mutation_id, seq, name, input_json, created_at_ms, status FROM _sync_mutations ORDER BY seq ASC")
      .toArray()
      .map((r) => {
        const input = JSON.parse(r.input_json) as unknown;
        const def = MUTATION_REGISTRY[r.name as SyncMutationName];
        const threadId = (input as { threadId?: unknown } | null)?.threadId;
        const source: SyncSource =
          def?.source === "thread" && typeof threadId === "string" && threadId.length > 0
            ? threadSource(threadId)
            : "user";
        return {
          mutationId: r.mutation_id,
          seq: r.seq,
          name: r.name as SyncMutationName,
          input,
          createdAtMs: r.created_at_ms,
          status: r.status,
          source,
        };
      });
  }

  /**
   * Atomically loads an authoritative snapshot of ONE source and rebases queued mutations on top.
   * Snapshots are partial: only the tables the snapshot names (and, for a thread, only that
   * thread's rows) are replaced; every other source's rows are untouched.
   */
  applySnapshot(snapshot: SyncSnapshot): SnapshotApplyResult {
    if (snapshot.schemaVersion !== SYNC_SCHEMA_VERSION) {
      throw new Error(
        `Sync schema version mismatch: expected ${SYNC_SCHEMA_VERSION}, got ${snapshot.schemaVersion}`,
      );
    }
    if (this.#userId && snapshot.userId !== this.#userId) {
      throw new Error("Cross-tenant snapshot rejected");
    }
    const source = snapshot.source;
    assertSyncSource(source);
    const owned = new Set<string>(ownedTables(source));
    const named = (Object.keys(snapshot.tables) as ReplicatedTable[]).filter(
      (t) => snapshot.tables[t] !== undefined,
    );
    for (const table of named) {
      assertTableReplicable(table);
      if (!owned.has(table)) {
        throw new Error(`Snapshot for source '${source}' contains foreign table '${table}'`);
      }
    }
    const threadId = threadIdOfSource(source);
    if (threadId) {
      for (const table of named) {
        for (const raw of snapshot.tables[table] ?? []) {
          if (raw.thread_id !== threadId) {
            throw new Error(`Snapshot for '${source}' contains a row of another thread`);
          }
        }
      }
    }
    this.#userId = snapshot.userId;

    let touched: ReplicatedTable[] = [];
    this.#runInTx(() => {
      for (const table of named) {
        this.#deleteSourceRows(table, threadId);
        const schema = REPLICATED_TABLE_SCHEMAS[table];
        for (const rawRow of snapshot.tables[table] ?? []) {
          const clean = sanitizeRowForReplication(table, rawRow);
          const pk = String(clean[schema.pkColumn] ?? "");
          this.#sql.exec(
            "INSERT OR REPLACE INTO _sync_base_rows (table_name, row_pk, row_json) VALUES (?, ?, ?)",
            table,
            pk,
            JSON.stringify(clean),
          );
          applyRowOpToSql(this.#sql, { table, op: "upsert", pk, row: clean });
        }
      }
      // A snapshot supersedes whatever server rows were protected from previews for this source.
      this.#sql.exec("DELETE FROM _sync_server_touched WHERE source = ?", source);

      const pending = this.getPendingMutations();
      if (pending.length > 0) {
        this.#rebuildAllTablesFromBaseAndReplayInTx();
      }
      touched = [...new Set<ReplicatedTable>([...named, ...this.#pendingTables(pending)])];

      this.#setMeta("schema_version", String(SYNC_SCHEMA_VERSION));
      this.#setMeta("user_id", snapshot.userId);
      this.#setMeta(revKey(source), String(snapshot.rev));
    });

    if (threadId) this.#clearOverlaysForThread(threadId);
    return { touchedTables: touched, rev: snapshot.rev };
  }

  /**
   * Atomically applies an authoritative transactional revision patch of ONE source.
   * Returns:
   *  - `duplicate` if `patch.rev <= rev(source)` (idempotently ignored; a still-pending ack is honored)
   *  - `gap` if `patch.rev > rev(source) + 1` (caller must pull missing revisions or resync that source)
   *  - `applied` if applied transactionally with optimistic rebase when needed
   */
  applyPatch(patch: SyncPatch): PatchApplyResult {
    const source = patch.source;
    assertSyncSource(source);
    const owned = new Set<string>(ownedTables(source));
    const threadId = threadIdOfSource(source);
    for (const op of patch.ops) {
      assertTableReplicable(op.table);
      if (!owned.has(op.table)) {
        throw new Error(`Patch for source '${source}' touches foreign table '${op.table}'`);
      }
      if (threadId && op.op === "upsert" && op.row.thread_id !== threadId) {
        throw new Error(`Patch for '${source}' contains a row of another thread`);
      }
    }

    const last = this.getRev(source) ?? 0;
    if (patch.rev <= last) {
      return this.#ackDuplicate(patch, last);
    }
    if (patch.rev > last + 1) {
      return { status: "gap", touchedTables: [], rev: last };
    }

    const touchedSet = new Set<ReplicatedTable>();
    for (const op of patch.ops) touchedSet.add(op.table);

    this.#runInTx(() => {
      for (const op of patch.ops) {
        if (op.op === "delete") {
          this.#sql.exec(
            "DELETE FROM _sync_base_rows WHERE table_name = ? AND row_pk = ?",
            op.table,
            op.pk,
          );
        } else {
          const clean = sanitizeRowForReplication(op.table, op.row);
          this.#sql.exec(
            "INSERT OR REPLACE INTO _sync_base_rows (table_name, row_pk, row_json) VALUES (?, ?, ?)",
            op.table,
            op.pk,
            JSON.stringify(clean),
          );
        }
      }

      const ackedHadMutation = this.#removePendingInTx(patch.ackedMutationId, touchedSet);
      const pending = this.getPendingMutations();

      if (threadId) {
        const maxSeq = pending.reduce((m, p) => Math.max(m, p.seq), 0);
        if (pending.some((p) => p.source === source)) {
          for (const op of patch.ops) {
            this.#sql.exec(
              "INSERT OR REPLACE INTO _sync_server_touched (source, table_name, row_pk, max_seq) VALUES (?, ?, ?, ?)",
              source,
              op.table,
              op.pk,
              maxSeq,
            );
          }
        }
      }
      this.#pruneServerTouchedInTx(pending);

      if (pending.length === 0 && !ackedHadMutation) {
        // Fast path: no optimistic mutations in flight — apply ops directly to materialized tables.
        for (const op of patch.ops) applyRowOpToSql(this.#sql, op);
      } else {
        // Rebase path: materialize clean authoritative base + replay remaining pending mutations.
        this.#rebuildAllTablesFromBaseAndReplayInTx();
        for (const t of this.#pendingTables(pending)) touchedSet.add(t);
      }

      this.#setMeta(revKey(source), String(patch.rev));
    });

    for (const op of patch.ops) {
      if (op.table === "messages" && op.op === "upsert") this.#streamOverlays.delete(op.pk);
      // A run that ended without finalizing its reply (interrupted, failed) must not leave a
      // forever-"streaming" message behind.
      if (op.table === "runs" && op.op === "upsert" && !ACTIVE_RUN_STATUSES.has(String(op.row.status))) {
        for (const [id, ov] of this.#streamOverlays) {
          if (ov.runId === op.pk) this.#streamOverlays.delete(id);
        }
        touchedSet.add("messages");
      }
    }
    return { status: "applied", touchedTables: Array.from(touchedSet), rev: patch.rev };
  }

  /** A duplicate patch carries no new rows, but may still be the only delivery of an ack. */
  #ackDuplicate(patch: SyncPatch, last: number): PatchApplyResult {
    if (!patch.ackedMutationId) return { status: "duplicate", touchedTables: [], rev: last };
    const touched = new Set<ReplicatedTable>();
    this.#runInTx(() => {
      if (!this.#removePendingInTx(patch.ackedMutationId, touched)) return;
      const pending = this.getPendingMutations();
      this.#pruneServerTouchedInTx(pending);
      this.#rebuildAllTablesFromBaseAndReplayInTx();
      for (const t of this.#pendingTables(pending)) touched.add(t);
    });
    return { status: "duplicate", touchedTables: [...touched], rev: last };
  }

  /**
   * Atomically enqueues a durable client mutation and applies its deterministic
   * optimistic effect to local SQLite in a single transaction.
   */
  enqueueOptimisticMutation(params: {
    mutationId: string;
    name: SyncMutationName;
    input: unknown;
    createdAtMs: number;
  }): { touchedTables: ReplicatedTable[] } {
    if (!this.#userId) {
      throw new Error("Local replica is not initialized for a user");
    }
    const def = MUTATION_REGISTRY[params.name];
    if (!def) {
      throw new Error(`Unknown sync mutation '${params.name}'`);
    }
    const parsedInput = def.inputSchema.parse(params.input);

    this.#runInTx(() => {
      const existing = this.#sql
        .exec<{ mutation_id: string }>(
          "SELECT mutation_id FROM _sync_mutations WHERE mutation_id = ?",
          params.mutationId,
        )
        .toArray();
      if (existing.length > 0) return;

      const nextSeq =
        (this.#sql
          .exec<{ m: number | null }>("SELECT MAX(seq) AS m FROM _sync_mutations")
          .toArray()[0]?.m ?? 0) + 1;

      this.#sql.exec(
        "INSERT INTO _sync_mutations (mutation_id, seq, name, input_json, created_at_ms, status) VALUES (?, ?, ?, ?, ?, 'pending')",
        params.mutationId,
        nextSeq,
        params.name,
        JSON.stringify(parsedInput),
        params.createdAtMs,
      );

      if (def.optimistic) {
        (def.optimistic as (sql: SqlStoragePort, inp: unknown, ctx: unknown) => void)(
          this.#sql,
          parsedInput,
          {
            mutationId: params.mutationId,
            userId: this.#userId!,
            nowMs: params.createdAtMs,
            defaultModel: this.#defaultModel,
          },
        );
      }
    });

    return { touchedTables: [...def.tables] };
  }

  /**
   * Removes a pending mutation (server rejected it) and rebuilds from authoritative state,
   * preserving every other pending optimistic mutation.
   */
  rejectMutation(mutationId: string): { touchedTables: ReplicatedTable[]; removed: boolean } {
    return this.#dropPending(mutationId);
  }

  /**
   * Removes a pending mutation the server has accepted (e.g. an HTTP response whose patch could not be
   * applied because that source is not loaded). Authoritative rows already won or will arrive by sync.
   */
  acknowledgeMutation(mutationId: string): { touchedTables: ReplicatedTable[]; removed: boolean } {
    return this.#dropPending(mutationId);
  }

  #dropPending(mutationId: string): { touchedTables: ReplicatedTable[]; removed: boolean } {
    const touched = new Set<ReplicatedTable>();
    let removed = false;
    this.#runInTx(() => {
      removed = this.#removePendingInTx(mutationId, touched);
      if (!removed) return;
      const pending = this.getPendingMutations();
      this.#pruneServerTouchedInTx(pending);
      this.#rebuildAllTablesFromBaseAndReplayInTx();
      for (const t of this.#pendingTables(pending)) touched.add(t);
    });
    return { removed, touchedTables: removed ? [...touched] : [] };
  }

  /**
   * Transient streaming overlay for high-frequency Workers AI token deltas — kept in memory only (never
   * persisted) and cleared as soon as the authoritative message row arrives.
   */
  applyStreamOverlay(delta: StreamDeltaOverlay): { touchedTables: ReplicatedTable[] } {
    const durable = this.#sql
      .exec<{ streaming: number }>("SELECT streaming FROM messages WHERE id = ?", delta.messageId)
      .toArray()[0];
    // A late delta must never resurrect an overlay for a message the server already finalized.
    if (durable && durable.streaming === 0) return { touchedTables: [] };
    this.#streamOverlays.set(delta.messageId, delta);
    return { touchedTables: ["messages"] };
  }

  clearStreamOverlays(threadId: string): { touchedTables: ReplicatedTable[] } {
    return { touchedTables: this.#clearOverlaysForThread(threadId) ? ["messages"] : [] };
  }

  getStreamOverlaysForThread(threadId: string): StreamDeltaOverlay[] {
    const out: StreamDeltaOverlay[] = [];
    for (const item of this.#streamOverlays.values()) {
      if (item.threadId === threadId) out.push(item);
    }
    return out;
  }

  runQuery<TParams, TResult>(query: QueryDefinition<TParams, TResult>, params: TParams): TResult {
    return query.run(this.#sql, params);
  }

  #clearOverlaysForThread(threadId: string): boolean {
    let cleared = false;
    for (const [id, ov] of this.#streamOverlays) {
      if (ov.threadId === threadId) {
        this.#streamOverlays.delete(id);
        cleared = true;
      }
    }
    return cleared;
  }

  /** Removes one pending mutation (if present), recording the tables its preview touched. */
  #removePendingInTx(mutationId: string | undefined, touched: Set<ReplicatedTable>): boolean {
    if (!mutationId) return false;
    const found = this.#sql
      .exec<{ name: string }>("SELECT name FROM _sync_mutations WHERE mutation_id = ?", mutationId)
      .toArray()[0];
    if (!found) return false;
    const def = MUTATION_REGISTRY[found.name as SyncMutationName];
    if (def) for (const t of def.tables) touched.add(t);
    this.#sql.exec("DELETE FROM _sync_mutations WHERE mutation_id = ?", mutationId);
    return true;
  }

  #pendingTables(pending: readonly PendingMutationRecord[]): ReplicatedTable[] {
    const out = new Set<ReplicatedTable>();
    for (const p of pending) {
      const def = MUTATION_REGISTRY[p.name];
      if (def) for (const t of def.tables) out.add(t);
    }
    return [...out];
  }

  /** Server-touched protection is only meaningful while a thread mutation for that source is pending. */
  #pruneServerTouchedInTx(pending: readonly PendingMutationRecord[]): void {
    const live = new Set(pending.filter((p) => isThreadSource(p.source)).map((p) => p.source));
    const stored = this.#sql
      .exec<{ source: string }>("SELECT DISTINCT source FROM _sync_server_touched")
      .toArray();
    for (const { source } of stored) {
      if (!live.has(source as SyncSource)) {
        this.#sql.exec("DELETE FROM _sync_server_touched WHERE source = ?", source);
      }
    }
  }

  #deleteSourceRows(table: ReplicatedTable, threadId: string | null): void {
    if (threadId === null) {
      this.#sql.exec(`DELETE FROM ${table}`);
      this.#sql.exec("DELETE FROM _sync_base_rows WHERE table_name = ?", table);
      return;
    }
    this.#sql.exec(`DELETE FROM ${table} WHERE thread_id = ?`, threadId);
    this.#sql.exec(
      "DELETE FROM _sync_base_rows WHERE table_name = ? AND json_extract(row_json, '$.thread_id') = ?",
      table,
      threadId,
    );
  }

  #rebuildAllTablesFromBaseAndReplayInTx(): void {
    for (const table of REPLICATED_TABLES) {
      this.#sql.exec(`DELETE FROM ${table}`);
    }
    const baseRows = this.#sql
      .exec<{ table_name: ReplicatedTable; row_pk: string; row_json: string }>(
        "SELECT table_name, row_pk, row_json FROM _sync_base_rows",
      )
      .toArray();
    for (const item of baseRows) {
      applyRowOpToSql(this.#sql, {
        table: item.table_name,
        op: "upsert",
        pk: item.row_pk,
        row: JSON.parse(item.row_json) as Record<string, unknown>,
      });
    }
    this.#replayPendingMutationsInTx();
  }

  #replayPendingMutationsInTx(): void {
    if (!this.#userId) return;
    for (const mut of this.getPendingMutations()) {
      const def = MUTATION_REGISTRY[mut.name];
      if (!def?.optimistic) continue;
      (def.optimistic as (sql: SqlStoragePort, inp: unknown, ctx: unknown) => void)(
        this.#sql,
        mut.input,
        {
          mutationId: mut.mutationId,
          userId: this.#userId,
          nowMs: mut.createdAtMs,
          defaultModel: this.#defaultModel,
        },
      );
      // Thread-source effects are previews: rows the server changed since this mutation was queued win.
      if (def.source === "thread") this.#restoreServerRowsInTx(mut.source, mut.seq);
    }
  }

  #restoreServerRowsInTx(source: SyncSource, mutationSeq: number): void {
    const rows = this.#sql
      .exec<{ table_name: ReplicatedTable; row_pk: string }>(
        "SELECT table_name, row_pk FROM _sync_server_touched WHERE source = ? AND max_seq >= ?",
        source,
        mutationSeq,
      )
      .toArray();
    for (const { table_name, row_pk } of rows) {
      const base = this.#sql
        .exec<{ row_json: string }>(
          "SELECT row_json FROM _sync_base_rows WHERE table_name = ? AND row_pk = ?",
          table_name,
          row_pk,
        )
        .toArray()[0];
      applyRowOpToSql(
        this.#sql,
        base
          ? {
              table: table_name,
              op: "upsert",
              pk: row_pk,
              row: JSON.parse(base.row_json) as Record<string, unknown>,
            }
          : { table: table_name, op: "delete", pk: row_pk },
      );
    }
  }

  #getMeta(key: string): string | null {
    const rows = this.#sql
      .exec<{ value: string }>("SELECT value FROM _sync_meta WHERE key = ?", key)
      .toArray();
    return rows[0]?.value ?? null;
  }

  #setMeta(key: string, value: string): void {
    this.#sql.exec(
      "INSERT OR REPLACE INTO _sync_meta (key, value) VALUES (?, ?)",
      key,
      value,
    );
  }
}

// =============================================================================================
// Replica port: the engine as seen by the sync coordinator (in-process or over a Worker RPC)
// =============================================================================================

export interface ReplicaPort {
  applySnapshot(snapshot: SyncSnapshot): Promise<SnapshotApplyResult>;
  applyPatch(patch: SyncPatch): Promise<PatchApplyResult>;
  enqueue(params: {
    mutationId: string;
    name: SyncMutationName;
    input: unknown;
    createdAtMs: number;
  }): Promise<{ touchedTables: ReplicatedTable[] }>;
  reject(mutationId: string): Promise<{ touchedTables: ReplicatedTable[]; removed: boolean }>;
  acknowledge(mutationId: string): Promise<{ touchedTables: ReplicatedTable[]; removed: boolean }>;
  applyStreamOverlay(delta: StreamDeltaOverlay): Promise<{ touchedTables: ReplicatedTable[] }>;
  clearStreamOverlays(threadId: string): Promise<{ touchedTables: ReplicatedTable[] }>;
  getPending(): Promise<PendingMutationRecord[]>;
  getRev(source: SyncSource): Promise<number | null>;
}

/** In-process port (tests and non-worker hosts). */
export function createEnginePort(engine: LocalReplicaEngine): ReplicaPort {
  return {
    applySnapshot: async (s) => engine.applySnapshot(s),
    applyPatch: async (p) => engine.applyPatch(p),
    enqueue: async (p) => engine.enqueueOptimisticMutation(p),
    reject: async (id) => engine.rejectMutation(id),
    acknowledge: async (id) => engine.acknowledgeMutation(id),
    applyStreamOverlay: async (d) => engine.applyStreamOverlay(d),
    clearStreamOverlays: async (t) => engine.clearStreamOverlays(t),
    getPending: async () => engine.getPendingMutations(),
    getRev: async (s) => engine.getRev(s),
  };
}

// =============================================================================================
// Sync coordinator: per-source sync, ref-counted thread subscriptions, durable mutation submission
// =============================================================================================

export type MutateOutcome =
  | {
      readonly kind: "ok";
      readonly deduplicated: boolean;
      readonly patch: SyncPatch | null;
      readonly result: Record<string, unknown>;
    }
  | { readonly kind: "rejected"; readonly error: string }
  /** Offline, 5xx, or timeout: the mutation stays durably queued and is retried with the same id. */
  | { readonly kind: "unavailable" };

export type PullOutcome =
  | { readonly mode: "snapshot"; readonly snapshot: SyncSnapshot }
  | { readonly mode: "patches"; readonly currentRev: number; readonly patches: readonly SyncPatch[] };

export interface SyncSocket {
  send(data: string): void;
  close(): void;
}

export interface SyncSocketHandlers {
  /** Called asynchronously, after `openSocket` returned. */
  onOpen(): void;
  onMessage(raw: string): void;
  onClose(): void;
}

export interface SyncTransport {
  /** Throws when the network or server is unavailable. */
  fetchSnapshot(source: SyncSource): Promise<SyncSnapshot>;
  fetchPull(source: SyncSource, sinceRev: number): Promise<PullOutcome>;
  mutate(request: {
    mutationId: string;
    name: SyncMutationName;
    input: unknown;
    clientNowMs: number;
  }): Promise<MutateOutcome>;
  openSocket(source: SyncSource, handlers: SyncSocketHandlers): SyncSocket;
}

export interface ThreadSyncState {
  /** Rows for this thread exist locally (possibly from an earlier visit). */
  readonly cached: boolean;
  /** The thread has been brought up to date with the server since it was opened. */
  readonly synced: boolean;
  readonly connected: boolean;
  readonly error: string | null;
}

export interface CoordinatorStatus {
  /** Whether the user-source socket is open. */
  readonly connected: boolean;
  readonly lastRev: number;
  readonly pendingCount: number;
  readonly error: string | null;
  readonly threads: Readonly<Record<string, ThreadSyncState>>;
}

export interface SyncCoordinatorOptions {
  readonly port: ReplicaPort;
  readonly transport: SyncTransport;
  readonly onTablesChanged: (tables: readonly ReplicatedTable[]) => void;
  readonly onStatus?: (status: CoordinatorStatus) => void;
  /** Called after an HTTP mutation response advanced `source` (other tabs can pull). */
  readonly onServerCommit?: (source: SyncSource) => void;
  readonly newMutationId?: () => string;
  readonly now?: () => number;
  readonly reconnectDelayMs?: (attempt: number) => number;
}

interface Link {
  readonly source: SyncSource;
  socket: SyncSocket | null;
  attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
  wanted: boolean;
}

interface Waiter {
  /** Set once the mutation is durably in the local queue (before that it cannot be settled). */
  enqueued: boolean;
  resolve: (value: { mutationId: string; result?: Record<string, unknown> }) => void;
  reject: (error: Error) => void;
}

/**
 * Runtime-agnostic orchestration over a `ReplicaPort` and a `SyncTransport`.
 *
 *  - The user source is synced at start (snapshot, or pull since its stored rev) and kept live by one socket.
 *  - Thread sources are loaded ONLY by `subscribeThread` (ref-counted); unsubscribing closes the socket and
 *    keeps the rows cached, so reopening costs a pull since the stored revision.
 *  - Applies for one source are strictly ordered; different sources never block each other.
 *  - Mutations are submitted strictly in queue order (a thread's first message can never overtake `createThread`),
 *    and retried idempotently (same mutation id) from the durable queue whenever a socket reopens.
 */
export class SyncCoordinator {
  readonly #port: ReplicaPort;
  readonly #transport: SyncTransport;
  readonly #onTables: (tables: readonly ReplicatedTable[]) => void;
  readonly #onStatus: ((status: CoordinatorStatus) => void) | undefined;
  readonly #onServerCommit: ((source: SyncSource) => void) | undefined;
  readonly #newMutationId: () => string;
  readonly #now: () => number;
  readonly #reconnectDelayMs: (attempt: number) => number;

  readonly #chains = new Map<string, Promise<unknown>>();
  readonly #links = new Map<string, Link>();
  readonly #threads = new Map<string, { refs: number; generation: number }>();
  readonly #waiters = new Map<string, Waiter>();
  #status: CoordinatorStatus = {
    connected: false,
    lastRev: 0,
    pendingCount: 0,
    error: null,
    threads: {},
  };
  #started = false;
  #stopped = false;
  #flushing: Promise<void> | null = null;
  #flushAgain = false;
  #flushRetry: ReturnType<typeof setTimeout> | null = null;
  #flushRetryAttempt = 0;

  constructor(options: SyncCoordinatorOptions) {
    this.#port = options.port;
    this.#transport = options.transport;
    this.#onTables = options.onTablesChanged;
    this.#onStatus = options.onStatus;
    this.#onServerCommit = options.onServerCommit;
    this.#newMutationId =
      options.newMutationId ??
      (() => `mut_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`);
    this.#now = options.now ?? (() => Date.now());
    this.#reconnectDelayMs =
      options.reconnectDelayMs ?? ((attempt) => Math.min(10_000, 400 * 2 ** Math.min(attempt, 5)));
  }

  getStatus(): CoordinatorStatus {
    return this.#status;
  }

  /** Syncs the user source, opens its socket, replays the durable queue, and loads any already-open threads. */
  async start(): Promise<void> {
    this.#stopped = false;
    this.#started = true;
    await this.syncSource("user");
    if (this.#stopped) return;
    this.#openLink("user");
    await this.#refreshPending();
    void this.flush();
    for (const [threadId, entry] of this.#threads) {
      void this.#startThread(threadId, entry.generation);
    }
  }

  stop(): void {
    this.#stopped = true;
    this.#started = false;
    if (this.#flushRetry) clearTimeout(this.#flushRetry);
    this.#flushRetry = null;
    for (const link of [...this.#links.values()]) this.#closeLink(link);
    this.#links.clear();
    for (const [id, waiter] of this.#waiters) {
      waiter.reject(new Error("Sync coordinator stopped"));
      this.#waiters.delete(id);
    }
    this.#setStatus({ connected: false, threads: {} });
  }

  // ---------------------------------------------------------------------------------------
  // Thread subscriptions
  // ---------------------------------------------------------------------------------------

  /** Opens one thread (ref-counted). Returns an idempotent unsubscribe. */
  subscribeThread(threadId: string): () => void {
    const existing = this.#threads.get(threadId);
    if (existing) {
      existing.refs += 1;
    } else {
      const entry = { refs: 1, generation: 1 };
      this.#threads.set(threadId, entry);
      this.#patchThread(threadId, { cached: false, synced: false, connected: false, error: null });
      if (this.#started) void this.#startThread(threadId, entry.generation);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.unsubscribeThread(threadId);
    };
  }

  unsubscribeThread(threadId: string): void {
    const entry = this.#threads.get(threadId);
    if (!entry) return;
    entry.refs -= 1;
    if (entry.refs > 0) return;
    entry.generation += 1;
    this.#threads.delete(threadId);
    const link = this.#links.get(threadSource(threadId));
    if (link) {
      this.#closeLink(link);
      this.#links.delete(link.source);
    }
    const next = { ...this.#status.threads };
    delete next[threadId];
    this.#setStatus({ threads: next });
    void this.#port
      .clearStreamOverlays(threadId)
      .then((r) => this.#onTables(r.touchedTables))
      .catch(() => {});
  }

  getSubscribedThreadIds(): string[] {
    return [...this.#threads.keys()];
  }

  async #startThread(threadId: string, generation: number): Promise<void> {
    const source = threadSource(threadId);
    await this.syncSource(source, () => this.#threads.get(threadId)?.generation === generation);
    if (this.#stopped || this.#threads.get(threadId)?.generation !== generation) return;
    this.#openLink(source);
  }

  // ---------------------------------------------------------------------------------------
  // Per-source ordered sync
  // ---------------------------------------------------------------------------------------

  /** Brings one source up to date: full snapshot when never loaded, otherwise pull since the stored revision. */
  syncSource(source: SyncSource, stillWanted: () => boolean = () => true): Promise<boolean> {
    return this.#serial(source, async () => {
      if (!stillWanted()) return false;
      return this.#syncNow(source);
    });
  }

  #serial<T>(source: SyncSource, fn: () => Promise<T>): Promise<T> {
    const prev = this.#chains.get(source) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.#chains.set(
      source,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  async #syncNow(source: SyncSource): Promise<boolean> {
    const threadId = threadIdOfSource(source);
    try {
      const rev = await this.#port.getRev(source);
      if (threadId && rev !== null) this.#patchThread(threadId, { cached: true });
      if (rev === null) {
        await this.#applySnapshotNow(await this.#transport.fetchSnapshot(source));
      } else {
        const pulled = await this.#transport.fetchPull(source, rev);
        if (pulled.mode === "snapshot") {
          await this.#applySnapshotNow(pulled.snapshot);
        } else {
          for (const patch of pulled.patches) {
            const res = await this.#port.applyPatch(patch);
            this.#onTables(res.touchedTables);
            if (res.status === "gap") {
              await this.#applySnapshotNow(await this.#transport.fetchSnapshot(source));
              break;
            }
            this.#noteRev(source, res.rev);
          }
        }
      }
      if (threadId) this.#patchThread(threadId, { cached: true, synced: true, error: null });
      else this.#setStatus({ error: null });
      await this.#refreshPending();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (threadId) this.#patchThread(threadId, { error: message });
      else this.#setStatus({ error: message });
      return false;
    }
  }

  async #applySnapshotNow(snapshot: SyncSnapshot): Promise<void> {
    const res = await this.#port.applySnapshot(snapshot);
    this.#onTables(res.touchedTables);
    this.#noteRev(snapshot.source, res.rev);
    const threadId = threadIdOfSource(snapshot.source);
    if (threadId) this.#patchThread(threadId, { cached: true, synced: true, error: null });
  }

  async #applyPatchNow(patch: SyncPatch): Promise<void> {
    const res = await this.#port.applyPatch(patch);
    this.#onTables(res.touchedTables);
    this.#noteRev(patch.source, res.rev);
    if (res.status === "gap" && this.#isWanted(patch.source)) {
      await this.#syncNow(patch.source);
    }
    await this.#refreshPending();
  }

  #isWanted(source: SyncSource): boolean {
    const threadId = threadIdOfSource(source);
    return threadId === null || this.#threads.has(threadId);
  }

  #noteRev(source: SyncSource, rev: number): void {
    if (source === "user" && rev !== this.#status.lastRev) this.#setStatus({ lastRev: rev });
  }

  // ---------------------------------------------------------------------------------------
  // Sockets
  // ---------------------------------------------------------------------------------------

  #openLink(source: SyncSource): void {
    if (this.#stopped) return;
    let link = this.#links.get(source);
    if (!link) {
      link = { source, socket: null, attempt: 0, timer: null, wanted: true };
      this.#links.set(source, link);
    }
    if (link.socket || link.timer) return;
    this.#connectLink(link);
  }

  #connectLink(link: Link): void {
    if (!link.wanted || this.#stopped) return;
    link.timer = null;
    const source = link.source;
    const socket = this.#transport.openSocket(source, {
      onOpen: () => {
        if (!link.wanted || link.socket !== socket) return;
        link.attempt = 0;
        this.#setConnected(source, true);
        void this.#serial(source, async () => {
          const threadId = threadIdOfSource(source);
          const state = threadId ? this.#status.threads[threadId] : undefined;
          // An offline first open may have neither a revision nor an initialized replica. A
          // socket pull from 0 cannot initialize an empty thread, and does not clear sync errors.
          if ((await this.#port.getRev(source)) === null || (state && (!state.synced || state.error))) {
            if (!(await this.#syncNow(source))) return;
          }
          const rev = await this.#port.getRev(source);
          if (link.socket === socket) socket.send(JSON.stringify({ type: "pull", sinceRev: rev ?? 0 }));
        }).catch(() => {});
        void this.flush();
      },
      onMessage: (raw) => {
        if (!link.wanted || link.socket !== socket) return;
        void this.#onSocketMessage(source, raw);
      },
      onClose: () => {
        if (link.socket !== socket) return;
        link.socket = null;
        this.#setConnected(source, false);
        if (!link.wanted || this.#stopped) return;
        const delay = this.#reconnectDelayMs(link.attempt++);
        link.timer = setTimeout(() => this.#connectLink(link), delay);
      },
    });
    link.socket = socket;
  }

  #closeLink(link: Link): void {
    link.wanted = false;
    if (link.timer) clearTimeout(link.timer);
    link.timer = null;
    const socket = link.socket;
    link.socket = null;
    this.#setConnected(link.source, false);
    try {
      socket?.close();
    } catch {}
  }

  #setConnected(source: SyncSource, connected: boolean): void {
    const threadId = threadIdOfSource(source);
    if (threadId) {
      if (this.#threads.has(threadId)) this.#patchThread(threadId, { connected });
    } else {
      this.#setStatus({ connected });
    }
  }

  async #onSocketMessage(source: SyncSource, raw: string): Promise<void> {
    let msg: SyncServerMessage;
    try {
      msg = JSON.parse(raw) as SyncServerMessage;
    } catch {
      return;
    }
    try {
      switch (msg.type) {
        case "snapshot":
          // A socket only ever speaks for its own source.
          if (msg.snapshot.source !== source) return;
          await this.#serial(source, () => this.#applySnapshotNow(msg.snapshot));
          return;
        case "patch":
          if (msg.patch.source !== source) return;
          await this.#serial(source, () => this.#applyPatchNow(msg.patch));
          return;
        case "mutation_rejected":
          await this.#rollback(msg.mutationId, msg.error);
          return;
        case "stream_delta": {
          if (threadIdOfSource(source) !== msg.threadId) return;
          const res = await this.#port.applyStreamOverlay({
            threadId: msg.threadId,
            messageId: msg.messageId,
            runId: msg.runId,
            text: msg.text,
            streaming: msg.streaming,
            createdAtMs: msg.createdAtMs,
          });
          this.#onTables(res.touchedTables);
          return;
        }
        case "pong":
          return;
      }
    } catch (err) {
      this.#setStatus({ error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ---------------------------------------------------------------------------------------
  // Mutations
  // ---------------------------------------------------------------------------------------

  /**
   * Durably enqueues + optimistically applies `name(input)` in ONE local transaction, then submits it.
   * Resolves with the server result, or `{ mutationId }` when the mutation stays queued (offline).
   * Rejects (after rolling back the optimistic effect) when the server refuses it.
   */
  async mutate(
    name: SyncMutationName,
    input: unknown,
  ): Promise<{ mutationId: string; result?: Record<string, unknown> }> {
    const mutationId = this.#newMutationId();
    const createdAtMs = this.#now();
    const completion = new Promise<{ mutationId: string; result?: Record<string, unknown> }>(
      (resolve, reject) => this.#waiters.set(mutationId, { enqueued: false, resolve, reject }),
    );
    completion.catch(() => {});
    try {
      const local = await this.#port.enqueue({ mutationId, name, input, createdAtMs });
      const waiter = this.#waiters.get(mutationId);
      if (waiter) waiter.enqueued = true;
      this.#onTables(local.touchedTables);
    } catch (err) {
      this.#waiters.delete(mutationId);
      throw err;
    }
    await this.#refreshPending();
    void this.flush();
    return completion;
  }

  /** Submits the durable queue in order. Safe to call any time; concurrent calls coalesce. */
  flush(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#flushing) {
      this.#flushAgain = true;
      return this.#flushing;
    }
    this.#flushing = (async () => {
      try {
        do {
          this.#flushAgain = false;
          await this.#drain();
        } while (this.#flushAgain && !this.#stopped);
      } finally {
        this.#flushing = null;
      }
    })();
    return this.#flushing;
  }

  async #drain(): Promise<void> {
    const pending = await this.#port.getPending();
    for (const mut of pending) {
      if (this.#stopped) return;
      const outcome = await this.#transport.mutate({
        mutationId: mut.mutationId,
        name: mut.name,
        input: mut.input,
        clientNowMs: mut.createdAtMs,
      });
      if (outcome.kind === "unavailable") {
        this.#settleAllQueued();
        this.#scheduleFlushRetry();
        return;
      }
      this.#flushRetryAttempt = 0;
      if (outcome.kind === "rejected") {
        await this.#rollback(mut.mutationId, outcome.error);
        continue;
      }
      if (outcome.patch) {
        const patch = outcome.patch;
        await this.#serial(patch.source, () => this.#applyPatchNow(patch));
        this.#onServerCommit?.(patch.source);
      }
      // The server has executed it (idempotently): whatever the stream delivers, the preview is done.
      const acked = await this.#port.acknowledge(mut.mutationId);
      this.#onTables(acked.touchedTables);
      await this.#refreshPending();
      this.#waiters.get(mut.mutationId)?.resolve({ mutationId: mut.mutationId, result: outcome.result });
      this.#waiters.delete(mut.mutationId);
    }
    // Anything that left the queue without this loop seeing it (acked by a socket patch) is done.
    const stillPending = new Set((await this.#port.getPending()).map((p) => p.mutationId));
    for (const [id, waiter] of this.#waiters) {
      if (waiter.enqueued && !stillPending.has(id)) {
        waiter.resolve({ mutationId: id });
        this.#waiters.delete(id);
      }
    }
  }

  async #rollback(mutationId: string, error: string): Promise<void> {
    const res = await this.#port.reject(mutationId);
    this.#onTables(res.touchedTables);
    await this.#refreshPending();
    const waiter = this.#waiters.get(mutationId);
    if (waiter) {
      this.#waiters.delete(mutationId);
      waiter.reject(new Error(error));
    }
  }

  /** Waiters whose mutation could not complete now are resolved as "queued" (it is durable). */
  #settleAllQueued(): void {
    for (const [id, waiter] of this.#waiters) {
      if (!waiter.enqueued) continue;
      waiter.resolve({ mutationId: id });
      this.#waiters.delete(id);
    }
  }

  #scheduleFlushRetry(): void {
    if (this.#flushRetry || this.#stopped) return;
    const delay = this.#reconnectDelayMs(this.#flushRetryAttempt++);
    this.#flushRetry = setTimeout(() => {
      this.#flushRetry = null;
      void this.flush();
    }, delay);
  }

  /** Call when connectivity returns (browser `online` event): reconnect dropped sockets and replay the queue. */
  resume(): void {
    if (this.#stopped || !this.#started) return;
    for (const link of this.#links.values()) {
      const threadId = threadIdOfSource(link.source);
      const state = threadId ? this.#status.threads[threadId] : undefined;
      if (link.socket && state && (!state.synced || state.error)) void this.syncSource(link.source);
      if (!link.socket && link.timer) {
        clearTimeout(link.timer);
        link.timer = null;
        this.#connectLink(link);
      }
    }
    void this.flush();
  }

  // ---------------------------------------------------------------------------------------
  // Status
  // ---------------------------------------------------------------------------------------

  async #refreshPending(): Promise<void> {
    const pending = await this.#port.getPending().catch(() => null);
    if (pending && pending.length !== this.#status.pendingCount) {
      this.#setStatus({ pendingCount: pending.length });
    }
  }

  #patchThread(threadId: string, patch: Partial<ThreadSyncState>): void {
    if (!this.#threads.has(threadId)) return;
    const prev = this.#status.threads[threadId] ?? {
      cached: false,
      synced: false,
      connected: false,
      error: null,
    };
    this.#setStatus({ threads: { ...this.#status.threads, [threadId]: { ...prev, ...patch } } });
  }

  #setStatus(patch: Partial<CoordinatorStatus>): void {
    this.#status = { ...this.#status, ...patch };
    this.#onStatus?.(this.#status);
  }
}
