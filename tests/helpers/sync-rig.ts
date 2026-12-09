import { DatabaseSync } from "node:sqlite";
import { createDeterministicIdGenerator, type Clock } from "../../src/domain/types.ts";
import {
  createEnginePort,
  LocalReplicaEngine,
  SyncCoordinator,
  type MutateOutcome,
  type PullOutcome,
  type SyncSocket,
  type SyncSocketHandlers,
  type SyncTransport,
} from "../../src/sync/client-engine.ts";
import { mutationTarget, type SyncMutationName } from "../../src/sync/mutations.ts";
import {
  REPLICATED_TABLE_SCHEMAS,
  sanitizeRowForReplication,
  THREAD_SOURCE_TABLES,
  USER_SOURCE_TABLES,
  type ReplicatedTable,
  type SyncPatch,
  type SyncSource,
} from "../../src/sync/schema.ts";
import type { SqlStoragePort } from "../../src/worker/storage.ts";
import { ThreadStore } from "../../src/worker/thread-store.ts";
import { UserStore } from "../../src/worker/user-store.ts";
import { wrapNodeSqlite } from "./sqlite.ts";

/**
 * A real two-tier server (one UserStore + one ThreadStore per thread) behind a fake transport, plus a
 * client rig (LocalReplicaEngine + SyncCoordinator over its own SQLite). Shared by sync tests.
 */

export const SYNC_USER = "user_1";
const USER = SYNC_USER;

export class FakeClock implements Clock {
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

export function memSql(): SqlStoragePort {
  return wrapNodeSqlite(new DatabaseSync(":memory:"));
}

/** Rows of the tables a source owns (for a thread: only that thread's rows), normalized and sorted. */
export function dumpSource(sql: SqlStoragePort, source: SyncSource): Record<string, Record<string, unknown>[]> {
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

/** Lets promise chains and zero-delay timers drain. */
export async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

export class FakeSocket implements SyncSocket {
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

export class FakeServer {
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

export interface Rig {
  readonly server: FakeServer;
  readonly sql: SqlStoragePort;
  readonly engine: LocalReplicaEngine;
  readonly coordinator: SyncCoordinator;
  readonly changed: ReplicatedTable[][];
}

export function makeRig(server = new FakeServer()): Rig {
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

