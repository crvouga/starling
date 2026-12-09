import { DEFAULT_WORKERS_AI_MODEL, WORKERS_AI_RUN_LIMITS } from "../domain/ai-config.ts";
import {
  addSandboxUsage,
  checkComputeQuota,
  checkInferenceQuota,
  CONTAINER_PROFILES,
  createEmptyUsageCounters,
  estimateMonthlyCost,
  type CostBreakdown,
  type QuotaDecision,
  type UsageCounters,
} from "../domain/cost.ts";
import {
  evaluateSnoozeWake,
  type ProviderFailureState,
  type SnoozeRule,
  type SnoozeWakeEventType,
} from "../domain/lifecycle.ts";
import {
  upsertResourceAssociation,
  type ResourceAssociation,
} from "../domain/resources.ts";
import { redactSecrets } from "../domain/security.ts";
import type {
  ApprovalRequest,
  ThreadSnapshot,
  TimelineItem,
} from "../domain/thread.ts";
import {
  createRandomIdGenerator,
  DEFAULT_USER_PREFERENCES,
  systemClock,
  type Clock,
  type IdGenerator,
  type UserPreferences,
  type UserProfile,
} from "../domain/types.ts";
import type { ParsedWebhookEffect } from "../integrations/github/webhooks.ts";
import {
  MUTATION_REGISTRY,
  nextSeq,
  recomputeThreadLifecycleInSql,
  upsertResourceRowInSql,
  type SyncMutationName,
} from "../sync/mutations.ts";
import { getProfile, getThreadSnapshot, getThreads, mapResourceRow } from "../sync/queries.ts";
import {
  REPLICATED_SCHEMA_DDL,
  REPLICATED_TABLE_SCHEMAS,
  REPLICATED_TABLES,
  sanitizeRowForReplication,
  SYNC_SCHEMA_VERSION,
  type ReplicatedTable,
  type SyncPatch,
  type SyncRowOp,
  type SyncSnapshot,
} from "../sync/schema.ts";
import type { SqlStoragePort } from "./storage.ts";

export type { UserProfile };

export interface UserUsageReport {
  readonly counters: UsageCounters;
  readonly cost: CostBreakdown;
  readonly activeSandboxes: readonly string[];
  readonly maxConcurrentSandboxes: number;
  readonly monthlyBudgetUsd: number;
}

export type ThreadAgentEvent =
  | { readonly type: "message_delta"; readonly itemId?: string; readonly delta: string }
  | { readonly type: "reasoning_delta"; readonly itemId?: string; readonly delta: string }
  | {
      readonly type: "command_output_delta";
      readonly itemId?: string;
      readonly command?: string;
      readonly delta: string;
    }
  | { readonly type: "file_change_delta"; readonly diff: string }
  | {
      readonly type: "approval_requested";
      readonly requestId: string | number;
      readonly kind: "command_execution" | "file_change" | "destructive_action";
      readonly title: string;
      readonly description: string;
      readonly command?: string;
      readonly filePaths?: readonly string[];
    }
  | {
      readonly type: "token_usage_updated";
      readonly inputTokens: number;
      readonly cachedInputTokens?: number;
      readonly outputTokens: number;
    }
  | {
      readonly type: "provider_error";
      readonly code: string;
      readonly message: string;
      readonly kind: ProviderFailureState["kind"];
      readonly recoverable: boolean;
    }
  | {
      readonly type: "turn_completed";
      readonly status: "completed" | "failed" | "interrupted";
      readonly error?: { readonly code: string; readonly message: string };
    };

export interface UserStoreHooks {
  onPatch?: (patch: SyncPatch) => void;
  onScheduleAlarm?: (atMs: number) => void | Promise<void>;
}

const SERVER_PRIVATE_DDL = `
  CREATE TABLE IF NOT EXISTS private_webhook_deliveries (
    delivery_id TEXT PRIMARY KEY,
    received_at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS private_active_sandboxes (
    sandbox_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS private_usage_monthly (
    period_key TEXT PRIMARY KEY,
    counters_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _server_revisions (
    rev INTEGER PRIMARY KEY AUTOINCREMENT,
    mutation_id TEXT,
    ops_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _server_processed_mutations (
    mutation_id TEXT PRIMARY KEY,
    rev INTEGER NOT NULL,
    result_json TEXT NOT NULL,
    processed_at_ms INTEGER NOT NULL
  );
`;

const MAX_RETAINED_REVISIONS = 500;

/**
 * Single authoritative per-user SQLite store backing `UserDO` (and `npm run Localhost`).
 *
 * Holds ALL normalized client-visible relational tables (`REPLICATED_TABLES`) plus
 * strictly private server-only tables (`private_*`). Every state transition commits
 * atomically, computes minimal row-level `SyncRowOp[]` diffs, appends a monotonic `rev`,
 * and broadcasts a transactional `SyncPatch` to connected client SQLite replicas.
 */
export class UserStore {
  readonly #sql: SqlStoragePort;
  readonly #clock: Clock;
  readonly #ids: IdGenerator;
  readonly #hooks: UserStoreHooks;
  readonly #defaultModel: string;

  constructor(
    sql: SqlStoragePort,
    options?: {
      clock?: Clock;
      ids?: IdGenerator;
      hooks?: UserStoreHooks;
      defaultModel?: string;
    },
  ) {
    this.#sql = sql;
    this.#clock = options?.clock ?? systemClock;
    this.#ids = options?.ids ?? createRandomIdGenerator();
    this.#hooks = options?.hooks ?? {};
    this.#defaultModel = options?.defaultModel ?? DEFAULT_WORKERS_AI_MODEL;
    this.#initSchema();
  }

  #initSchema(): void {
    this.#sql.exec(REPLICATED_SCHEMA_DDL);
    this.#sql.exec(SERVER_PRIVATE_DDL);
    // Cleanly upgrade legacy v1 local SQLite `resources` table (missing `row_id` composite PK).
    const cols = this.#sql
      .exec<{ name: string }>("PRAGMA table_info(resources)")
      .toArray()
      .map((c) => c.name);
    if (cols.length > 0 && !cols.includes("row_id")) {
      this.#sql.exec("DROP TABLE resources");
      this.#sql.exec(REPLICATED_SCHEMA_DDL);
    }
  }

  getCurrentRev(): number {
    const row = this.#sql
      .exec<{ m: number | null }>("SELECT MAX(rev) AS m FROM _server_revisions")
      .toArray()[0];
    return row?.m ?? 0;
  }

  #snapshotReplicatedState(): Map<ReplicatedTable, Map<string, string>> {
    const state = new Map<ReplicatedTable, Map<string, string>>();
    for (const table of REPLICATED_TABLES) {
      const schema = REPLICATED_TABLE_SCHEMAS[table];
      const rows = this.#sql
        .exec<Record<string, unknown>>(`SELECT * FROM ${table}`)
        .toArray();
      const map = new Map<string, string>();
      for (const row of rows) {
        const clean = sanitizeRowForReplication(table, row);
        const pk = String(clean[schema.pkColumn] ?? "");
        map.set(pk, JSON.stringify(clean));
      }
      state.set(table, map);
    }
    return state;
  }

  #diffReplicatedStates(
    before: Map<ReplicatedTable, Map<string, string>>,
    after: Map<ReplicatedTable, Map<string, string>>,
  ): SyncRowOp[] {
    const ops: SyncRowOp[] = [];
    for (const table of REPLICATED_TABLES) {
      const prevMap = before.get(table)!;
      const nextMap = after.get(table)!;
      for (const [pk, nextJson] of nextMap.entries()) {
        if (prevMap.get(pk) !== nextJson) {
          ops.push({
            table,
            op: "upsert",
            pk,
            row: JSON.parse(nextJson) as Record<string, unknown>,
          });
        }
      }
      for (const pk of prevMap.keys()) {
        if (!nextMap.has(pk)) {
          ops.push({ table, op: "delete", pk });
        }
      }
    }
    return ops;
  }

  /**
   * Executes a server mutation atomically, computes exact replicated row diffs,
   * appends a monotonic revision, and notifies connected WebSocket replicas.
   */
  #commitReplicatedChange<T>(
    options: { ackedMutationId?: string; emitEmptyForAck?: boolean },
    fn: () => T,
  ): { value: T; patch: SyncPatch | null } {
    const before = this.#snapshotReplicatedState();
    const value = fn();
    const after = this.#snapshotReplicatedState();
    const ops = this.#diffReplicatedStates(before, after);

    if (ops.length === 0 && !(options.ackedMutationId && options.emitEmptyForAck)) {
      return { value, patch: null };
    }

    const nowMs = this.#clock.now();
    this.#sql.exec(
      "INSERT INTO _server_revisions (mutation_id, ops_json, created_at_ms) VALUES (?, ?, ?)",
      options.ackedMutationId ?? null,
      JSON.stringify(ops),
      nowMs,
    );
    const rev = this.getCurrentRev();
    if (rev > MAX_RETAINED_REVISIONS) {
      this.#sql.exec("DELETE FROM _server_revisions WHERE rev <= ?", rev - MAX_RETAINED_REVISIONS);
    }

    const patch: SyncPatch = {
      rev,
      ops,
      ackedMutationId: options.ackedMutationId,
      createdAtMs: nowMs,
    };
    this.#hooks.onPatch?.(patch);
    this.#scheduleNextAlarmIfNeeded();
    return { value, patch };
  }

  #scheduleNextAlarmIfNeeded(): void {
    const nowMs = this.#clock.now();
    let earliest: number | null = null;
    const snoozed = this.#sql
      .exec<{ snoozed_until_ms: number }>(
        "SELECT snoozed_until_ms FROM threads WHERE snoozed_until_ms IS NOT NULL",
      )
      .toArray();
    for (const row of snoozed) {
      if (earliest === null || row.snoozed_until_ms < earliest) {
        earliest = row.snoozed_until_ms;
      }
    }
    const blocking = this.#sql
      .exec<{ last_synced_at_ms: number; stale_after_ms: number }>(
        "SELECT last_synced_at_ms, stale_after_ms FROM resources WHERE role = 'blocking' AND resolution != 'resolved' AND stale_after_ms IS NOT NULL",
      )
      .toArray();
    for (const r of blocking) {
      const staleAt = r.last_synced_at_ms + r.stale_after_ms;
      if (staleAt > nowMs && (earliest === null || staleAt < earliest)) {
        earliest = staleAt;
      }
    }
    if (earliest !== null) {
      void this.#hooks.onScheduleAlarm?.(earliest);
    }
  }

  // =========================================================================
  // Sync Protocol: Initial Snapshot, Delta Pull, and Authoritative Mutations
  // =========================================================================

  /**
   * Produces an authoritative snapshot containing strictly `REPLICATED_TABLES`.
   * Supports bounded message history per thread to prevent unbounded memory growth.
   */
  getSnapshot(options?: { maxMessagesPerThread?: number }): SyncSnapshot {
    const profile = this.getProfile();
    const maxMessages = options?.maxMessagesPerThread ?? 500;
    const tables = {} as Record<ReplicatedTable, Record<string, unknown>[]>;
    let bounded = false;

    for (const table of REPLICATED_TABLES) {
      if (table === "messages") {
        const rows = this.#sql
          .exec<Record<string, unknown>>(
            `SELECT * FROM (
              SELECT m.*,
                ROW_NUMBER() OVER (PARTITION BY m.thread_id ORDER BY m.seq DESC) AS rn
              FROM messages m
            ) WHERE rn <= ? ORDER BY thread_id ASC, seq ASC`,
            maxMessages,
          )
          .toArray();
        const totalMsgCount =
          this.#sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM messages").toArray()[0]?.c ?? 0;
        if (totalMsgCount > rows.length) bounded = true;
        tables[table] = rows.map((r) => sanitizeRowForReplication(table, r));
      } else {
        const rows = this.#sql.exec<Record<string, unknown>>(`SELECT * FROM ${table}`).toArray();
        tables[table] = rows.map((r) => sanitizeRowForReplication(table, r));
      }
    }

    return {
      schemaVersion: SYNC_SCHEMA_VERSION,
      userId: profile.userId,
      rev: this.getCurrentRev(),
      bounded,
      tables,
    };
  }

  /**
   * Returns incremental patches `(sinceRev..currentRev]` when revision history is available,
   * or falls back cleanly to a full snapshot recovery when `sinceRev` predates retained history.
   */
  pullSince(sinceRev: number):
    | { readonly mode: "patches"; readonly currentRev: number; readonly patches: SyncPatch[] }
    | { readonly mode: "snapshot"; readonly snapshot: SyncSnapshot } {
    const currentRev = this.getCurrentRev();
    if (sinceRev < 0 || sinceRev > currentRev) {
      return { mode: "snapshot", snapshot: this.getSnapshot() };
    }
    if (sinceRev === currentRev) {
      return { mode: "patches", currentRev, patches: [] };
    }

    const minRetained =
      this.#sql.exec<{ m: number | null }>("SELECT MIN(rev) AS m FROM _server_revisions").toArray()[0]
        ?.m ?? null;

    if (sinceRev === 0 && (minRetained === null || minRetained > 1)) {
      return { mode: "snapshot", snapshot: this.getSnapshot() };
    }
    if (minRetained !== null && sinceRev + 1 < minRetained) {
      return { mode: "snapshot", snapshot: this.getSnapshot() };
    }

    const rows = this.#sql
      .exec<{
        rev: number;
        mutation_id: string | null;
        ops_json: string;
        created_at_ms: number;
      }>(
        "SELECT rev, mutation_id, ops_json, created_at_ms FROM _server_revisions WHERE rev > ? ORDER BY rev ASC",
        sinceRev,
      )
      .toArray();

    return {
      mode: "patches",
      currentRev,
      patches: rows.map((r) => ({
        rev: r.rev,
        ops: JSON.parse(r.ops_json) as SyncRowOp[],
        ackedMutationId: r.mutation_id ?? undefined,
        createdAtMs: r.created_at_ms,
      })),
    };
  }

  /**
   * Authoritatively executes any client mutation with idempotency (`mutationId`),
   * Zod schema validation, tenant enforcement, and transactional `SyncPatch` emission.
   */
  executeClientMutation(params: {
    actorUserId: string;
    mutationId: string;
    name: SyncMutationName;
    input: unknown;
    clientNowMs?: number;
  }): {
    deduplicated: boolean;
    patch: SyncPatch | null;
    result: Record<string, unknown>;
  } {
    const profile = this.getProfile(params.actorUserId);
    if (profile.userId !== params.actorUserId) {
      throw new Error("Cross-tenant mutation forbidden");
    }

    const existing = this.#sql
      .exec<{ rev: number; result_json: string }>(
        "SELECT rev, result_json FROM _server_processed_mutations WHERE mutation_id = ?",
        params.mutationId,
      )
      .toArray();
    if (existing.length > 0) {
      const revRow = this.#sql
        .exec<{ rev: number; mutation_id: string | null; ops_json: string; created_at_ms: number }>(
          "SELECT rev, mutation_id, ops_json, created_at_ms FROM _server_revisions WHERE rev = ?",
          existing[0]!.rev,
        )
        .toArray()[0];
      return {
        deduplicated: true,
        patch: revRow
          ? {
              rev: revRow.rev,
              ops: JSON.parse(revRow.ops_json) as SyncRowOp[],
              ackedMutationId: revRow.mutation_id ?? params.mutationId,
              createdAtMs: revRow.created_at_ms,
            }
          : null,
        result: JSON.parse(existing[0]!.result_json) as Record<string, unknown>,
      };
    }

    const def = MUTATION_REGISTRY[params.name];
    if (!def) {
      throw new Error(`Unknown mutation '${params.name}'`);
    }
    const parsedInput = def.inputSchema.parse(params.input);
    const nowMs = this.#clock.now();

    const { value: result, patch } = this.#commitReplicatedChange(
      { ackedMutationId: params.mutationId, emitEmptyForAck: true },
      () => {
        if (def.optimistic) {
          (def.optimistic as (sql: SqlStoragePort, inp: unknown, ctx: unknown) => void)(
            this.#sql,
            parsedInput,
            {
              mutationId: params.mutationId,
              userId: profile.userId,
              nowMs,
              defaultModel: this.#defaultModel,
            },
          );
        }

        // Return structured execution hints for server-side side effects (e.g., starting Workers AI run).
        if (params.name === "createThread") {
          const inp = parsedInput as { threadId: string; initialMessage?: string; runId?: string };
          const hasInitial = Boolean(inp.initialMessage?.trim());
          return {
            threadId: inp.threadId,
            action: hasInitial ? "started_run" : "created",
            runId: hasInitial ? (inp.runId ?? `run_${params.mutationId}`) : undefined,
          };
        }
        if (params.name === "sendMessage") {
          const inp = parsedInput as {
            threadId: string;
            messageId: string;
            runId?: string;
            mode?: "send" | "queue" | "steer";
          };
          const runId = inp.runId ?? `run_${params.mutationId}`;
          const runRow = this.#sql
            .exec<{ id: string }>("SELECT id FROM runs WHERE id = ? AND thread_id = ?", runId, inp.threadId)
            .toArray()[0];
          const action = runRow
            ? "started_run"
            : inp.mode === "steer"
              ? "steered"
              : "queued";
          return {
            threadId: inp.threadId,
            messageId: inp.messageId,
            action,
            runId: runRow ? runId : undefined,
          };
        }
        return { ok: true };
      },
    );

    const rev = patch?.rev ?? this.getCurrentRev();
    this.#sql.exec(
      "INSERT OR REPLACE INTO _server_processed_mutations (mutation_id, rev, result_json, processed_at_ms) VALUES (?, ?, ?, ?)",
      params.mutationId,
      rev,
      JSON.stringify(result),
      nowMs,
    );

    return { deduplicated: false, patch, result };
  }

  // =========================================================================
  // Profile, Usage, Quotas (Clerk Owns Credentials — Zero Tokens in SQLite)
  // =========================================================================

  ensureProfile(params: {
    userId: string;
    login: string;
    name?: string | null;
    avatarUrl?: string | null;
    githubConnected?: boolean;
    githubLogin?: string | null;
  }): UserProfile {
    const existing = getProfile.run(this.#sql, {});
    const nowMs = this.#clock.now();
    const ghConnected = params.githubConnected ? 1 : 0;
    const ghLogin = params.githubLogin ?? null;
    if (!existing) {
      this.#commitReplicatedChange({}, () => {
        this.#sql.exec(
          `INSERT INTO user_profile (
            user_id, login, name, avatar_url, github_connected, github_login,
            theme, default_effort, inactivity_timeout_ms, max_concurrent_sandboxes,
            monthly_budget_usd, issue_automation_repos_json, issue_automation_trusted_actors_json,
            updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params.userId,
          params.login,
          params.name ?? null,
          params.avatarUrl ?? null,
          ghConnected,
          ghLogin,
          DEFAULT_USER_PREFERENCES.theme,
          DEFAULT_USER_PREFERENCES.defaultEffort,
          DEFAULT_USER_PREFERENCES.inactivityTimeoutMs,
          DEFAULT_USER_PREFERENCES.maxConcurrentSandboxes,
          DEFAULT_USER_PREFERENCES.monthlyBudgetUsd,
          JSON.stringify(DEFAULT_USER_PREFERENCES.issueAutomationRepos),
          JSON.stringify(DEFAULT_USER_PREFERENCES.issueAutomationTrustedActors),
          nowMs,
        );
      });
    } else if (
      (params.login && existing.login !== params.login) ||
      (params.name !== undefined && existing.name !== params.name) ||
      (params.avatarUrl !== undefined && existing.avatarUrl !== params.avatarUrl) ||
      (params.githubConnected !== undefined && existing.githubConnected !== params.githubConnected) ||
      (params.githubLogin !== undefined && existing.githubLogin !== params.githubLogin)
    ) {
      this.#commitReplicatedChange({}, () => {
        this.#sql.exec(
          `UPDATE user_profile SET
            login = ?,
            name = ?,
            avatar_url = ?,
            github_connected = ?,
            github_login = ?,
            updated_at_ms = ?
           WHERE user_id = ?`,
          params.login || existing.login,
          params.name !== undefined ? params.name : existing.name,
          params.avatarUrl !== undefined ? params.avatarUrl : existing.avatarUrl,
          params.githubConnected !== undefined
            ? params.githubConnected
              ? 1
              : 0
            : existing.githubConnected
              ? 1
              : 0,
          params.githubLogin !== undefined ? params.githubLogin : existing.githubLogin,
          nowMs,
          existing.userId,
        );
      });
    }
    return this.getProfile(params.userId);
  }

  getProfile(fallbackUserId = "anonymous"): UserProfile {
    const row = getProfile.run(this.#sql, {});
    if (row) return row;
    return {
      userId: fallbackUserId,
      login: fallbackUserId,
      name: null,
      avatarUrl: null,
      githubConnected: false,
      githubLogin: null,
      preferences: DEFAULT_USER_PREFERENCES,
    };
  }

  updatePreferences(patch: Partial<UserPreferences>): UserProfile {
    const profile = this.getProfile();
    this.executeClientMutation({
      actorUserId: profile.userId,
      mutationId: this.#ids.next("mut"),
      name: "updatePreferences",
      input: patch,
    });
    return this.getProfile(profile.userId);
  }

  recordWebhookDeliveryIfNew(deliveryId: string): boolean {
    const existing = this.#sql
      .exec<{ delivery_id: string }>(
        "SELECT delivery_id FROM private_webhook_deliveries WHERE delivery_id = ?",
        deliveryId,
      )
      .toArray();
    if (existing.length > 0) return false;
    const nowMs = this.#clock.now();
    this.#sql.exec(
      "INSERT INTO private_webhook_deliveries (delivery_id, received_at_ms) VALUES (?, ?)",
      deliveryId,
      nowMs,
    );
    this.#sql.exec(
      "DELETE FROM private_webhook_deliveries WHERE received_at_ms < ?",
      nowMs - 7 * 24 * 60 * 60 * 1_000,
    );
    return true;
  }

  checkAndRegisterSandboxStart(sandboxId: string, threadId: string): QuotaDecision {
    const active = this.#listActiveSandboxIds();
    if (active.includes(sandboxId)) return { allowed: true };
    const profile = this.getProfile();
    const usage = this.getUsageReport();
    const decision = checkComputeQuota({
      activeSandboxes: active.length,
      maxConcurrentSandboxes: profile.preferences.maxConcurrentSandboxes,
      estimatedMonthlyUsd: usage.cost.totalVariableUsd,
      monthlyBudgetUsd: profile.preferences.monthlyBudgetUsd,
    });
    if (!decision.allowed) return decision;
    this.#sql.exec(
      "INSERT OR REPLACE INTO private_active_sandboxes (sandbox_id, thread_id, started_at_ms) VALUES (?, ?, ?)",
      sandboxId,
      threadId,
      this.#clock.now(),
    );
    return { allowed: true };
  }

  checkInferenceQuota(params: {
    stepIndex: number;
    runTokensUsed: number;
    maxStepsPerRun?: number;
    maxTotalTokensPerRun?: number;
  }): QuotaDecision {
    const profile = this.getProfile();
    const usage = this.getUsageReport();
    return checkInferenceQuota({
      estimatedMonthlyUsd: usage.cost.totalVariableUsd,
      monthlyBudgetUsd: profile.preferences.monthlyBudgetUsd,
      runTokensUsed: params.runTokensUsed,
      maxTotalTokensPerRun: params.maxTotalTokensPerRun ?? WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun,
      stepIndex: params.stepIndex,
      maxStepsPerRun: params.maxStepsPerRun ?? WORKERS_AI_RUN_LIMITS.maxStepsPerRun,
    });
  }

  recordSandboxStopped(sandboxId: string): number {
    const rows = this.#sql
      .exec<{ started_at_ms: number }>(
        "SELECT started_at_ms FROM private_active_sandboxes WHERE sandbox_id = ?",
        sandboxId,
      )
      .toArray();
    this.#sql.exec("DELETE FROM private_active_sandboxes WHERE sandbox_id = ?", sandboxId);
    if (rows.length === 0) return 0;
    const activeSeconds = Math.max(0, (this.#clock.now() - rows[0]!.started_at_ms) / 1000);
    this.recordUsage({ sandboxActiveSeconds: activeSeconds });
    return activeSeconds;
  }

  recordUsage(delta: {
    workerRequests?: number;
    doRequests?: number;
    doSqliteRowsWritten?: number;
    doSqliteRowsRead?: number;
    sandboxActiveSeconds?: number;
    r2StorageBytesDelta?: number;
    r2ClassAOps?: number;
    r2ClassBOps?: number;
    agentInputTokens?: number;
    agentCachedInputTokens?: number;
    agentOutputTokens?: number;
  }): UsageCounters {
    const periodKey = this.#currentPeriodKey();
    let counters = this.#loadUsage(periodKey);
    if (delta.sandboxActiveSeconds) {
      counters = addSandboxUsage(counters, delta.sandboxActiveSeconds, CONTAINER_PROFILES.basic);
    }
    counters = {
      ...counters,
      workerRequests: counters.workerRequests + (delta.workerRequests ?? 0),
      doRequests: counters.doRequests + (delta.doRequests ?? 0),
      doSqliteRowsWritten: counters.doSqliteRowsWritten + (delta.doSqliteRowsWritten ?? 0),
      doSqliteRowsRead: counters.doSqliteRowsRead + (delta.doSqliteRowsRead ?? 0),
      r2StorageBytes: Math.max(0, counters.r2StorageBytes + (delta.r2StorageBytesDelta ?? 0)),
      r2ClassAOps: counters.r2ClassAOps + (delta.r2ClassAOps ?? 0),
      r2ClassBOps: counters.r2ClassBOps + (delta.r2ClassBOps ?? 0),
      agentInputTokens: counters.agentInputTokens + (delta.agentInputTokens ?? 0),
      agentCachedInputTokens:
        (counters.agentCachedInputTokens ?? 0) + (delta.agentCachedInputTokens ?? 0),
      agentOutputTokens: counters.agentOutputTokens + (delta.agentOutputTokens ?? 0),
    };
    this.#sql.exec(
      "INSERT INTO private_usage_monthly (period_key, counters_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(period_key) DO UPDATE SET counters_json = excluded.counters_json, updated_at_ms = excluded.updated_at_ms",
      periodKey,
      JSON.stringify(counters),
      this.#clock.now(),
    );
    return counters;
  }

  getUsageReport(): UserUsageReport {
    const periodKey = this.#currentPeriodKey();
    const counters = this.#loadUsage(periodKey);
    const profile = this.getProfile();
    const cost = estimateMonthlyCost(counters, CONTAINER_PROFILES.basic, false);
    return {
      counters,
      cost,
      activeSandboxes: this.#listActiveSandboxIds(),
      maxConcurrentSandboxes: profile.preferences.maxConcurrentSandboxes,
      monthlyBudgetUsd: profile.preferences.monthlyBudgetUsd,
    };
  }

  // =========================================================================
  // Server-Side Thread, Agent, Resource & Webhook Operations
  // =========================================================================

  listThreads(search?: string) {
    return getThreads.run(this.#sql, { search });
  }

  getThread(threadId: string): ThreadSnapshot | null {
    return getThreadSnapshot.run(this.#sql, { threadId, nowMs: this.#clock.now() });
  }

  findThreadsByResourceIds(resourceIds: readonly string[]): string[] {
    if (resourceIds.length === 0) return [];
    const found = new Set<string>();
    for (const rid of resourceIds) {
      const rows = this.#sql
        .exec<{ thread_id: string }>("SELECT DISTINCT thread_id FROM resources WHERE id = ?", rid)
        .toArray();
      for (const r of rows) found.add(r.thread_id);
    }
    return Array.from(found);
  }

  recordAssistantMessage(params: {
    threadId: string;
    runId: string;
    messageId: string;
    text: string;
    streaming: boolean;
    inlineResourceIds?: readonly string[];
  }): SyncPatch | null {
    const nowMs = this.#clock.now();
    const safeText = redactSecrets(params.text);
    const { patch } = this.#commitReplicatedChange({}, () => {
      const existing = this.#sql
        .exec<{ seq: number; created_at_ms: number }>(
          "SELECT seq, created_at_ms FROM messages WHERE id = ?",
          params.messageId,
        )
        .toArray()[0];
      const seq = existing?.seq ?? nextSeq(this.#sql, "messages", params.threadId);
      const createdAtMs = existing?.created_at_ms ?? nowMs;
      this.#sql.exec(
        `INSERT OR REPLACE INTO messages (
          id, thread_id, seq, role, text, run_id, streaming, attachments_json, inline_resource_ids_json, created_at_ms
        ) VALUES (?, ?, ?, 'assistant', ?, ?, ?, NULL, ?, ?)`,
        params.messageId,
        params.threadId,
        seq,
        safeText,
        params.runId,
        params.streaming ? 1 : 0,
        params.inlineResourceIds ? JSON.stringify(params.inlineResourceIds) : null,
        createdAtMs,
      );
      this.#sql.exec("UPDATE threads SET updated_at_ms = ? WHERE id = ?", nowMs, params.threadId);
    });
    return patch;
  }

  upsertTimelineItem(threadId: string, item: TimelineItem): SyncPatch | null {
    const nowMs = this.#clock.now();
    const { patch } = this.#commitReplicatedChange({}, () => {
      const existing = this.#sql
        .exec<{ seq: number }>("SELECT seq FROM timeline_items WHERE id = ?", item.id)
        .toArray()[0];
      const seq = existing?.seq ?? nextSeq(this.#sql, "timeline_items", threadId);
      this.#sql.exec(
        `INSERT OR REPLACE INTO timeline_items (
          id, thread_id, seq, run_id, kind, title, status, summary, output, diff, file_path, resource_id, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        item.id,
        threadId,
        seq,
        item.runId ?? null,
        item.kind,
        item.title,
        item.status,
        item.summary ? redactSecrets(item.summary) : null,
        item.output ? redactSecrets(item.output) : null,
        item.diff ?? null,
        item.filePath ?? null,
        item.resourceId ?? null,
        item.createdAtMs,
        item.updatedAtMs,
      );
      this.#sql.exec("UPDATE threads SET updated_at_ms = ? WHERE id = ?", nowMs, threadId);
    });
    return patch;
  }

  requestApproval(
    threadId: string,
    request: Omit<ApprovalRequest, "status" | "createdAtMs">,
  ): SyncPatch | null {
    const nowMs = this.#clock.now();
    const { patch } = this.#commitReplicatedChange({}, () => {
      const seq = nextSeq(this.#sql, "approvals", threadId);
      this.#sql.exec(
        `INSERT OR REPLACE INTO approvals (
          id, thread_id, seq, run_id, kind, title, description, command, file_paths_json, status, created_at_ms, resolved_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
        request.id,
        threadId,
        seq,
        request.runId,
        request.kind,
        request.title,
        request.description,
        request.command ?? null,
        request.filePaths ? JSON.stringify(request.filePaths) : null,
        nowMs,
      );
      this.#sql.exec(
        "UPDATE runs SET status = 'waiting_approval', updated_at_ms = ? WHERE id = ? AND thread_id = ?",
        nowMs,
        request.runId,
        threadId,
      );
      this.#maybeWakeSnoozeInTx(threadId, "approval_requested", undefined, nowMs);
      this.#sql.exec("UPDATE threads SET updated_at_ms = ? WHERE id = ?", nowMs, threadId);
      recomputeThreadLifecycleInSql(this.#sql, threadId, nowMs);
    });
    return patch;
  }

  upsertResource(threadId: string, incoming: ResourceAssociation): SyncPatch | null {
    const nowMs = this.#clock.now();
    const { patch } = this.#commitReplicatedChange({}, () => {
      const current = this.#loadThreadResources(threadId);
      const { resources, changed } = upsertResourceAssociation(current, incoming);
      if (!changed) return;
      const merged = resources.find((r) => r.id === incoming.id);
      if (!merged) return;
      upsertResourceRowInSql(this.#sql, threadId, merged);
      this.#sql.exec("UPDATE threads SET updated_at_ms = ? WHERE id = ?", nowMs, threadId);
      recomputeThreadLifecycleInSql(this.#sql, threadId, nowMs);
    });
    return patch;
  }

  completeRun(params: {
    threadId: string;
    runId: string;
    status: "completed" | "failed" | "cancelled";
    awaitingUserFeedback?: boolean;
    errorCode?: string;
    errorMessage?: string;
  }): SyncPatch | null {
    const nowMs = this.#clock.now();
    const { patch } = this.#commitReplicatedChange({}, () => {
      this.#sql.exec(
        "UPDATE runs SET status = ?, error_code = ?, error_message = ?, updated_at_ms = ?, completed_at_ms = ? WHERE id = ? AND thread_id = ?",
        params.status,
        params.errorCode ?? null,
        params.errorMessage ? redactSecrets(params.errorMessage) : null,
        nowMs,
        nowMs,
        params.runId,
        params.threadId,
      );
      this.#sql.exec(
        `UPDATE threads SET
          has_completed_work = CASE WHEN ? = 'completed' THEN 1 ELSE has_completed_work END,
          awaiting_user_feedback = ?,
          execution_failure_json = CASE WHEN ? = 'failed' THEN ? ELSE execution_failure_json END,
          updated_at_ms = ?
         WHERE id = ?`,
        params.status,
        params.awaitingUserFeedback ? 1 : 0,
        params.status,
        params.status === "failed"
          ? JSON.stringify({
              code: params.errorCode ?? "RUN_FAILED",
              message: redactSecrets(params.errorMessage ?? "Agent run failed"),
              recovered: false,
              occurredAtMs: nowMs,
            })
          : null,
        nowMs,
        params.threadId,
      );
      if (params.status === "completed") {
        this.#maybeWakeSnoozeInTx(params.threadId, "agent_completed", undefined, nowMs);
      }
      recomputeThreadLifecycleInSql(this.#sql, params.threadId, nowMs);
    });
    return patch;
  }

  applyAgentEvent(threadId: string, runId: string, event: ThreadAgentEvent): SyncPatch | null {
    const nowMs = this.#clock.now();
    switch (event.type) {
      case "token_usage_updated": {
        const { patch } = this.#commitReplicatedChange({}, () => {
          this.#sql.exec(
            "UPDATE threads SET input_tokens = input_tokens + ?, cached_input_tokens = cached_input_tokens + ?, output_tokens = output_tokens + ?, updated_at_ms = ? WHERE id = ?",
            event.inputTokens,
            event.cachedInputTokens ?? 0,
            event.outputTokens,
            nowMs,
            threadId,
          );
        });
        this.recordUsage({
          agentInputTokens: event.inputTokens,
          agentCachedInputTokens: event.cachedInputTokens ?? 0,
          agentOutputTokens: event.outputTokens,
        });
        return patch;
      }
      case "provider_error": {
        const failure: ProviderFailureState = {
          code: event.code,
          message: redactSecrets(event.message),
          kind: event.kind,
          recoverable: event.recoverable,
          occurredAtMs: nowMs,
        };
        const { patch } = this.#commitReplicatedChange({}, () => {
          this.#sql.exec(
            "UPDATE threads SET provider_failure_json = ?, updated_at_ms = ? WHERE id = ?",
            JSON.stringify(failure),
            nowMs,
            threadId,
          );
          recomputeThreadLifecycleInSql(this.#sql, threadId, nowMs);
        });
        return patch;
      }
      case "approval_requested": {
        return this.requestApproval(threadId, {
          id: `apr_${String(event.requestId)}`,
          runId,
          kind: event.kind,
          title: event.title,
          description: event.description,
          command: event.command,
          filePaths: event.filePaths,
        });
      }
      case "turn_completed": {
        return this.completeRun({
          threadId,
          runId,
          status:
            event.status === "failed"
              ? "failed"
              : event.status === "interrupted"
                ? "cancelled"
                : "completed",
          awaitingUserFeedback: false,
          errorCode: event.error?.code,
          errorMessage: event.error?.message,
        });
      }
      default:
        return null;
    }
  }

  applyWebhookEffect(threadId: string, effect: ParsedWebhookEffect): {
    changed: boolean;
    patch: SyncPatch | null;
  } {
    const nowMs = this.#clock.now();
    let anyChanged = false;
    const { patch } = this.#commitReplicatedChange({}, () => {
      let current = this.#loadThreadResources(threadId);
      for (const incoming of effect.resourceUpdates) {
        const merged = upsertResourceAssociation(current, incoming);
        if (merged.changed) {
          anyChanged = true;
          current = merged.resources;
          const stored = current.find((r) => r.id === incoming.id)!;
          upsertResourceRowInSql(this.#sql, threadId, stored);
          this.#maybeWakeSnoozeInTx(threadId, effect.wakeEventType, stored.id, nowMs);
        }
      }
      if (anyChanged) {
        const seq = nextSeq(this.#sql, "timeline_items", threadId);
        this.#sql.exec(
          `INSERT INTO timeline_items (
            id, thread_id, seq, run_id, kind, title, status, summary, output, diff, file_path, resource_id, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, NULL, 'resource_event', ?, 'completed', ?, NULL, NULL, NULL, ?, ?, ?)`,
          this.#ids.next("tl"),
          threadId,
          seq,
          effect.summary,
          `GitHub webhook (${effect.eventName})`,
          effect.resourceUpdates[0]?.id ?? null,
          nowMs,
          nowMs,
        );
        const blockingResources = current.filter((r) => r.role === "blocking");
        const allBlockingResolved =
          blockingResources.length > 0 &&
          blockingResources.every((r) => r.resolution === "resolved");
        const clearFeedback = effect.wakeEventType === "pr_merged" && allBlockingResolved;
        this.#sql.exec(
          clearFeedback
            ? "UPDATE threads SET awaiting_user_feedback = 0, updated_at_ms = ? WHERE id = ?"
            : "UPDATE threads SET updated_at_ms = ? WHERE id = ?",
          nowMs,
          threadId,
        );
        recomputeThreadLifecycleInSql(this.#sql, threadId, nowMs);
      }
    });
    return { changed: anyChanged, patch };
  }

  dequeueNextCommand(threadId: string): {
    id: string;
    commandId: string;
    text: string;
    effort: "low" | "medium" | "high" | "xhigh";
    runId: string;
  } | null {
    const nextRow = this.#sql
      .exec<{
        id: string;
        command_id: string;
        text: string;
        effort: "low" | "medium" | "high" | "xhigh";
      }>("SELECT id, command_id, text, effort FROM queued_commands WHERE thread_id = ? ORDER BY seq ASC LIMIT 1", threadId)
      .toArray()[0];
    if (!nextRow) return null;
    const nowMs = this.#clock.now();
    const runId = this.#ids.next("run");
    this.#commitReplicatedChange({}, () => {
      this.#sql.exec("DELETE FROM queued_commands WHERE id = ?", nextRow.id);
      const rSeq = nextSeq(this.#sql, "runs", threadId);
      this.#sql.exec(
        "INSERT INTO runs (id, thread_id, seq, status, error_code, error_message, started_at_ms, updated_at_ms, completed_at_ms) VALUES (?, ?, ?, 'running', NULL, NULL, ?, ?, NULL)",
        runId,
        threadId,
        rSeq,
        nowMs,
        nowMs,
      );
      this.#sql.exec("UPDATE threads SET updated_at_ms = ? WHERE id = ?", nowMs, threadId);
      recomputeThreadLifecycleInSql(this.#sql, threadId, nowMs);
    });
    return { ...nextRow, commandId: nextRow.command_id, runId };
  }

  onAlarm(): SyncPatch | null {
    const nowMs = this.#clock.now();
    const { patch } = this.#commitReplicatedChange({}, () => {
      const threads = this.#sql
        .exec<{ id: string; snooze_json: string | null }>("SELECT id, snooze_json FROM threads")
        .toArray();
      for (const t of threads) {
        if (t.snooze_json) {
          const snooze = JSON.parse(t.snooze_json) as SnoozeRule;
          if (snooze.kind === "until_time" && nowMs >= snooze.wakeAtMs) {
            this.#sql.exec(
              "UPDATE threads SET snooze_json = NULL, snoozed_until_ms = NULL, updated_at_ms = ? WHERE id = ?",
              nowMs,
              t.id,
            );
          }
        }
        recomputeThreadLifecycleInSql(this.#sql, t.id, nowMs);
      }
    });
    return patch;
  }

  #maybeWakeSnoozeInTx(
    threadId: string,
    eventType: SnoozeWakeEventType,
    resourceId: string | undefined,
    nowMs: number,
  ): void {
    const row = this.#sql
      .exec<{ snooze_json: string | null }>("SELECT snooze_json FROM threads WHERE id = ?", threadId)
      .toArray()[0];
    if (!row?.snooze_json) return;
    const snooze = JSON.parse(row.snooze_json) as SnoozeRule;
    const wake = evaluateSnoozeWake(snooze, {
      type: eventType,
      resourceId,
      occurredAtMs: nowMs,
    });
    if (wake.shouldWake) {
      this.#sql.exec(
        "UPDATE threads SET snooze_json = NULL, snoozed_until_ms = NULL WHERE id = ?",
        threadId,
      );
    }
  }

  #loadThreadResources(threadId: string): ResourceAssociation[] {
    return this.#sql
      .exec<Parameters<typeof mapResourceRow>[0]>(
        "SELECT * FROM resources WHERE thread_id = ?",
        threadId,
      )
      .toArray()
      .map(mapResourceRow);
  }

  #listActiveSandboxIds(): string[] {
    return this.#sql
      .exec<{ sandbox_id: string }>("SELECT sandbox_id FROM private_active_sandboxes")
      .toArray()
      .map((r) => r.sandbox_id);
  }

  #currentPeriodKey(): string {
    return new Date(this.#clock.now()).toISOString().slice(0, 7);
  }

  #loadUsage(periodKey: string): UsageCounters {
    const rows = this.#sql
      .exec<{ counters_json: string }>(
        "SELECT counters_json FROM private_usage_monthly WHERE period_key = ?",
        periodKey,
      )
      .toArray();
    if (rows.length === 0) return createEmptyUsageCounters(periodKey);
    const parsed = JSON.parse(rows[0]!.counters_json) as Partial<UsageCounters>;
    return { ...createEmptyUsageCounters(periodKey), ...parsed };
  }
}
