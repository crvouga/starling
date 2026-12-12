import type { SheetRequest, SheetResult } from "../domain/sheets.ts";
import { sheetAction, type SheetConfig } from "./sheets.ts";
import { DEFAULT_WORKERS_AI_MODEL } from "../domain/ai-config.ts";
import { probeOpenSandbox } from "../compute/opensandbox.ts";
import {
  DEFAULT_ENDPOINT_CONTEXT_WINDOW_TOKENS,
  endpointHost,
  MAX_MODEL_ENDPOINTS,
  ModelEndpointCreateSchema,
  ModelEndpointDiscoverSchema,
  ModelEndpointIdSchema,
  ModelEndpointTestSchema,
  ModelEndpointUpdateSchema,
  normalizeModelEndpointBaseUrl,
  type ModelEndpointCheckStatus,
  type ModelEndpointView,
} from "../domain/model-endpoints.ts";
import {
  checkModelEndpointModel,
  listModelEndpointModels,
  ModelEndpointError,
  type ModelEndpointConnection,
} from "../integrations/model-endpoint/client.ts";
import { openSecret, sealSecret, VaultUnavailableError, vaultConfigured } from "./vault.ts";
import { ThreadToUserOpSchema, type ThreadToUserResult } from "../domain/ops.ts";
import type { ResourceAssociation } from "../domain/resources.ts";
import { createRandomIdGenerator, systemClock, type Clock } from "../domain/types.ts";
import { authorizedGitHubActions, type ParsedWebhookEffect } from "../integrations/github/webhooks.ts";
import type { SyncMutationName } from "../sync/mutations.ts";
import type { SyncServerMessage, SyncSnapshot } from "../sync/schema.ts";
import {
  buildEnrollCommand,
  createEnrollmentCredential,
  isDigestPinnedRef,
  MachinesNotConfiguredError,
  redeemAndProvision,
  revokeMachineInfra,
  sha256Hex,
  type CloudflareApi,
} from "./machines.ts";
import type { UserProfile, UserStore, UserUsageReport } from "./user-store.ts";

const AUTOMATION_SECRET_PREFIX = "sta_";

/**
 * Outcome of a Settings → Models request. Failures are values, not exceptions, so the exact
 * message and HTTP status survive Durable Object RPC: 400 invalid input, 404 unknown endpoint,
 * 422 the endpoint itself refused or failed, 503 this deployment cannot store keys.
 */
export type ModelEndpointResult<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly status: 400 | 404 | 422 | 503; readonly error: string; readonly code?: string };

/** What a Thread DO needs to call an endpoint for one run: the decrypted key stays in memory there. */
export interface ResolvedModelEndpoint {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly models: readonly string[];
  readonly contextWindowTokens: number;
}

function endpointFailure(err: unknown): { ok: false; status: 400 | 404 | 422 | 503; error: string; code?: string } {
  if (err instanceof VaultUnavailableError) return { ok: false, status: 503, error: err.message, code: "VAULT_UNAVAILABLE" };
  if (err instanceof ModelEndpointError) return { ok: false, status: 422, error: err.message, code: err.code };
  if (err && typeof err === "object" && "issues" in err && Array.isArray((err as { issues: unknown[] }).issues)) {
    const issue = (err as { issues: { message?: string; path?: unknown[] }[] }).issues[0];
    const field = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    return { ok: false, status: 400, error: `${field}${issue?.message ?? "Invalid input"}`, code: "INVALID_INPUT" };
  }
  throw err;
}

class EndpointInputError extends Error {}

export interface UserRuntimePorts {
  readonly store: UserStore;
  readonly sheets?: SheetConfig;
  /** User-supplied OpenAI-compatible model endpoints (Settings → Models). */
  readonly modelEndpoints?: {
    /** `STARLING_VAULT_KEY`: seals API keys at rest. Without it endpoints that need a key cannot be saved. */
    readonly vaultKey?: string;
    /** Replaces `fetch` for endpoint calls (tests). */
    readonly fetch?: typeof fetch;
    /** Local development only: allow http(s) endpoints on loopback. */
    readonly allowLoopback?: boolean;
  };
  /** A Thread DO's command endpoint (durable outbox delivery target). */
  readonly threads: (userId: string, threadId: string) => { applyCommand(p: { userId: string; command: unknown }): Promise<unknown> };
  readonly broadcast: (message: SyncServerMessage) => void;
  readonly setAlarm: (atMs: number | null) => Promise<void>;
  readonly keepAlive: (promise: Promise<unknown>) => void;
  /**
   * Cloudflare API client for machine tunnels; null (or a thrown `MachinesNotConfiguredError` naming
   * what is missing) when user-owned machines are not configured.
   */
  readonly cloudflareApi: () => CloudflareApi | null;
  readonly config: {
    readonly appOrigin: string;
    readonly imageRefs: { readonly cloudflared: string; readonly opensandbox: string; readonly execd: string; readonly runtime: string };
    readonly accessClientId?: string;
    readonly accessClientSecret?: string;
  };
  readonly clock?: Clock;
}

/**
 * The User Durable Object's behavior, host-independent: the one authoritative relational database
 * for a user, plus the durable command outbox to Thread DOs, machine enrollment and automation
 * credentials. It never runs an agent loop and never carries a token stream.
 */
export class UserRuntime {
  readonly #p: UserRuntimePorts;
  readonly #store: UserStore;
  readonly #clock: Clock;
  readonly #ids = createRandomIdGenerator();
  #delivering: Promise<void> | null = null;

  constructor(ports: UserRuntimePorts) {
    this.#p = ports;
    this.#store = ports.store;
    this.#clock = ports.clock ?? systemClock;
  }

  /** Resolves when no command delivery is in flight (tests, graceful drains). */
  async idle(): Promise<void> {
    while (this.#delivering) await this.#delivering;
  }

  // ---------------------------------------------------------------------------
  // Profile, usage, sync
  // ---------------------------------------------------------------------------

  ensureProfile(params: {
    userId: string;
    login: string;
    name?: string | null;
    avatarUrl?: string | null;
    githubConnected?: boolean;
    githubLogin?: string | null;
  }): UserProfile {
    return this.#store.ensureProfile(params);
  }

  getProfile(fallbackUserId?: string): UserProfile {
    return this.#store.getProfile(fallbackUserId);
  }

  getUsageReport(): UserUsageReport {
    return this.#store.getUsageReport();
  }

  getSyncSnapshot(): SyncSnapshot {
    return this.#store.getSnapshot();
  }

  pullSyncSince(sinceRev: number) {
    return this.#store.pullSince(sinceRev);
  }

  /** Authoritative thread identity and placement, used by Thread DOs to verify tenancy. */
  getThreadMeta(threadId: string) {
    return this.#store.getThreadMeta(threadId);
  }

  /** Repositories attached to a thread as resources; the sandbox egress policy treats them as writable. */
  listThreadGitHubRepos(threadId: string): string[] {
    return this.#store.listThreadGitHubRepos(threadId);
  }

  executeSyncMutation(params: {
    actorUserId: string;
    mutationId: string;
    name: SyncMutationName;
    input: unknown;
  }) {
    const out = this.#store.executeClientMutation(params);
    void this.#arm();
    return out;
  }

  // ---------------------------------------------------------------------------
  // Thread DO protocol (idempotent typed operations in, durable commands out)
  // ---------------------------------------------------------------------------

  applyThreadOp(rawOp: unknown): ThreadToUserResult {
    const op = ThreadToUserOpSchema.parse(rawOp);
    const result = this.#store.applyThreadOp(op);
    if (this.#store.pendingCommandCount() > 0) this.#p.keepAlive(this.#deliverCommands());
    void this.#arm();
    return result;
  }

  /** Server-initiated thread creation: external automation, GitHub issue automation. */
  createAutomatedThread(params: {
    opId: string;
    title: string;
    prompt: string;
    origin: "automation" | "webhook";
    resource?: ResourceAssociation;
  }): { threadId: string } {
    // Derived from the operation id so a replayed idempotency key / webhook delivery maps to the same thread.
    const threadId = `thr_${stableId(params.opId)}`;
    if (this.#store.hasThread(threadId)) return { threadId };
    this.#store.createAutomatedThread({ ...params, threadId });
    this.#p.keepAlive(this.#deliverCommands());
    void this.#arm();
    return { threadId };
  }

  getWorkspaceResources(threadId:string, resourceId?:string) { return this.#store.getWorkspaceResources(threadId,resourceId); }

  getThreadResources(threadId: string): readonly ResourceAssociation[] {
    return this.#store.getThreadResources(threadId);
  }

  getThreadResource(threadId: string, resourceId: string): ResourceAssociation | null {
    return this.#store.getThreadResource(threadId, resourceId);
  }

  recordWebhookDeliveryIfNew(deliveryId: string): boolean {
    return this.#store.recordWebhookDeliveryIfNew(deliveryId);
  }

  applyGitHubWebhook(effect: ParsedWebhookEffect): {
    deliveredThreads: number;
    threadIds: string[];
    deduplicated: boolean;
    automatedThreadId?: string;
  } {
    // Claim once per user before resolving either action, including on denied deliveries.
    if (!this.#store.recordWebhookDeliveryIfNew(effect.deliveryId)) {
      return { deliveredThreads: 0, threadIds: [], deduplicated: true };
    }
    const threadIds = this.#store.findThreadsByResourceIds(effect.lookupResourceIds);
    const actions = authorizedGitHubActions(
      effect,
      threadIds,
      effect.automatedIssueCandidate ? this.#store.getProfile().preferences : undefined,
    );
    for (const update of actions.updates) this.#store.applyWebhookEffect(update);
    const automatedThreadId = actions.createThread
      ? this.createAutomatedThread(actions.createThread).threadId
      : undefined;
    void this.#arm();
    return { deliveredThreads: threadIds.length, threadIds, deduplicated: false, automatedThreadId };
  }

  // ---------------------------------------------------------------------------
  // Compute: machines, preview routing
  // ---------------------------------------------------------------------------

  /** Settings → Compute → Connect Machine. The secret leaves this object exactly once, inside the command. */
  async beginMachineEnrollment(params: { name: string }): Promise<{ machineId: string; command: string; expiresAtMs: number }> {
    this.#assertMachinesConfigured();
    const credential = await createEnrollmentCredential(this.#store.getProfile().userId, this.#clock.now());
    const machineId = this.#ids.next("mach");
    this.#store.beginEnrollment({
      machineId,
      name: params.name,
      tokenHash: credential.tokenHash,
      expiresAtMs: credential.expiresAtMs,
    });
    return {
      machineId,
      command: buildEnrollCommand(this.#p.config.appOrigin, credential.token),
      expiresAtMs: credential.expiresAtMs,
    };
  }

  /** Unauthenticated `/enroll/:token` target: redeems the single-use credential and returns the compose file. */
  async enroll(tokenHash: string): Promise<string | null> {
    return redeemAndProvision(
      {
        store: this.#store,
        api: this.#cloudflareApi(),
        imageRefs: {
          cloudflared: this.#p.config.imageRefs.cloudflared,
          opensandbox: this.#p.config.imageRefs.opensandbox,
          execd: this.#p.config.imageRefs.execd,
          runtime: this.#p.config.imageRefs.runtime,
        },
      },
      tokenHash,
    );
  }

  /**
   * A machine becomes schedulable only after an authenticated probe through its tunnel succeeds.
   * No polling: this runs when the user presses Verify (or Retry) in Settings.
   */
  async verifyMachine(machineId: string): Promise<{ ok: boolean; reason?: string }> {
    const record = this.#store.getMachineAccess(machineId);
    if (!record?.access) return { ok: false, reason: "Machine has not been enrolled yet. Run the command first." };
    const probe = await probeOpenSandbox({
      endpoint: record.access.endpoint,
      apiKey: record.access.apiKey,
      accessClientId: this.#p.config.accessClientId,
      accessClientSecret: this.#p.config.accessClientSecret,
    });
    if (probe.ok) {
      this.#store.markMachineVerified({
        machineId,
        arch: probe.arch ?? "amd64",
        runtimeVersion: probe.version ?? "unverified",
      });
      return { ok: true };
    }
    this.#store.markMachineOffline(machineId);
    return { ok: false, reason: probe.reason };
  }

  /** Revokes credentials, fences leases, tells owning threads to stop, then removes tunnel and DNS. */
  async revokeMachine(machineId: string): Promise<{ ok: true; infraCleanup: "complete" | "incomplete" }> {
    const out = this.#store.revokeMachine(machineId);
    this.#p.keepAlive(this.#deliverCommands());
    let infraCleanup: "complete" | "incomplete" = "complete";
    try {
      const api = this.#cloudflareApi();
      await revokeMachineInfra({ api, tunnelId: out.tunnelId, hostname: api.hostnameFor(machineId) });
    } catch {
      infraCleanup = "incomplete";
    }
    void this.#arm();
    return { ok: true, infraCleanup };
  }

  /** Current live assignment for previews, or an exact generation for cleanup without allocation. */
  resolveSandboxTarget(sandboxId: string, generation?: number) {
    return this.#store.resolveSandboxTarget(sandboxId, generation);
  }

  sandboxIdForThread(threadId: string): string | null {
    return this.#store.sandboxIdForThread(threadId);
  }

  #cloudflareApi(): CloudflareApi {
    const api = this.#p.cloudflareApi();
    if (!api) throw new MachinesNotConfiguredError([]);
    return api;
  }

  /** Fails before a token is minted, so Settings never shows a command whose `/enroll` can only 404. */
  #assertMachinesConfigured(): void {
    const missing: string[] = [];
    try {
      if (!this.#p.cloudflareApi()) missing.push("Cloudflare API config");
    } catch (error) {
      if (!(error instanceof MachinesNotConfiguredError)) throw error;
      missing.push(...error.missing);
    }
    for (const key of ["cloudflared", "opensandbox", "runtime"] as const) {
      if (!isDigestPinnedRef(this.#p.config.imageRefs[key])) missing.push(`${key.toUpperCase()}_IMAGE_REF`);
    }
    if (missing.length > 0) throw new MachinesNotConfiguredError(missing);
  }


  // ---------------------------------------------------------------------------
  async inspectSheet(threadId: string, credentialId: string) {
    const {values,range,simulated} = await sheetAction(this.#store, this.#p.sheets ?? {},
      {action:"inspect",threadId,credentialId},"agent");
    return {values,range,simulated};
  }

  sheetAction(request: SheetRequest): Promise<SheetResult> {
    return sheetAction(this.#store, this.#p.sheets ?? {}, request);
  }

  // ---------------------------------------------------------------------------
  // Model endpoints (Settings → Models)
  // ---------------------------------------------------------------------------

  listModelEndpoints(): ModelEndpointView[] {
    return this.#store.listModelEndpoints();
  }

  #endpointBaseUrl(raw: string): string {
    const normalized = normalizeModelEndpointBaseUrl(raw, { allowLoopback: this.#p.modelEndpoints?.allowLoopback });
    if (!normalized.ok) throw new EndpointInputError(normalized.reason);
    return normalized.baseUrl;
  }

  #sealContext(endpointId: string): string[] {
    return ["model-endpoint", this.#store.getProfile().userId, endpointId, "api_key"];
  }

  async #storedKey(endpointId: string): Promise<string | null> {
    const sealed = this.#store.getModelEndpointSealedKey(endpointId);
    if (sealed === null) return null;
    return openSecret(this.#p.modelEndpoints?.vaultKey, this.#sealContext(endpointId), sealed);
  }

  /**
   * The key for a request: the one entered, none (null), or the stored one (undefined). A stored
   * key is only reused for the same host, so editing the URL can never send it somewhere new.
   */
  async #keyFor(apiKey: string | null | undefined, endpointId: string | undefined, baseUrl: string): Promise<string | null> {
    if (apiKey !== undefined) return apiKey;
    if (!endpointId) return null;
    const existing = this.#store.getModelEndpoint(endpointId);
    if (!existing) throw new EndpointInputError("Unknown model endpoint.");
    if (!existing.hasApiKey) return null;
    if (endpointHost(existing.baseUrl) !== endpointHost(baseUrl)) {
      throw new EndpointInputError("The endpoint's address changed. Enter the API key again so it is only sent to the new address you chose.");
    }
    return this.#storedKey(endpointId);
  }

  #connection(baseUrl: string, apiKey: string | null): ModelEndpointConnection {
    return { baseUrl, apiKey, fetch: this.#p.modelEndpoints?.fetch };
  }

  async #run<T>(fn: () => Promise<ModelEndpointResult<T>>): Promise<ModelEndpointResult<T>> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof EndpointInputError) return { ok: false, status: 400, error: err.message, code: "INVALID_INPUT" };
      return endpointFailure(err);
    }
  }

  /** Lists the models an endpoint offers, so Settings can offer them. Nothing is stored. */
  discoverModelEndpointModels(input: unknown): Promise<ModelEndpointResult<{ baseUrl: string; models: string[]; listed: boolean; message?: string }>> {
    return this.#run<{ baseUrl: string; models: string[]; listed: boolean; message?: string }>(async () => {
      const req = ModelEndpointDiscoverSchema.parse(input);
      const baseUrl = this.#endpointBaseUrl(req.baseUrl);
      const apiKey = await this.#keyFor(req.apiKey, req.endpointId, baseUrl);
      try {
        const models = await listModelEndpointModels(this.#connection(baseUrl, apiKey));
        return { ok: true, baseUrl, models, listed: true };
      } catch (err) {
        if (err instanceof ModelEndpointError && err.code === "NOT_FOUND") {
          return {
            ok: true,
            baseUrl,
            models: [],
            listed: false,
            message: `${endpointHost(baseUrl)} does not list its models. Type the model names it serves.`,
          };
        }
        throw err;
      }
    });
  }

  /**
   * Checks the endpoint with a real streamed tool call on one model, the way runs use it. A failure
   * rejects the save with the endpoint's own explanation; a model that answers without calling the
   * tool is saved with a warning.
   */
  async #verify(conn: ModelEndpointConnection, model: string): Promise<{ status: ModelEndpointCheckStatus; message: string }> {
    const check = await checkModelEndpointModel(conn, model);
    return { status: check.status, message: check.message };
  }

  createModelEndpoint(input: unknown): Promise<ModelEndpointResult<{ endpoint: ModelEndpointView }>> {
    return this.#run<{ endpoint: ModelEndpointView }>(async () => {
      const req = ModelEndpointCreateSchema.parse(input);
      if (this.#store.listModelEndpoints().length >= MAX_MODEL_ENDPOINTS) {
        throw new EndpointInputError(`You can add at most ${MAX_MODEL_ENDPOINTS} model endpoints. Remove one first.`);
      }
      const baseUrl = this.#endpointBaseUrl(req.baseUrl);
      const apiKey = req.apiKey ?? null;
      if (apiKey !== null && !vaultConfigured(this.#p.modelEndpoints?.vaultKey)) throw new VaultUnavailableError();
      const id = this.#ids.next("mep");
      const check = await this.#verify(this.#connection(baseUrl, apiKey), req.models[0]!);
      const sealedKey = apiKey === null ? null : await sealSecret(this.#p.modelEndpoints?.vaultKey, this.#sealContext(id), apiKey);
      const endpoint = this.#store.saveModelEndpoint({
        id,
        name: req.name,
        baseUrl,
        models: req.models,
        contextWindowTokens: req.contextWindowTokens ?? DEFAULT_ENDPOINT_CONTEXT_WINDOW_TOKENS,
        sealedKey,
        check,
      });
      return { ok: true, endpoint };
    });
  }

  updateModelEndpoint(endpointId: string, input: unknown): Promise<ModelEndpointResult<{ endpoint: ModelEndpointView }>> {
    return this.#run<{ endpoint: ModelEndpointView }>(async () => {
      const id = ModelEndpointIdSchema.parse(endpointId);
      const existing = this.#store.getModelEndpoint(id);
      if (!existing) return { ok: false, status: 404, error: "Unknown model endpoint.", code: "NOT_FOUND" };
      const req = ModelEndpointUpdateSchema.parse(input);
      const baseUrl = req.baseUrl === undefined ? existing.baseUrl : this.#endpointBaseUrl(req.baseUrl);
      const apiKey = await this.#keyFor(req.apiKey, id, baseUrl);
      if (req.apiKey && !vaultConfigured(this.#p.modelEndpoints?.vaultKey)) throw new VaultUnavailableError();
      const models = req.models ?? [...existing.models];
      // Re-check whenever what a run would call changed; a rename alone needs no network call.
      const addedModel = models.find((m) => !existing.models.includes(m));
      const changed = baseUrl !== existing.baseUrl || req.apiKey !== undefined || addedModel !== undefined;
      const check = changed ? await this.#verify(this.#connection(baseUrl, apiKey), addedModel ?? models[0]!) : null;
      const sealedKey =
        req.apiKey === undefined
          ? undefined
          : req.apiKey === null
            ? null
            : await sealSecret(this.#p.modelEndpoints?.vaultKey, this.#sealContext(id), req.apiKey);
      const endpoint = this.#store.saveModelEndpoint({
        id,
        name: req.name ?? existing.name,
        baseUrl,
        models,
        contextWindowTokens: req.contextWindowTokens ?? existing.contextWindowTokens,
        sealedKey,
        check,
      });
      return { ok: true, endpoint };
    });
  }

  /** Runs the connection check on one enabled model and records the result (pass or fail). */
  testModelEndpoint(
    endpointId: string,
    input: unknown,
  ): Promise<ModelEndpointResult<{ check: { status: ModelEndpointCheckStatus; message: string } }>> {
    return this.#run<{ check: { status: ModelEndpointCheckStatus; message: string } }>(async () => {
      const id = ModelEndpointIdSchema.parse(endpointId);
      const existing = this.#store.getModelEndpoint(id);
      if (!existing) return { ok: false, status: 404, error: "Unknown model endpoint.", code: "NOT_FOUND" };
      const { model } = ModelEndpointTestSchema.parse(input);
      let check: { status: ModelEndpointCheckStatus; message: string };
      try {
        check = await this.#verify(this.#connection(existing.baseUrl, await this.#storedKey(id)), model);
      } catch (err) {
        if (!(err instanceof ModelEndpointError)) throw err;
        check = { status: "failed", message: err.message };
      }
      this.#store.recordModelEndpointCheck(id, check);
      return { ok: true, check };
    });
  }

  deleteModelEndpoint(endpointId: string): ModelEndpointResult<{ deleted: true }> {
    const id = ModelEndpointIdSchema.safeParse(endpointId);
    if (!id.success || !this.#store.deleteModelEndpoint(id.data)) {
      return { ok: false, status: 404, error: "Unknown model endpoint.", code: "NOT_FOUND" };
    }
    return { ok: true, deleted: true };
  }

  /** For the owner's Thread DO, at the start of a run on one of this user's endpoints. */
  async resolveModelEndpoint(endpointId: string): Promise<ModelEndpointResult<{ endpoint: ResolvedModelEndpoint }>> {
    const existing = this.#store.getModelEndpoint(endpointId);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "MODEL_ENDPOINT_NOT_FOUND",
        error: "This thread's model endpoint was removed. Choose another model in the composer, or add the endpoint again in Settings → Models.",
      };
    }
    try {
      const apiKey = await this.#storedKey(endpointId);
      return {
        ok: true,
        endpoint: {
          id: existing.id,
          name: existing.name,
          baseUrl: existing.baseUrl,
          apiKey,
          models: existing.models,
          contextWindowTokens: existing.contextWindowTokens,
        },
      };
    } catch (err) {
      return {
        ok: false,
        status: 503,
        code: "MODEL_ENDPOINT_KEY_UNAVAILABLE",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Automation credentials (external systems trigger threads through the existing API)
  // ---------------------------------------------------------------------------

  async createAutomationCredential(params: { label: string }): Promise<{ id: string; secret: string }> {
    const id = this.#ids.next("auto");
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    // The user-id prefix only routes the request to this object; the random part is the credential.
    const routing = btoa(String.fromCharCode(...new TextEncoder().encode(this.#store.getProfile().userId)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const secret = `${AUTOMATION_SECRET_PREFIX}${routing}.${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    this.#store.createAutomationCredential({ id, label: params.label, secretHash: await sha256Hex(secret) });
    return { id, secret };
  }

  async verifyAutomationSecret(secret: string): Promise<boolean> {
    if (!secret.startsWith(AUTOMATION_SECRET_PREFIX)) return false;
    return this.#store.verifyAutomationCredential(await sha256Hex(secret));
  }

  revokeAutomationCredential(id: string): void {
    this.#store.revokeAutomationCredential(id);
  }

  listAutomationCredentials() {
    return this.#store.listAutomationCredentials();
  }

  // ---------------------------------------------------------------------------
  // Durable command delivery to Thread DOs (at-least-once, acked, exponential backoff)
  // ---------------------------------------------------------------------------

  #deliverCommands(): Promise<void> {
    if (this.#delivering) return this.#delivering;
    const userId = this.#store.getProfile().userId;
    this.#delivering = (async () => {
      await null; // start asynchronously so the assignment below precedes the cleanup in `finally`
      try {
        for (let guard = 0; guard < 8; guard++) {
          const due = this.#store.dueCommands(20);
          if (due.length === 0) return;
          await Promise.all(
            due.map(async (command) => {
              try {
                await this.#p.threads(userId, command.threadId).applyCommand({ userId, command });
                this.#store.settleCommand(command.opId, true);
              } catch {
                this.#store.settleCommand(command.opId, false);
              }
            }),
          );
        }
      } finally {
        this.#delivering = null;
        void this.#arm();
      }
    })();
    return this.#delivering;
  }

  // ---------------------------------------------------------------------------
  // Alarm: snooze wake, lease expiry, command retry. No polling, no heartbeats.
  // ---------------------------------------------------------------------------

  async alarm(): Promise<void> {
    this.#store.onAlarm();
    await this.#deliverCommands();
    await this.#arm();
  }

  async #arm(): Promise<void> {
    const at = this.#store.nextAlarmAtMs();
    await this.#p.setAlarm(at === null ? null : Math.max(at, this.#clock.now()));
  }

  /** WebSocket protocol for the user source. */
  handleSocketMessage(message: string, reply: (m: SyncServerMessage) => void): void {
    if (message === "ping") {
      reply({ type: "pong", timestampMs: this.#clock.now() });
      return;
    }
    let parsed: { type?: string; sinceRev?: number; mutationId?: string; name?: SyncMutationName; input?: unknown };
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (parsed.type === "pull") {
      const res = this.#store.pullSince(parsed.sinceRev ?? 0);
      if (res.mode === "snapshot") reply({ type: "snapshot", snapshot: res.snapshot });
      else for (const patch of res.patches) reply({ type: "patch", patch });
    } else if (parsed.type === "mutate" && parsed.mutationId && parsed.name) {
      try {
        const out = this.executeSyncMutation({
          actorUserId: this.#store.getProfile().userId,
          mutationId: parsed.mutationId,
          name: parsed.name,
          input: parsed.input,
        });
        if (out.deduplicated && out.patch) reply({ type: "patch", patch: out.patch });
      } catch (err) {
        reply({ type: "mutation_rejected", mutationId: parsed.mutationId, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
}

/** Deterministic, DNS- and path-safe id fragment for an arbitrary operation id (FNV-1a + sanitized prefix). */
function stableId(opId: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < opId.length; i++) {
    h ^= opId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const safe = opId.replace(/[^A-Za-z0-9]/g, "").slice(0, 24);
  return `${safe}${h.toString(16).padStart(8, "0")}`;
}
