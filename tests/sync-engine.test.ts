import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createDeterministicIdGenerator, type Clock } from "../src/domain/types.ts";
import {
  createEnginePort,
  LocalReplicaEngine,
  SyncCoordinator,
  type MutateOutcome,
  type PullOutcome,
  type SyncSocket,
  type SyncSocketHandlers,
  type SyncTransport,
} from "../src/sync/client-engine.ts";
import { mutationTarget, type SyncMutationName } from "../src/sync/mutations.ts";
import { getMachines, getMessages, getProfile, getThreadSnapshot, getThreads } from "../src/sync/queries.ts";
import {
  assertTableReplicable,
  FORBIDDEN_REPLICATED_COLUMNS,
  PRIVATE_SERVER_TABLES,
  REPLICATED_TABLE_SCHEMAS,
  REPLICATED_TABLES,
  sanitizeRowForReplication,
  THREAD_SOURCE_TABLES,
  threadSource,
  USER_SOURCE_TABLES,
  type ReplicatedTable,
  type SyncPatch,
  type SyncSnapshot,
  type SyncSource,
} from "../src/sync/schema.ts";
import type { SqlStoragePort } from "../src/worker/storage.ts";
import { ThreadStore } from "../src/worker/thread-store.ts";
import { UserStore } from "../src/worker/user-store.ts";
import { wrapNodeSqlite } from "./helpers/sqlite.ts";

const USER = "user_1";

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

function memSql(): SqlStoragePort {
  return wrapNodeSqlite(new DatabaseSync(":memory:"));
}

/** Rows of the tables a source owns (for a thread: only that thread's rows), normalized and sorted. */
function dumpSource(sql: SqlStoragePort, source: SyncSource): Record<string, Record<string, unknown>[]> {
  const threadId = source === "user" ? null : source.slice("thread:".length);
  const tables: readonly ReplicatedTable[] = threadId ? THREAD_SOURCE_TABLES : USER_SOURCE_TABLES;
  const out: Record<string, Record<string, unknown>[]> = {};
  for (const table of tables) {
    const schema = REPLICATED_TABLE_SCHEMAS[table];
    const rows = threadId
      ? sql.exec<Record<string, unknown>>(`SELECT * FROM ${table} WHERE thread_id = ?`, threadId).toArray()
      : sql.exec<Record<string, unknown>>(`SELECT * FROM ${table}`).toArray();
    out[table] = rows
      .map((row) => sanitizeRowForReplication(table, row))
      .sort((a, b) => String(a[schema.pkColumn] ?? "").localeCompare(String(b[schema.pkColumn] ?? "")));
  }
  return out;
}

function count(sql: SqlStoragePort, table: string, threadId?: string): number {
  return (
    threadId
      ? sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} WHERE thread_id = ?`, threadId)
      : sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`)
  ).toArray()[0]!.c;
}

/** Lets promise chains and zero-delay timers drain. */
async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

// =================================================================================================
// A real two-tier server: one UserStore + one ThreadStore per thread, exposed through a fake transport
// =================================================================================================

class FakeSocket implements SyncSocket {
  closed = false;
  readonly sent: string[] = [];
  constructor(
    readonly source: SyncSource,
    readonly handlers: SyncSocketHandlers,
    private readonly server: FakeServer,
  ) {}
  send(data: string): void {
    this.sent.push(data);
    this.server.onClientFrame(this, data);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.server.sockets.delete(this);
  }
  /** The server side hangs up. */
  drop(): void {
    if (this.closed) return;
    this.closed = true;
    this.server.sockets.delete(this);
    queueMicrotask(() => this.handlers.onClose());
  }
  deliver(msg: unknown): void {
    if (!this.closed) this.handlers.onMessage(JSON.stringify(msg));
  }
}

class FakeServer {
  readonly clock = new FakeClock();
  readonly userSql = memSql();
  readonly user: UserStore;
  readonly threads = new Map<string, { store: ThreadStore; sql: SqlStoragePort }>();
  readonly sockets = new Set<FakeSocket>();
  online = true;
  /** When set, a mutation is executed but its HTTP response is lost (client sees "unavailable"). */
  dropNextMutationResponse = false;
  rejectWith: string | null = null;
  readonly log = {
    snapshots: [] as SyncSource[],
    pulls: [] as { source: SyncSource; sinceRev: number }[],
    mutations: [] as string[],
    sockets: [] as SyncSource[],
  };

  constructor() {
    this.user = new UserStore(this.userSql, {
      clock: this.clock,
      ids: createDeterministicIdGenerator(1),
      hooks: { onPatch: (patch) => this.broadcast(patch) },
    });
    this.user.ensureProfile({ userId: USER, login: "alice", name: "Alice" });
  }

  thread(threadId: string): ThreadStore {
    const existing = this.threads.get(threadId);
    if (existing) return existing.store;
    const meta = this.user.getThreadMeta(threadId);
    if (!meta) throw new Error("Thread not found");
    const sql = memSql();
    const store = new ThreadStore(sql, {
      clock: this.clock,
      ids: createDeterministicIdGenerator(100),
      onPatch: (patch) => this.broadcast(patch),
    });
    store.initialize({
      threadId,
      ownerUserId: USER,
      title: meta.title,
      model: meta.model,
      effort: meta.effort,
    });
    this.threads.set(threadId, { store, sql });
    return store;
  }

  /** Server-side creation of a thread (as if another device had made it). */
  createThread(threadId: string, title = "Thread"): SyncPatch {
    this.clock.advance(10);
    const out = this.user.executeClientMutation({
      actorUserId: USER,
      mutationId: `srv_create_${threadId}`,
      name: "createThread",
      input: { threadId, title },
    });
    return out.patch!;
  }

  say(threadId: string, text: string, id = `srv_msg_${threadId}_${this.clock.now()}`): SyncPatch {
    this.clock.advance(10);
    return this.thread(threadId).sendMessage({ mutationId: `srv_${id}`, messageId: id, text }).patch!;
  }

  broadcast(patch: SyncPatch): void {
    for (const s of this.sockets) if (s.source === patch.source) s.deliver({ type: "patch", patch });
  }

  storeFor(source: SyncSource): UserStore | ThreadStore {
    return source === "user" ? this.user : this.thread(source.slice("thread:".length));
  }

  onClientFrame(socket: FakeSocket, data: string): void {
    const msg = JSON.parse(data) as { type: string; sinceRev?: number };
    if (msg.type !== "pull") return;
    const res = this.storeFor(socket.source).pullSince(msg.sinceRev ?? 0);
    queueMicrotask(() => {
      if (res.mode === "snapshot") socket.deliver({ type: "snapshot", snapshot: res.snapshot });
      else for (const patch of res.patches) socket.deliver({ type: "patch", patch });
    });
  }

  readonly transport: SyncTransport = {
    fetchSnapshot: async (source) => {
      if (!this.online) throw new Error("offline");
      this.log.snapshots.push(source);
      return this.storeFor(source).getSnapshot();
    },
    fetchPull: async (source, sinceRev): Promise<PullOutcome> => {
      if (!this.online) throw new Error("offline");
      this.log.pulls.push({ source, sinceRev });
      return this.storeFor(source).pullSince(sinceRev);
    },
    mutate: async (req): Promise<MutateOutcome> => {
      if (!this.online) return { kind: "unavailable" };
      if (this.rejectWith) return { kind: "rejected", error: this.rejectWith };
      let target: ReturnType<typeof mutationTarget>;
      try {
        target = mutationTarget(req.name, req.input);
      } catch (err) {
        return { kind: "rejected", error: (err as Error).message };
      }
      this.log.mutations.push(`${req.name}:${req.mutationId}`);
      this.clock.advance(10);
      try {
        const out =
          target.source === "user"
            ? this.user.executeClientMutation({
                actorUserId: USER,
                mutationId: req.mutationId,
                name: req.name,
                input: req.input,
              })
            : this.#executeThread(target.threadId, req);
        if (this.dropNextMutationResponse) {
          this.dropNextMutationResponse = false;
          return { kind: "unavailable" };
        }
        return { kind: "ok", deduplicated: out.deduplicated, patch: out.patch, result: out.result };
      } catch (err) {
        return { kind: "rejected", error: err instanceof Error ? err.message : String(err) };
      }
    },
    openSocket: (source, handlers) => {
      const socket = new FakeSocket(source, handlers, this);
      if (!this.online) {
        queueMicrotask(() => handlers.onClose());
        return socket;
      }
      this.log.sockets.push(source);
      this.sockets.add(socket);
      queueMicrotask(() => handlers.onOpen());
      return socket;
    },
  };

  #executeThread(
    threadId: string,
    req: { mutationId: string; name: SyncMutationName; input: unknown },
  ): { deduplicated: boolean; patch: SyncPatch | null; result: Record<string, unknown> } {
    const store = this.thread(threadId);
    const input = req.input as Record<string, unknown>;
    if (req.name === "sendMessage") {
      const out = store.sendMessage({
        mutationId: req.mutationId,
        messageId: input.messageId as string,
        runId: input.runId as string | undefined,
        text: input.text as string,
      });
      return { deduplicated: out.deduplicated, patch: out.patch, result: { plan: out.plan } };
    }
    if (req.name === "interruptRun") {
      const out = store.interrupt(req.mutationId);
      return { deduplicated: false, patch: out.patch, result: {} };
    }
    throw new Error(`unsupported thread mutation ${req.name}`);
  }

  disconnectAll(): void {
    for (const s of [...this.sockets]) s.drop();
  }
}

interface Rig {
  readonly server: FakeServer;
  readonly sql: SqlStoragePort;
  readonly engine: LocalReplicaEngine;
  readonly coordinator: SyncCoordinator;
  readonly changed: ReplicatedTable[][];
}

function makeRig(server = new FakeServer()): Rig {
  const sql = memSql();
  const engine = new LocalReplicaEngine(sql);
  engine.initializeForUser(USER);
  const changed: ReplicatedTable[][] = [];
  let n = 0;
  const coordinator = new SyncCoordinator({
    port: createEnginePort(engine),
    transport: server.transport,
    onTablesChanged: (tables) => changed.push([...tables]),
    newMutationId: () => `mut_${++n}`,
    now: () => server.clock.now(),
    reconnectDelayMs: () => 0,
  });
  return { server, sql, engine, coordinator, changed };
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// =================================================================================================
// Engine: independent per-source revisions, isolation, rebase, ack, rollback
// =================================================================================================

describe("LocalReplicaEngine: per-source revisions and isolation", () => {
  it("keeps an independent revision per source and never lets one source's gap affect another", () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    server.createThread("thr_b", "B");
    server.say("thr_a", "hello a");
    server.say("thr_b", "hello b");

    const sql = memSql();
    const engine = new LocalReplicaEngine(sql);
    engine.initializeForUser(USER);
    expect(engine.getRev("user")).toBeNull();
    expect(engine.getRev(threadSource("thr_a"))).toBeNull();

    const userSnap = server.user.getSnapshot();
    const aSnap = server.thread("thr_a").getSnapshot();
    engine.applySnapshot(userSnap);
    engine.applySnapshot(aSnap);
    expect(engine.getRev("user")).toBe(userSnap.rev);
    expect(engine.getRev(threadSource("thr_a"))).toBe(aSnap.rev);
    expect(engine.getRev(threadSource("thr_b"))).toBeNull();
    expect(engine.getKnownSources().sort()).toEqual(["thread:thr_a", "user"]);

    // A thread patch advances only that thread's revision.
    const aPatch = server.say("thr_a", "second");
    expect(engine.applyPatch(aPatch)).toMatchObject({ status: "applied", rev: aPatch.rev });
    expect(engine.getRev("user")).toBe(userSnap.rev);
    expect(engine.getRev(threadSource("thr_a"))).toBe(aPatch.rev);

    // A user patch advances only the user revision.
    const userPatch = server.createThread("thr_c", "C");
    expect(engine.applyPatch(userPatch).status).toBe("applied");
    expect(engine.getRev("user")).toBe(userPatch.rev);
    expect(engine.getRev(threadSource("thr_a"))).toBe(aPatch.rev);

    // A gap in thread A (skipping a revision) is reported for A and leaves every other revision alone.
    server.say("thr_a", "third");
    const aFifth = server.say("thr_a", "fourth");
    expect(engine.applyPatch(aFifth)).toMatchObject({ status: "gap", rev: aPatch.rev });
    expect(engine.getRev(threadSource("thr_a"))).toBe(aPatch.rev);
    expect(engine.getRev("user")).toBe(userPatch.rev);

    // The same revision NUMBER in different sources is not a duplicate: revisions are independent.
    const bPatch = server.say("thr_b", "b only");
    expect(bPatch.rev).toBeGreaterThan(0);
    expect(engine.applyPatch(bPatch).status).toBe(bPatch.rev === 1 ? "applied" : "gap");
  });

  it("applies snapshots only to the tables and rows of their own source", () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    server.createThread("thr_b", "B");
    server.say("thr_a", "a1");
    server.say("thr_b", "b1");

    const sql = memSql();
    const engine = new LocalReplicaEngine(sql);
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.applySnapshot(server.thread("thr_a").getSnapshot());
    engine.applySnapshot(server.thread("thr_b").getSnapshot());
    const userBefore = dumpSource(sql, "user");
    const bBefore = dumpSource(sql, threadSource("thr_b"));
    expect(count(sql, "messages", "thr_a")).toBe(1);
    expect(count(sql, "messages", "thr_b")).toBe(1);

    // Re-snapshotting thread A (now with more rows) replaces A only.
    server.say("thr_a", "a2");
    engine.applySnapshot(server.thread("thr_a").getSnapshot());
    expect(count(sql, "messages", "thr_a")).toBe(2);
    expect(dumpSource(sql, threadSource("thr_b"))).toEqual(bBefore);
    expect(dumpSource(sql, "user")).toEqual(userBefore);

    // A stale/changed user snapshot replaces user tables and leaves every conversation alone.
    server.createThread("thr_c", "C");
    const aBefore = dumpSource(sql, threadSource("thr_a"));
    engine.applySnapshot(server.user.getSnapshot());
    expect(count(sql, "threads")).toBe(3);
    expect(dumpSource(sql, threadSource("thr_a"))).toEqual(aBefore);
    expect(dumpSource(sql, threadSource("thr_b"))).toEqual(bBefore);

    // Partial snapshot: only the named tables are replaced.
    const partial: SyncSnapshot = {
      ...server.user.getSnapshot(),
      tables: { user_profile: server.user.getSnapshot().tables.user_profile ?? [] },
    };
    const threadsBefore = dumpSource(sql, "user").threads;
    engine.applySnapshot(partial);
    expect(dumpSource(sql, "user").threads).toEqual(threadsBefore);
  });

  it("rejects snapshots and patches that reach outside their source", () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    server.createThread("thr_b", "B");
    server.say("thr_a", "a1");
    server.say("thr_b", "b1");
    const engine = new LocalReplicaEngine(memSql());
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.applySnapshot(server.thread("thr_a").getSnapshot());

    const aSnap = server.thread("thr_a").getSnapshot();
    // A thread snapshot naming a user-source table.
    expect(() =>
      engine.applySnapshot({ ...aSnap, tables: { ...aSnap.tables, threads: [] } }),
    ).toThrow(/foreign table/);
    // A thread-A snapshot carrying thread B's rows.
    const bSnap = server.thread("thr_b").getSnapshot();
    expect(() => engine.applySnapshot({ ...bSnap, source: threadSource("thr_a") })).toThrow(/another thread/);

    // A user-source patch touching a conversation table, and a thread-A patch carrying B's row.
    const aPatch = server.say("thr_a", "a2");
    expect(() => engine.applyPatch({ ...aPatch, source: "user" })).toThrow(/foreign table/);
    const bPatch = server.say("thr_b", "b2");
    expect(() => engine.applyPatch({ ...bPatch, source: threadSource("thr_a") })).toThrow(/another thread/);
    expect(engine.getRev(threadSource("thr_a"))).toBe(aSnap.rev);
  });

  it("keeps offline messages through the workspace upgrade only for the same account", () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    const sql = memSql();
    const engine = new LocalReplicaEngine(sql);
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.enqueueOptimisticMutation({
      mutationId: "m_send", name: "sendMessage", createdAtMs: server.clock.now(),
      input: { threadId: "thr_a", messageId: "msg_local", runId: "run_local", text: "typed offline" },
    });
    sql.exec("UPDATE _sync_meta SET value = '4' WHERE key = 'schema_version'");
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    expect(engine.getPendingMutations()).toHaveLength(1);
    expect(engine.runQuery(getMessages, {threadId:"thr_a"}).map(m => m.text)).toEqual(["typed offline"]);
    sql.exec("UPDATE _sync_meta SET value = '5' WHERE key = 'schema_version'");
    engine.initializeForUser("another-account");
    expect(engine.getPendingMutations()).toHaveLength(0);
  });

  it("rebases pending user and thread mutations on top of concurrent authoritative patches from both sources", () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    server.say("thr_a", "existing");
    const sql = memSql();
    const engine = new LocalReplicaEngine(sql);
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.applySnapshot(server.thread("thr_a").getSnapshot());

    engine.enqueueOptimisticMutation({
      mutationId: "m_pref",
      name: "updatePreferences",
      input: { theme: "dark" },
      createdAtMs: server.clock.now(),
    });
    engine.enqueueOptimisticMutation({
      mutationId: "m_send",
      name: "sendMessage",
      input: { threadId: "thr_a", messageId: "msg_local", runId: "run_local", text: "typed offline" },
      createdAtMs: server.clock.now() + 1,
    });
    expect(engine.getPendingMutations().map((p) => [p.mutationId, p.source])).toEqual([
      ["m_pref", "user"],
      ["m_send", "thread:thr_a"],
    ]);
    expect(engine.runQuery(getProfile, {})?.preferences.theme).toBe("dark");
    expect(engine.runQuery(getMessages, { threadId: "thr_a" }).map((m) => m.text)).toEqual([
      "existing",
      "typed offline",
    ]);

    // Concurrent authoritative changes in BOTH sources (another device).
    const userPatch = server.createThread("thr_other", "Other");
    const threadPatch = server.say("thr_a", "from another device");
    expect(engine.applyPatch(userPatch).status).toBe("applied");
    expect(engine.applyPatch(threadPatch).status).toBe("applied");

    // Both previews survived the rebase and sit on top of the new authoritative rows.
    expect(engine.getPendingMutations()).toHaveLength(2);
    expect(engine.runQuery(getProfile, {})?.preferences.theme).toBe("dark");
    expect(engine.runQuery(getThreads, {}).total).toBe(2);
    expect(engine.runQuery(getMessages, { threadId: "thr_a" }).map((m) => m.text)).toEqual([
      "existing",
      "from another device",
      "typed offline",
    ]);
  });

  it("acknowledges a pending mutation from whichever source stream delivers the ack", () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    const sql = memSql();
    const engine = new LocalReplicaEngine(sql);
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.applySnapshot(server.thread("thr_a").getSnapshot());

    engine.enqueueOptimisticMutation({
      mutationId: "m_send",
      name: "sendMessage",
      input: { threadId: "thr_a", messageId: "msg_1", runId: "run_1", text: "hi" },
      createdAtMs: server.clock.now(),
    });
    engine.enqueueOptimisticMutation({
      mutationId: "m_pref",
      name: "updatePreferences",
      input: { theme: "dark" },
      createdAtMs: server.clock.now() + 1,
    });

    // The thread stream carries the ack of the thread mutation...
    const sent = server.thread("thr_a").sendMessage({ mutationId: "m_send", messageId: "msg_1", runId: "run_1", text: "hi" });
    expect(engine.applyPatch(sent.patch!).status).toBe("applied");
    expect(engine.getPendingMutations().map((p) => p.mutationId)).toEqual(["m_pref"]);

    // ...and a patch that arrives on ANOTHER source's stream can still ack a mutation (idempotent delivery).
    const pref = server.user.executeClientMutation({
      actorUserId: USER,
      mutationId: "m_pref",
      name: "updatePreferences",
      input: { theme: "dark" },
    });
    const crossed: SyncPatch = { ...pref.patch!, source: "user" };
    expect(engine.applyPatch(crossed).status).toBe("applied");
    expect(engine.getPendingMutations()).toHaveLength(0);
    expect(dumpSource(sql, "user")).toEqual(dumpSource(server.userSql, "user"));
    expect(dumpSource(sql, threadSource("thr_a"))).toEqual(
      dumpSource(server.threads.get("thr_a")!.sql, threadSource("thr_a")),
    );
  });

  it("still acknowledges a pending mutation when its ack arrives on an already-applied (duplicate) patch", () => {
    const server = new FakeServer();
    const engine = new LocalReplicaEngine(memSql());
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());

    engine.enqueueOptimisticMutation({
      mutationId: "m_pref",
      name: "updatePreferences",
      input: { theme: "dark" },
      createdAtMs: server.clock.now(),
    });
    const out = server.user.executeClientMutation({
      actorUserId: USER,
      mutationId: "m_pref",
      name: "updatePreferences",
      input: { theme: "dark" },
    });
    // The revision is already known (e.g. a pull delivered rows) but the ack was lost.
    engine.applyPatch({ ...out.patch!, ackedMutationId: undefined });
    expect(engine.getPendingMutations()).toHaveLength(1);
    const dup = engine.applyPatch(out.patch!);
    expect(dup.status).toBe("duplicate");
    expect(engine.getPendingMutations()).toHaveLength(0);
    expect(engine.runQuery(getProfile, {})?.preferences.theme).toBe("dark");
  });

  it("ignores duplicate patches, reports gaps without applying, and converges when order is restored", () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    const sql = memSql();
    const engine = new LocalReplicaEngine(sql);
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.applySnapshot(server.thread("thr_a").getSnapshot());

    const p1 = server.say("thr_a", "one");
    const p2 = server.say("thr_a", "two");
    const p3 = server.say("thr_a", "three");

    expect(engine.applyPatch(p3).status).toBe("gap");
    expect(count(sql, "messages", "thr_a")).toBe(0);
    expect(engine.applyPatch(p1).status).toBe("applied");
    expect(engine.applyPatch(p1).status).toBe("duplicate");
    expect(engine.applyPatch(p3).status).toBe("gap");
    expect(engine.applyPatch(p2).status).toBe("applied");
    expect(engine.applyPatch(p3).status).toBe("applied");
    expect(engine.applyPatch(p2).status).toBe("duplicate");
    expect(dumpSource(sql, threadSource("thr_a"))).toEqual(
      dumpSource(server.threads.get("thr_a")!.sql, threadSource("thr_a")),
    );
  });

  it("treats thread-source optimistic effects as previews: rows the server changed win over a pending preview", () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    const sql = memSql();
    const engine = new LocalReplicaEngine(sql);
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.applySnapshot(server.thread("thr_a").getSnapshot());

    engine.enqueueOptimisticMutation({
      mutationId: "m_send",
      name: "sendMessage",
      input: { threadId: "thr_a", messageId: "msg_1", runId: "run_1", text: "build it" },
      createdAtMs: server.clock.now(),
    });
    expect(sql.exec<{ status: string }>("SELECT status FROM runs WHERE id = 'run_1'").toArray()[0]?.status).toBe(
      "running",
    );

    // The authoritative run row for the same id advances (no ack yet): the server's row wins.
    const authoritative: SyncPatch = {
      source: threadSource("thr_a"),
      rev: 1,
      createdAtMs: server.clock.now(),
      ops: [
        {
          table: "runs",
          op: "upsert",
          pk: "run_1",
          row: {
            id: "run_1",
            thread_id: "thr_a",
            seq: 1,
            status: "completed",
            error_code: null,
            error_message: null,
            started_at_ms: 1,
            updated_at_ms: 2,
            completed_at_ms: 2,
          },
        },
      ],
    };
    expect(engine.applyPatch(authoritative).status).toBe("applied");
    expect(sql.exec<{ status: string }>("SELECT status FROM runs WHERE id = 'run_1'").toArray()[0]?.status).toBe(
      "completed",
    );
    // Rows the server never touched keep their preview until the ack.
    expect(engine.runQuery(getMessages, { threadId: "thr_a" }).map((m) => m.text)).toEqual(["build it"]);
    // Further rebases (any source) keep the server row.
    engine.applyPatch(server.createThread("thr_b", "B"));
    expect(sql.exec<{ status: string }>("SELECT status FROM runs WHERE id = 'run_1'").toArray()[0]?.status).toBe(
      "completed",
    );

    // The ack removes the preview entirely; protection bookkeeping is pruned.
    engine.applyPatch({
      source: threadSource("thr_a"),
      rev: 2,
      createdAtMs: server.clock.now(),
      ackedMutationId: "m_send",
      ops: [],
    });
    expect(engine.getPendingMutations()).toHaveLength(0);
    expect(count(sql, "messages", "thr_a")).toBe(0);
    expect(sql.exec("SELECT * FROM _sync_server_touched").toArray()).toHaveLength(0);
  });

  it("rolls back a rejected mutation (user or thread) without disturbing other pending work or base state", () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    server.say("thr_a", "base");
    const sql = memSql();
    const engine = new LocalReplicaEngine(sql);
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.applySnapshot(server.thread("thr_a").getSnapshot());
    const base = {
      user: dumpSource(sql, "user"),
      thread: dumpSource(sql, threadSource("thr_a")),
    };

    engine.enqueueOptimisticMutation({
      mutationId: "m_send",
      name: "sendMessage",
      input: { threadId: "thr_a", messageId: "msg_bad", runId: "run_bad", text: "will be refused" },
      createdAtMs: server.clock.now(),
    });
    engine.enqueueOptimisticMutation({
      mutationId: "m_pref",
      name: "updatePreferences",
      input: { theme: "dark" },
      createdAtMs: server.clock.now() + 1,
    });

    const rolled = engine.rejectMutation("m_send");
    expect(rolled.removed).toBe(true);
    expect(rolled.touchedTables).toContain("messages");
    expect(engine.getPendingMutations().map((p) => p.mutationId)).toEqual(["m_pref"]);
    expect(dumpSource(sql, threadSource("thr_a"))).toEqual(base.thread);
    expect(engine.runQuery(getProfile, {})?.preferences.theme).toBe("dark");

    expect(engine.rejectMutation("m_pref").removed).toBe(true);
    expect(dumpSource(sql, "user")).toEqual(base.user);
    expect(engine.rejectMutation("unknown").removed).toBe(false);
  });

  it("keeps stream deltas as an in-memory overlay cleared when the final message row arrives", () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    server.say("thr_a", "go");
    const sql = memSql();
    const engine = new LocalReplicaEngine(sql);
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.applySnapshot(server.thread("thr_a").getSnapshot());

    const delta = (text: string, streaming = true) => ({
      threadId: "thr_a",
      messageId: "assistant_run_1_main",
      runId: "run_1",
      text,
      streaming,
      createdAtMs: 5,
    });
    expect(engine.applyStreamOverlay(delta("Hel")).touchedTables).toEqual(["messages"]);
    engine.applyStreamOverlay(delta("Hello wor"));
    expect(engine.getStreamOverlaysForThread("thr_a")).toHaveLength(1);
    expect(engine.getStreamOverlaysForThread("thr_b")).toHaveLength(0);
    // Never persisted.
    expect(sql.exec("SELECT * FROM messages WHERE id = 'assistant_run_1_main'").toArray()).toHaveLength(0);

    const final = server.thread("thr_a").appendAssistantMessage({
      runId: "run_1",
      messageId: "assistant_run_1_main",
      text: "Hello world",
    })!;
    engine.applyPatch(final);
    expect(engine.getStreamOverlaysForThread("thr_a")).toHaveLength(0);
    // A late delta for a finalized message must not resurrect an overlay.
    expect(engine.applyStreamOverlay(delta("Hello worl", true)).touchedTables).toEqual([]);
    expect(engine.getStreamOverlaysForThread("thr_a")).toHaveLength(0);

    // Overlays are also dropped by a snapshot of that thread and by clearStreamOverlays.
    engine.applyStreamOverlay({ ...delta("next"), messageId: "assistant_run_2_main" });
    engine.applySnapshot(server.thread("thr_a").getSnapshot());
    expect(engine.getStreamOverlaysForThread("thr_a")).toHaveLength(0);
    engine.applyStreamOverlay({ ...delta("again"), messageId: "assistant_run_3_main" });
    expect(engine.clearStreamOverlays("thr_a").touchedTables).toEqual(["messages"]);
    expect(engine.getStreamOverlaysForThread("thr_a")).toHaveLength(0);
  });

  it("drops a run's streaming reply when the run ends without finalizing it (interrupted or failed)", () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    server.say("thr_a", "go");
    const sql = memSql();
    const engine = new LocalReplicaEngine(sql);
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    const threadSnap = server.thread("thr_a").getSnapshot();
    engine.applySnapshot(threadSnap);
    const runId = String((threadSnap.tables.runs ?? []).at(-1)!.id);

    engine.applyStreamOverlay({ threadId: "thr_a", messageId: `assistant_${runId}_main`, runId, text: "I'll pull", streaming: true, createdAtMs: 5 });
    expect(engine.getStreamOverlaysForThread("thr_a")).toHaveLength(1);
    const { patch } = server.thread("thr_a").finishRun({ runId, status: "failed", errorCode: "RUN_INTERRUPTED", errorMessage: "restart" });
    expect(engine.applyPatch(patch!).touchedTables).toContain("messages");
    expect(engine.getStreamOverlaysForThread("thr_a")).toHaveLength(0);
  });

  it("persists per-source revisions and the pending queue across crash/reopen on file-backed SQLite", () => {
    const dir = mkdtempSync(join(tmpdir(), "starling-sync-crash-"));
    tempDirs.push(dir);
    const path = join(dir, "replica.sqlite");
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    server.say("thr_a", "synced");

    {
      const db = new DatabaseSync(path);
      const engine = new LocalReplicaEngine(wrapNodeSqlite(db));
      expect(engine.initializeForUser(USER)).toEqual({ reset: false, lastRev: 0, hasUserSnapshot: false });
      engine.applySnapshot(server.user.getSnapshot());
      engine.applySnapshot(server.thread("thr_a").getSnapshot());
      engine.enqueueOptimisticMutation({
        mutationId: "mut_offline_1",
        name: "sendMessage",
        input: { threadId: "thr_a", messageId: "msg_off", runId: "run_off", text: "typed offline" },
        createdAtMs: server.clock.now(),
      });
      engine.enqueueOptimisticMutation({
        mutationId: "mut_offline_2",
        name: "updatePreferences",
        input: { theme: "dark" },
        createdAtMs: server.clock.now() + 5,
      });
      db.close();
    }

    const db2 = new DatabaseSync(path);
    const sql2 = wrapNodeSqlite(db2);
    const engine2 = new LocalReplicaEngine(sql2);
    const init = engine2.initializeForUser(USER);
    expect(init).toEqual({ reset: false, lastRev: server.user.getCurrentRev(), hasUserSnapshot: true });
    expect(engine2.getRev(threadSource("thr_a"))).toBe(server.thread("thr_a").getCurrentRev());
    expect(engine2.getPendingMutations().map((p) => p.mutationId)).toEqual(["mut_offline_1", "mut_offline_2"]);

    // Replaying twice is idempotent on the server and the client converges with zero duplicates.
    const acks: SyncPatch[] = [];
    for (const mut of engine2.getPendingMutations()) {
      const run = () =>
        mut.source === "user"
          ? server.user.executeClientMutation({ actorUserId: USER, mutationId: mut.mutationId, name: mut.name, input: mut.input })
          : {
              deduplicated: false,
              patch: server.thread("thr_a").sendMessage({
                mutationId: mut.mutationId,
                messageId: (mut.input as { messageId: string }).messageId,
                runId: (mut.input as { runId: string }).runId,
                text: (mut.input as { text: string }).text,
              }).patch,
            };
      const first = run();
      const second = run();
      expect(second.patch?.rev).toBe(first.patch?.rev);
      acks.push(first.patch!);
    }
    for (const patch of acks) expect(engine2.applyPatch(patch).status).toBe("applied");
    expect(engine2.getPendingMutations()).toHaveLength(0);
    expect(dumpSource(sql2, "user")).toEqual(dumpSource(server.userSql, "user"));
    expect(dumpSource(sql2, threadSource("thr_a"))).toEqual(
      dumpSource(server.threads.get("thr_a")!.sql, threadSource("thr_a")),
    );
    db2.close();
  });

  it("wipes every source, the queue and revisions on wipeAllData() and on a cross-user switch", () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    server.say("thr_a", "x");
    const sql = memSql();
    const engine = new LocalReplicaEngine(sql);
    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.applySnapshot(server.thread("thr_a").getSnapshot());
    engine.enqueueOptimisticMutation({
      mutationId: "m1",
      name: "updatePreferences",
      input: { theme: "dark" },
      createdAtMs: 1,
    });

    expect(engine.initializeForUser("user_2")).toEqual({ reset: true, lastRev: 0, hasUserSnapshot: false });
    for (const table of REPLICATED_TABLES) expect(count(sql, table)).toBe(0);
    expect(engine.getPendingMutations()).toHaveLength(0);
    expect(engine.getKnownSources()).toEqual([]);
    expect(() => engine.applySnapshot(server.user.getSnapshot())).toThrow(/Cross-tenant/);

    engine.initializeForUser(USER);
    engine.applySnapshot(server.user.getSnapshot());
    engine.wipeAllData();
    expect(engine.getRev("user")).toBeNull();
    expect(count(sql, "threads")).toBe(0);
  });

  it("only ever puts the owning tables, and no private tables or secret columns, on the wire", () => {
    const server = new FakeServer();
    const emitted: SyncPatch[] = [];
    server.createThread("thr_a", "A");
    server.user.recordWebhookDeliveryIfNew("del_private_1");
    const userSnap = server.user.getSnapshot();
    const threadSnap = server.thread("thr_a").getSnapshot();
    emitted.push(server.say("thr_a", "hello"));

    expect(Object.keys(userSnap.tables).sort()).toEqual([...USER_SOURCE_TABLES].sort());
    expect(Object.keys(threadSnap.tables).sort()).toEqual([...THREAD_SOURCE_TABLES].sort());
    const wire = JSON.stringify({ userSnap, threadSnap, emitted });
    expect(wire).not.toContain("del_private_1");
    for (const priv of PRIVATE_SERVER_TABLES) {
      expect(wire).not.toContain(priv);
      expect(() => assertTableReplicable(priv)).toThrow(/not replicable/);
    }
    for (const forbidden of FORBIDDEN_REPLICATED_COLUMNS) {
      expect(wire).not.toContain(`"${forbidden}"`);
    }
    const dirty = {
      ...Object.fromEntries(REPLICATED_TABLE_SCHEMAS.user_profile.columns.map((c) => [c, null])),
      github_token: "ghp_secret",
      secret_hash: "deadbeef",
    };
    const clean = sanitizeRowForReplication("user_profile", dirty);
    for (const forbidden of FORBIDDEN_REPLICATED_COLUMNS) expect(forbidden in clean).toBe(false);
  });
});

// =================================================================================================
// Coordinator: on-demand thread sources, ordered durable submission, offline replay, rollback
// =================================================================================================

describe("SyncCoordinator: per-source sync over fake transports", () => {
  it("syncs only the user source at startup and never downloads conversations", async () => {
    const server = new FakeServer();
    for (const id of ["thr_a", "thr_b", "thr_c"]) {
      server.createThread(id, id);
      server.say(id, `hello ${id}`);
    }
    const rig = makeRig(server);
    await rig.coordinator.start();
    await settle();

    expect(server.log.snapshots).toEqual(["user"]);
    expect(server.log.sockets).toEqual(["user"]);
    expect(rig.engine.getKnownSources()).toEqual(["user"]);
    expect(count(rig.sql, "threads")).toBe(3);
    for (const table of THREAD_SOURCE_TABLES) expect(count(rig.sql, table)).toBe(0);
    expect(rig.coordinator.getStatus().lastRev).toBe(server.user.getCurrentRev());
    rig.coordinator.stop();
  });

  it("loads exactly the opened thread, streams its patches and tokens, and ref-counts the subscription", async () => {
    const server = new FakeServer();
    for (const id of ["thr_a", "thr_b"]) {
      server.createThread(id, id);
      server.say(id, `hello ${id}`);
    }
    const rig = makeRig(server);
    await rig.coordinator.start();
    await settle();

    const unsubFirst = rig.coordinator.subscribeThread("thr_a");
    const unsubSecond = rig.coordinator.subscribeThread("thr_a");
    await settle();
    expect(server.log.snapshots).toEqual(["user", "thread:thr_a"]);
    expect(server.log.sockets).toEqual(["user", "thread:thr_a"]);
    expect(count(rig.sql, "messages", "thr_a")).toBe(1);
    expect(count(rig.sql, "messages", "thr_b")).toBe(0);
    expect(rig.coordinator.getStatus().threads.thr_a).toMatchObject({ cached: true, synced: true, connected: true });

    // Live patch + token stream over the thread socket.
    const live = server.thread("thr_a");
    live.appendAssistantMessage({ runId: "run_x", messageId: "assistant_run_x_main", text: "final" });
    await settle();
    expect(count(rig.sql, "messages", "thr_a")).toBe(2);
    const threadSocket = [...server.sockets].find((s) => s.source === "thread:thr_a")!;
    threadSocket.deliver({
      type: "stream_delta",
      threadId: "thr_a",
      messageId: "assistant_run_y_main",
      runId: "run_y",
      text: "partial tok",
      streaming: true,
      createdAtMs: 1,
    });
    await settle();
    expect(rig.engine.getStreamOverlaysForThread("thr_a").map((o) => o.text)).toEqual(["partial tok"]);
    // A delta addressed to another thread on this socket is ignored.
    threadSocket.deliver({
      type: "stream_delta",
      threadId: "thr_b",
      messageId: "m",
      runId: "r",
      text: "leak",
      streaming: true,
      createdAtMs: 1,
    });
    await settle();
    expect(rig.engine.getStreamOverlaysForThread("thr_b")).toHaveLength(0);

    // One of two subscriptions released: still connected.
    unsubFirst();
    await settle();
    expect([...server.sockets].some((s) => s.source === "thread:thr_a")).toBe(true);
    unsubFirst(); // idempotent
    expect([...server.sockets].some((s) => s.source === "thread:thr_a")).toBe(true);

    unsubSecond();
    await settle();
    expect([...server.sockets].some((s) => s.source === "thread:thr_a")).toBe(false);
    expect(rig.coordinator.getStatus().threads.thr_a).toBeUndefined();
    // Rows stay cached; the transient overlay does not.
    expect(count(rig.sql, "messages", "thr_a")).toBe(2);
    expect(rig.engine.getStreamOverlaysForThread("thr_a")).toHaveLength(0);
    rig.coordinator.stop();
  });

  it("resumes a closed thread with a pull since its stored revision and replaces its tables only on a snapshot answer", async () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    server.createThread("thr_b", "B");
    server.say("thr_a", "one");
    server.say("thr_b", "b-one");
    const rig = makeRig(server);
    await rig.coordinator.start();
    const unsub = rig.coordinator.subscribeThread("thr_a");
    await settle();
    const storedRev = rig.engine.getRev("thread:thr_a")!;
    unsub();
    await settle();

    // The thread moves on while closed.
    server.say("thr_a", "two");
    server.say("thr_a", "three");
    expect(count(rig.sql, "messages", "thr_a")).toBe(1);

    rig.coordinator.subscribeThread("thr_a");
    await settle();
    expect(server.log.pulls).toContainEqual({ source: "thread:thr_a", sinceRev: storedRev });
    expect(server.log.snapshots.filter((s) => s === "thread:thr_a")).toHaveLength(1);
    expect(count(rig.sql, "messages", "thr_a")).toBe(3);
    expect(server.log.snapshots).not.toContain("thread:thr_b");
    expect(count(rig.sql, "messages", "thr_b")).toBe(0);
    rig.coordinator.stop();

    // A server that answers with a snapshot (revision history gone) replaces that thread's tables.
    const rig2 = makeRig(server);
    await rig2.coordinator.start();
    rig2.engine.applySnapshot(server.thread("thr_a").getSnapshot());
    const stale = rig2.engine.getRev("thread:thr_a")!;
    expect(stale).toBeGreaterThan(0);
    // Fabricate a replica that is ahead of the server (e.g. server reset): pull answers with a snapshot.
    rig2.sql.exec("UPDATE _sync_meta SET value = ? WHERE key = 'rev:thread:thr_a'", String(stale + 50));
    rig2.sql.exec("DELETE FROM messages WHERE thread_id = 'thr_a' AND seq > 1");
    rig2.coordinator.subscribeThread("thr_a");
    await settle();
    expect(rig2.engine.getRev("thread:thr_a")).toBe(stale);
    expect(count(rig2.sql, "messages", "thr_a")).toBe(3);
    rig2.coordinator.stop();
  });

  it("submits createThread then sendMessage in order, with instant optimistic rows and no duplicate on the server", async () => {
    const server = new FakeServer();
    const rig = makeRig(server);
    await rig.coordinator.start();
    await settle();

    const created = rig.coordinator.mutate("createThread", { threadId: "thr_new" });
    const sent = rig.coordinator.mutate("sendMessage", {
      threadId: "thr_new",
      messageId: "msg_1",
      runId: "run_1",
      text: "ship the feature",
    });
    // Visible locally before any server round trip.
    await settle(1);
    expect(rig.engine.runQuery(getThreads, {}).total).toBe(1);
    expect(rig.engine.runQuery(getThreadSnapshot, { threadId: "thr_new" })?.messages[0]?.text).toBe("ship the feature");

    rig.coordinator.subscribeThread("thr_new");
    const [c, s] = await Promise.all([created, sent]);
    await settle();
    expect(c.mutationId).toBe("mut_1");
    expect(s.mutationId).toBe("mut_2");
    expect(server.log.mutations).toEqual(["createThread:mut_1", "sendMessage:mut_2"]);
    expect(rig.engine.getPendingMutations()).toHaveLength(0);
    expect(rig.coordinator.getStatus().pendingCount).toBe(0);
    expect(dumpSource(rig.sql, "user")).toEqual(dumpSource(server.userSql, "user"));
    expect(dumpSource(rig.sql, threadSource("thr_new"))).toEqual(
      dumpSource(server.threads.get("thr_new")!.sql, threadSource("thr_new")),
    );
    rig.coordinator.stop();
  });

  it("keeps mutations durably queued while offline and replays them idempotently on reconnect", async () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    const rig = makeRig(server);
    await rig.coordinator.start();
    rig.coordinator.subscribeThread("thr_a");
    await settle();

    server.online = false;
    server.disconnectAll();
    await settle();
    expect(rig.coordinator.getStatus().connected).toBe(false);

    const queued = await rig.coordinator.mutate("sendMessage", {
      threadId: "thr_a",
      messageId: "msg_off",
      runId: "run_off",
      text: "written offline",
    });
    expect(queued).toEqual({ mutationId: "mut_1" });
    await rig.coordinator.mutate("updatePreferences", { theme: "dark" });
    expect(rig.engine.getPendingMutations()).toHaveLength(2);
    expect(rig.engine.runQuery(getProfile, {})?.preferences.theme).toBe("dark");
    expect(server.log.mutations).toEqual([]);

    server.online = true;
    rig.coordinator.resume();
    await settle(12);
    expect(rig.engine.getPendingMutations()).toHaveLength(0);
    expect(server.log.mutations).toEqual(["sendMessage:mut_1", "updatePreferences:mut_2"]);
    expect(count(server.threads.get("thr_a")!.sql, "messages")).toBe(1);
    expect(dumpSource(rig.sql, "user")).toEqual(dumpSource(server.userSql, "user"));
    expect(dumpSource(rig.sql, threadSource("thr_a"))).toEqual(
      dumpSource(server.threads.get("thr_a")!.sql, threadSource("thr_a")),
    );
    expect(rig.coordinator.getStatus().connected).toBe(true);
    rig.coordinator.stop();
  });

  it("retries a mutation whose response was lost with the same id and the server deduplicates it", async () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    const rig = makeRig(server);
    await rig.coordinator.start();
    rig.coordinator.subscribeThread("thr_a");
    await settle();

    server.dropNextMutationResponse = true;
    const first = await rig.coordinator.mutate("sendMessage", {
      threadId: "thr_a",
      messageId: "msg_1",
      runId: "run_1",
      text: "exactly once",
    });
    // Executed by the server, but the client never heard back: still pending locally.
    expect(first).toEqual({ mutationId: "mut_1" });
    expect(server.log.mutations).toEqual(["sendMessage:mut_1"]);

    await settle(12); // the retry timer fires; the live socket may also have already delivered the ack
    expect(rig.engine.getPendingMutations()).toHaveLength(0);
    expect(count(server.threads.get("thr_a")!.sql, "messages")).toBe(1);
    expect(count(rig.sql, "messages", "thr_a")).toBe(1);
    expect(server.threads.get("thr_a")!.store.getCurrentRev()).toBe(rig.engine.getRev("thread:thr_a"));
    rig.coordinator.stop();
  });

  it("rolls back the optimistic effect and rejects the caller when the server refuses a mutation", async () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    const rig = makeRig(server);
    await rig.coordinator.start();
    rig.coordinator.subscribeThread("thr_a");
    await settle();
    const baseUser = dumpSource(rig.sql, "user");
    const baseThread = dumpSource(rig.sql, threadSource("thr_a"));

    server.rejectWith = "Mutation rejected by policy";
    const refused = rig.coordinator.mutate("sendMessage", {
      threadId: "thr_a",
      messageId: "msg_bad",
      runId: "run_bad",
      text: "nope",
    });
    await expect(refused).rejects.toThrow("Mutation rejected by policy");
    expect(rig.engine.getPendingMutations()).toHaveLength(0);
    expect(dumpSource(rig.sql, threadSource("thr_a"))).toEqual(baseThread);
    expect(dumpSource(rig.sql, "user")).toEqual(baseUser);

    // A WebSocket rejection rolls back too, and leaves later mutations alone.
    server.rejectWith = null;
    server.online = false;
    await rig.coordinator.mutate("updatePreferences", { theme: "dark" });
    await rig.coordinator.mutate("sendMessage", {
      threadId: "thr_a",
      messageId: "msg_2",
      runId: "run_2",
      text: "second",
    });
    const userSocket = [...server.sockets].find((s) => s.source === "user")!;
    userSocket.deliver({ type: "mutation_rejected", mutationId: "mut_3", error: "denied" });
    await settle();
    // mut_2 (preferences) is untouched; mut_3 (the refused sendMessage) is rolled back.
    expect(rig.engine.getPendingMutations().map((p) => p.mutationId)).toEqual(["mut_2"]);
    expect(rig.engine.runQuery(getProfile, {})?.preferences.theme).toBe("dark");
    expect(rig.engine.runQuery(getMessages, { threadId: "thr_a" })).toEqual([]);
    rig.coordinator.stop();
  });

  it("acks a thread mutation sent for a thread that is not open without downloading that thread", async () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    server.createThread("thr_b", "B");
    server.say("thr_b", "someone else's history");
    const rig = makeRig(server);
    await rig.coordinator.start();
    await settle();

    await rig.coordinator.mutate("sendMessage", {
      threadId: "thr_a",
      messageId: "msg_1",
      runId: "run_1",
      text: "fire and forget",
    });
    await settle();
    expect(rig.engine.getPendingMutations()).toHaveLength(0);
    expect(count(server.threads.get("thr_a")!.sql, "messages")).toBe(1);
    // Not open => never snapshotted/pulled, and thread B's history was never fetched.
    expect(server.log.snapshots).toEqual(["user"]);
    expect(count(rig.sql, "messages", "thr_b")).toBe(0);
    expect(server.sockets.size).toBe(1);
    rig.coordinator.stop();
  });

  it("catches a reconnected thread socket up through a pull while keeping the user source independent", async () => {
    const server = new FakeServer();
    server.createThread("thr_a", "A");
    const rig = makeRig(server);
    await rig.coordinator.start();
    rig.coordinator.subscribeThread("thr_a");
    await settle();
    const userRevBefore = rig.engine.getRev("user");

    server.disconnectAll();
    server.say("thr_a", "missed 1");
    server.say("thr_a", "missed 2");
    await settle(12);

    expect(count(rig.sql, "messages", "thr_a")).toBe(2);
    expect(rig.engine.getRev("thread:thr_a")).toBe(server.thread("thr_a").getCurrentRev());
    expect(rig.engine.getRev("user")).toBe(userRevBefore);
    expect(rig.coordinator.getStatus().threads.thr_a?.connected).toBe(true);
    rig.coordinator.stop();
  });

  it("surfaces machines from the user source and only touches affected tables on user patches", async () => {
    const server = new FakeServer();
    const rig = makeRig(server);
    await rig.coordinator.start();
    await settle();
    expect(rig.engine.runQuery(getMachines, {})).toEqual([]);

    rig.changed.length = 0;
    await rig.coordinator.mutate("updatePreferences", { computePreference: "own_machines_only" });
    await settle();
    expect(rig.engine.runQuery(getProfile, {})?.preferences.computePreference).toBe("own_machines_only");
    const touched = new Set(rig.changed.flat());
    expect(touched.has("user_profile")).toBe(true);
    expect(touched.has("messages")).toBe(false);
    rig.coordinator.stop();
  });
});
