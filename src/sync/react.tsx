import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  SyncCoordinator,
  type CoordinatorStatus,
  type MutateOutcome,
  type PendingMutationRecord,
  type PullOutcome,
  type ReplicaPort,
  type SyncSocket,
  type SyncSocketHandlers,
  type SyncTransport,
  type ThreadSyncState,
} from "./client-engine.ts";
import type { SyncMutationName } from "./mutations.ts";
import type { MutationDefinition, QueryDefinition } from "./primitives.ts";
import {
  threadIdOfSource,
  REPLICATED_TABLES,
  type ReplicatedTable,
  type SyncPatch,
  type SyncSnapshot,
  type SyncSource,
} from "./schema.ts";
import type {
  SqliteWorkerRequest,
  SqliteWorkerResponse,
  WorkerQueryName,
} from "./sqlite-worker.ts";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type SqliteWorkerRequestPayload = DistributiveOmit<SqliteWorkerRequest, "id">;

export interface SyncStatusState {
  readonly ready: boolean;
  /** The always-on user-source socket. */
  readonly connected: boolean;
  readonly storageBackend: "opfs-sahpool" | "memory" | "initializing";
  /** Revision of the user source. Thread sources keep their own revisions in the local replica. */
  readonly lastRev: number;
  readonly pendingCount: number;
  readonly error: string | null;
  /** Per-thread sync state for threads currently open in this tab. */
  readonly threads: Readonly<Record<string, ThreadSyncState>>;
}

function sourceBasePath(source: SyncSource): string {
  const threadId = threadIdOfSource(source);
  return threadId ? `/api/sync/threads/${encodeURIComponent(threadId)}` : "/api/sync/user";
}

function describeError(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "error" in body) {
    const err = (body as { error: unknown }).error;
    return typeof err === "string" ? err : JSON.stringify(err);
  }
  return fallback;
}

/** Browser transport: JSON over HTTP for snapshots/pulls/mutations, one hibernating WebSocket per source. */
function createBrowserTransport(getAuthToken: () => Promise<string | null>): SyncTransport {
  const headers = async (extra?: Record<string, string>): Promise<Record<string, string>> => {
    const out: Record<string, string> = { ...(extra ?? {}) };
    const token = await getAuthToken().catch(() => null);
    if (token) out.authorization = `Bearer ${token}`;
    return out;
  };
  return {
    async fetchSnapshot(source: SyncSource): Promise<SyncSnapshot> {
      const res = await fetch(`${sourceBasePath(source)}/snapshot`, {
        credentials: "same-origin",
        headers: await headers(),
      });
      if (!res.ok) throw new Error(`Sync snapshot failed (${res.status})`);
      return (await res.json()) as SyncSnapshot;
    },
    async fetchPull(source: SyncSource, sinceRev: number): Promise<PullOutcome> {
      const res = await fetch(`${sourceBasePath(source)}/pull?sinceRev=${sinceRev}`, {
        credentials: "same-origin",
        headers: await headers(),
      });
      if (!res.ok) throw new Error(`Sync pull failed (${res.status})`);
      return (await res.json()) as PullOutcome;
    },
    async mutate(req): Promise<MutateOutcome> {
      try {
        const res = await fetch("/api/sync/mutate", {
          method: "POST",
          credentials: "same-origin",
          headers: await headers({ "content-type": "application/json" }),
          body: JSON.stringify(req),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            deduplicated: boolean;
            patch: SyncPatch | null;
            result: Record<string, unknown>;
          };
          return { kind: "ok", deduplicated: data.deduplicated, patch: data.patch, result: data.result };
        }
        // Auth hiccups, throttling and server errors are retried; every other 4xx is a final refusal.
        if (res.status >= 500 || res.status === 401 || res.status === 408 || res.status === 429) {
          return { kind: "unavailable" };
        }
        const body = (await res.json().catch(() => ({}))) as unknown;
        return { kind: "rejected", error: describeError(body, `Mutation rejected (${res.status})`) };
      } catch {
        return { kind: "unavailable" };
      }
    },
    openSocket(source: SyncSource, handlers: SyncSocketHandlers): SyncSocket {
      let ws: WebSocket | null = null;
      let closed = false;
      void (async () => {
        const token = await getAuthToken().catch(() => null);
        if (closed) return;
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        const base = `${proto}//${window.location.host}${sourceBasePath(source)}/ws`;
        try {
          ws = new WebSocket(token ? `${base}?token=${encodeURIComponent(token)}` : base);
        } catch {
          handlers.onClose();
          return;
        }
        ws.onopen = () => handlers.onOpen();
        ws.onmessage = (event) => handlers.onMessage(String(event.data));
        ws.onclose = () => handlers.onClose();
      })();
      return {
        send: (data) => {
          if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
        },
        close: () => {
          closed = true;
          try {
            ws?.close();
          } catch {}
        },
      };
    },
  };
}

class StarlingSyncClient {
  #worker: Worker | null = null;
  #nextRpcId = 1;
  readonly #pendingRpc = new Map<
    number,
    { resolve: (data: unknown) => void; reject: (err: Error) => void }
  >();
  readonly #tableListeners = new Map<ReplicatedTable, Set<() => void>>();
  readonly #statusListeners = new Set<() => void>();
  #coordinator: SyncCoordinator | null = null;
  #bc: BroadcastChannel | null = null;
  #userId: string | null = null;
  #getAuthToken: (() => Promise<string | null>) | null = null;
  #onlineListener: (() => void) | null = null;
  readonly #threadSubs = new Map<number, { threadId: string; release: (() => void) | null }>();
  #nextSubId = 1;

  #status: SyncStatusState = {
    ready: false,
    connected: false,
    storageBackend: "initializing",
    lastRev: 0,
    pendingCount: 0,
    error: null,
    threads: {},
  };

  constructor() {
    this.#ensureResources();
  }

  #ensureResources(): void {
    if (!this.#worker) {
      const worker = new Worker(new URL("./sqlite-worker.ts", import.meta.url), {
        type: "module",
      });
      worker.onmessage = (ev: MessageEvent<SqliteWorkerResponse>) => {
        const msg = ev.data;
        const entry = this.#pendingRpc.get(msg.id);
        if (!entry) return;
        this.#pendingRpc.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg.data);
        } else {
          entry.reject(new Error(msg.error));
        }
      };
      worker.onerror = (err) => {
        this.#updateStatus({ error: err.message || "SQLite worker error" });
      };
      this.#worker = worker;
    }

    if (!this.#bc && typeof BroadcastChannel !== "undefined") {
      const bc = new BroadcastChannel("starling-sync-tabs");
      bc.onmessage = (
        ev: MessageEvent<{ type: string; userId?: string; source?: SyncSource }>,
      ) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === "logout" || (msg.type === "auth_changed" && msg.userId !== this.#userId)) {
          void this.wipeAndDisconnect();
          window.location.reload();
        } else if (msg.type === "rev_updated" && msg.userId === this.#userId && msg.source) {
          const threadId = threadIdOfSource(msg.source);
          const coordinator = this.#coordinator;
          if (!coordinator) return;
          if (threadId === null || coordinator.getSubscribedThreadIds().includes(threadId)) {
            void coordinator.syncSource(msg.source);
          }
        }
      };
      this.#bc = bc;
    }
  }

  #postBroadcast(payload: { type: string; userId?: string | null; source?: SyncSource }): void {
    if (!this.#bc) return;
    try {
      this.#bc.postMessage(payload);
    } catch {
      // Ignore closed channel races during StrictMode unmount/remount
    }
  }

  getStatus(): SyncStatusState {
    return this.#status;
  }

  subscribeStatus(listener: () => void): () => void {
    this.#statusListeners.add(listener);
    return () => this.#statusListeners.delete(listener);
  }

  subscribeTables(tables: readonly ReplicatedTable[], listener: () => void): () => void {
    for (const t of tables) {
      let set = this.#tableListeners.get(t);
      if (!set) {
        set = new Set();
        this.#tableListeners.set(t, set);
      }
      set.add(listener);
    }
    return () => {
      for (const t of tables) {
        this.#tableListeners.get(t)?.delete(listener);
      }
    };
  }

  setAuthTokenProvider(provider: (() => Promise<string | null>) | null): void {
    this.#getAuthToken = provider;
  }

  #workerPort(): ReplicaPort {
    return {
      applySnapshot: (snapshot) => this.#rpc({ type: "applySnapshot", snapshot }),
      applyPatch: (patch) => this.#rpc({ type: "applyPatch", patch }),
      enqueue: (p) =>
        this.#rpc({
          type: "enqueueMutation",
          mutationId: p.mutationId,
          name: p.name,
          input: p.input,
          createdAtMs: p.createdAtMs,
        }),
      reject: (mutationId) => this.#rpc({ type: "rejectMutation", mutationId }),
      acknowledge: (mutationId) => this.#rpc({ type: "acknowledgeMutation", mutationId }),
      applyStreamOverlay: (delta) => this.#rpc({ type: "applyStreamOverlay", delta }),
      clearStreamOverlays: (threadId) => this.#rpc({ type: "clearStreamOverlays", threadId }),
      getPending: () => this.#rpc<PendingMutationRecord[]>({ type: "getPending" }),
      getRev: (source) => this.#rpc<number | null>({ type: "getRev", source }),
    };
  }

  async startForUser(
    userId: string,
    defaultModel?: string,
    getAuthToken?: () => Promise<string | null>,
  ): Promise<void> {
    this.#ensureResources();
    this.#userId = userId;
    this.#getAuthToken = getAuthToken ?? null;
    this.#postBroadcast({ type: "auth_changed", userId });

    const init = await this.#rpc<{
      backend: "opfs-sahpool" | "memory";
      reset: boolean;
      lastRev: number;
      hasUserSnapshot: boolean;
    }>({
      type: "init",
      userId,
      defaultModel,
    });

    this.#updateStatus({
      storageBackend: init.backend,
      lastRev: init.lastRev,
      error: null,
    });

    const coordinator = new SyncCoordinator({
      port: this.#workerPort(),
      transport: createBrowserTransport(async () =>
        this.#getAuthToken ? this.#getAuthToken() : null,
      ),
      onTablesChanged: (tables) => this.#notifyTables(tables),
      onStatus: (s: CoordinatorStatus) =>
        this.#updateStatus({
          connected: s.connected,
          lastRev: s.lastRev,
          pendingCount: s.pendingCount,
          error: s.error,
          threads: s.threads,
        }),
      onServerCommit: (source) =>
        this.#postBroadcast({ type: "rev_updated", userId: this.#userId, source }),
    });
    this.#coordinator = coordinator;
    for (const rec of this.#threadSubs.values()) {
      rec.release = coordinator.subscribeThread(rec.threadId);
    }

    if (typeof window !== "undefined" && !this.#onlineListener) {
      this.#onlineListener = () => this.#coordinator?.resume();
      window.addEventListener("online", this.#onlineListener);
    }

    // A persisted replica already holds the user source: surface it BEFORE any network sync.
    if (init.hasUserSnapshot) {
      this.#updateStatus({ ready: true });
      this.#notifyTables(REPLICATED_TABLES);
    }

    await coordinator.start();
    this.#updateStatus({ ready: true });
  }

  /**
   * Opens one thread for reading: loads its snapshot (or pulls since the stored revision), opens its
   * socket, and streams patches/tokens. Rows stay cached locally after release. Ref-counted.
   * Never downloads other threads' conversations.
   */
  subscribeThread(threadId: string): () => void {
    const id = this.#nextSubId++;
    const rec = {
      threadId,
      release: this.#coordinator ? this.#coordinator.subscribeThread(threadId) : null,
    };
    this.#threadSubs.set(id, rec);
    return () => {
      if (!this.#threadSubs.delete(id)) return;
      rec.release?.();
      rec.release = null;
    };
  }

  async runQuery<TParams, TResult>(
    query: QueryDefinition<TParams, TResult>,
    params: TParams,
  ): Promise<TResult> {
    return this.#rpc<TResult>({
      type: "query",
      name: query.name as WorkerQueryName,
      params,
    });
  }

  async mutate<TInput>(
    mutation: MutationDefinition<TInput, unknown>,
    input: TInput,
  ): Promise<{ mutationId: string; result?: Record<string, unknown> }> {
    const coordinator = this.#coordinator;
    if (!coordinator) throw new Error("Sync is not started");
    const parsed = mutation.inputSchema.parse(input);
    return coordinator.mutate(mutation.name as SyncMutationName, parsed);
  }

  async wipeAndDisconnect(broadcastLogout = false): Promise<void> {
    if (broadcastLogout) {
      this.#postBroadcast({ type: "logout" });
    }
    this.#userId = null;
    this.#coordinator?.stop();
    this.#coordinator = null;
    for (const rec of this.#threadSubs.values()) rec.release = null;
    if (this.#worker) {
      await this.#rpc({ type: "wipe" }).catch(() => {});
    }
    this.#updateStatus({
      ready: false,
      connected: false,
      lastRev: 0,
      pendingCount: 0,
      error: null,
      threads: {},
    });
  }

  dispose(): void {
    this.#coordinator?.stop();
    this.#coordinator = null;
    for (const rec of this.#threadSubs.values()) rec.release = null;
    if (this.#onlineListener && typeof window !== "undefined") {
      window.removeEventListener("online", this.#onlineListener);
      this.#onlineListener = null;
    }
    if (this.#bc) {
      this.#bc.close();
      this.#bc = null;
    }
    if (this.#worker) {
      this.#worker.terminate();
      this.#worker = null;
    }
    for (const [, pending] of this.#pendingRpc) {
      pending.reject(new Error("Sync client disposed"));
    }
    this.#pendingRpc.clear();
  }

  #notifyTables(tables: readonly ReplicatedTable[]): void {
    const called = new Set<() => void>();
    for (const table of tables) {
      const set = this.#tableListeners.get(table);
      if (!set) continue;
      for (const listener of set) {
        if (!called.has(listener)) {
          called.add(listener);
          listener();
        }
      }
    }
  }

  #updateStatus(patch: Partial<SyncStatusState>): void {
    this.#status = { ...this.#status, ...patch };
    for (const fn of this.#statusListeners) fn();
  }

  #rpc<T = unknown>(payload: SqliteWorkerRequestPayload): Promise<T> {
    this.#ensureResources();
    const worker = this.#worker;
    if (!worker) {
      return Promise.reject(new Error("SQLite worker unavailable"));
    }
    const id = this.#nextRpcId++;
    return new Promise<T>((resolve, reject) => {
      this.#pendingRpc.set(id, {
        resolve: (d) => resolve(d as T),
        reject,
      });
      worker.postMessage({ ...payload, id });
    });
  }
}

const SyncContext = createContext<StarlingSyncClient | null>(null);

export function SyncProvider(props: {
  /** `null` mounts an idle client (no worker init, no network) for the signed-out UI. */
  readonly userId: string | null;
  readonly workersAiModel?: string;
  readonly getAuthToken?: () => Promise<string | null>;
  readonly children: ReactNode;
}) {
  const clientRef = useRef<StarlingSyncClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new StarlingSyncClient();
  }
  const client = clientRef.current;

  useEffect(() => {
    if (props.userId !== null) {
      void client
        .startForUser(props.userId, props.workersAiModel, props.getAuthToken)
        .catch(() => {});
    }
    return () => {
      client.dispose();
    };
  }, [client, props.userId, props.workersAiModel, props.getAuthToken]);

  return <SyncContext.Provider value={client}>{props.children}</SyncContext.Provider>;
}

export function useSyncClient(): StarlingSyncClient {
  const ctx = useContext(SyncContext);
  if (!ctx) throw new Error("useSyncClient must be used inside <SyncProvider>");
  return ctx;
}

export function useSyncStatus(): SyncStatusState {
  const client = useSyncClient();
  const [status, setStatus] = useState<SyncStatusState>(() => client.getStatus());
  useEffect(() => {
    setStatus(client.getStatus());
    return client.subscribeStatus(() => setStatus(client.getStatus()));
  }, [client]);
  return status;
}

/** Re-renders only when the replica becomes (or stops being) ready, not on every status tick. */
function useSyncReady(): boolean {
  const client = useSyncClient();
  const [ready, setReady] = useState(() => client.getStatus().ready);
  useEffect(() => {
    setReady(client.getStatus().ready);
    return client.subscribeStatus(() => setReady(client.getStatus().ready));
  }, [client]);
  return ready;
}

const IDLE_THREAD_SYNC: ThreadSyncState = {
  cached: false,
  synced: false,
  connected: false,
  error: null,
};

/**
 * Opens a thread's conversation source while the calling component is mounted (ref-counted).
 * Cached rows are readable immediately; `synced` flips once the server state has been merged.
 * Passing `null` (no thread open) subscribes to nothing.
 */
export function useThreadSubscription(threadId: string | null): ThreadSyncState {
  const client = useSyncClient();
  const status = useSyncStatus();
  useEffect(() => {
    if (!threadId) return;
    return client.subscribeThread(threadId);
  }, [client, threadId]);
  return (threadId ? status.threads[threadId] : undefined) ?? IDLE_THREAD_SYNC;
}

/**
 * Reactive local SQLite query hook.
 * Executes directly against the local SQLite WASM replica (off main thread) and
 * automatically re-evaluates whenever any table in `query.tables` changes.
 */
export function useQuery<TParams, TResult>(
  query: QueryDefinition<TParams, TResult>,
  params: TParams,
  fallback: TResult,
): TResult {
  const client = useSyncClient();
  const ready = useSyncReady();
  const paramsKey = useMemo(() => JSON.stringify(params), [params]);
  const [data, setData] = useState<TResult>(fallback);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    return client.subscribeTables(query.tables, () => {
      setVersion((v) => v + 1);
    });
  }, [client, query]);

  useEffect(() => {
    if (!ready) return;
    let active = true;
    void client
      .runQuery(query, params)
      .then((res) => {
        if (active) setData(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [client, ready, query, paramsKey, version]);

  return data;
}

/**
 * Optimistic local-first SQLite mutation hook.
 */
export function useMutation<TInput>(mutation: MutationDefinition<TInput, unknown>) {
  const client = useSyncClient();
  const [pending, setPending] = useState(false);

  const mutate = useCallback(
    async (input: TInput) => {
      setPending(true);
      try {
        return await client.mutate(mutation, input);
      } finally {
        setPending(false);
      }
    },
    [client, mutation],
  );

  return { mutate, pending };
}
