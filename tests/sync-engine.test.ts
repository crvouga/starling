import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_WORKERS_AI_MODEL } from "../src/domain/ai-config.ts";
import { canonicalResourceId, type ResourceAssociation } from "../src/domain/resources.ts";
import { createDeterministicIdGenerator, type Clock } from "../src/domain/types.ts";
import { LocalReplicaEngine, type StreamDeltaOverlay } from "../src/sync/client-engine.ts";
import type { SyncMutationName } from "../src/sync/mutations.ts";
import type { QueryDefinition } from "../src/sync/primitives.ts";
import {
  getMessages,
  getProfile,
  getResources,
  getThreadSnapshot,
  getThreads,
} from "../src/sync/queries.ts";
import {
  assertTableReplicable,
  FORBIDDEN_REPLICATED_COLUMNS,
  PRIVATE_SERVER_TABLES,
  REPLICATED_TABLE_SCHEMAS,
  REPLICATED_TABLES,
  sanitizeRowForReplication,
  type ReplicatedTable,
  type SyncPatch,
} from "../src/sync/schema.ts";
import type { SqlCursor, SqlStoragePort } from "../src/worker/storage.ts";
import { UserStore } from "../src/worker/user-store.ts";

function wrapNodeSqlite(db: DatabaseSync): SqlStoragePort {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T> {
      const trimmed = query.trim();
      const nonEmptyStatements = trimmed
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      if (bindings.length === 0 && nonEmptyStatements.length > 1) {
        db.exec(trimmed);
        return {
          toArray: () => [],
          one: () => {
            throw new Error("DDL statement returned no rows");
          },
        };
      }
      if (bindings.length === 0 && /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(trimmed)) {
        db.exec(trimmed);
        return {
          toArray: () => [],
          one: () => {
            throw new Error("Transaction statement returned no rows");
          },
        };
      }
      const stmt = db.prepare(trimmed);
      const normalized = bindings.map((b) => (b === undefined ? null : b) as SQLInputValue);
      if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(...normalized) as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length === 0) throw new Error("Expected single row, got none");
            return rows[0]!;
          },
        };
      }
      stmt.run(...normalized);
      return {
        toArray: () => [],
        one: () => {
          throw new Error("Non-SELECT statement returned no rows");
        },
      };
    },
  };
}

class FakeClock implements Clock {
  #now: number;
  constructor(initialMs = 1_750_000_000_000) {
    this.#now = initialMs;
  }
  now(): number {
    return this.#now;
  }
  advance(ms: number): number {
    this.#now += ms;
    return this.#now;
  }
}

/**
 * Reactive table-invalidation harness matching `StarlingSyncClient` + `sqlite-worker.ts`
 * stream overlay merging, backed directly by `LocalReplicaEngine` on `node:sqlite`.
 */
class ReactiveReplicaHarness {
  readonly engine: LocalReplicaEngine;
  readonly #listeners = new Map<ReplicatedTable, Set<() => void>>();

  constructor(sql: SqlStoragePort, defaultModel = DEFAULT_WORKERS_AI_MODEL) {
    this.engine = new LocalReplicaEngine(sql, { defaultModel });
  }

  subscribe<TParams, TResult>(
    query: QueryDefinition<TParams, TResult>,
    params: TParams,
    onResult: (result: TResult) => void,
  ): () => void {
    const emit = () => {
      const raw = this.engine.runQuery(query, params);
      onResult(this.#mergeOverlays(query.name, params, raw) as TResult);
    };
    emit();
    for (const table of query.tables) {
      let set = this.#listeners.get(table);
      if (!set) {
        set = new Set();
        this.#listeners.set(table, set);
      }
      set.add(emit);
    }
    return () => {
      for (const table of query.tables) {
        this.#listeners.get(table)?.delete(emit);
      }
    };
  }

  query<TParams, TResult>(query: QueryDefinition<TParams, TResult>, params: TParams): TResult {
    const raw = this.engine.runQuery(query, params);
    return this.#mergeOverlays(query.name, params, raw) as TResult;
  }

  applySnapshot(snapshot: Parameters<LocalReplicaEngine["applySnapshot"]>[0]) {
    const res = this.engine.applySnapshot(snapshot);
    this.#notify(res.touchedTables);
    return res;
  }

  applyPatch(patch: SyncPatch) {
    const res = this.engine.applyPatch(patch);
    if (res.status === "applied") {
      this.#notify(res.touchedTables);
    }
    return res;
  }

  enqueueOptimisticMutation(params: Parameters<LocalReplicaEngine["enqueueOptimisticMutation"]>[0]) {
    const res = this.engine.enqueueOptimisticMutation(params);
    this.#notify(res.touchedTables);
    return res;
  }

  rejectMutation(mutationId: string) {
    const res = this.engine.rejectMutation(mutationId);
    if (res.removed) {
      this.#notify(res.touchedTables);
    }
    return res;
  }

  applyStreamOverlay(delta: StreamDeltaOverlay) {
    const res = this.engine.applyStreamOverlay(delta);
    this.#notify(res.touchedTables);
    return res;
  }

  #notify(tables: readonly ReplicatedTable[]): void {
    const called = new Set<() => void>();
    for (const table of tables) {
      const set = this.#listeners.get(table);
      if (!set) continue;
      for (const listener of set) {
        if (!called.has(listener)) {
          called.add(listener);
          listener();
        }
      }
    }
  }

  #mergeOverlays(queryName: string, params: unknown, result: unknown): unknown {
    if (queryName === "getMessages" && Array.isArray(result)) {
      const tid = (params as { threadId?: string | null })?.threadId;
      if (!tid) return result;
      const overlays = this.engine.getStreamOverlaysForThread(tid);
      if (overlays.length === 0) return result;
      const merged = [...result] as Array<Record<string, unknown>>;
      for (const ov of overlays) {
        const idx = merged.findIndex((m) => m.id === ov.messageId);
        if (idx >= 0) {
          merged[idx] = { ...merged[idx]!, text: ov.text, streaming: ov.streaming };
        } else {
          merged.push({
            id: ov.messageId,
            role: "assistant",
            text: ov.text,
            streaming: ov.streaming,
            createdAtMs: ov.createdAtMs,
            runId: ov.runId,
          });
        }
      }
      return merged;
    }
    if (queryName === "getThreadSnapshot" && result && typeof result === "object") {
      const snap = result as { id: string; messages: Array<Record<string, unknown>> };
      const overlays = this.engine.getStreamOverlaysForThread(snap.id);
      if (overlays.length === 0) return result;
      const mergedMsgs = [...snap.messages];
      for (const ov of overlays) {
        const idx = mergedMsgs.findIndex((m) => m.id === ov.messageId);
        if (idx >= 0) {
          mergedMsgs[idx] = { ...mergedMsgs[idx]!, text: ov.text, streaming: ov.streaming };
        } else {
          mergedMsgs.push({
            id: ov.messageId,
            role: "assistant",
            text: ov.text,
            streaming: ov.streaming,
            createdAtMs: ov.createdAtMs,
            runId: ov.runId,
          });
        }
      }
      return { ...snap, messages: mergedMsgs };
    }
    return result;
  }
}

function dumpNormalizedReplicatedTables(sql: SqlStoragePort): Record<ReplicatedTable, Record<string, unknown>[]> {
  const dump = {} as Record<ReplicatedTable, Record<string, unknown>[]>;
  for (const table of REPLICATED_TABLES) {
    const schema = REPLICATED_TABLE_SCHEMAS[table];
    const rows = sql
      .exec<Record<string, unknown>>(`SELECT * FROM ${table}`)
      .toArray()
      .map((row) => sanitizeRowForReplication(table, row))
      .sort((a, b) => String(a[schema.pkColumn] ?? "").localeCompare(String(b[schema.pkColumn] ?? "")));
    dump[table] = rows;
  }
  return dump;
}

function syncClientFromServer(client: LocalReplicaEngine, server: UserStore): void {
  const pulled = server.pullSince(client.getLastRev());
  if (pulled.mode === "snapshot") {
    client.applySnapshot(pulled.snapshot);
    return;
  }
  for (const patch of pulled.patches) {
    const res = client.applyPatch(patch);
    if (res.status === "gap") {
      client.applySnapshot(server.getSnapshot());
      return;
    }
  }
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SQLite-to-SQLite Sync Engine (UserStore <-> LocalReplicaEngine on node:sqlite)", () => {
  it("hydrates initial snapshot and drives table-scoped reactive invalidation for all 5 queries", () => {
    const clock = new FakeClock();
    const serverSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const server = new UserStore(serverSql, { clock, ids: createDeterministicIdGenerator(1) });
    server.ensureProfile({ userId: "user_1", login: "alice", name: "Alice" });
    server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "m_init",
      name: "createThread",
      input: {
        threadId: "thr_1",
        title: "Setup billing",
        initialMessage: "Wire Stripe emulator",
        messageId: "msg_1",
        runId: "run_1",
      },
    });

    const clientSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const harness = new ReactiveReplicaHarness(clientSql);
    harness.engine.initializeForUser("user_1");

    const counts = { profile: 0, threads: 0, snapshot: 0, messages: 0, resources: 0 };
    const observed = {
      profile: null as ReturnType<typeof getProfile.run>,
      threads: null as ReturnType<typeof getThreads.run> | null,
      snapshot: null as ReturnType<typeof getThreadSnapshot.run>,
      messages: [] as ReturnType<typeof getMessages.run>,
      resources: [] as ReturnType<typeof getResources.run>,
    };

    const unsubs = [
      harness.subscribe(getProfile, {}, (res) => {
        counts.profile += 1;
        observed.profile = res;
      }),
      harness.subscribe(getThreads, {}, (res) => {
        counts.threads += 1;
        observed.threads = res;
      }),
      harness.subscribe(getThreadSnapshot, { threadId: "thr_1", nowMs: clock.now() }, (res) => {
        counts.snapshot += 1;
        observed.snapshot = res;
      }),
      harness.subscribe(getMessages, { threadId: "thr_1" }, (res) => {
        counts.messages += 1;
        observed.messages = res;
      }),
      harness.subscribe(getResources, { threadId: "thr_1" }, (res) => {
        counts.resources += 1;
        observed.resources = res;
      }),
    ];

    // Hydrate initial snapshot -> all 5 queries update
    harness.applySnapshot(server.getSnapshot());
    expect(observed.profile?.login).toBe("alice");
    expect(observed.threads?.total).toBe(1);
    expect(observed.snapshot?.id).toBe("thr_1");
    expect(observed.messages).toHaveLength(1);
    expect(observed.resources).toHaveLength(0);

    const beforePrefCounts = { ...counts };

    // Updating user_profile invalidates ONLY getProfile (not messages/resources/threads/snapshot!)
    clock.advance(1_000);
    const prefRes = server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "m_pref",
      name: "updatePreferences",
      input: { theme: "dark" },
    });
    harness.applyPatch(prefRes.patch!);
    expect(observed.profile?.preferences.theme).toBe("dark");
    expect(counts.profile).toBe(beforePrefCounts.profile + 1);
    expect(counts.threads).toBe(beforePrefCounts.threads);
    expect(counts.snapshot).toBe(beforePrefCounts.snapshot);
    expect(counts.messages).toBe(beforePrefCounts.messages);
    expect(counts.resources).toBe(beforePrefCounts.resources);

    const beforeResourceCounts = { ...counts };
    // Upserting a resource invalidates resources, threads, and threadSnapshot (NOT profile or messages!)
    clock.advance(1_000);
    const resObj: ResourceAssociation = {
      id: canonicalResourceId({ type: "github_repo", owner: "acme", repo: "billing" }),
      type: "github_repo",
      displayName: "acme/billing",
      subtitle: "GitHub Repository",
      state: "linked",
      resolution: "resolved",
      role: "informational",
      source: "user",
      url: "https://github.com/acme/billing",
      availableActions: [],
      metadata: { owner: "acme", repo: "billing" },
      lastSyncedAtMs: clock.now(),
      staleAfterMs: null,
      version: clock.now(),
    };
    const resPatch = server.upsertResource("thr_1", resObj);
    harness.applyPatch(resPatch!);
    expect(observed.resources).toHaveLength(1);
    expect(counts.resources).toBe(beforeResourceCounts.resources + 1);
    expect(counts.threads).toBe(beforeResourceCounts.threads + 1);
    expect(counts.snapshot).toBe(beforeResourceCounts.snapshot + 1);
    expect(counts.profile).toBe(beforeResourceCounts.profile);
    expect(counts.messages).toBe(beforeResourceCounts.messages);

    for (const unsub of unsubs) unsub();
  });

  it("applies optimistic mutations atomically before server ack and confirms cleanly on ack", () => {
    const clock = new FakeClock();
    const serverSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const server = new UserStore(serverSql, { clock, ids: createDeterministicIdGenerator(1) });
    server.ensureProfile({ userId: "user_1", login: "alice" });

    const clientSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const client = new LocalReplicaEngine(clientSql);
    client.initializeForUser("user_1");
    client.applySnapshot(server.getSnapshot());

    // Optimistic createThread + sendMessage BEFORE server ever hears about them
    client.enqueueOptimisticMutation({
      mutationId: "mut_opt_1",
      name: "createThread",
      input: { threadId: "thr_opt", title: "Optimistic thread" },
      createdAtMs: clock.now(),
    });
    client.enqueueOptimisticMutation({
      mutationId: "mut_opt_2",
      name: "sendMessage",
      input: {
        threadId: "thr_opt",
        messageId: "msg_opt_1",
        runId: "run_opt_1",
        text: "Immediate local echo",
      },
      createdAtMs: clock.now() + 10,
    });

    // Immediately visible in local SQLite before server ack
    expect(client.getPendingMutations()).toHaveLength(2);
    expect(client.runQuery(getThreads, {}).total).toBe(1);
    const optimisticSnap = client.runQuery(getThreadSnapshot, { threadId: "thr_opt" });
    expect(optimisticSnap?.messages[0]?.text).toBe("Immediate local echo");
    expect(optimisticSnap?.lifecycle.section).toBe("working");

    // Server doesn't have the thread yet
    expect(server.listThreads().total).toBe(0);

    // Commit both mutations to server and deliver ack patches
    for (const pending of client.getPendingMutations()) {
      clock.advance(50);
      const res = server.executeClientMutation({
        actorUserId: "user_1",
        mutationId: pending.mutationId,
        name: pending.name,
        input: pending.input,
      });
      const applyRes = client.applyPatch(res.patch!);
      expect(applyRes.status).toBe("applied");
    }

    expect(client.getPendingMutations()).toHaveLength(0);
    expect(dumpNormalizedReplicatedTables(clientSql)).toEqual(
      dumpNormalizedReplicatedTables(serverSql),
    );
  });

  it("rebases pending optimistic mutations cleanly when concurrent authoritative server patches arrive", () => {
    const clock = new FakeClock();
    const serverSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const server = new UserStore(serverSql, { clock, ids: createDeterministicIdGenerator(1) });
    server.ensureProfile({ userId: "user_1", login: "alice" });
    server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "m_a",
      name: "createThread",
      input: { threadId: "thr_a", title: "Thread A" },
    });
    server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "m_b",
      name: "createThread",
      input: { threadId: "thr_b", title: "Thread B" },
    });

    const clientSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const client = new LocalReplicaEngine(clientSql);
    client.initializeForUser("user_1");
    client.applySnapshot(server.getSnapshot());

    // Client has an unacknowledged optimistic message on Thread A
    clock.advance(100);
    client.enqueueOptimisticMutation({
      mutationId: "mut_local_a",
      name: "sendMessage",
      input: {
        threadId: "thr_a",
        messageId: "msg_local_a",
        runId: "run_local_a",
        text: "Pending optimistic work on A",
      },
      createdAtMs: clock.now(),
    });

    // Concurrently, server receives an authoritative mutation on Thread B AND preferences update
    clock.advance(100);
    const patchB = server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_remote_b",
      name: "sendMessage",
      input: {
        threadId: "thr_b",
        messageId: "msg_remote_b",
        runId: "run_remote_b",
        text: "Authoritative update on B",
      },
    }).patch!;
    const patchPref = server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_remote_pref",
      name: "updatePreferences",
      input: { theme: "dark" },
    }).patch!;

    // Apply both authoritative patches BEFORE local mutation on Thread A is acknowledged!
    expect(client.applyPatch(patchB).status).toBe("applied");
    expect(client.applyPatch(patchPref).status).toBe("applied");

    // BOTH survive cleanly without losing pending optimistic work on Thread A!
    expect(client.getPendingMutations().map((m) => m.mutationId)).toEqual(["mut_local_a"]);
    expect(client.runQuery(getMessages, { threadId: "thr_a" }).map((m) => m.text)).toEqual([
      "Pending optimistic work on A",
    ]);
    expect(client.runQuery(getMessages, { threadId: "thr_b" }).map((m) => m.text)).toEqual([
      "Authoritative update on B",
    ]);
    expect(client.runQuery(getProfile, {})?.preferences.theme).toBe("dark");

    // Now acknowledge Thread A's optimistic mutation -> exact convergence!
    const pending = client.getPendingMutations()[0]!;
    const ackA = server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: pending.mutationId,
      name: pending.name,
      input: pending.input,
    }).patch!;
    expect(client.applyPatch(ackA).status).toBe("applied");
    expect(client.getPendingMutations()).toHaveLength(0);
    expect(dumpNormalizedReplicatedTables(clientSql)).toEqual(
      dumpNormalizedReplicatedTables(serverSql),
    );
  });

  it("rolls back a rejected optimistic mutation cleanly without corrupting other pending mutations or base state", () => {
    const clock = new FakeClock();
    const serverSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const server = new UserStore(serverSql, { clock, ids: createDeterministicIdGenerator(1) });
    server.ensureProfile({ userId: "user_1", login: "alice" });
    server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "m_base",
      name: "createThread",
      input: { threadId: "thr_base", title: "Base thread" },
    });

    const clientSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const client = new LocalReplicaEngine(clientSql);
    client.initializeForUser("user_1");
    client.applySnapshot(server.getSnapshot());

    // Queue 2 optimistic mutations: mut_bad (will be rejected) and mut_good (stays pending)
    client.enqueueOptimisticMutation({
      mutationId: "mut_bad",
      name: "sendMessage",
      input: {
        threadId: "thr_base",
        messageId: "msg_bad",
        runId: "run_bad",
        text: "This mutation will be rejected",
      },
      createdAtMs: clock.now(),
    });
    client.enqueueOptimisticMutation({
      mutationId: "mut_good",
      name: "updatePreferences",
      input: { theme: "light", defaultEffort: "high" },
      createdAtMs: clock.now() + 10,
    });

    expect(client.runQuery(getMessages, { threadId: "thr_base" })).toHaveLength(1);
    expect(client.runQuery(getProfile, {})?.preferences.theme).toBe("light");

    // Reject mut_bad -> Thread message rolls back completely, while mut_good preferences stay intact!
    const rejectRes = client.rejectMutation("mut_bad");
    expect(rejectRes.removed).toBe(true);
    expect(client.runQuery(getMessages, { threadId: "thr_base" })).toHaveLength(0);
    expect(client.runQuery(getThreadSnapshot, { threadId: "thr_base" })?.runs).toHaveLength(0);
    expect(client.runQuery(getProfile, {})?.preferences.theme).toBe("light");
    expect(client.getPendingMutations().map((m) => m.mutationId)).toEqual(["mut_good"]);

    // Rejecting non-existent mutationId is an idempotent no-op
    expect(client.rejectMutation("mut_bad").removed).toBe(false);
  });

  it("handles duplicate patches, out-of-order patches, and missing revision gaps with automatic snapshot/delta resync", () => {
    const clock = new FakeClock();
    const serverSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const server = new UserStore(serverSql, { clock, ids: createDeterministicIdGenerator(1) });
    server.ensureProfile({ userId: "user_1", login: "alice" });

    const clientSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const client = new LocalReplicaEngine(clientSql);
    client.initializeForUser("user_1");
    client.applySnapshot(server.getSnapshot());
    const rev0 = client.getLastRev();

    // Generate 3 sequential server patches: rev+1, rev+2, rev+3
    const p1 = server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "m1",
      name: "createThread",
      input: { threadId: "thr_1", title: "One" },
    }).patch!;
    const p2 = server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "m2",
      name: "createThread",
      input: { threadId: "thr_2", title: "Two" },
    }).patch!;
    const p3 = server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "m3",
      name: "createThread",
      input: { threadId: "thr_3", title: "Three" },
    }).patch!;

    expect(p1.rev).toBe(rev0 + 1);
    expect(p2.rev).toBe(rev0 + 2);
    expect(p3.rev).toBe(rev0 + 3);

    // 1. Apply p1 normally
    expect(client.applyPatch(p1).status).toBe("applied");
    expect(client.getLastRev()).toBe(p1.rev);

    // 2. Duplicate delivery of p1 is ignored idempotently
    expect(client.applyPatch(p1)).toEqual({ status: "duplicate", touchedTables: [] });
    expect(client.getLastRev()).toBe(p1.rev);

    // 3. Out-of-order delivery of p3 (skipping p2!) triggers `gap`
    const gapRes = client.applyPatch(p3);
    expect(gapRes).toEqual({ status: "gap", touchedTables: [] });
    expect(client.getLastRev()).toBe(p1.rev);

    // 4. Client recovers cleanly from gap via pullSince (or full snapshot resync)
    const pulled = server.pullSince(client.getLastRev());
    expect(pulled.mode).toBe("patches");
    if (pulled.mode === "patches") {
      expect(pulled.patches.map((p) => p.rev)).toEqual([p2.rev, p3.rev]);
      for (const patch of pulled.patches) {
        expect(client.applyPatch(patch).status).toBe("applied");
      }
    }
    expect(client.getLastRev()).toBe(p3.rev);
    expect(dumpNormalizedReplicatedTables(clientSql)).toEqual(
      dumpNormalizedReplicatedTables(serverSql),
    );

    // 5. When sinceRev is ahead of server or negative, pullSince falls back to full snapshot
    expect(server.pullSince(-1).mode).toBe("snapshot");
    expect(server.pullSince(p3.rev + 50).mode).toBe("snapshot");
  });

  it("recovers durably across crash/reopen on file-backed SQLite and replays pending mutations idempotently", () => {
    const dir = mkdtempSync(join(tmpdir(), "starling-sync-crash-"));
    tempDirs.push(dir);
    const clientDbPath = join(dir, "replica.sqlite");
    const clock = new FakeClock();

    const serverSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const server = new UserStore(serverSql, { clock, ids: createDeterministicIdGenerator(1) });
    server.ensureProfile({ userId: "user_crash", login: "crasher" });
    server.executeClientMutation({
      actorUserId: "user_crash",
      mutationId: "m_existing",
      name: "createThread",
      input: { threadId: "thr_existing", title: "Already synced" },
    });

    const initialRev = server.getCurrentRev();

    // --- Phase 1: Client hydrates, queues offline mutations, and crashes before network flush ---
    {
      const clientDb = new DatabaseSync(clientDbPath);
      const client = new LocalReplicaEngine(wrapNodeSqlite(clientDb));
      expect(client.initializeForUser("user_crash")).toEqual({ reset: false, lastRev: 0 });
      client.applySnapshot(server.getSnapshot());
      expect(client.getLastRev()).toBe(initialRev);

      client.enqueueOptimisticMutation({
        mutationId: "mut_offline_1",
        name: "createThread",
        input: {
          threadId: "thr_offline",
          title: "Drafted offline",
          initialMessage: "Survive tab crash",
          messageId: "msg_offline_1",
          runId: "run_offline_1",
        },
        createdAtMs: clock.now(),
      });
      client.enqueueOptimisticMutation({
        mutationId: "mut_offline_2",
        name: "updatePreferences",
        input: { theme: "dark" },
        createdAtMs: clock.now() + 5,
      });
      expect(client.getPendingMutations()).toHaveLength(2);
      clientDb.close();
    }

    // --- Phase 2: Fresh LocalReplicaEngine reopens the same SQLite file ---
    {
      const clientDb2 = new DatabaseSync(clientDbPath);
      const clientSql2 = wrapNodeSqlite(clientDb2);
      const client2 = new LocalReplicaEngine(clientSql2);
      const initRes = client2.initializeForUser("user_crash");
      expect(initRes).toEqual({ reset: false, lastRev: initialRev });

      // Both unacknowledged mutations survived crash in `_sync_mutations`
      const pending = client2.getPendingMutations();
      expect(pending.map((p) => p.mutationId)).toEqual(["mut_offline_1", "mut_offline_2"]);
      expect(client2.runQuery(getThreads, {}).total).toBe(2);

      // Replay pending mutations TWICE to prove server & client idempotency (zero duplicate rows!)
      const ackPatches: SyncPatch[] = [];
      for (const mut of pending) {
        const first = server.executeClientMutation({
          actorUserId: "user_crash",
          mutationId: mut.mutationId,
          name: mut.name,
          input: mut.input,
        });
        expect(first.deduplicated).toBe(false);

        const duplicateRetry = server.executeClientMutation({
          actorUserId: "user_crash",
          mutationId: mut.mutationId,
          name: mut.name,
          input: mut.input,
        });
        expect(duplicateRetry.deduplicated).toBe(true);
        if (first.patch) ackPatches.push(first.patch);
      }

      for (const patch of ackPatches) {
        expect(client2.applyPatch(patch).status).toBe("applied");
      }

      expect(client2.getPendingMutations()).toHaveLength(0);
      expect(server.getThread("thr_offline")?.messages).toHaveLength(1);
      expect(dumpNormalizedReplicatedTables(clientSql2)).toEqual(
        dumpNormalizedReplicatedTables(serverSql),
      );
      clientDb2.close();
    }
  });

  it("wipes all local tables and pending mutations on wipeAllData() and cross-user switch", () => {
    const clock = new FakeClock();
    const serverSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const server = new UserStore(serverSql, { clock, ids: createDeterministicIdGenerator(1) });
    server.ensureProfile({ userId: "user_alice", login: "alice" });
    server.executeClientMutation({
      actorUserId: "user_alice",
      mutationId: "m_a1",
      name: "createThread",
      input: {
        threadId: "thr_alice",
        title: "Alice secret",
        initialMessage: "Private message",
        messageId: "msg_a1",
        runId: "run_a1",
      },
    });

    const clientSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const client = new LocalReplicaEngine(clientSql);
    client.initializeForUser("user_alice");
    client.applySnapshot(server.getSnapshot());
    client.enqueueOptimisticMutation({
      mutationId: "mut_pending_alice",
      name: "updatePreferences",
      input: { theme: "dark" },
      createdAtMs: clock.now(),
    });
    client.applyStreamOverlay({
      threadId: "thr_alice",
      messageId: "msg_stream_a",
      runId: "run_a1",
      text: "partial secret token",
      streaming: true,
      createdAtMs: clock.now(),
    });

    // Reject cross-tenant snapshot before wipe
    expect(() =>
      client.applySnapshot({
        ...server.getSnapshot(),
        userId: "user_bob",
      }),
    ).toThrow(/Cross-tenant snapshot rejected/);

    // 1. User switch wipes ALL replicated rows, pending mutations, and overlays automatically!
    const switched = client.initializeForUser("user_bob");
    expect(switched).toEqual({ reset: true, lastRev: 0 });
    expect(client.getUserId()).toBe("user_bob");
    expect(client.getLastRev()).toBe(0);
    expect(client.getPendingMutations()).toHaveLength(0);
    expect(client.getStreamOverlaysForThread("thr_alice")).toHaveLength(0);
    expect(client.runQuery(getProfile, {})).toBeNull();
    expect(client.runQuery(getThreads, {}).total).toBe(0);
    for (const table of REPLICATED_TABLES) {
      expect(clientSql.exec(`SELECT * FROM ${table}`).toArray()).toHaveLength(0);
    }

    // 2. Explicit logout wipe (`wipeAllData()`) clears everything as well
    client.applySnapshot({ ...server.getSnapshot(), userId: "user_bob" });
    expect(client.runQuery(getThreads, {}).total).toBe(1);
    client.wipeAllData();
    expect(client.getLastRev()).toBe(0);
    expect(client.getPendingMutations()).toHaveLength(0);
    expect(client.runQuery(getThreads, {}).total).toBe(0);
  });

  it("mechanically enforces the replication boundary so private tables and secret columns never leak", () => {
    const clock = new FakeClock();
    const emittedPatches: SyncPatch[] = [];
    const serverSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const server = new UserStore(serverSql, {
      clock,
      ids: createDeterministicIdGenerator(1),
      hooks: { onPatch: (p) => emittedPatches.push(p) },
    });

    server.ensureProfile({
      userId: "user_sec",
      login: "sec",
      githubConnected: true,
      githubLogin: "sec",
    });
    server.recordWebhookDeliveryIfNew("del_private_1");
    server.checkAndRegisterSandboxStart("sbx_priv_1", "thr_priv_1");
    server.recordUsage({ workerRequests: 100, agentInputTokens: 5000 });

    const snapshot = server.getSnapshot();
    const snapshotKeys = Object.keys(snapshot.tables);

    // Snapshot contains ONLY REPLICATED_TABLES and ZERO PRIVATE_SERVER_TABLES
    expect(snapshotKeys.sort()).toEqual([...REPLICATED_TABLES].sort());
    for (const privTable of PRIVATE_SERVER_TABLES) {
      expect(snapshotKeys).not.toContain(privTable);
      expect(() => assertTableReplicable(privTable)).toThrow(/not replicable/);
    }

    // Serialized snapshot & every emitted SyncPatch contain ZERO private table values or forbidden secret columns
    const allWireJson = JSON.stringify({ snapshot, emittedPatches });
    expect(allWireJson).not.toContain("del_private_1");
    expect(allWireJson).not.toContain("sbx_priv_1");
    for (const privTable of PRIVATE_SERVER_TABLES) {
      expect(allWireJson).not.toContain(privTable);
    }
    for (const forbidden of FORBIDDEN_REPLICATED_COLUMNS) {
      expect(allWireJson).not.toContain(`"${forbidden}"`);
    }
    expect(FORBIDDEN_REPLICATED_COLUMNS.has("github_token")).toBe(true);
    expect(FORBIDDEN_REPLICATED_COLUMNS.has("clerk_secret_key")).toBe(true);
    expect(FORBIDDEN_REPLICATED_COLUMNS.has("access_token")).toBe(true);
    expect(FORBIDDEN_REPLICATED_COLUMNS.has("session_secret")).toBe(true);

    // sanitizeRowForReplication strips any forbidden / non-schema columns mechanically
    const dirtyRow: Record<string, unknown> = {
      user_id: "user_sec",
      login: "sec",
      name: "Sec",
      avatar_url: null,
      github_connected: 1,
      github_login: "sec",
      theme: "dark",
      default_effort: "medium",
      inactivity_timeout_ms: 600_000,
      max_concurrent_sandboxes: 2,
      monthly_budget_usd: 25,
      issue_automation_repos_json: "[]",
      issue_automation_trusted_actors_json: "[]",
      updated_at_ms: clock.now(),
      github_token: "ghp_super_secret_token_1234567890abcdef",
      clerk_secret_key: "sk_live_clerk_secret_key_999",
      access_token: "tok_secret",
      refresh_token: "ref_secret",
      api_key: "sk-proj-secret",
      session_secret: "sess_secret",
      webhook_secret: "wh_secret",
      password: "pw_secret",
    };
    const sanitized = sanitizeRowForReplication("user_profile", dirtyRow);
    for (const forbidden of FORBIDDEN_REPLICATED_COLUMNS) {
      expect(forbidden in sanitized).toBe(false);
    }
    expect(sanitized.github_connected).toBe(1);
    expect(sanitized.github_login).toBe("sec");
  });

  it("merges transient stream_delta overlays with getThreadSnapshot/getMessages and clears cleanly once durable message lands", () => {
    const clock = new FakeClock();
    const serverSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const server = new UserStore(serverSql, { clock, ids: createDeterministicIdGenerator(1) });
    server.ensureProfile({ userId: "user_1", login: "alice" });
    server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "m_1",
      name: "createThread",
      input: {
        threadId: "thr_stream",
        title: "Stream test",
        initialMessage: "Explain sync engine",
        messageId: "msg_user_1",
        runId: "run_stream_1",
      },
    });

    const clientSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const harness = new ReactiveReplicaHarness(clientSql);
    harness.engine.initializeForUser("user_1");
    harness.applySnapshot(server.getSnapshot());

    const observedTexts: string[] = [];
    const unsub = harness.subscribe(
      getThreadSnapshot,
      { threadId: "thr_stream", nowMs: clock.now() },
      (snap) => {
        const last = snap?.messages.at(-1);
        if (last) observedTexts.push(`${last.role}:${last.text}:${Boolean(last.streaming)}`);
      },
    );

    // Stream incremental assistant deltas (transient overlay — zero SQLite writes)
    harness.applyStreamOverlay({
      threadId: "thr_stream",
      messageId: "msg_asst_1",
      runId: "run_stream_1",
      text: "The sync engine ",
      streaming: true,
      createdAtMs: clock.now() + 10,
    });
    harness.applyStreamOverlay({
      threadId: "thr_stream",
      messageId: "msg_asst_1",
      runId: "run_stream_1",
      text: "The sync engine uses SQLite.",
      streaming: true,
      createdAtMs: clock.now() + 20,
    });

    expect(harness.engine.getStreamOverlaysForThread("thr_stream")).toHaveLength(1);
    expect(harness.query(getMessages, { threadId: "thr_stream" }).at(-1)?.text).toBe(
      "The sync engine uses SQLite.",
    );

    // Durable assistant message commits on server and arrives as SyncPatch -> overlay clears cleanly!
    const durablePatch = server.recordAssistantMessage({
      threadId: "thr_stream",
      runId: "run_stream_1",
      messageId: "msg_asst_1",
      text: "The sync engine uses SQLite WASM + Durable Objects.",
      streaming: false,
    })!;
    harness.applyPatch(durablePatch);

    expect(harness.engine.getStreamOverlaysForThread("thr_stream")).toHaveLength(0);
    const finalSnap = harness.query(getThreadSnapshot, { threadId: "thr_stream" });
    expect(finalSnap?.messages).toHaveLength(2);
    expect(finalSnap?.messages[1]?.text).toBe(
      "The sync engine uses SQLite WASM + Durable Objects.",
    );
    expect(finalSnap?.messages[1]?.streaming).toBeUndefined();
    expect(observedTexts).toEqual([
      "user:Explain sync engine:false",
      "assistant:The sync engine :true",
      "assistant:The sync engine uses SQLite.:true",
      "assistant:The sync engine uses SQLite WASM + Durable Objects.:false",
    ]);
    unsub();
  });

  it("applies @model: and @effort: directives as execution config without creating stateful resources", () => {
    const clock = new FakeClock();
    const serverSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const server = new UserStore(serverSql, { clock, ids: createDeterministicIdGenerator(1) });
    server.ensureProfile({ userId: "user_1", login: "alice" });

    const clientSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
    const client = new LocalReplicaEngine(clientSql);
    client.initializeForUser("user_1");
    client.applySnapshot(server.getSnapshot());

    const msgInput = {
      threadId: "thr_mentions",
      title: "New thread",
      initialMessage:
        "@model:glm-5.3-flash @effort:xhigh @repo:acme/web @file:src/checkout.ts Fix rounding bug",
      messageId: "msg_mentions_1",
      runId: "run_mentions_1",
    };

    // Optimistic client apply
    client.enqueueOptimisticMutation({
      mutationId: "mut_mentions",
      name: "createThread",
      input: msgInput,
      createdAtMs: clock.now(),
    });
    const optSnap = client.runQuery(getThreadSnapshot, { threadId: "thr_mentions" })!;
    expect(optSnap.model).toBe("@cf/zai-org/glm-5.3-flash");
    expect(optSnap.effort).toBe("xhigh");
    expect(optSnap.title).toBe("Fix rounding bug");
    expect(optSnap.resources.map((r) => r.id).sort()).toEqual([
      "artifact:file:src/checkout.ts",
      "github:repo:acme/web",
    ]);

    // Authoritative server commit matches identically and NEVER creates resources for @model or @effort
    const res = server.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_mentions",
      name: "createThread",
      input: msgInput,
    });
    client.applyPatch(res.patch!);

    const serverSnap = server.getThread("thr_mentions")!;
    expect(serverSnap.model).toBe("@cf/zai-org/glm-5.3-flash");
    expect(serverSnap.effort).toBe("xhigh");
    expect(serverSnap.resources).toHaveLength(2);
    expect(serverSnap.resources.some((r) => r.id.includes("model") || r.id.includes("effort"))).toBe(
      false,
    );
    expect(dumpNormalizedReplicatedTables(clientSql)).toEqual(
      dumpNormalizedReplicatedTables(serverSql),
    );
  });

  it("property-based multi-client convergence: 2 independent LocalReplicaEngines + 1 UserStore converge across all 9 REPLICATED_TABLES under random drops, duplicates, and reordering", () => {
    type SimOp =
      | { kind: "createThread"; clientIdx: 0 | 1; slot: number; title: string; withInitial: boolean }
      | { kind: "sendMessage"; clientIdx: 0 | 1; slot: number; text: string; mode: "send" | "queue" | "steer" }
      | { kind: "snoozeThread"; clientIdx: 0 | 1; slot: number; offsetMs: number }
      | { kind: "unsnoozeThread"; clientIdx: 0 | 1; slot: number }
      | { kind: "settleThread"; clientIdx: 0 | 1; slot: number }
      | { kind: "reactivateThread"; clientIdx: 0 | 1; slot: number }
      | { kind: "updatePreferences"; clientIdx: 0 | 1; theme: "system" | "light" | "dark"; effort: "low" | "medium" | "high" | "xhigh" }
      | { kind: "deliverRandom"; clientIdx: 0 | 1; mode: "next" | "duplicate" | "drop" | "out_of_order" };

    const opArb: fc.Arbitrary<SimOp> = fc.oneof(
      fc.record({
        kind: fc.constant("createThread" as const),
        clientIdx: fc.constantFrom(0 as const, 1 as const),
        slot: fc.integer({ min: 0, max: 3 }),
        title: fc.constantFrom("Checkout", "Payments", "Search", "Auth"),
        withInitial: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("sendMessage" as const),
        clientIdx: fc.constantFrom(0 as const, 1 as const),
        slot: fc.integer({ min: 0, max: 3 }),
        text: fc.constantFrom(
          "Fix unit test",
          "@effort:high Inspect PR",
          "@repo:acme/shop Check cart",
          "Run vitest",
        ),
        mode: fc.constantFrom("send" as const, "queue" as const, "steer" as const),
      }),
      fc.record({
        kind: fc.constant("snoozeThread" as const),
        clientIdx: fc.constantFrom(0 as const, 1 as const),
        slot: fc.integer({ min: 0, max: 3 }),
        offsetMs: fc.integer({ min: 10_000, max: 3_600_000 }),
      }),
      fc.record({
        kind: fc.constant("unsnoozeThread" as const),
        clientIdx: fc.constantFrom(0 as const, 1 as const),
        slot: fc.integer({ min: 0, max: 3 }),
      }),
      fc.record({
        kind: fc.constant("settleThread" as const),
        clientIdx: fc.constantFrom(0 as const, 1 as const),
        slot: fc.integer({ min: 0, max: 3 }),
      }),
      fc.record({
        kind: fc.constant("reactivateThread" as const),
        clientIdx: fc.constantFrom(0 as const, 1 as const),
        slot: fc.integer({ min: 0, max: 3 }),
      }),
      fc.record({
        kind: fc.constant("updatePreferences" as const),
        clientIdx: fc.constantFrom(0 as const, 1 as const),
        theme: fc.constantFrom("system" as const, "light" as const, "dark" as const),
        effort: fc.constantFrom("low" as const, "medium" as const, "high" as const, "xhigh" as const),
      }),
      fc.record({
        kind: fc.constant("deliverRandom" as const),
        clientIdx: fc.constantFrom(0 as const, 1 as const),
        mode: fc.constantFrom(
          "next" as const,
          "duplicate" as const,
          "drop" as const,
          "out_of_order" as const,
        ),
      }),
    );

    fc.assert(
      fc.property(fc.array(opArb, { minLength: 8, maxLength: 28 }), (ops) => {
        const clock = new FakeClock(1_750_000_000_000);
        const serverSql = wrapNodeSqlite(new DatabaseSync(":memory:"));
        const inboxes: [SyncPatch[], SyncPatch[]] = [[], []];
        const appliedHistory: [SyncPatch[], SyncPatch[]] = [[], []];

        const server = new UserStore(serverSql, {
          clock,
          ids: createDeterministicIdGenerator(1),
          hooks: {
            onPatch: (patch) => {
              inboxes[0].push(patch);
              inboxes[1].push(patch);
            },
          },
        });
        server.ensureProfile({ userId: "user_pbt", login: "pbt" });

        const clientSqls: [SqlStoragePort, SqlStoragePort] = [
          wrapNodeSqlite(new DatabaseSync(":memory:")),
          wrapNodeSqlite(new DatabaseSync(":memory:")),
        ];
        const clients: [LocalReplicaEngine, LocalReplicaEngine] = [
          new LocalReplicaEngine(clientSqls[0]),
          new LocalReplicaEngine(clientSqls[1]),
        ];

        const initialSnap = server.getSnapshot();
        inboxes[0].length = 0;
        inboxes[1].length = 0;
        for (const c of clients) {
          c.initializeForUser("user_pbt");
          c.applySnapshot(initialSnap);
        }

        const createdSlots = new Set<number>();
        let mutCounter = 0;

        const enqueueAndMaybeFlush = (
          clientIdx: 0 | 1,
          name: SyncMutationName,
          input: unknown,
          flushImmediately: boolean,
        ) => {
          mutCounter += 1;
          const mutationId = `mut_${clientIdx}_${mutCounter}`;
          clock.advance(10);
          clients[clientIdx].enqueueOptimisticMutation({
            mutationId,
            name,
            input,
            createdAtMs: clock.now(),
          });
          if (flushImmediately) {
            clock.advance(5);
            server.executeClientMutation({
              actorUserId: "user_pbt",
              mutationId,
              name,
              input,
            });
          }
        };

        for (let i = 0; i < ops.length; i++) {
          const op = ops[i]!;
          const threadId = `thr_slot_${"slot" in op ? op.slot : 0}`;
          const flushNow = i % 3 !== 0; // Leave ~1/3 buffered offline for rebase & later flush!

          switch (op.kind) {
            case "createThread": {
              createdSlots.add(op.slot);
              enqueueAndMaybeFlush(
                op.clientIdx,
                "createThread",
                {
                  threadId,
                  title: op.title,
                  ...(op.withInitial
                    ? {
                        initialMessage: `Start ${op.title}`,
                        messageId: `msg_init_${op.clientIdx}_${i}`,
                        runId: `run_init_${op.clientIdx}_${i}`,
                      }
                    : {}),
                },
                flushNow,
              );
              break;
            }
            case "sendMessage": {
              if (!createdSlots.has(op.slot)) break;
              enqueueAndMaybeFlush(
                op.clientIdx,
                "sendMessage",
                {
                  threadId,
                  messageId: `msg_${op.clientIdx}_${i}`,
                  runId: `run_${op.clientIdx}_${i}`,
                  queuedId: `qcmd_${op.clientIdx}_${i}`,
                  text: op.text,
                  mode: op.mode,
                },
                flushNow,
              );
              break;
            }
            case "snoozeThread": {
              if (!createdSlots.has(op.slot)) break;
              enqueueAndMaybeFlush(
                op.clientIdx,
                "snoozeThread",
                {
                  threadId,
                  rule: { kind: "until_time", wakeAtMs: clock.now() + op.offsetMs },
                },
                flushNow,
              );
              break;
            }
            case "unsnoozeThread": {
              if (!createdSlots.has(op.slot)) break;
              enqueueAndMaybeFlush(op.clientIdx, "unsnoozeThread", { threadId }, flushNow);
              break;
            }
            case "settleThread": {
              if (!createdSlots.has(op.slot)) break;
              enqueueAndMaybeFlush(
                op.clientIdx,
                "settleThread",
                { threadId, acknowledgedObligations: [] },
                flushNow,
              );
              break;
            }
            case "reactivateThread": {
              if (!createdSlots.has(op.slot)) break;
              enqueueAndMaybeFlush(op.clientIdx, "reactivateThread", { threadId }, flushNow);
              break;
            }
            case "updatePreferences": {
              enqueueAndMaybeFlush(
                op.clientIdx,
                "updatePreferences",
                { theme: op.theme, defaultEffort: op.effort },
                flushNow,
              );
              break;
            }
            case "deliverRandom": {
              const inbox = inboxes[op.clientIdx];
              const client = clients[op.clientIdx];
              const hist = appliedHistory[op.clientIdx];
              if (op.mode === "duplicate" && hist.length > 0) {
                const dup = hist[hist.length - 1]!;
                expect(client.applyPatch(dup).status).toBe("duplicate");
              } else if (op.mode === "drop" && inbox.length > 0) {
                inbox.shift(); // Drop a patch to force future revision gap!
              } else if (op.mode === "out_of_order" && inbox.length > 1) {
                const patch = inbox.pop()!;
                const res = client.applyPatch(patch);
                if (res.status === "gap") {
                  syncClientFromServer(client, server);
                } else if (res.status === "applied") {
                  hist.push(patch);
                }
              } else if (inbox.length > 0) {
                const patch = inbox.shift()!;
                const res = client.applyPatch(patch);
                if (res.status === "gap") {
                  syncClientFromServer(client, server);
                } else if (res.status === "applied") {
                  hist.push(patch);
                }
              }
              break;
            }
          }
        }

        // Final synchronization phase: flush ALL pending mutations from both clients (idempotently)
        for (const clientIdx of [0, 1] as const) {
          for (const pending of clients[clientIdx].getPendingMutations()) {
            clock.advance(5);
            server.executeClientMutation({
              actorUserId: "user_pbt",
              mutationId: pending.mutationId,
              name: pending.name,
              input: pending.input,
            });
          }
        }

        // Pull all missing revisions / snapshot on both clients
        syncClientFromServer(clients[0], server);
        syncClientFromServer(clients[1], server);

        expect(clients[0].getPendingMutations()).toHaveLength(0);
        expect(clients[1].getPendingMutations()).toHaveLength(0);
        expect(clients[0].getLastRev()).toBe(server.getCurrentRev());
        expect(clients[1].getLastRev()).toBe(server.getCurrentRev());

        const serverDump = dumpNormalizedReplicatedTables(serverSql);
        const client0Dump = dumpNormalizedReplicatedTables(clientSqls[0]);
        const client1Dump = dumpNormalizedReplicatedTables(clientSqls[1]);

        expect(client0Dump).toEqual(serverDump);
        expect(client1Dump).toEqual(serverDump);
      }),
      { numRuns: 35 },
    );
  });
});
