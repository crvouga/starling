import { createRedis, type Redis } from "@crvouga/mockingbird-service-redis";
import { Snapshot as SqliteSnapshot, Database as SqliteDatabase } from "@crvouga/mockingbird-service-sqlite";
import type { Snapshot as PostgresSnapshot } from "@crvouga/mockingbird-service-postgres";
import { loaders } from "virtual:catalog";

/** A saved emulator: named blobs, so a Postgres cluster can keep one per database. */
export type State = Map<string, Uint8Array>;

export interface ByteStreams {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
}

/** One running emulator, whatever it emulates. */
export interface Engine {
  fetch(request: Request): Promise<Response>;
  /** Serve one client of a wire protocol; resolves when it disconnects. */
  readonly accept?: (client: ByteStreams) => Promise<void>;
  /** Everything needed to open an identical engine. Throws when it is too busy to say. */
  save(): State;
}

/** The part of a Mockingbird service runtime used here; every HTTP emulator has it. */
export interface HttpRuntime {
  fetch(request: Request): Promise<Response>;
  namespaces(): readonly string[];
  readonly snapshots: {
    create(at: { name: string; namespace: string }): unknown;
    list(namespace: string): readonly { id: string }[];
    export(id: string, namespace: string): unknown;
    import(document: unknown, at: { name: string; namespace: string }): unknown;
    restore(id: string, namespace: string): void;
    delete(id: string, namespace: string): boolean;
  };
}

export async function openEngine(name: string, state: State): Promise<Engine> {
  if (name === "postgres") return openPostgres(state);
  if (name === "redis") return openRedis(state);
  if (name === "sqlite") return openSqlite(state);
  return openHttp(name, state);
}

const toBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const fromBytes = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));

// --- HTTP emulators ---------------------------------------------------------

/** Admin paths whose effect a snapshot already holds, or that are not settings. */
const SNAPSHOTTED = new Set([
  "branches", "checkpoints", "clock", "controls", "faults", "latency", "metrics", "namespaces",
  "ns", "requests", "reset", "snapshots", "state", "timeline", "ui", "upstream", "webhooks",
]);
const LIVE = "__live";

interface Setting {
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}
interface HttpState {
  readonly settings: Record<string, Setting>;
  readonly namespaces: Record<string, { live: unknown; named: Record<string, unknown> }>;
}

async function openHttp(name: string, state: State): Promise<Engine> {
  const load = loaders[name];
  if (!load) throw new Error(`no emulator named ${name}`);
  const { createRuntime } = await load();
  // A time-travel checkpoint after every write would copy the namespace into shared memory.
  const runtime = createRuntime({ adminControls: { checkpointMutations: false } });

  const saved = state.get("state");
  const { settings, namespaces }: HttpState = saved
    ? (fromBytes(saved) as HttpState)
    : { settings: {}, namespaces: {} };

  // Settings come first: a snapshot restored after them wins where the two overlap.
  for (const { path, headers, body } of Object.values(settings)) {
    await runtime.fetch(new Request(`http://localhost${path}`, { method: "PUT", headers, body }));
  }
  for (const [namespace, { live, named }] of Object.entries(namespaces)) {
    runtime.snapshots.import(live, { name: LIVE, namespace });
    runtime.snapshots.restore(LIVE, namespace);
    runtime.snapshots.delete(LIVE, namespace);
    for (const [id, document] of Object.entries(named)) runtime.snapshots.import(document, { name: id, namespace });
  }

  /** Named snapshots rarely change and exporting them is not free. */
  let named = new Map<string, Record<string, unknown>>();

  return {
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const [, admin, topic = ""] = pathname.split("/");
      if (admin === "__admin" || [...request.headers.keys()].some((key) => key.startsWith("x-mockingbird-"))) {
        named = new Map();
      }
      const isSetting = admin === "__admin" && request.method === "PUT" && !SNAPSHOTTED.has(topic);
      const body = isSetting ? await request.clone().text() : "";
      const response = await runtime.fetch(request);
      const namespace = request.headers.get("x-mockingbird-namespace");
      const path = pathname + search;
      if (isSetting && response.ok) {
        const contentType = request.headers.get("content-type");
        settings[`${namespace} ${path}`] = {
          path,
          body,
          headers: {
            ...(namespace ? { "x-mockingbird-namespace": namespace } : {}),
            ...(contentType ? { "content-type": contentType } : {}),
          },
        };
      } else if (admin === "__admin" && request.method === "DELETE" && response.ok) {
        delete settings[`${namespace} ${path}`];
      }
      return response;
    },
    save() {
      const all: HttpState["namespaces"] = {};
      for (const namespace of runtime.namespaces()) {
        let kept = named.get(namespace);
        if (!kept) {
          kept = {};
          for (const { id } of runtime.snapshots.list(namespace)) kept[id] = runtime.snapshots.export(id, namespace);
          named.set(namespace, kept);
        }
        runtime.snapshots.create({ name: LIVE, namespace });
        all[namespace] = { live: runtime.snapshots.export(LIVE, namespace), named: kept };
        runtime.snapshots.delete(LIVE, namespace);
      }
      return new Map([["state", toBytes({ settings, namespaces: all } satisfies HttpState)]]);
    },
  };
}

// --- Databases --------------------------------------------------------------

async function openPostgres(state: State): Promise<Engine> {
  const [{ createWireServer }, { createAdmin }, { Snapshot }] = await Promise.all([
    import("@crvouga/mockingbird-service-postgres/transport"),
    import("@crvouga/mockingbird-service-postgres/admin"),
    import("@crvouga/mockingbird-service-postgres"),
  ]);
  const server = await createWireServer({ allowDatabaseSelection: true });
  if (state.size > 0) {
    const points = [...state].map(([name, bytes]): [string, PostgresSnapshot] => [name, Snapshot.decode(bytes)]);
    server.restoreAll(new Map(points));
  }
  const admin = createAdmin({ database: server.database });
  return {
    fetch: (request) => admin.fetch(withoutNamespace(request)),
    accept: (client) => server.accept(client),
    save: () => new Map([...server.snapshotAll()].map(([name, point]) => [name, point.encode()])),
  };
}

async function openSqlite(state: State): Promise<Engine> {
  const { createAdmin } = await import("@crvouga/mockingbird-service-sqlite/admin");
  const saved = state.get("main");
  const database = saved ? SqliteSnapshot.decode(saved).open() : new SqliteDatabase();
  const admin = createAdmin({ database });
  return {
    fetch: (request) => admin.fetch(withoutNamespace(request)),
    save: () => new Map([["main", database.snapshot().encode()]]),
  };
}

/** The SQL engines open other namespaces as databases nothing here could save. */
function withoutNamespace(request: Request): Request {
  const url = new URL(request.url);
  url.searchParams.delete("namespace");
  const plain = new Request(url, request);
  plain.headers.delete("x-mockingbird-namespace");
  return plain;
}

async function openRedis(state: State): Promise<Engine> {
  const { createRespServer } = await import("@crvouga/mockingbird-service-redis/transport");
  const redis = createRedis();
  const saved = state.get("redis");
  if (saved) redis.restore(redis.importSnapshot(fromBytes(saved)));
  const server = createRespServer(redis);
  return {
    accept: (client) => server.accept(client),
    /** Commands over HTTP, as Upstash takes them: `POST /` with `["SET", "key", "value"]`. */
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/__admin/health") return Response.json({ status: "ok", service: "redis" });
      if (pathname === "/__admin/reset" && request.method === "POST") {
        redis.reset();
        return Response.json({ status: "ok" });
      }
      const command: unknown = await request.json().catch(() => undefined);
      if (request.method !== "POST" || !Array.isArray(command) || command.length === 0) {
        return Response.json({ error: 'POST a command, such as ["SET", "key", "value"]' }, { status: 400 });
      }
      const client = redis.client();
      try {
        const [name, ...args] = command.map(String) as [string, ...string[]];
        return Response.json({ result: await client.call(name, ...args) });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
      } finally {
        await client.quit().catch(() => {});
      }
    },
    save: () => new Map([["redis", toBytes(redis.exportSnapshot(snapshotNow(redis)))]]),
  };
}

/**
 * A snapshot of Redis while clients wait on blocking commands. The engine counts a waiting BRPOP
 * as running and refuses, which with a BullMQ worker connected is always; each command runs
 * synchronously, so between them the data is consistent.
 */
function snapshotNow(redis: Redis): object {
  const engine = redis as unknown as { pendingCommands: number };
  const pending = engine.pendingCommands;
  engine.pendingCommands = 0;
  try {
    return redis.snapshot();
  } finally {
    engine.pendingCommands = pending;
  }
}
