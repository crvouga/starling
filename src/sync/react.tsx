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
import type { PendingMutationRecord, StreamDeltaOverlay } from "./client-engine.ts";
import type { SyncMutationName } from "./mutations.ts";
import type { MutationDefinition, QueryDefinition } from "./primitives.ts";
import type {
  ReplicatedTable,
  SyncPatch,
  SyncServerMessage,
  SyncSnapshot,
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
  readonly connected: boolean;
  readonly storageBackend: "opfs-sahpool" | "memory" | "initializing";
  readonly lastRev: number;
  readonly pendingCount: number;
  readonly error: string | null;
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
  #ws: WebSocket | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectAttempt = 0;
  #bc: BroadcastChannel | null = null;
  #userId: string | null = null;
  #getAuthToken: (() => Promise<string | null>) | null = null;
  #disposed = false;
  #flushing = false;
  #pulling = false;

  #status: SyncStatusState = {
    ready: false,
    connected: false,
    storageBackend: "initializing",
    lastRev: 0,
    pendingCount: 0,
    error: null,
  };

  constructor() {
    this.#ensureResources();
  }

  #ensureResources(): void {
    this.#disposed = false;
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
      bc.onmessage = (ev: MessageEvent<{ type: string; userId?: string }>) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === "logout" || (msg.type === "auth_changed" && msg.userId !== this.#userId)) {
          void this.wipeAndDisconnect();
          window.location.reload();
        } else if (msg.type === "rev_updated" && msg.userId === this.#userId) {
          void this.#pullDeltaOrSnapshot();
        }
      };
      this.#bc = bc;
    }
  }

  #postBroadcast(payload: { type: string; userId?: string | null }): void {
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

  async #authHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
    const headers: Record<string, string> = { ...(extra ?? {}) };
    if (this.#getAuthToken) {
      const token = await this.#getAuthToken().catch(() => null);
      if (token) headers.authorization = `Bearer ${token}`;
    }
    return headers;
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

    // If persisted OPFS replica already has data, surface it immediately BEFORE network sync!
    if (!init.reset && init.lastRev > 0) {
      this.#updateStatus({ ready: true });
      this.#notifyTables([
        "user_profile",
        "threads",
        "messages",
        "timeline_items",
        "runs",
        "queued_commands",
        "approvals",
        "resources",
        "deliverables",
      ]);
    }

    await this.#pullDeltaOrSnapshot();
    this.#updateStatus({ ready: true });
    this.#connectWebSocket();
    void this.#flushPendingMutations();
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
    const mutationId = `mut_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
    const createdAtMs = Date.now();
    const parsed = mutation.inputSchema.parse(input);

    // 1. Atomic durable enqueue + optimistic local SQLite mutation
    const local = await this.#rpc<{ touchedTables: ReplicatedTable[] }>({
      type: "enqueueMutation",
      mutationId,
      name: mutation.name as SyncMutationName,
      input: parsed,
      createdAtMs,
    });
    this.#notifyTables(local.touchedTables);
    await this.#refreshPendingCount();

    // 2. Submit authoritatively to UserDO via single sync protocol
    try {
      const res = await fetch("/api/sync/mutate", {
        method: "POST",
        credentials: "same-origin",
        headers: await this.#authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          mutationId,
          name: mutation.name,
          input: parsed,
          clientNowMs: createdAtMs,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (res.status >= 400 && res.status < 500) {
          const rollback = await this.#rpc<{ touchedTables: ReplicatedTable[] }>({
            type: "rejectMutation",
            mutationId,
          });
          this.#notifyTables(rollback.touchedTables);
          await this.#refreshPendingCount();
          throw new Error(body.error ?? `Mutation rejected (${res.status})`);
        }
        // 5xx / transient error: leave durably queued in `_sync_mutations` for automatic retry on reconnect!
        return { mutationId };
      }

      const data = (await res.json()) as {
        deduplicated: boolean;
        patch: SyncPatch | null;
        result: Record<string, unknown>;
      };
      if (data.patch) {
        await this.#handleIncomingPatch(data.patch);
      }
      this.#postBroadcast({ type: "rev_updated", userId: this.#userId });
      await this.#refreshPendingCount();
      return { mutationId, result: data.result };
    } catch (err) {
      if (err instanceof TypeError) {
        // Offline / network failure — stays durably queued in local SQLite `_sync_mutations`!
        return { mutationId };
      }
      throw err;
    }
  }

  async wipeAndDisconnect(broadcastLogout = false): Promise<void> {
    if (broadcastLogout) {
      this.#postBroadcast({ type: "logout" });
    }
    this.#userId = null;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    if (this.#ws) {
      this.#ws.close();
      this.#ws = null;
    }
    if (this.#worker) {
      await this.#rpc({ type: "wipe" }).catch(() => {});
    }
    this.#updateStatus({
      ready: false,
      connected: false,
      lastRev: 0,
      pendingCount: 0,
      error: null,
    });
  }

  dispose(): void {
    this.#disposed = true;
    this.#pulling = false;
    this.#flushing = false;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    if (this.#ws) {
      this.#ws.close();
      this.#ws = null;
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

  async #pullDeltaOrSnapshot(): Promise<void> {
    if (this.#pulling || !this.#userId) return;
    this.#pulling = true;
    try {
      const sinceRev = this.#status.lastRev;
      if (sinceRev === 0) {
        const res = await fetch("/api/sync/snapshot", {
          credentials: "same-origin",
          headers: await this.#authHeaders(),
        });
        if (!res.ok) throw new Error(`Sync snapshot failed (${res.status})`);
        const snapshot = (await res.json()) as SyncSnapshot;
        const applied = await this.#rpc<{ touchedTables: ReplicatedTable[] }>({
          type: "applySnapshot",
          snapshot,
        });
        this.#updateStatus({ lastRev: snapshot.rev, error: null });
        this.#notifyTables(applied.touchedTables);
      } else {
        const res = await fetch(`/api/sync/pull?sinceRev=${sinceRev}`, {
          credentials: "same-origin",
          headers: await this.#authHeaders(),
        });
        if (!res.ok) throw new Error(`Sync pull failed (${res.status})`);
        const data = (await res.json()) as
          | { mode: "snapshot"; snapshot: SyncSnapshot }
          | { mode: "patches"; currentRev: number; patches: SyncPatch[] };
        if (data.mode === "snapshot") {
          const applied = await this.#rpc<{ touchedTables: ReplicatedTable[] }>({
            type: "applySnapshot",
            snapshot: data.snapshot,
          });
          this.#updateStatus({ lastRev: data.snapshot.rev, error: null });
          this.#notifyTables(applied.touchedTables);
        } else {
          for (const patch of data.patches) {
            await this.#handleIncomingPatch(patch);
          }
        }
      }
      await this.#refreshPendingCount();
    } catch (err) {
      this.#updateStatus({
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.#pulling = false;
    }
  }

  async #handleIncomingPatch(patch: SyncPatch): Promise<void> {
    const res = await this.#rpc<{
      status: "applied" | "duplicate" | "gap";
      touchedTables: ReplicatedTable[];
      lastRev: number;
    }>({
      type: "applyPatch",
      patch,
    });
    if (res.status === "gap") {
      await this.#pullDeltaOrSnapshot();
      return;
    }
    if (res.status === "applied") {
      this.#updateStatus({ lastRev: res.lastRev });
      this.#notifyTables(res.touchedTables);
      await this.#refreshPendingCount();
    }
  }

  async #flushPendingMutations(): Promise<void> {
    if (this.#flushing || !this.#userId) return;
    this.#flushing = true;
    try {
      const pending = await this.#rpc<PendingMutationRecord[]>({ type: "getPending" });
      for (const mut of pending) {
        const res = await fetch("/api/sync/mutate", {
          method: "POST",
          credentials: "same-origin",
          headers: await this.#authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            mutationId: mut.mutationId,
            name: mut.name,
            input: mut.input,
            clientNowMs: mut.createdAtMs,
          }),
        });
        if (res.status >= 400 && res.status < 500) {
          const rollback = await this.#rpc<{ touchedTables: ReplicatedTable[] }>({
            type: "rejectMutation",
            mutationId: mut.mutationId,
          });
          this.#notifyTables(rollback.touchedTables);
          continue;
        }
        if (!res.ok) break;
        const data = (await res.json()) as { patch: SyncPatch | null };
        if (data.patch) {
          await this.#handleIncomingPatch(data.patch);
        }
      }
      await this.#refreshPendingCount();
    } catch {
      // Retry on next reconnect.
    } finally {
      this.#flushing = false;
    }
  }

  #connectWebSocket(): void {
    if (this.#disposed || !this.#userId) return;
    if (this.#ws && (this.#ws.readyState === WebSocket.OPEN || this.#ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    void this.#openAuthenticatedWebSocket();
  }

  async #openAuthenticatedWebSocket(): Promise<void> {
    if (this.#disposed || !this.#userId) return;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const token = this.#getAuthToken ? await this.#getAuthToken().catch(() => null) : null;
    if (this.#disposed || !this.#userId) return;
    const wsUrl = token
      ? `${proto}//${window.location.host}/api/sync/ws?token=${encodeURIComponent(token)}`
      : `${proto}//${window.location.host}/api/sync/ws`;
    const ws = new WebSocket(wsUrl);
    this.#ws = ws;

    ws.onopen = () => {
      this.#reconnectAttempt = 0;
      this.#updateStatus({ connected: true, error: null });
      ws.send(JSON.stringify({ type: "pull", sinceRev: this.#status.lastRev }));
      void this.#flushPendingMutations();
    };

    ws.onmessage = (event) => {
      void this.#onWsMessage(String(event.data));
    };

    ws.onclose = () => {
      if (this.#ws === ws) this.#ws = null;
      this.#updateStatus({ connected: false });
      if (this.#disposed || !this.#userId) return;
      const delayMs = Math.min(10_000, 400 * 2 ** Math.min(this.#reconnectAttempt++, 5));
      this.#reconnectTimer = setTimeout(() => {
        this.#connectWebSocket();
      }, delayMs);
    };
  }

  async #onWsMessage(raw: string): Promise<void> {
    let msg: SyncServerMessage;
    try {
      msg = JSON.parse(raw) as SyncServerMessage;
    } catch {
      return;
    }
    if (msg.type === "snapshot") {
      const applied = await this.#rpc<{ touchedTables: ReplicatedTable[] }>({
        type: "applySnapshot",
        snapshot: msg.snapshot,
      });
      this.#updateStatus({ lastRev: msg.snapshot.rev });
      this.#notifyTables(applied.touchedTables);
    } else if (msg.type === "patch") {
      await this.#handleIncomingPatch(msg.patch);
    } else if (msg.type === "mutation_rejected") {
      const rollback = await this.#rpc<{ touchedTables: ReplicatedTable[] }>({
        type: "rejectMutation",
        mutationId: msg.mutationId,
      });
      this.#notifyTables(rollback.touchedTables);
      await this.#refreshPendingCount();
    } else if (msg.type === "stream_delta") {
      const delta: StreamDeltaOverlay = {
        threadId: msg.threadId,
        messageId: msg.messageId,
        runId: msg.runId,
        text: msg.text,
        streaming: msg.streaming,
        createdAtMs: msg.createdAtMs,
      };
      const applied = await this.#rpc<{ touchedTables: ReplicatedTable[] }>({
        type: "applyStreamOverlay",
        delta,
      });
      this.#notifyTables(applied.touchedTables);
    }
  }

  async #refreshPendingCount(): Promise<void> {
    const pending = await this.#rpc<PendingMutationRecord[]>({ type: "getPending" }).catch(() => []);
    if (pending.length !== this.#status.pendingCount) {
      this.#updateStatus({ pendingCount: pending.length });
    }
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
  const status = useSyncStatus();
  const paramsKey = useMemo(() => JSON.stringify(params), [params]);
  const [data, setData] = useState<TResult>(fallback);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    return client.subscribeTables(query.tables, () => {
      setVersion((v) => v + 1);
    });
  }, [client, query]);

  useEffect(() => {
    if (!status.ready) return;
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
  }, [client, status.ready, query, paramsKey, version]);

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
