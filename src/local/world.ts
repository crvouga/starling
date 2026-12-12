import { DatabaseSync } from "node:sqlite";
import { createExecutionPort } from "../compute/execution-port.ts";
import type { ExecutionPort } from "../compute/port.ts";
import { ComputeUnavailableError } from "../compute/port.ts";
import type { CpuArch, ExecutionTarget, MachineAccess } from "../domain/compute.ts";
import type { ThreadToUserOp, ThreadToUserResult } from "../domain/ops.ts";
import { createDeterministicIdGenerator, type Clock, type IdGenerator } from "../domain/types.ts";
import type { GitHubClient } from "../integrations/github/client.ts";
import type { WorkersAiBinding } from "../integrations/workers-ai/agent.ts";
import { mutationTarget } from "../sync/mutations.ts";
import type { SyncPatch, SyncServerMessage, SyncSnapshot } from "../sync/schema.ts";
import type { CloudflareApi } from "../worker/machines.ts";
import { InMemoryObjectStore } from "../worker/storage.ts";
import { ThreadRuntime } from "../worker/thread-runtime.ts";
import { ThreadStore } from "../worker/thread-store.ts";
import { UserRuntime } from "../worker/user-runtime.ts";
import { UserStore } from "../worker/user-store.ts";
import { LocalDirRawPort } from "./local-port.ts";
import { createSimulatedAi } from "./scripted-ai.ts";
import { wrapNodeSqlite } from "./sqlite.ts";

/** A clock the world advances explicitly, so leases, backoff and idle release are deterministic. */
export class ManualClock implements Clock {
  #now: number;
  constructor(startMs = Date.UTC(2026, 0, 1)) {
    this.#now = startMs;
  }
  now(): number {
    return this.#now;
  }
  set(ms: number): void {
    this.#now = ms;
  }
}

export interface WorldOptions {
  readonly clock?: Clock & { set?(ms: number): void };
  readonly ai?: WorkersAiBinding;
  readonly ids?: () => IdGenerator;
  readonly github?: () => Promise<GitHubClient>;
  readonly defaultModel?: string;
  readonly config?: {
    maxAgentSteps?: number;
    maxRunTokens?: number;
    defaultMonthlyBudgetUsd?: number;
    maxMonthlyBudgetUsd?: number;
  };
  /** Use real timers for alarms (development host) instead of explicit `advance()` (tests). */
  readonly realTimers?: boolean;
  /** Origin embedded in enrollment commands and webhook config (default: a fake https origin). */
  readonly appOrigin?: string;
  /** Replaces `fetch` for users' model endpoints (tests); the default is the real network. */
  readonly modelEndpointFetch?: typeof fetch;
  /** Accept loopback model endpoints (development host: a model server on this machine). */
  readonly allowLoopbackModelEndpoints?: boolean;
}

interface Alarm {
  atMs: number;
  run: () => Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}

type Listener = (message: SyncServerMessage) => void;

interface UserNode {
  readonly db: DatabaseSync;
  store: UserStore;
  runtime: UserRuntime;
  readonly listeners: Set<Listener>;
}

interface ThreadNode {
  readonly db: DatabaseSync;
  readonly userId: string;
  readonly threadId: string;
  store: ThreadStore;
  runtime: ThreadRuntime;
  readonly listeners: Set<Listener>;
}

export interface Machine {
  readonly machineId: string;
  /** Tunnel down: every call to this machine fails as unreachable. */
  unreachable: boolean;
}

/**
 * The whole system in one process: real `UserStore`/`ThreadStore`, real runtimes (agent loop,
 * outbox, leases, checkpoints) over real SQLite, real command execution in per-environment temp
 * directories, an in-memory R2. Only Cloudflare itself (network, containers, Workers AI) is
 * replaced. The Cloudflare Durable Objects are thin adapters over exactly these runtimes, so
 * everything a test observes here is production logic.
 *
 * Fault injection (crash an object, drop messages, kill compute, take a machine offline) and a
 * virtual clock make crash-recovery and lease tests deterministic.
 */
export class World {
  readonly clock: Clock & { set?(ms: number): void };
  readonly objects = new InMemoryObjectStore();
  readonly ai: WorkersAiBinding;
  readonly #ids: () => IdGenerator;
  readonly #sheets = {
    vaultKey: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
    fixture: new Map<string, string | number | boolean>(),
  };
  readonly #users = new Map<string, UserNode>();
  readonly #threads = new Map<string, ThreadNode>();
  readonly #alarms = new Map<string, Alarm>();
  readonly #inflight = new Set<Promise<unknown>>();
  readonly #options: WorldOptions;
  readonly environments = new Map<string, LocalDirRawPort>();
  readonly machines = new Map<string, Machine>();

  /** Network faults between the two object kinds. Return true to drop (reject) the message. */
  faults: {
    threadToUser?: (op: ThreadToUserOp) => boolean;
    userToThread?: (command: { kind: string; opId: string }) => boolean;
  } = {};
  /** Every operation delivered thread→user (including duplicates), for assertions. */
  readonly opLog: ThreadToUserOp[] = [];
  /** Every environment that was ever created: the allocation ledger ("zero unnecessary allocation"). */
  readonly allocations: string[] = [];
  /** Fault injection: environments created while this is set fail to start with this reason. */
  startFailure: string | null = null;

  constructor(options: WorldOptions = {}) {
    this.#options = options;
    this.clock = options.clock ?? new ManualClock();
    this.ai = options.ai ?? createSimulatedAi();
    this.#ids = options.ids ?? (() => createDeterministicIdGenerator(1));
  }

  // ---------------------------------------------------------------------------
  // Nodes
  // ---------------------------------------------------------------------------

  #key(userId: string, threadId: string): string {
    return `${userId}:${threadId}`;
  }

  #userNode(userId: string): UserNode {
    let node = this.#users.get(userId);
    if (!node) {
      const db = new DatabaseSync(":memory:");
      node = { db, listeners: new Set(), store: undefined as never, runtime: undefined as never };
      this.#users.set(userId, node);
      this.#bootUser(userId, node);
      node.store.ensureProfile({ userId, login: userId, githubConnected: true, githubLogin: userId });
    }
    return node;
  }

  #bootUser(userId: string, node: UserNode): void {
    node.store = new UserStore(wrapNodeSqlite(node.db), {
      clock: this.clock,
      ids: this.#ids(),
      defaultModel: this.#options.defaultModel,
      defaultMonthlyBudgetUsd: this.#options.config?.defaultMonthlyBudgetUsd,
      maxMonthlyBudgetUsd: this.#options.config?.maxMonthlyBudgetUsd,
      hooks: { onPatch: (patch) => this.#fanOut(node.listeners, { type: "patch", patch }) },
    });
    node.runtime = new UserRuntime({
      store: node.store,
      sheets: this.#sheets,
      modelEndpoints: {
        vaultKey: this.#sheets.vaultKey,
        fetch: this.#options.modelEndpointFetch,
        allowLoopback: this.#options.allowLoopbackModelEndpoints,
      },
      threads: (uid, threadId) => ({
        applyCommand: async (p) => {
          const command = p.command as { kind: string; opId: string };
          if (this.faults.userToThread?.(command)) throw new Error("injected: user→thread delivery failed");
          return this.#threadNode(uid, threadId).runtime.applyCommand(p);
        },
      }),
      broadcast: (m) => this.#fanOut(node.listeners, m),
      setAlarm: async (at) => this.#setAlarm(`user:${userId}`, at, () => this.#userNode(userId).runtime.alarm()),
      keepAlive: (p) => this.#track(p),
      cloudflareApi: () => this.#fakeCloudflare(),
      config: {
        appOrigin: this.#options.appOrigin ?? "https://starling.test",
        imageRefs: { cloudflared: "x@sha256:" + "a".repeat(64), opensandbox: "y@sha256:" + "b".repeat(64), execd: "e@sha256:" + "d".repeat(64), runtime: "z@sha256:" + "c".repeat(64) },
      },
      clock: this.clock,
    });
  }

  #threadNode(userId: string, threadId: string): ThreadNode {
    const key = this.#key(userId, threadId);
    let node = this.#threads.get(key);
    if (!node) {
      const db = new DatabaseSync(":memory:");
      node = { db, userId, threadId, listeners: new Set(), store: undefined as never, runtime: undefined as never };
      this.#threads.set(key, node);
      this.#bootThread(node);
    }
    return node;
  }

  #bootThread(node: ThreadNode): void {
    const { userId, threadId } = node;
    const holder: { rt?: ThreadRuntime } = {};
    node.store = new ThreadStore(wrapNodeSqlite(node.db), {
      clock: this.clock,
      ids: this.#ids(),
      onPatch: (patch) => holder.rt?.emitPatch(patch),
    });
    node.runtime = holder.rt = new ThreadRuntime({
      store: node.store,
      objects: this.objects,
      readMessages: (uid, id, offset, messageId) => this.thread(uid, id).readMessages(uid, id, offset, messageId),
      user: (uid) => ({
        applyThreadOp: async (op) => {
          if (this.faults.threadToUser?.(op)) throw new Error("injected: thread→user delivery failed");
          this.opLog.push(op);
          return this.#userNode(uid).runtime.applyThreadOp(op);
        },
        inspectSheet: (id,credentialId) => this.#userNode(uid).runtime.inspectSheet(id,credentialId),
        resolveModelEndpoint: (endpointId) => this.#userNode(uid).runtime.resolveModelEndpoint(endpointId),
        getWorkspaceResources: async (id, resourceId) => this.#userNode(uid).runtime.getWorkspaceResources(id,resourceId),
          getThreadResources: async (id) => this.#userNode(uid).runtime.getThreadResources(id),
        getThreadMeta: async (id) => this.#userNode(uid).runtime.getThreadMeta(id),
        resolveSandboxTarget: async (id, generation) => this.#userNode(uid).runtime.resolveSandboxTarget(id, generation),
      }),
      connect: (target, access) => this.connect(target, access),
      ai: this.ai,
      modelEndpointFetch: this.#options.modelEndpointFetch,
      github: async () => {
        if (!this.#options.github) throw new Error("GitHub is not available in this world");
        return this.#options.github();
      },
      broadcast: (m) => this.#fanOut(node.listeners, m),
      setAlarm: async (at) => this.#setAlarm(`thread:${userId}:${threadId}`, at, () => this.#threadNode(userId, threadId).runtime.alarm()),
      keepAlive: (p) => this.#track(p),
      config: { ...this.#options.config, defaultModel: this.#options.defaultModel, webhookSecret: "whsec_test", appOrigin: this.#options.appOrigin ?? "https://starling.test" },
      clock: this.clock,
    });
  }

  #fanOut(listeners: Set<Listener>, message: SyncServerMessage): void {
    for (const l of listeners) l(message);
  }

  // ---------------------------------------------------------------------------
  // Simulated platform: alarms, background work, compute, Cloudflare API
  // ---------------------------------------------------------------------------

  #track(p: Promise<unknown>): void {
    const wrapped = p.catch(() => undefined).finally(() => this.#inflight.delete(wrapped));
    this.#inflight.add(wrapped);
  }

  #setAlarm(key: string, atMs: number | null, run: () => Promise<void>): void {
    const existing = this.#alarms.get(key);
    if (existing?.timer) clearTimeout(existing.timer);
    if (atMs === null) {
      this.#alarms.delete(key);
      return;
    }
    const alarm: Alarm = { atMs, run };
    if (this.#options.realTimers) {
      alarm.timer = setTimeout(() => {
        this.#alarms.delete(key);
        this.#track(run());
      }, Math.max(0, atMs - this.clock.now()));
      alarm.timer.unref?.();
    }
    this.#alarms.set(key, alarm);
  }

  /** Alarms currently scheduled, soonest first (for assertions: "nothing is polling"). */
  pendingAlarms(): { key: string; atMs: number }[] {
    return [...this.#alarms.entries()].map(([key, a]) => ({ key, atMs: a.atMs })).sort((a, b) => a.atMs - b.atMs);
  }

  /** Waits until no background work (command delivery, agent runs, alarms in flight) remains. */
  async settle(): Promise<void> {
    for (let i = 0; i < 200; i++) {
      if (this.#inflight.size === 0) {
        await new Promise((r) => setImmediate(r));
        if (this.#inflight.size === 0) return;
      }
      await Promise.allSettled([...this.#inflight]);
    }
    throw new Error("World did not settle (a run is probably blocked on a gate)");
  }

  /** Moves virtual time forward, firing alarms in order (each followed by `settle`). */
  async advance(ms: number): Promise<void> {
    const target = this.clock.now() + ms;
    for (;;) {
      const due = [...this.#alarms.entries()].filter(([, a]) => a.atMs <= target).sort((a, b) => a[1].atMs - b[1].atMs)[0];
      if (!due) break;
      this.clock.set?.(Math.max(this.clock.now(), due[1].atMs));
      this.#alarms.delete(due[0]);
      await due[1].run();
      await this.settle();
    }
    this.clock.set?.(target);
  }

  connect(target: ExecutionTarget, access: MachineAccess | null): ExecutionPort {
    if (target.backend === "opensandbox" && !access) {
      throw new ComputeUnavailableError("No access credentials for the target machine", "UNAUTHORIZED");
    }
    let raw = this.environments.get(target.environmentId);
    if (!raw) {
      raw = new LocalDirRawPort(target.backend);
      raw.startFailure = this.startFailure;
      this.environments.set(target.environmentId, raw);
      this.allocations.push(target.environmentId);
    }
    const machine = target.machineId ? this.machines.get(target.machineId) : undefined;
    raw.hostMachine = machine;
    return createExecutionPort(raw, raw.portOptions);
  }

  #fakeCloudflare(): CloudflareApi {
    let n = 0;
    return {
      hostnameFor: (id: string) => `${id.replaceAll("_", "-")}-machines.test`,
      createTunnel: async () => ({ id: `tun_${++n}`, token: "tunnel-token-".padEnd(40, "x") }),
      getTunnelToken: async () => "tunnel-token-".padEnd(40, "x"),
      putTunnelIngress: async () => undefined,
      createDnsRecord: async () => ({ id: `dns_${n}` }),
      findDnsRecordId: async () => `dns_${n}`,
      deleteDnsRecord: async () => undefined,
      disconnectTunnel: async () => undefined,
      deleteTunnel: async () => undefined,
    } as unknown as CloudflareApi;
  }

  // ---------------------------------------------------------------------------
  // Faults
  // ---------------------------------------------------------------------------

  /** Simulates a Thread DO restart: in-memory state is lost, SQLite survives, recovery runs. */
  async restartThread(userId: string, threadId: string): Promise<void> {
    const node = this.#threadNode(userId, threadId);
    node.runtime.crash();
    this.#bootThread(node);
    await node.runtime.recoverOnStart();
    // No settle(): the dead process's in-flight work may still be parked on something the caller controls.
    await new Promise((r) => setImmediate(r));
  }

  /** Simulates a User DO restart. */
  async restartUser(userId: string): Promise<void> {
    const node = this.#userNode(userId);
    this.#bootUser(userId, node);
    await node.runtime.alarm();
    await this.settle();
  }

  /** Destroys a physical environment (container exit) without telling anyone. */
  killEnvironment(environmentId: string): void {
    this.environments.get(environmentId)?.kill();
  }

  /** Registers a verified machine directly (the enrollment protocol itself is tested separately). */
  addMachine(userId: string, params: { machineId: string; name?: string; arch?: CpuArch; maxConcurrent?: number }): Machine {
    const { store } = this.#userNode(userId);
    store.beginEnrollment({
      machineId: params.machineId,
      name: params.name ?? params.machineId,
      tokenHash: `hash_${params.machineId}`,
      expiresAtMs: this.clock.now() + 60_000,
      maxConcurrent: params.maxConcurrent,
    });
    store.redeemEnrollment(`hash_${params.machineId}`);
    store.attachMachineAccess({
      machineId: params.machineId,
      tunnelId: `tun_${params.machineId}`,
      endpoint: `https://${params.machineId}-machines.test`,
      apiKey: `key_${params.machineId}`,
    });
    store.markMachineVerified({
      machineId: params.machineId,
      arch: params.arch ?? "amd64",
      runtimeVersion: "1.0.0",
      maxConcurrent: params.maxConcurrent,
    });
    const machine: Machine = { machineId: params.machineId, unreachable: false };
    this.machines.set(params.machineId, machine);
    return machine;
  }

  // ---------------------------------------------------------------------------
  // Client-facing helpers (what the Worker does)
  // ---------------------------------------------------------------------------

  user(userId: string): UserRuntime {
    return this.#userNode(userId).runtime;
  }
  userStore(userId: string): UserStore {
    return this.#userNode(userId).store;
  }
  thread(userId: string, threadId: string): ThreadRuntime {
    return this.#threadNode(userId, threadId).runtime;
  }
  threadStore(userId: string, threadId: string): ThreadStore {
    return this.#threadNode(userId, threadId).store;
  }
  /** Threads whose objects have been instantiated. A thread nobody opened or messaged is never loaded. */
  loadedThreads(): string[] {
    return [...this.#threads.keys()];
  }

  /** Routes a mutation exactly like the Worker: by the mutation's declared source. */
  async mutate(
    userId: string,
    name: string,
    input: unknown,
    mutationId = `mut_${name}_${Math.random().toString(36).slice(2, 10)}`,
  ): Promise<{ deduplicated: boolean; patch: SyncPatch | null; result: Record<string, unknown> }> {
    const target = mutationTarget(name, input);
    if (target.source === "user") {
      return this.#userNode(userId).runtime.executeSyncMutation({ actorUserId: userId, mutationId, name: name as never, input });
    }
    return this.#threadNode(userId, target.threadId).runtime.executeMutation({
      actorUserId: userId,
      threadId: target.threadId,
      mutationId,
      name,
      input,
    });
  }

  /** createThread (user source) then sendMessage (thread source), like the client does. Returns ids. */
  async startThread(
    userId: string,
    text: string,
    options: { threadId?: string; parentThreadId?: string; title?: string } = {},
  ): Promise<{ threadId: string }> {
    const threadId = options.threadId ?? `thr_${Math.random().toString(36).slice(2, 10)}`;
    await this.mutate(userId, "createThread", {
      threadId,
      parentThreadId: options.parentThreadId ?? null,
      title: options.title,
    });
    await this.send(userId, threadId, text);
    return { threadId };
  }

  async send(userId: string, threadId: string, text: string, extra: Record<string, unknown> = {}) {
    return this.mutate(userId, "sendMessage", {
      threadId,
      messageId: `msg_${Math.random().toString(36).slice(2, 10)}`,
      text,
      ...extra,
    });
  }

  userSnapshot(userId: string): SyncSnapshot {
    return this.#userNode(userId).store.getSnapshot();
  }
  async threadSnapshot(userId: string, threadId: string): Promise<SyncSnapshot> {
    return this.#threadNode(userId, threadId).runtime.getSnapshot({ userId, threadId });
  }

  /** Subscribes like a WebSocket client. */
  subscribeUser(userId: string): { messages: SyncServerMessage[]; close(): void } {
    const node = this.#userNode(userId);
    const messages: SyncServerMessage[] = [];
    const l: Listener = (m) => messages.push(m);
    node.listeners.add(l);
    return { messages, close: () => node.listeners.delete(l) };
  }
  subscribeThread(userId: string, threadId: string): { messages: SyncServerMessage[]; close(): void } {
    const node = this.#threadNode(userId, threadId);
    const messages: SyncServerMessage[] = [];
    const l: Listener = (m) => messages.push(m);
    node.listeners.add(l);
    return { messages, close: () => node.listeners.delete(l) };
  }

  /** Raw socket entry points for the dev server's WebSocket hubs. */
  attachUserSocket(userId: string, send: Listener): { receive(text: string): void; close(): void } {
    const node = this.#userNode(userId);
    node.listeners.add(send);
    return {
      receive: (text) => node.runtime.handleSocketMessage(text, send),
      close: () => node.listeners.delete(send),
    };
  }
  async attachThreadSocket(userId: string, threadId: string, send: Listener): Promise<{ receive(text: string): Promise<void>; close(): void }> {
    const node = this.#threadNode(userId, threadId);
    await node.runtime.authorize(userId, threadId);
    node.listeners.add(send);
    return {
      receive: (text) => node.runtime.handleSocketMessage(text, send),
      close: () => node.listeners.delete(send),
    };
  }

  /** Releases every temp directory. */
  async dispose(): Promise<void> {
    await this.settle().catch(() => undefined);
    for (const env of this.environments.values()) await env.destroy().catch(() => undefined);
    for (const alarm of this.#alarms.values()) if (alarm.timer) clearTimeout(alarm.timer);
  }
}
