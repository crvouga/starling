import { DEFAULT_WORKERS_AI_MODEL } from "../domain/ai-config.ts";
import type { SqlStoragePort } from "../worker/storage.ts";
import { MUTATION_REGISTRY, type SyncMutationName } from "./mutations.ts";
import type { QueryDefinition } from "./primitives.ts";
import {
  applyRowOpToSql,
  assertTableReplicable,
  CLIENT_SYNC_META_DDL,
  REPLICATED_SCHEMA_DDL,
  REPLICATED_TABLE_SCHEMAS,
  REPLICATED_TABLES,
  sanitizeRowForReplication,
  SYNC_SCHEMA_VERSION,
  type ReplicatedTable,
  type SyncPatch,
  type SyncSnapshot,
} from "./schema.ts";

export interface PendingMutationRecord {
  readonly mutationId: string;
  readonly seq: number;
  readonly name: SyncMutationName;
  readonly input: unknown;
  readonly createdAtMs: number;
  readonly status: "pending" | "inflight";
}

export interface StreamDeltaOverlay {
  readonly threadId: string;
  readonly messageId: string;
  readonly runId: string;
  readonly text: string;
  readonly streaming: boolean;
  readonly createdAtMs: number;
}

/**
 * Runtime-agnostic local SQLite replica engine.
 * Runs identically inside:
 *  - Browser SQLite WASM Web Worker (`@sqlite.org/sqlite-wasm` + `opfs-sahpool`)
 *  - Deterministic Node `node:sqlite` property & simulation tests
 *
 * Guarantees:
 *  - Atomic local mutation enqueue + optimistic apply in ONE SQLite transaction.
 *  - Authoritative revision patches NEVER silently overwrite pending optimistic work
 *    (automatic deterministic rebase from `_sync_base_rows` + `_sync_mutations`).
 *  - Duplicate and out-of-order patches are handled idempotently; revision gaps trigger pull/resync.
 *  - Cross-user auth changes or schema upgrades wipe stale local replicas automatically.
 */
export class LocalReplicaEngine {
  readonly #sql: SqlStoragePort;
  readonly #defaultModel: string;
  #userId: string | null = null;
  #lastRev = 0;
  readonly #streamOverlays = new Map<string, StreamDeltaOverlay>();

  constructor(sql: SqlStoragePort, options?: { defaultModel?: string }) {
    this.#sql = sql;
    this.#defaultModel = options?.defaultModel ?? DEFAULT_WORKERS_AI_MODEL;
    this.#initSchema();
  }

  #initSchema(): void {
    this.#sql.exec(REPLICATED_SCHEMA_DDL);
    this.#sql.exec(CLIENT_SYNC_META_DDL);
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

  initializeForUser(userId: string): { reset: boolean; lastRev: number } {
    this.#userId = userId;
    const storedVersion = this.#getMeta("schema_version");
    const storedUser = this.#getMeta("user_id");
    const storedRev = Number(this.#getMeta("last_rev") ?? "0");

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
          this.#sql.exec("DELETE FROM _sync_mutations");
          this.#sql.exec("DELETE FROM _sync_meta");
        });
        this.#sql.exec(REPLICATED_SCHEMA_DDL);
      } else {
        this.wipeAllData();
      }
      this.#runInTx(() => {
        this.#setMeta("schema_version", String(SYNC_SCHEMA_VERSION));
        this.#setMeta("user_id", userId);
        this.#setMeta("last_rev", "0");
      });
      this.#lastRev = 0;
      return { reset: true, lastRev: 0 };
    }

    if (storedUser === null) {
      this.#runInTx(() => {
        this.#setMeta("schema_version", String(SYNC_SCHEMA_VERSION));
        this.#setMeta("user_id", userId);
        this.#setMeta("last_rev", String(Number.isFinite(storedRev) ? storedRev : 0));
      });
    }
    this.#lastRev = Number.isFinite(storedRev) ? storedRev : 0;
    return { reset: false, lastRev: this.#lastRev };
  }

  wipeAllData(): void {
    this.#streamOverlays.clear();
    this.#runInTx(() => {
      for (const table of REPLICATED_TABLES) {
        this.#sql.exec(`DELETE FROM ${table}`);
      }
      this.#sql.exec("DELETE FROM _sync_base_rows");
      this.#sql.exec("DELETE FROM _sync_mutations");
      this.#sql.exec("DELETE FROM _sync_meta");
    });
    this.#lastRev = 0;
  }

  getLastRev(): number {
    return this.#lastRev;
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
      .map((r) => ({
        mutationId: r.mutation_id,
        seq: r.seq,
        name: r.name as SyncMutationName,
        input: JSON.parse(r.input_json),
        createdAtMs: r.created_at_ms,
        status: r.status,
      }));
  }

  /**
   * Atomically loads an authoritative full snapshot and rebases any locally queued
   * unacknowledged mutations cleanly on top.
   */
  applySnapshot(snapshot: SyncSnapshot): { touchedTables: ReplicatedTable[] } {
    if (snapshot.schemaVersion !== SYNC_SCHEMA_VERSION) {
      throw new Error(
        `Sync schema version mismatch: expected ${SYNC_SCHEMA_VERSION}, got ${snapshot.schemaVersion}`,
      );
    }
    if (this.#userId && snapshot.userId !== this.#userId) {
      throw new Error("Cross-tenant snapshot rejected");
    }
    this.#userId = snapshot.userId;

    this.#runInTx(() => {
      this.#sql.exec("DELETE FROM _sync_base_rows");
      for (const table of REPLICATED_TABLES) {
        this.#sql.exec(`DELETE FROM ${table}`);
        const schema = REPLICATED_TABLE_SCHEMAS[table];
        const rows = snapshot.tables[table] ?? [];
        for (const rawRow of rows) {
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

      // Replay any pending local mutations deterministically on top of authoritative snapshot.
      this.#replayPendingMutationsInTx();

      this.#setMeta("schema_version", String(SYNC_SCHEMA_VERSION));
      this.#setMeta("user_id", snapshot.userId);
      this.#setMeta("last_rev", String(snapshot.rev));
    });

    this.#lastRev = snapshot.rev;
    this.#streamOverlays.clear();
    return { touchedTables: [...REPLICATED_TABLES] };
  }

  /**
   * Atomically applies an authoritative transactional revision patch.
   * Returns:
   *  - `duplicate` if `patch.rev <= lastRev` (idempotently ignored)
   *  - `gap` if `patch.rev > lastRev + 1` (caller must pull missing revisions or resync snapshot)
   *  - `applied` if applied transactionally with optimistic rebase when needed
   */
  applyPatch(patch: SyncPatch): {
    status: "applied" | "duplicate" | "gap";
    touchedTables: ReplicatedTable[];
  } {
    if (patch.rev <= this.#lastRev) {
      return { status: "duplicate", touchedTables: [] };
    }
    if (this.#lastRev > 0 && patch.rev > this.#lastRev + 1) {
      return { status: "gap", touchedTables: [] };
    }

    const touchedSet = new Set<ReplicatedTable>();
    for (const op of patch.ops) {
      assertTableReplicable(op.table);
      touchedSet.add(op.table);
    }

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

      let ackedHadMutation = false;
      if (patch.ackedMutationId) {
        const found = this.#sql
          .exec<{ mutation_id: string; name: string }>(
            "SELECT mutation_id, name FROM _sync_mutations WHERE mutation_id = ?",
            patch.ackedMutationId,
          )
          .toArray();
        if (found.length > 0) {
          ackedHadMutation = true;
          const def = MUTATION_REGISTRY[found[0]!.name as SyncMutationName];
          if (def) {
            for (const t of def.tables) touchedSet.add(t);
          }
          this.#sql.exec(
            "DELETE FROM _sync_mutations WHERE mutation_id = ?",
            patch.ackedMutationId,
          );
        }
      }

      const pendingCount =
        this.#sql
          .exec<{ c: number }>("SELECT COUNT(*) AS c FROM _sync_mutations")
          .toArray()[0]?.c ?? 0;

      if (pendingCount === 0 && !ackedHadMutation) {
        // Fast path: no optimistic mutations in flight — apply ops directly to materialized tables.
        for (const op of patch.ops) {
          applyRowOpToSql(this.#sql, op);
          if (op.table === "messages" && op.op === "upsert") {
            this.#streamOverlays.delete(op.pk);
          }
        }
      } else {
        // Rebase path: materialize clean authoritative base + replay remaining pending mutations.
        this.#rebuildAllTablesFromBaseAndReplayInTx();
        for (const table of REPLICATED_TABLES) touchedSet.add(table);
        for (const op of patch.ops) {
          if (op.table === "messages" && op.op === "upsert") {
            this.#streamOverlays.delete(op.pk);
          }
        }
      }

      this.#setMeta("last_rev", String(patch.rev));
    });

    this.#lastRev = patch.rev;
    return { status: "applied", touchedTables: Array.from(touchedSet) };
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
   * Rolls back a server-rejected optimistic mutation cleanly while preserving all
   * other still-pending optimistic mutations.
   */
  rejectMutation(mutationId: string): { touchedTables: ReplicatedTable[]; removed: boolean } {
    let removed = false;
    this.#runInTx(() => {
      const existing = this.#sql
        .exec<{ mutation_id: string }>(
          "SELECT mutation_id FROM _sync_mutations WHERE mutation_id = ?",
          mutationId,
        )
        .toArray();
      if (existing.length === 0) return;
      removed = true;
      this.#sql.exec("DELETE FROM _sync_mutations WHERE mutation_id = ?", mutationId);
      this.#rebuildAllTablesFromBaseAndReplayInTx();
    });
    return {
      removed,
      touchedTables: removed ? [...REPLICATED_TABLES] : [],
    };
  }

  /**
   * Transient streaming overlay for high-frequency Workers AI token deltas —
   * avoids hammering SQLite on every token while reconciling cleanly once the
   * authoritative message row commits.
   */
  applyStreamOverlay(delta: StreamDeltaOverlay): { touchedTables: ReplicatedTable[] } {
    if (delta.streaming) {
      this.#streamOverlays.set(delta.messageId, delta);
    } else {
      this.#streamOverlays.delete(delta.messageId);
    }
    return { touchedTables: ["messages"] };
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
    const pending = this.getPendingMutations();
    for (const mut of pending) {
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
