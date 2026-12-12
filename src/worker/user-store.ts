import type { SheetEvent } from "../domain/sheets.ts";
import { getWorkspaceResources } from "../sync/queries.ts";
import { WORKERS_AI_EVALUATED_CANDIDATES, WORKERS_AI_RUN_LIMITS, DEFAULT_WORKERS_AI_MODEL } from "../domain/ai-config.ts";
import {
  endpointModelLabel,
  endpointModelRef,
  isEndpointModelRef,
  MAX_MODEL_ENDPOINTS,
  parseEndpointModelRef,
  type ModelEndpointCheckStatus,
  type ModelEndpointView,
} from "../domain/model-endpoints.ts";
import {
  addModelUsage,
  addSandboxUsage,
  checkComputeQuota,
  clampMonthlyBudgetUsd,
  CONTAINER_PROFILES,
  createEmptyUsageCounters,
  DEFAULT_MONTHLY_BUDGET_USD,
  deriveBudgetStatus,
  estimateMonthlyCost,
  estimateR2UsageUsd,
  estimateRunReservationUsd,
  estimateSandboxSecondsUsd,
  estimateThreadCostBreakdown,
  estimateWorkersAiInferenceUsd,
  MAX_MONTHLY_BUDGET_USD,
  roundUsd,
  type BudgetStatus,
  type CostBreakdown,
  type ModelUsageCounters,
  type UsageCounters,
} from "../domain/cost.ts";
import {
  environmentIdFor,
  LEASE_TTL_MS,
  RUNTIME_CONTRACT_VERSION,
  selectCompute,
  type ComputeBackend,
  type CpuArch,
  type MachineAccess,
  type MachineCandidate,
  type MachineStatus,
} from "../domain/compute.ts";
import {
  evaluateSnoozeWake,
  type ProviderFailureState,
  type SnoozeRule,
  type SnoozeWakeEventType,
} from "../domain/lifecycle.ts";
import {
  outboxBackoffMs,
  ThreadToUserOpSchema,
  type LeaseGrant,
  type ThreadToUserOp,
  type ThreadToUserResult,
  LEGACY_CONVERSATION_TABLES,
  type UserToThreadCommand,
} from "../domain/ops.ts";
import { repoFromResourceId } from "../domain/github-egress.ts";
import { upsertResourceAssociation, type ResourceAssociation } from "../domain/resources.ts";
import { redactSecrets } from "../domain/security.ts";
import type { ThreadUsageMetrics } from "../domain/thread.ts";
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
  applyResourceMutationInSql,
  ResourceActionError,
  recomputeThreadLifecycleInSql,
  upsertResourceRowInSql,
  type SyncMutationName,
} from "../sync/mutations.ts";
import { getProfile, mapResourceRow } from "../sync/queries.ts";
import {
  USER_SOURCE_DDL,
  REPLICATED_TABLE_SCHEMAS,
  sanitizeRowForReplication,
  SYNC_SCHEMA_VERSION,
  USER_SOURCE_TABLES,
  type SyncPatch,
  type SyncRowOp,
  type SyncSnapshot,
  type UserSourceTable,
} from "../sync/schema.ts";
import type { SqlStoragePort } from "./storage.ts";

export type { UserProfile };

export interface ThreadUsageBreakdown {
  readonly threadId: string;
  readonly title: string;
  readonly model: string;
  readonly section: string;
  readonly sandboxId: string | null;
  readonly usage: ThreadUsageMetrics;
}

export interface SandboxUsageBreakdown {
  readonly sandboxId: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly status: string;
  readonly computeKind: "cloud" | "own_machine";
  readonly cloudActiveSeconds: number;
  readonly liveCloudSeconds: number;
  readonly machineActiveSeconds: number;
  readonly checkpointBytes: number;
  readonly r2Ops: number;
  readonly estimatedUsd: number;
  readonly lastCheckpointAtMs: number | null;
}

export interface UserUsageReport {
  readonly counters: UsageCounters;
  readonly cost: CostBreakdown;
  readonly models: readonly ModelUsageCounters[];
  readonly reservedUsd: number;
  readonly committedUsd: number;
  readonly remainingBudgetUsd: number;
  readonly budgetUtilizationPct: number;
  readonly budgetStatus: BudgetStatus;
  readonly activeCloudSandboxes: number;
  readonly activeOwnMachineSandboxes: number;
  readonly maxConcurrentSandboxes: number;
  readonly monthlyBudgetUsd: number;
  readonly maxMonthlyBudgetUsd: number;
  readonly limits: {
    readonly maxStepsPerRun: number;
    readonly maxTotalTokensPerRun: number;
    readonly maxOutputTokensPerStep: number;
    readonly inactivityTimeoutMs: number;
  };
  readonly threads: readonly ThreadUsageBreakdown[];
  readonly sandboxes: readonly SandboxUsageBreakdown[];
}

export interface UserStoreHooks {
  onPatch?: (patch: SyncPatch) => void;
}

const SERVER_PRIVATE_DDL = `
  CREATE TABLE IF NOT EXISTS private_webhook_deliveries (
    delivery_id TEXT PRIMARY KEY,
    received_at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS private_usage_monthly (
    period_key TEXT PRIMARY KEY,
    counters_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS private_sandbox_state (
    sandbox_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL UNIQUE,
    generation INTEGER NOT NULL DEFAULT 0,
    checkpoint_seq INTEGER NOT NULL DEFAULT 0,
    arch TEXT,
    last_machine_id TEXT,
    created_at_ms INTEGER NOT NULL
  );
  -- Exactly one lease row per logical sandbox: the primary key makes concurrent valid leases unrepresentable.
  CREATE TABLE IF NOT EXISTS private_leases (
    sandbox_id TEXT PRIMARY KEY,
    generation INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    backend TEXT NOT NULL,
    machine_id TEXT,
    environment_id TEXT NOT NULL,
    status TEXT NOT NULL,
    acquired_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    accounted_until_ms INTEGER NOT NULL,
    released_at_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_leases_status_expiry ON private_leases(status, expires_at_ms);
  CREATE INDEX IF NOT EXISTS idx_leases_machine ON private_leases(machine_id, status);
  CREATE TABLE IF NOT EXISTS private_fenced_environments (
    sandbox_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    backend TEXT NOT NULL,
    machine_id TEXT,
    environment_id TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (sandbox_id, generation)
  );
  CREATE TABLE IF NOT EXISTS private_checkpoints (
    sandbox_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    manifest_key TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    arch TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (sandbox_id, seq)
  );
  CREATE TABLE IF NOT EXISTS private_reservations (
    run_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    reserved_usd REAL NOT NULL,
    created_at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS private_machine_secrets (
    machine_id TEXT PRIMARY KEY,
    tunnel_id TEXT,
    endpoint TEXT,
    api_key TEXT
  );
  CREATE TABLE IF NOT EXISTS private_enrollments (
    token_hash TEXT PRIMARY KEY,
    machine_id TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    used_at_ms INTEGER
  );
  CREATE TABLE IF NOT EXISTS private_sheet_credentials (
    id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, scope TEXT NOT NULL, token TEXT
  );
  CREATE TABLE IF NOT EXISTS private_sheet_events (
    seq INTEGER PRIMARY KEY, credential_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    user_id TEXT NOT NULL, action TEXT NOT NULL, script_id TEXT, at_ms INTEGER NOT NULL, success INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sheet_history ON private_sheet_events(credential_id, seq);
  CREATE TABLE IF NOT EXISTS private_automation_credentials (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    secret_hash TEXT NOT NULL UNIQUE,
    created_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER
  );
  CREATE TABLE IF NOT EXISTS private_model_endpoint_keys (
    endpoint_id TEXT PRIMARY KEY,
    sealed_key TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS private_model_presets (
    name TEXT PRIMARY KEY COLLATE NOCASE,
    model TEXT NOT NULL,
    effort TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS private_processed_ops (
    op_id TEXT PRIMARY KEY,
    result_json TEXT NOT NULL,
    processed_at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS private_outbox (
    op_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    command_json TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at_ms INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_outbox_due ON private_outbox(next_attempt_at_ms);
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
const KEEP_CHECKPOINTS = 3;
const OP_LEDGER_RETENTION_MS = 14 * 24 * 60 * 60 * 1_000;

type Row = Record<string, unknown>;

export interface MachineAccessRecord {
  readonly machineId: string;
  readonly tunnelId: string | null;
  readonly access: MachineAccess | null;
}

/**
 * Authoritative per-user relational store backing the User Durable Object.
 *
 * Owns ALL application metadata in one SQLite database so hierarchy, resource resolution,
 * lifecycle derivation, compute scheduling and spending limits are ordinary transactions.
 * It never runs agent loops or handles token streams (that is the Thread Durable Object's job);
 * it only receives narrow, idempotent typed operations from threads (`applyThreadOp`).
 */
export class UserStore {
  readonly #sql: SqlStoragePort;
  readonly #clock: Clock;
  readonly #ids: IdGenerator;
  readonly #hooks: UserStoreHooks;
  readonly #defaultModel: string;
  readonly #defaultMonthlyBudgetUsd: number;
  readonly #maxMonthlyBudgetUsd: number;
  #commitDepth = 0;

  constructor(
    sql: SqlStoragePort,
    options?: {
      clock?: Clock;
      ids?: IdGenerator;
      hooks?: UserStoreHooks;
      defaultModel?: string;
      defaultMonthlyBudgetUsd?: number;
      maxMonthlyBudgetUsd?: number;
    },
  ) {
    this.#sql = sql;
    this.#clock = options?.clock ?? systemClock;
    this.#ids = options?.ids ?? createRandomIdGenerator();
    this.#hooks = options?.hooks ?? {};
    this.#defaultModel = options?.defaultModel ?? DEFAULT_WORKERS_AI_MODEL;
    this.#maxMonthlyBudgetUsd =
      options?.maxMonthlyBudgetUsd !== undefined &&
      Number.isFinite(options.maxMonthlyBudgetUsd) &&
      options.maxMonthlyBudgetUsd >= 1
        ? options.maxMonthlyBudgetUsd
        : MAX_MONTHLY_BUDGET_USD;
    this.#defaultMonthlyBudgetUsd = clampMonthlyBudgetUsd(
      options?.defaultMonthlyBudgetUsd ?? DEFAULT_MONTHLY_BUDGET_USD,
      this.#maxMonthlyBudgetUsd,
    );
    this.#sql.exec(USER_SOURCE_DDL);
    this.#sql.exec(SERVER_PRIVATE_DDL);
    this.#migrateLegacyLayout();
  }

  // ===========================================================================
  // Cutover from the legacy single-DO layout (conversation rows lived in this database)
  // ===========================================================================

  #columnsOf(table: string): Set<string> {
    return new Set(this.#sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((r) => r.name));
  }

  /**
   * Idempotent. Adds columns introduced since the legacy schema, then moves conversation rows to their Thread
   * DOs through the durable command outbox. Rows are deleted only after the Thread DO acknowledges, so a
   * crash at any point re-sends (the import is INSERT OR IGNORE by primary key).
   */
  #migrateLegacyLayout(): void {
    const addColumns = (table: string, defs: Record<string, string>) => {
      const have = this.#columnsOf(table);
      for (const [column, def] of Object.entries(defs)) {
        if (!have.has(column)) this.#sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
      }
    };
    addColumns("private_sheet_events", { actor: "TEXT NOT NULL DEFAULT 'user'" });
    addColumns("user_profile", { compute_preference: "TEXT NOT NULL DEFAULT 'automatic'" });
    addColumns("threads", {
      deleted_at_ms: "INTEGER",
      agent_run_id: "TEXT",
      agent_run_status: "TEXT",
      agent_error_code: "TEXT",
      agent_error_message: "TEXT",
      agent_state_seq: "INTEGER NOT NULL DEFAULT 0",
      queued_count: "INTEGER NOT NULL DEFAULT 0",
      pending_approvals: "INTEGER NOT NULL DEFAULT 0",
      sandbox_id: "TEXT",
      agent_runs: "INTEGER NOT NULL DEFAULT 0",
      agent_steps: "INTEGER NOT NULL DEFAULT 0",
      sandbox_active_seconds: "REAL NOT NULL DEFAULT 0",
      own_machine_sandbox_seconds: "REAL NOT NULL DEFAULT 0",
      r2_storage_bytes: "INTEGER NOT NULL DEFAULT 0",
      r2_ops: "INTEGER NOT NULL DEFAULT 0",
      estimated_ai_usd: "REAL NOT NULL DEFAULT 0",
    });
    addColumns("sandboxes", {
      compute_kind: "TEXT NOT NULL DEFAULT 'cloud'",
      cloud_active_seconds: "REAL NOT NULL DEFAULT 0",
      machine_active_seconds: "REAL NOT NULL DEFAULT 0",
      checkpoint_bytes: "INTEGER NOT NULL DEFAULT 0",
      r2_ops: "INTEGER NOT NULL DEFAULT 0",
      active_since_ms: "INTEGER",
    });
    this.#sql.exec(
      "UPDATE user_profile SET monthly_budget_usd = ? WHERE monthly_budget_usd > ?",
      this.#maxMonthlyBudgetUsd,
      this.#maxMonthlyBudgetUsd,
    );
    if (getProfile.run(this.#sql, {})) {
      this.#syncUsageSummaryRow(this.#clock.now());
    }
    this.#sql.exec("DROP TABLE IF EXISTS private_active_sandboxes");

    const existing = new Set(
      this.#sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((r) => r.name),
    );
    const legacy = LEGACY_CONVERSATION_TABLES.filter((t) => existing.has(t));
    if (legacy.length === 0) return;

    // Threads whose legacy run never finished are marked failed now; the Thread DO fails the same run row.
    if (existing.has("runs")) {
      const nowMs = this.#clock.now();
      const stuck = this.#sql
        .exec<{ thread_id: string; id: string }>(
          "SELECT thread_id, id FROM runs WHERE status IN ('running','queued','waiting_approval','waiting_input')",
        )
        .toArray();
      for (const run of stuck) {
        this.#sql.exec(
          `UPDATE threads SET agent_run_id = ?, agent_run_status = 'failed', agent_error_code = 'RUN_INTERRUPTED',
             agent_error_message = 'The agent run was interrupted by the platform upgrade. Send a message to continue.',
             updated_at_ms = ? WHERE id = ? AND agent_run_id IS NULL`,
          run.id,
          nowMs,
          run.thread_id,
        );
        recomputeThreadLifecycleInSql(this.#sql, run.thread_id, nowMs);
      }
    }

    const MAX_CHUNK_BYTES = 256_000;
    for (const table of legacy) {
      const rows = this.#sql.exec<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY thread_id, seq`).toArray();
      let chunk: Record<string, unknown>[] = [];
      let bytes = 0;
      const flush = () => {
        if (chunk.length === 0) return;
        this.#enqueueCommand({
          kind: "import_legacy",
          opId: `legacy:${table}:${String(chunk[0]!.id)}`,
          threadId: String(chunk[0]!.thread_id),
          table,
          rows: chunk,
        });
        chunk = [];
        bytes = 0;
      };
      for (const row of rows) {
        const size = JSON.stringify(row).length;
        if (chunk.length > 0 && (chunk[0]!.thread_id !== row.thread_id || chunk.length >= 200 || bytes + size > MAX_CHUNK_BYTES)) flush();
        chunk.push(row);
        bytes += size;
      }
      flush();
      if (rows.length === 0) this.#sql.exec(`DROP TABLE ${table}`);
    }
  }

  /** After the Thread DO acknowledged an import chunk, its rows leave this database; empty legacy tables are dropped. */
  #finishLegacyImport(commandJson: string): void {
    const command = JSON.parse(commandJson) as UserToThreadCommand;
    if (command.kind !== "import_legacy") return;
    if (!(LEGACY_CONVERSATION_TABLES as readonly string[]).includes(command.table)) return;
    for (const row of command.rows) this.#sql.exec(`DELETE FROM ${command.table} WHERE id = ?`, String(row.id));
    const left = this.#sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM ${command.table}`).toArray()[0]?.c ?? 0;
    if (left === 0) this.#sql.exec(`DROP TABLE ${command.table}`);
  }

  // ===========================================================================
  // Replicated change log (revision per commit; row-level diffs)
  // ===========================================================================

  getCurrentRev(): number {
    return (
      this.#sql.exec<{ m: number | null }>("SELECT MAX(rev) AS m FROM _server_revisions").toArray()[0]
        ?.m ?? 0
    );
  }

  #snapshotState(): Map<UserSourceTable, Map<string, string>> {
    const state = new Map<UserSourceTable, Map<string, string>>();
    for (const table of USER_SOURCE_TABLES) {
      const schema = REPLICATED_TABLE_SCHEMAS[table];
      const map = new Map<string, string>();
      for (const row of this.#sql.exec<Row>(`SELECT * FROM ${table}`).toArray()) {
        const clean = sanitizeRowForReplication(table, row);
        map.set(String(clean[schema.pkColumn] ?? ""), JSON.stringify(clean));
      }
      state.set(table, map);
    }
    return state;
  }

  #diff(
    before: Map<UserSourceTable, Map<string, string>>,
    after: Map<UserSourceTable, Map<string, string>>,
  ): SyncRowOp[] {
    const ops: SyncRowOp[] = [];
    for (const table of USER_SOURCE_TABLES) {
      const prev = before.get(table)!;
      const next = after.get(table)!;
      for (const [pk, json] of next) {
        if (prev.get(pk) !== json) {
          ops.push({ table, op: "upsert", pk, row: JSON.parse(json) as Row });
        }
      }
      for (const pk of prev.keys()) if (!next.has(pk)) ops.push({ table, op: "delete", pk });
    }
    return ops;
  }

  /** Runs `fn`, emits the exact row diff as one monotonic revision (or none if nothing changed). */
  #commit<T>(
    options: { ackedMutationId?: string; emitEmptyForAck?: boolean },
    fn: () => T,
  ): { value: T; patch: SyncPatch | null } {
    if (this.#commitDepth > 0) {
      return { value: fn(), patch: null };
    }
    const before = this.#snapshotState();
    this.#commitDepth++;
    let value: T;
    try {
      value = fn();
    } finally {
      this.#commitDepth--;
    }
    const ops = this.#diff(before, this.#snapshotState());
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
      source: "user",
      rev,
      ops,
      ackedMutationId: options.ackedMutationId,
      createdAtMs: nowMs,
    };
    this.#hooks.onPatch?.(patch);
    return { value, patch };
  }

  getSnapshot(): SyncSnapshot {
    const profile = this.getProfile();
    const tables: SyncSnapshot["tables"] = {};
    for (const table of USER_SOURCE_TABLES) {
      tables[table] = this.#sql
        .exec<Row>(`SELECT * FROM ${table}`)
        .toArray()
        .map((r) => sanitizeRowForReplication(table, r));
    }
    return {
      source: "user",
      schemaVersion: SYNC_SCHEMA_VERSION,
      userId: profile.userId,
      rev: this.getCurrentRev(),
      bounded: false,
      tables,
    };
  }

  pullSince(sinceRev: number):
    | { readonly mode: "patches"; readonly currentRev: number; readonly patches: SyncPatch[] }
    | { readonly mode: "snapshot"; readonly snapshot: SyncSnapshot } {
    const currentRev = this.getCurrentRev();
    if (sinceRev < 0 || sinceRev > currentRev) return { mode: "snapshot", snapshot: this.getSnapshot() };
    if (sinceRev === currentRev) return { mode: "patches", currentRev, patches: [] };
    const minRetained =
      this.#sql.exec<{ m: number | null }>("SELECT MIN(rev) AS m FROM _server_revisions").toArray()[0]
        ?.m ?? null;
    if ((sinceRev === 0 && (minRetained === null || minRetained > 1)) ||
        (minRetained !== null && sinceRev + 1 < minRetained)) {
      return { mode: "snapshot", snapshot: this.getSnapshot() };
    }
    const rows = this.#sql
      .exec<{ rev: number; mutation_id: string | null; ops_json: string; created_at_ms: number }>(
        "SELECT rev, mutation_id, ops_json, created_at_ms FROM _server_revisions WHERE rev > ? ORDER BY rev ASC",
        sinceRev,
      )
      .toArray();
    return {
      mode: "patches",
      currentRev,
      patches: rows.map((r) => ({
        source: "user" as const,
        rev: r.rev,
        ops: JSON.parse(r.ops_json) as SyncRowOp[],
        ackedMutationId: r.mutation_id ?? undefined,
        createdAtMs: r.created_at_ms,
      })),
    };
  }

  /**
   * Executes a user-source client mutation: idempotent by `mutationId`, schema-validated, one
   * SQLite transaction, one revision. Thread-source mutations are rejected here by construction.
   */
  executeClientMutation(params: {
    actorUserId: string;
    mutationId: string;
    name: SyncMutationName;
    input: unknown;
  }): { deduplicated: boolean; patch: SyncPatch | null; result: Record<string, unknown> } {
    const profile = this.getProfile(params.actorUserId);
    if (profile.userId !== params.actorUserId) throw new Error("Cross-tenant mutation forbidden");

    const existing = this.#sql
      .exec<{ rev: number; result_json: string }>(
        "SELECT rev, result_json FROM _server_processed_mutations WHERE mutation_id = ?",
        params.mutationId,
      )
      .toArray()[0];
    if (existing) {
      const revRow = this.#sql
        .exec<{ rev: number; mutation_id: string | null; ops_json: string; created_at_ms: number }>(
          "SELECT rev, mutation_id, ops_json, created_at_ms FROM _server_revisions WHERE rev = ?",
          existing.rev,
        )
        .toArray()[0];
      return {
        deduplicated: true,
        patch: revRow
          ? {
              source: "user",
              rev: revRow.rev,
              ops: JSON.parse(revRow.ops_json) as SyncRowOp[],
              ackedMutationId: revRow.mutation_id ?? params.mutationId,
              createdAtMs: revRow.created_at_ms,
            }
          : null,
        result: JSON.parse(existing.result_json) as Record<string, unknown>,
      };
    }

    const def = MUTATION_REGISTRY[params.name];
    if (!def) throw new Error(`Unknown mutation '${params.name}'`);
    if (def.source !== "user") {
      throw new Error(`Mutation '${params.name}' is owned by a Thread Durable Object`);
    }
    const parsedInput = def.inputSchema.parse(params.input);
    if (
      params.name === "updatePreferences" &&
      (parsedInput as { monthlyBudgetUsd?: number }).monthlyBudgetUsd !== undefined &&
      (parsedInput as { monthlyBudgetUsd: number }).monthlyBudgetUsd > this.#maxMonthlyBudgetUsd
    ) {
      throw new Error(`Monthly budget cap cannot exceed $${this.#maxMonthlyBudgetUsd.toFixed(2)}.`);
    }
    const nowMs = this.#clock.now();

    const { patch } = this.#commit({ ackedMutationId: params.mutationId, emitEmptyForAck: true }, () => {
      if (params.name === "createThread") {
        const { parentThreadId, threadId } = parsedInput as { parentThreadId?: string; threadId: string };
        if (parentThreadId != null && (parentThreadId === threadId || !this.#threadExists(parentThreadId))) {
          throw new Error("Unknown parent thread");
        }
      }
      def.optimistic?.(this.#sql, parsedInput as never, {
        mutationId: params.mutationId,
        userId: profile.userId,
        nowMs,
        defaultModel: this.#defaultModel,
      });
      if (params.name === "createThread") {
        const threadId = (parsedInput as { threadId: string }).threadId;
        this.#sql.exec(
          "UPDATE threads SET user_id = ? WHERE id = ? AND user_id != ?",
          profile.userId,
          threadId,
          profile.userId,
        );
      }
      this.recordUsage({ workerRequests: 1, doRequests: 1, doSqliteRowsWritten: 2, doSqliteRowsRead: 4 });
    });
    const result = { ok: true };
    this.#sql.exec(
      "INSERT OR REPLACE INTO _server_processed_mutations (mutation_id, rev, result_json, processed_at_ms) VALUES (?, ?, ?, ?)",
      params.mutationId,
      patch?.rev ?? this.getCurrentRev(),
      JSON.stringify(result),
      nowMs,
    );
    return { deduplicated: false, patch, result };
  }

  // ===========================================================================
  // Profile & usage
  // ===========================================================================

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
    if (!existing) {
      this.#commit({}, () => {
        this.#sql.exec(
          `INSERT INTO user_profile (
            user_id, login, name, avatar_url, github_connected, github_login, theme, default_effort,
            inactivity_timeout_ms, max_concurrent_sandboxes, monthly_budget_usd,
            issue_automation_repos_json, issue_automation_trusted_actors_json, compute_preference, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params.userId,
          params.login,
          params.name ?? null,
          params.avatarUrl ?? null,
          params.githubConnected ? 1 : 0,
          params.githubLogin ?? null,
          DEFAULT_USER_PREFERENCES.theme,
          DEFAULT_USER_PREFERENCES.defaultEffort,
          DEFAULT_USER_PREFERENCES.inactivityTimeoutMs,
          DEFAULT_USER_PREFERENCES.maxConcurrentSandboxes,
          this.#defaultMonthlyBudgetUsd,
          JSON.stringify(DEFAULT_USER_PREFERENCES.issueAutomationRepos),
          JSON.stringify(DEFAULT_USER_PREFERENCES.issueAutomationTrustedActors),
          DEFAULT_USER_PREFERENCES.computePreference,
          nowMs,
        );
        this.#syncUsageSummaryRow(nowMs);
      });
    } else if (
      (params.login && existing.login !== params.login) ||
      (params.name !== undefined && existing.name !== params.name) ||
      (params.avatarUrl !== undefined && existing.avatarUrl !== params.avatarUrl) ||
      (params.githubConnected !== undefined && existing.githubConnected !== params.githubConnected) ||
      (params.githubLogin !== undefined && existing.githubLogin !== params.githubLogin)
    ) {
      this.#commit({}, () => {
        this.#sql.exec(
          `UPDATE user_profile SET login = ?, name = ?, avatar_url = ?, github_connected = ?,
             github_login = ?, updated_at_ms = ? WHERE user_id = ?`,
          params.login || existing.login,
          params.name !== undefined ? params.name : existing.name,
          params.avatarUrl !== undefined ? params.avatarUrl : existing.avatarUrl,
          (params.githubConnected ?? existing.githubConnected) ? 1 : 0,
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
    if (row) {
      return {
        ...row,
        preferences: {
          ...row.preferences,
          monthlyBudgetUsd: this.#effectiveMonthlyBudgetUsd(row),
        },
      };
    }
    return {
      userId: fallbackUserId,
      login: fallbackUserId,
      name: null,
      avatarUrl: null,
      githubConnected: false,
      githubLogin: null,
      preferences: {
        ...DEFAULT_USER_PREFERENCES,
        monthlyBudgetUsd: this.#defaultMonthlyBudgetUsd,
      },
    };
  }

  #effectiveMonthlyBudgetUsd(profile?: UserProfile): number {
    const requested = profile
      ? profile.preferences.monthlyBudgetUsd
      : (getProfile.run(this.#sql, {})?.preferences.monthlyBudgetUsd ?? this.#defaultMonthlyBudgetUsd);
    return clampMonthlyBudgetUsd(requested, this.#maxMonthlyBudgetUsd);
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
    const exists = this.#sql
      .exec("SELECT 1 AS x FROM private_webhook_deliveries WHERE delivery_id = ?", deliveryId)
      .toArray().length;
    if (exists > 0) return false;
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

  recordUsage(
    delta: {
      workerRequests?: number;
      doRequests?: number;
      doDurationGbSec?: number;
      doSqliteRowsWritten?: number;
      doSqliteRowsRead?: number;
      sandboxActiveSeconds?: number;
      ownMachineSandboxSeconds?: number;
      r2StorageBytesDelta?: number;
      r2ClassAOps?: number;
      r2ClassBOps?: number;
      agentRuns?: number;
      agentSteps?: number;
      agentInputTokens?: number;
      agentCachedInputTokens?: number;
      agentOutputTokens?: number;
      model?: string;
    },
    options?: { emitSync?: boolean },
  ): UsageCounters {
    const apply = (): UsageCounters => {
      const nowMs = this.#clock.now();
      const periodKey = this.#currentPeriodKey();
      let counters = this.#loadUsage(periodKey);
      if (delta.sandboxActiveSeconds) {
        counters = addSandboxUsage(counters, delta.sandboxActiveSeconds, CONTAINER_PROFILES.basic);
      }
      if (delta.model) {
        counters = addModelUsage(counters, {
          model: delta.model,
          runs: delta.agentRuns,
          steps: delta.agentSteps,
          inputTokens: delta.agentInputTokens,
          cachedInputTokens: delta.agentCachedInputTokens,
          outputTokens: delta.agentOutputTokens,
        });
      } else {
        counters = {
          ...counters,
          agentRuns: counters.agentRuns + (delta.agentRuns ?? 0),
          agentSteps: counters.agentSteps + (delta.agentSteps ?? 0),
          agentInputTokens: counters.agentInputTokens + (delta.agentInputTokens ?? 0),
          agentCachedInputTokens: counters.agentCachedInputTokens + (delta.agentCachedInputTokens ?? 0),
          agentOutputTokens: counters.agentOutputTokens + (delta.agentOutputTokens ?? 0),
        };
      }
      counters = {
        ...counters,
        workerRequests: counters.workerRequests + (delta.workerRequests ?? 0),
        doRequests: counters.doRequests + (delta.doRequests ?? 0),
        doDurationGbSec: counters.doDurationGbSec + (delta.doDurationGbSec ?? 0),
        doSqliteRowsWritten: counters.doSqliteRowsWritten + (delta.doSqliteRowsWritten ?? 0),
        doSqliteRowsRead: counters.doSqliteRowsRead + (delta.doSqliteRowsRead ?? 0),
        ownMachineSandboxSeconds:
          counters.ownMachineSandboxSeconds + Math.max(0, delta.ownMachineSandboxSeconds ?? 0),
        r2StorageBytes: Math.max(0, counters.r2StorageBytes + (delta.r2StorageBytesDelta ?? 0)),
        r2ClassAOps: counters.r2ClassAOps + (delta.r2ClassAOps ?? 0),
        r2ClassBOps: counters.r2ClassBOps + (delta.r2ClassBOps ?? 0),
      };
      this.#sql.exec(
        `INSERT INTO private_usage_monthly (period_key, counters_json, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT(period_key) DO UPDATE SET counters_json = excluded.counters_json, updated_at_ms = excluded.updated_at_ms`,
        periodKey,
        JSON.stringify(counters),
        nowMs,
      );
      if (options?.emitSync !== false) {
        this.#syncUsageSummaryRow(nowMs, counters);
      }
      return counters;
    };

    if (options?.emitSync !== false && this.#commitDepth === 0) {
      return this.#commit({}, apply).value;
    }
    return apply();
  }

  #syncUsageSummaryRow(nowMs: number, loadedCounters?: UsageCounters): void {
    const periodKey = this.#currentPeriodKey();
    const counters = loadedCounters ?? this.#loadUsage(periodKey);
    const reservedUsd = roundUsd(this.#reservedUsd());
    const activeCloudSandboxes = this.#activeCloudLeaseCount();
    const activeOwnMachineSandboxes = this.#activeOwnMachineLeaseCount();
    this.#sql.exec(
      `INSERT INTO usage_summary (
         period_key, worker_requests, do_requests, do_duration_gb_sec,
         do_sqlite_rows_written, do_sqlite_rows_read,
         sandbox_active_seconds, sandbox_active_vcpu_seconds, sandbox_memory_gib_seconds, sandbox_disk_gb_seconds,
         own_machine_sandbox_seconds, r2_storage_bytes, r2_class_a_ops, r2_class_b_ops,
         agent_runs, agent_steps, agent_input_tokens, agent_cached_input_tokens, agent_output_tokens,
         by_model_json, reserved_usd, active_cloud_sandboxes, active_own_machine_sandboxes,
         max_monthly_budget_usd, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(period_key) DO UPDATE SET
         worker_requests = excluded.worker_requests,
         do_requests = excluded.do_requests,
         do_duration_gb_sec = excluded.do_duration_gb_sec,
         do_sqlite_rows_written = excluded.do_sqlite_rows_written,
         do_sqlite_rows_read = excluded.do_sqlite_rows_read,
         sandbox_active_seconds = excluded.sandbox_active_seconds,
         sandbox_active_vcpu_seconds = excluded.sandbox_active_vcpu_seconds,
         sandbox_memory_gib_seconds = excluded.sandbox_memory_gib_seconds,
         sandbox_disk_gb_seconds = excluded.sandbox_disk_gb_seconds,
         own_machine_sandbox_seconds = excluded.own_machine_sandbox_seconds,
         r2_storage_bytes = excluded.r2_storage_bytes,
         r2_class_a_ops = excluded.r2_class_a_ops,
         r2_class_b_ops = excluded.r2_class_b_ops,
         agent_runs = excluded.agent_runs,
         agent_steps = excluded.agent_steps,
         agent_input_tokens = excluded.agent_input_tokens,
         agent_cached_input_tokens = excluded.agent_cached_input_tokens,
         agent_output_tokens = excluded.agent_output_tokens,
         by_model_json = excluded.by_model_json,
         reserved_usd = excluded.reserved_usd,
         active_cloud_sandboxes = excluded.active_cloud_sandboxes,
         active_own_machine_sandboxes = excluded.active_own_machine_sandboxes,
         max_monthly_budget_usd = excluded.max_monthly_budget_usd,
         updated_at_ms = excluded.updated_at_ms`,
      periodKey,
      counters.workerRequests,
      counters.doRequests,
      counters.doDurationGbSec,
      counters.doSqliteRowsWritten,
      counters.doSqliteRowsRead,
      counters.sandboxActiveSeconds,
      counters.sandboxActiveVCpuSeconds,
      counters.sandboxMemoryGiBSeconds,
      counters.sandboxDiskGbSeconds,
      counters.ownMachineSandboxSeconds,
      counters.r2StorageBytes,
      counters.r2ClassAOps,
      counters.r2ClassBOps,
      counters.agentRuns,
      counters.agentSteps,
      counters.agentInputTokens,
      counters.agentCachedInputTokens,
      counters.agentOutputTokens,
      JSON.stringify(counters.byModel),
      reservedUsd,
      activeCloudSandboxes,
      activeOwnMachineSandboxes,
      this.#maxMonthlyBudgetUsd,
      nowMs,
    );
  }

  getUsageReport(): UserUsageReport {
    const counters = this.#loadUsage(this.#currentPeriodKey());
    const profile = this.getProfile();
    const cost = estimateMonthlyCost(counters, CONTAINER_PROFILES.basic, false);
    const reservedUsd = roundUsd(this.#reservedUsd());
    const committedUsd = roundUsd(cost.totalVariableUsd + reservedUsd);
    const monthlyBudgetUsd = this.#effectiveMonthlyBudgetUsd(profile);
    const budget = deriveBudgetStatus(committedUsd, monthlyBudgetUsd);
    const models = Object.values(counters.byModel).sort((a, b) => b.estimatedUsd - a.estimatedUsd);
    const now = this.#clock.now();

    const threads: ThreadUsageBreakdown[] = this.#sql
      .exec<{
        id: string;
        title: string;
        model: string;
        section: string;
        sandbox_id: string | null;
        agent_runs: number;
        agent_steps: number;
        input_tokens: number;
        cached_input_tokens: number;
        output_tokens: number;
        sandbox_active_seconds: number;
        own_machine_sandbox_seconds: number;
        r2_storage_bytes: number;
        r2_ops: number;
        estimated_ai_usd: number;
      }>(
        `SELECT id, title, model, section, sandbox_id, agent_runs, agent_steps,
                input_tokens, cached_input_tokens, output_tokens,
                sandbox_active_seconds, own_machine_sandbox_seconds, r2_storage_bytes, r2_ops, estimated_ai_usd
         FROM threads ORDER BY updated_at_ms DESC`,
      )
      .toArray()
      .map((t) => {
        const breakdown = estimateThreadCostBreakdown({
          inputTokens: t.input_tokens ?? 0,
          cachedInputTokens: t.cached_input_tokens ?? 0,
          outputTokens: t.output_tokens ?? 0,
          model: t.model,
          estimatedAiUsd: t.estimated_ai_usd ?? 0,
          sandboxActiveSeconds: t.sandbox_active_seconds ?? 0,
          r2StorageBytes: t.r2_storage_bytes ?? 0,
          r2Ops: t.r2_ops ?? 0,
        });
        return {
          threadId: t.id,
          title: t.title,
          model: t.model,
          section: t.section,
          sandboxId: t.sandbox_id,
          usage: {
            agentRuns: t.agent_runs ?? 0,
            agentSteps: t.agent_steps ?? 0,
            inputTokens: t.input_tokens ?? 0,
            cachedInputTokens: t.cached_input_tokens ?? 0,
            outputTokens: t.output_tokens ?? 0,
            sandboxActiveSeconds: t.sandbox_active_seconds ?? 0,
            ownMachineSandboxSeconds: t.own_machine_sandbox_seconds ?? 0,
            r2StorageBytes: t.r2_storage_bytes ?? 0,
            r2Ops: t.r2_ops ?? 0,
            ...breakdown,
          },
        };
      })
      .sort((a, b) => b.usage.totalUsd - a.usage.totalUsd);

    const sandboxes: SandboxUsageBreakdown[] = this.#sql
      .exec<{
        id: string;
        thread_id: string;
        thread_title: string | null;
        status: string;
        compute_kind: string;
        cloud_active_seconds: number;
        machine_active_seconds: number;
        checkpoint_bytes: number;
        r2_ops: number;
        last_checkpoint_at_ms: number | null;
        lease_backend: string | null;
        lease_status: string | null;
        accounted_until_ms: number | null;
        expires_at_ms: number | null;
      }>(
        `SELECT s.id, s.thread_id, t.title AS thread_title, s.status, s.compute_kind,
                s.cloud_active_seconds, s.machine_active_seconds, s.checkpoint_bytes, s.r2_ops,
                s.last_checkpoint_at_ms,
                l.backend AS lease_backend, l.status AS lease_status,
                l.accounted_until_ms, l.expires_at_ms
         FROM sandboxes s
         LEFT JOIN threads t ON t.id = s.thread_id
         LEFT JOIN private_leases l ON l.sandbox_id = s.id
         ORDER BY s.updated_at_ms DESC`,
      )
      .toArray()
      .map((s) => {
        const liveCloudSeconds =
          s.lease_status === "active" &&
          s.lease_backend === "cloudflare" &&
          s.accounted_until_ms !== null &&
          s.expires_at_ms !== null &&
          s.expires_at_ms > now
            ? Math.max(0, (Math.min(now, s.expires_at_ms) - s.accounted_until_ms) / 1000)
            : 0;
        const cloudActiveSeconds = s.cloud_active_seconds ?? 0;
        const checkpointBytes = s.checkpoint_bytes ?? 0;
        const r2Ops = s.r2_ops ?? 0;
        return {
          sandboxId: s.id,
          threadId: s.thread_id,
          threadTitle: s.thread_title ?? "Thread",
          status: s.status,
          computeKind: s.compute_kind === "own_machine" ? "own_machine" : "cloud",
          cloudActiveSeconds,
          liveCloudSeconds,
          machineActiveSeconds: s.machine_active_seconds ?? 0,
          checkpointBytes,
          r2Ops,
          estimatedUsd: roundUsd(
            estimateSandboxSecondsUsd(cloudActiveSeconds + liveCloudSeconds) +
              estimateR2UsageUsd(checkpointBytes, r2Ops, 0),
          ),
          lastCheckpointAtMs: s.last_checkpoint_at_ms,
        };
      });

    return {
      counters,
      cost,
      models,
      reservedUsd,
      committedUsd,
      remainingBudgetUsd: budget.remainingUsd,
      budgetUtilizationPct: budget.utilizationPct,
      budgetStatus: budget.status,
      activeCloudSandboxes: this.#activeCloudLeaseCount(),
      activeOwnMachineSandboxes: this.#activeOwnMachineLeaseCount(),
      maxConcurrentSandboxes: profile.preferences.maxConcurrentSandboxes,
      monthlyBudgetUsd,
      maxMonthlyBudgetUsd: this.#maxMonthlyBudgetUsd,
      limits: {
        maxStepsPerRun: WORKERS_AI_RUN_LIMITS.maxStepsPerRun,
        maxTotalTokensPerRun: WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun,
        maxOutputTokensPerStep: WORKERS_AI_RUN_LIMITS.maxOutputTokensPerStep,
        inactivityTimeoutMs: profile.preferences.inactivityTimeoutMs,
      },
      threads,
      sandboxes,
    };
  }

  /** Spent-so-far plus everything already promised (run reservations, un-accounted cloud lease time). */
  #committedUsd(): number {
    const counters = this.#loadUsage(this.#currentPeriodKey());
    return estimateMonthlyCost(counters, CONTAINER_PROFILES.basic, false).totalVariableUsd + this.#reservedUsd();
  }

  #reservedUsd(): number {
    const runs =
      this.#sql.exec<{ s: number | null }>("SELECT SUM(reserved_usd) AS s FROM private_reservations").toArray()[0]
        ?.s ?? 0;
    // Active cloud leases are reserved for their remaining validity so spend can never overshoot silently.
    const now = this.#clock.now();
    const leases = this.#sql
      .exec<{ accounted_until_ms: number; expires_at_ms: number }>(
        "SELECT accounted_until_ms, expires_at_ms FROM private_leases WHERE status = 'active' AND backend = 'cloudflare'",
      )
      .toArray();
    let leaseUsd = 0;
    for (const l of leases) {
      const pendingSeconds = (Math.max(l.expires_at_ms, now) - l.accounted_until_ms) / 1000;
      leaseUsd += estimateSandboxSecondsUsd(pendingSeconds);
    }
    return runs + leaseUsd;
  }

  #activeCloudLeaseCount(): number {
    return (
      this.#sql
        .exec<{ c: number }>(
          "SELECT COUNT(*) AS c FROM private_leases WHERE status = 'active' AND backend = 'cloudflare' AND expires_at_ms > ?",
          this.#clock.now(),
        )
        .toArray()[0]?.c ?? 0
    );
  }

  #activeOwnMachineLeaseCount(): number {
    return (
      this.#sql
        .exec<{ c: number }>(
          "SELECT COUNT(*) AS c FROM private_leases WHERE status = 'active' AND backend = 'opensandbox' AND expires_at_ms > ?",
          this.#clock.now(),
        )
        .toArray()[0]?.c ?? 0
    );
  }

  #currentPeriodKey(): string {
    return new Date(this.#clock.now()).toISOString().slice(0, 7);
  }

  #loadUsage(periodKey: string): UsageCounters {
    const row = this.#sql
      .exec<{ counters_json: string }>(
        "SELECT counters_json FROM private_usage_monthly WHERE period_key = ?",
        periodKey,
      )
      .toArray()[0];
    if (!row) return createEmptyUsageCounters(periodKey);
    const parsed = JSON.parse(row.counters_json) as Partial<UsageCounters>;
    return {
      ...createEmptyUsageCounters(periodKey),
      ...parsed,
      byModel: parsed.byModel ?? {},
    };
  }

  // ===========================================================================
  // Thread metadata queries
  // ===========================================================================

  getThreadMeta(threadId: string): {
    id: string;
    userId: string;
    title: string;
    model: string;
    effort: "low" | "medium" | "high" | "xhigh";
    parentThreadId: string | null;
    sandboxId: string | null;
    section: string;
    reasonCode: string;
  } | null {
    const r = this.#sql
      .exec<{
        id: string;
        user_id: string;
        title: string;
        model: string;
        effort: "low" | "medium" | "high" | "xhigh";
        parent_thread_id: string | null;
        sandbox_id: string | null;
        section: string;
        reason_code: string;
      }>(
        "SELECT id, user_id, title, model, effort, parent_thread_id, sandbox_id, section, reason_code FROM threads WHERE id = ? AND deleted_at_ms IS NULL",
        threadId,
      )
      .toArray()[0];
    return r
      ? {
          id: r.id,
          userId: r.user_id,
          title: r.title,
          model: r.model,
          effort: r.effort,
          parentThreadId: r.parent_thread_id,
          sandboxId: r.sandbox_id,
          section: r.section,
          reasonCode: r.reason_code,
        }
      : null;
  }

  /** Lower-cased `owner/repo` of every `github_repo` resource attached to the thread. */
  listThreadGitHubRepos(threadId: string): string[] {
    return this.#sql
      .exec<{ id: string }>("SELECT id FROM resources WHERE thread_id = ? AND type = 'github_repo'", threadId)
      .toArray()
      .map((r) => repoFromResourceId(r.id))
      .filter((r): r is string => r !== null);
  }

  getWorkspaceResources(threadId:string, resourceId?:string) { return getWorkspaceResources.run(this.#sql,{threadId,resourceId}); }

  getThreadResources(threadId: string): readonly ResourceAssociation[] {
    return this.#loadThreadResources(threadId);
  }

  getThreadResource(threadId: string, resourceId: string): ResourceAssociation | null {
    return this.#loadThreadResources(threadId).find((r) => r.id === resourceId) ?? null;
  }

  findThreadsByResourceIds(resourceIds: readonly string[]): string[] {
    const found = new Set<string>();
    for (const rid of resourceIds) {
      for (const r of this.#sql
        .exec<{ thread_id: string }>("SELECT DISTINCT thread_id FROM resources WHERE id = ? AND thread_id IN (SELECT id FROM threads WHERE deleted_at_ms IS NULL)", rid)
        .toArray()) {
        found.add(r.thread_id);
      }
    }
    return [...found];
  }

  /** Server-initiated thread creation (automation credentials, GitHub issue automation). */
  /** Public existence check for idempotent creation paths. */
  hasThread(threadId: string): boolean {
    // Trashed automation threads still own their idempotency keys.
    return this.#sql.exec("SELECT 1 FROM threads WHERE id = ?", threadId).toArray().length > 0;
  }

  createAutomatedThread(params: {
    opId: string;
    threadId: string;
    title: string;
    prompt: string;
    origin: "automation" | "webhook";
    resource?: ResourceAssociation;
  }): { threadId: string; patch: SyncPatch | null } {
    const profile = this.getProfile();
    const nowMs = this.#clock.now();
    const { patch } = this.#commit({}, () => {
      MUTATION_REGISTRY.createThread.optimistic?.(
        this.#sql,
        { threadId: params.threadId, title: params.title.slice(0, 120) },
        { mutationId: params.opId, userId: profile.userId, nowMs, defaultModel: this.#defaultModel },
      );
      if (params.resource) {
        upsertResourceRowInSql(this.#sql, params.threadId, params.resource);
        recomputeThreadLifecycleInSql(this.#sql, params.threadId, nowMs);
      }
      this.#enqueueCommand({
        kind: "deliver_message",
        opId: `${params.opId}:deliver`,
        threadId: params.threadId,
        messageId: `msg_${params.opId}`,
        text: params.prompt,
        origin: params.origin,
      });
      this.recordUsage({ workerRequests: 1, doRequests: 1, doSqliteRowsWritten: 2, doSqliteRowsRead: 4 });
    });
    return { threadId: params.threadId, patch };
  }

  applyWebhookEffect(
    effect: Pick<ParsedWebhookEffect, "resourceUpdates" | "wakeEventType"> & { threadId: string },
  ): { changed: boolean; patch: SyncPatch | null } {
    const { threadId } = effect;
    const nowMs = this.#clock.now();
    let changed = false;
    const { patch } = this.#commit({}, () => {
      let current = this.#loadThreadResources(threadId);
      for (const incoming of effect.resourceUpdates) {
        const merged = upsertResourceAssociation(current, incoming);
        if (!merged.changed) continue;
        changed = true;
        current = merged.resources;
        const stored = current.find((r) => r.id === incoming.id)!;
        upsertResourceRowInSql(this.#sql, threadId, stored);
        this.#maybeWakeSnooze(threadId, effect.wakeEventType, stored.id, nowMs);
      }
      if (changed) {
        const blocking = current.filter((r) => r.role === "blocking");
        const settled = blocking.length > 0 && blocking.every((r) => r.resolution === "resolved");
        this.#sql.exec(
          effect.wakeEventType === "pr_merged" && settled
            ? "UPDATE threads SET awaiting_user_feedback = 0, updated_at_ms = ? WHERE id = ?"
            : "UPDATE threads SET updated_at_ms = ? WHERE id = ?",
          nowMs,
          threadId,
        );
        recomputeThreadLifecycleInSql(this.#sql, threadId, nowMs);
        this.recordUsage({ workerRequests: 1, doRequests: 1, doSqliteRowsWritten: 2, doSqliteRowsRead: 4 });
      }
    });
    return { changed, patch };
  }

  // ===========================================================================
  // Thread → User operations (idempotent, typed, no cross-object transactions)
  // ===========================================================================

  /**
   * Applies one typed operation from a Thread DO. The outcome is recorded under `opId`, so
   * duplicate delivery replays the original result instead of re-applying side effects.
   */
  applyThreadOp(rawOp: ThreadToUserOp): ThreadToUserResult {
    const op = ThreadToUserOpSchema.parse(rawOp);
    const prior = this.#sql
      .exec<{ result_json: string }>("SELECT result_json FROM private_processed_ops WHERE op_id = ?", op.opId)
      .toArray()[0];
    if (prior) return JSON.parse(prior.result_json) as ThreadToUserResult;

    const nowMs = this.#clock.now();
    const { value: result } = this.#commit({}, () => {
      const r = this.#dispatchOp(op, nowMs);
      this.#sql.exec(
        "INSERT INTO private_processed_ops (op_id, result_json, processed_at_ms) VALUES (?, ?, ?)",
        op.opId,
        JSON.stringify(r),
        nowMs,
      );
      return r;
    });
    this.#sql.exec("DELETE FROM private_processed_ops WHERE processed_at_ms < ?", nowMs - OP_LEDGER_RETENTION_MS);
    return result;
  }

  #dispatchOp(op: ThreadToUserOp, nowMs: number): ThreadToUserResult {
    switch (op.kind) {
      case "thread_manage":
        return this.#manageThread(op, nowMs);
      case "associate_resource":
      case "remove_resource":
      case "resource_update": {
        const update = op.kind === "resource_update";
        const threadId = update ? op.request.targetThreadId ?? op.threadId : op.threadId;
        const sourceThreadId = update ? op.threadId : op.sourceThreadId ?? op.threadId;
        try {
          const resource = applyResourceMutationInSql(this.#sql, threadId,
            update ? { kind: "update", ...op.request }
              : op.kind === "associate_resource" ? { kind: "associate", resource: op.resource }
              : { kind: "remove", resourceId: op.resourceId },
            { userId: this.getProfile().userId, sourceThreadId, nowMs },
          );
          this.recordUsage({ doRequests: 1, doSqliteRowsWritten: 1, doSqliteRowsRead: 2 });
          return update && resource ? { status: "ok", value: { ...resource } } : { status: "ok" };
        } catch (error) {
          if (error instanceof ResourceActionError) return deny(error.code, error.message);
          throw error;
        }
      }
      case "model_manage":
        return this.#manageModel(op, nowMs);
      case "reserve_run":
        return this.#reserveRun(op, nowMs);
      case "settle_run":
        return this.#settleRun(op, nowMs);
      case "report_state":
        return this.#reportState(op, nowMs);
      case "report_infra_usage": {
        this.recordUsage({
          workerRequests: op.workerRequests,
          doRequests: op.doRequests ?? 1,
          doDurationGbSec: op.doDurationGbSec,
          doSqliteRowsWritten: op.doSqliteRowsWritten ?? 1,
          doSqliteRowsRead: op.doSqliteRowsRead ?? 2,
          r2ClassAOps: op.r2ClassAOps,
          r2ClassBOps: op.r2ClassBOps,
          r2StorageBytesDelta: op.r2StorageBytesDelta,
        });
        const r2OpsDelta = (op.r2ClassAOps ?? 0) + (op.r2ClassBOps ?? 0);
        const r2BytesDelta = op.r2StorageBytesDelta ?? 0;
        if (op.sandboxId && (r2OpsDelta > 0 || r2BytesDelta !== 0)) {
          this.#sql.exec(
            `UPDATE sandboxes
                SET r2_ops = r2_ops + ?,
                    checkpoint_bytes = MAX(0, checkpoint_bytes + ?),
                    updated_at_ms = ?
              WHERE id = ?`,
            r2OpsDelta,
            r2BytesDelta,
            nowMs,
            op.sandboxId,
          );
        }
        if (this.#threadExists(op.threadId) && (r2OpsDelta > 0 || r2BytesDelta !== 0)) {
          this.#sql.exec(
            `UPDATE threads
                SET r2_ops = r2_ops + ?,
                    r2_storage_bytes = MAX(0, r2_storage_bytes + ?),
                    updated_at_ms = ?
              WHERE id = ?`,
            r2OpsDelta,
            r2BytesDelta,
            nowMs,
            op.threadId,
          );
        }
        return { status: "ok" };
      }
      case "set_title": {
        if (!this.#threadExists(op.threadId)) return deny("THREAD_NOT_FOUND", "Unknown thread");
        this.#sql.exec("UPDATE threads SET title = ?, updated_at_ms = ? WHERE id = ?", op.title, nowMs, op.threadId);
        this.recordUsage({ doRequests: 1, doSqliteRowsWritten: 1, doSqliteRowsRead: 2 });
        return { status: "ok" };
      }
      case "create_child_thread": {
        const parent = this.getThreadMeta(op.parentThreadId);
        if (!parent) return deny("THREAD_NOT_FOUND", "Unknown parent thread");
        MUTATION_REGISTRY.createThread.optimistic?.(
          this.#sql,
          { threadId: op.childThreadId, parentThreadId: op.parentThreadId, title: op.title.slice(0, 120) },
          { mutationId: op.opId, userId: parent.userId, nowMs, defaultModel: this.#defaultModel },
        );
        this.#enqueueCommand({
          kind: "deliver_message",
          opId: `${op.opId}:deliver`,
          threadId: op.childThreadId,
          messageId: `msg_${op.opId}`,
          text: op.prompt,
          origin: "parent_thread",
          fromThreadId: op.parentThreadId,
        });
        this.recordUsage({ doRequests: 1, doSqliteRowsWritten: 1, doSqliteRowsRead: 2 });
        return { status: "ok", value: { threadId: op.childThreadId } };
      }
      case "send_to_thread": {
        if (!this.#threadExists(op.targetThreadId)) return deny("THREAD_NOT_FOUND", "Unknown target thread");
        this.#enqueueCommand({
          kind: "deliver_message",
          opId: `${op.opId}:deliver`,
          threadId: op.targetThreadId,
          messageId: `msg_${op.opId}`,
          text: op.text,
          origin: op.origin ?? "parent_thread",
          fromThreadId: op.fromThreadId,
        });
        this.recordUsage({ doRequests: 1, doSqliteRowsWritten: 1, doSqliteRowsRead: 2 });
        return { status: "ok" };
      }
      case "acquire_lease":
        return this.#acquireLease(op.opId, op.threadId, nowMs);
      case "renew_lease":
        return this.#renewLease(op.sandboxId, op.generation, nowMs);
      case "commit_checkpoint":
        return this.#commitCheckpoint(op, nowMs);
      case "release_lease":
        return this.#releaseLease(op.sandboxId, op.generation, nowMs, op.reason);
      case "ack_fenced_environment":
        this.#sql.exec(
          "DELETE FROM private_fenced_environments WHERE sandbox_id = ? AND generation = ?",
          op.sandboxId,
          op.generation,
        );
        this.recordUsage({ doRequests: 1, doSqliteRowsWritten: 1, doSqliteRowsRead: 2 });
        return { status: "ok" };
    }
  }

  #threadExists(threadId: string): boolean {
    return this.#sql.exec("SELECT 1 AS x FROM threads WHERE id = ? AND deleted_at_ms IS NULL", threadId).toArray().length > 0;
  }

  #manageThread(op: Extract<ThreadToUserOp, { kind: "thread_manage" }>, nowMs: number): ThreadToUserResult {
    const source = this.getThreadMeta(op.threadId);
    const missing = deny("THREAD_NOT_FOUND", "Unknown thread");
    if (!source) return missing;
    const { action, targetThreadId: id, parentThreadId, title, offset } = op.request;
    if (action === "list" || action === "trash") {
      const rows = this.#sql.exec(
        `SELECT id, title, parent_thread_id AS parentThreadId, status_label AS status, model
         FROM threads WHERE user_id = ? AND deleted_at_ms IS ${action === "list" ? "" : "NOT"} NULL
         ORDER BY updated_at_ms DESC, id LIMIT 50 OFFSET ?`, source.userId, offset ?? 0,
      ).toArray();
      return { status: "ok", value: { threads: rows } };
    }
    if (action === "create") {
      const threadId = this.#ids.next("thr");
      MUTATION_REGISTRY.createThread.optimistic?.(this.#sql, { threadId, title: title! },
        { mutationId: op.opId, userId: source.userId, nowMs, defaultModel: this.#defaultModel });
      return { status: "ok", value: { threadId, title } };
    }
    if (!id) return missing;
    if (action === "restore") {
      if (!this.#sql.exec("SELECT 1 FROM threads WHERE id = ? AND user_id = ? AND deleted_at_ms IS NOT NULL", id, source.userId).toArray().length) return missing;
      this.#sql.exec("UPDATE threads SET deleted_at_ms = NULL, updated_at_ms = ? WHERE id = ?", nowMs, id);
    } else {
      if (this.getThreadMeta(id)?.userId !== source.userId) return missing;
      if (action === "rename") {
        this.#sql.exec("UPDATE threads SET title = ?, updated_at_ms = ? WHERE id = ?", title!, nowMs, id);
      } else if (action === "move") {
        const seen = new Set([id]);
        let cursor = parentThreadId;
        while (cursor) {
          if (seen.has(cursor)) return deny("CYCLE", "A thread cannot be its own ancestor");
          seen.add(cursor);
          const parent = this.getThreadMeta(cursor);
          if (parent?.userId !== source.userId) return missing;
          cursor = parent.parentThreadId;
        }
        this.#sql.exec("UPDATE threads SET parent_thread_id = ?, updated_at_ms = ? WHERE id = ?", parentThreadId ?? null, nowMs, id);
      } else if (action === "delete") {
        if (this.#sql.exec("SELECT 1 FROM private_sheet_credentials WHERE thread_id = ? AND token IS NOT NULL LIMIT 1",id).toArray().length)
          return deny("THREAD_BUSY","Revoke connected sheet access before deleting this thread.");
        if (id === op.threadId || this.#sql.exec(
          `SELECT 1 FROM threads WHERE id = ? AND (has_active_agent OR has_pending_approval OR queued_count OR
            EXISTS (SELECT 1 FROM threads WHERE parent_thread_id = ?) OR
            EXISTS (SELECT 1 FROM private_reservations WHERE thread_id = ?) OR
            EXISTS (SELECT 1 FROM private_outbox WHERE thread_id = ?))`, id, id, id, id,
        ).toArray().length) return deny("THREAD_BUSY", "Delete only idle threads without children. Move children first, including any in trash.");
        this.#sql.exec("UPDATE threads SET deleted_at_ms = ?, updated_at_ms = ? WHERE id = ?", nowMs, nowMs, id);
      }
    }
    return { status: "ok", value: { action, threadId: id } };
  }

  #manageModel(op: Extract<ThreadToUserOp, { kind: "model_manage" }>, nowMs: number): ThreadToUserResult {
    const { action, name, model, effort, targetThreadId } = op.request;
    const source = this.getThreadMeta(op.threadId);
    const target = targetThreadId ? this.getThreadMeta(targetThreadId) : source;
    if (!source || !target || source.userId !== target.userId) return deny("THREAD_NOT_FOUND", "Unknown thread");
    type Preset = { name: string; model: string; effort: typeof target.effort };
    if (action === "list") {
      const presets = this.#sql.exec<Preset>("SELECT name, model, effort FROM private_model_presets ORDER BY name").toArray();
      const endpointModels = this.listModelEndpoints().flatMap((endpoint) =>
        endpoint.models.map((m) => ({
          id: endpointModelRef(endpoint.id, m),
          displayName: endpointModelLabel(endpoint.name, m),
          contextWindowTokens: endpoint.contextWindowTokens,
          provider: "model_endpoint" as const,
        })),
      );
      return { status: "ok", value: {
        models: [...WORKERS_AI_EVALUATED_CANDIDATES, ...endpointModels],
        presets,
        selected: { threadId: target.id, model: target.model, effort: target.effort },
      } };
    }
    const preset = name ? this.#sql.exec<Preset>(
      "SELECT name, model, effort FROM private_model_presets WHERE name = ?", name,
    ).toArray()[0] : undefined;
    if (name && !preset && action !== "create") return deny("PRESET_NOT_FOUND", "Unknown model preset");
    if (action === "delete") {
      this.#sql.exec("DELETE FROM private_model_presets WHERE name = ?", name!);
      return { status: "ok", value: { deleted: name } };
    }
    const chosen = model ?? preset!.model;
    if (isEndpointModelRef(chosen)) {
      const problem = this.#endpointModelProblem(chosen);
      if (problem) return deny(problem.code, problem.message);
    } else if (!WORKERS_AI_EVALUATED_CANDIDATES.some(({ id }) => id === chosen)) {
      return deny("UNSUPPORTED_MODEL", "This model is no longer supported. Update the preset first.");
    }
    if (action === "select") {
      const level = effort ?? preset?.effort ?? target.effort;
      this.#sql.exec("UPDATE threads SET model = ?, effort = ?, updated_at_ms = ? WHERE id = ?", chosen, level, nowMs, target.id);
      return { status: "ok", value: { selected: { threadId: target.id, model: chosen, effort: level } } };
    }
    if (action === "create" && preset) return deny("PRESET_EXISTS", "A preset with this name already exists");
    const level = effort ?? preset?.effort ?? "medium";
    this.#sql.exec(
      `INSERT INTO private_model_presets (name, model, effort) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET model = excluded.model, effort = excluded.effort`,
      name!, chosen, level,
    );
    return { status: "ok", value: { preset: { name: preset?.name ?? name, model: chosen, effort: level } } };
  }

  #endpointModelProblem(model: string): { code: string; message: string } | null {
    const ref = parseEndpointModelRef(model);
    if (!ref) return { code: "UNSUPPORTED_MODEL", message: `"${model.slice(0, 120)}" is not a valid model reference.` };
    const endpoint = this.getModelEndpoint(ref.endpointId);
    if (!endpoint) {
      return {
        code: "MODEL_ENDPOINT_NOT_FOUND",
        message: "This thread's model endpoint was removed. Choose another model in the composer, or add the endpoint again in Settings → Models.",
      };
    }
    if (!endpoint.models.includes(ref.model)) {
      return {
        code: "MODEL_ENDPOINT_MODEL_DISABLED",
        message: `${ref.model} is not enabled on "${endpoint.name}". Enable it in Settings → Models or choose another model.`,
      };
    }
    return null;
  }

  // ===========================================================================
  // Model endpoints (Settings → Models). Keys are sealed by the runtime before they reach here.
  // ===========================================================================

  listModelEndpoints(): ModelEndpointView[] {
    return this.#sql
      .exec<Row>("SELECT * FROM model_endpoints ORDER BY created_at_ms, id")
      .toArray()
      .map(modelEndpointView);
  }

  getModelEndpoint(id: string): ModelEndpointView | null {
    const row = this.#sql.exec<Row>("SELECT * FROM model_endpoints WHERE id = ?", id).toArray()[0];
    return row ? modelEndpointView(row) : null;
  }

  /** The sealed (encrypted) API key, or null for an endpoint without a key. Server-only. */
  getModelEndpointSealedKey(id: string): string | null {
    return (
      this.#sql.exec<{ sealed_key: string }>("SELECT sealed_key FROM private_model_endpoint_keys WHERE endpoint_id = ?", id).toArray()[0]
        ?.sealed_key ?? null
    );
  }

  /**
   * Creates or replaces an endpoint. `sealedKey`: a new sealed key, null to remove the key, or
   * undefined to keep the stored one. The caller has already validated and checked the endpoint.
   */
  saveModelEndpoint(params: {
    id: string;
    name: string;
    baseUrl: string;
    models: readonly string[];
    contextWindowTokens: number;
    sealedKey: string | null | undefined;
    check: { status: ModelEndpointCheckStatus; message: string } | null;
  }): ModelEndpointView {
    const nowMs = this.#clock.now();
    this.#commit({}, () => {
      const existing = this.getModelEndpoint(params.id);
      if (!existing && this.listModelEndpoints().length >= MAX_MODEL_ENDPOINTS) {
        throw new Error(`You can add at most ${MAX_MODEL_ENDPOINTS} model endpoints. Remove one first.`);
      }
      if (params.sealedKey === null) {
        this.#sql.exec("DELETE FROM private_model_endpoint_keys WHERE endpoint_id = ?", params.id);
      } else if (params.sealedKey !== undefined) {
        this.#sql.exec(
          `INSERT INTO private_model_endpoint_keys (endpoint_id, sealed_key) VALUES (?, ?)
           ON CONFLICT(endpoint_id) DO UPDATE SET sealed_key = excluded.sealed_key`,
          params.id,
          params.sealedKey,
        );
      }
      const hasKey = this.getModelEndpointSealedKey(params.id) !== null ? 1 : 0;
      this.#sql.exec(
        `INSERT INTO model_endpoints (id, name, base_url, models_json, context_window_tokens, has_api_key,
           last_checked_at_ms, last_check_status, last_check_message, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, base_url = excluded.base_url,
           models_json = excluded.models_json, context_window_tokens = excluded.context_window_tokens,
           has_api_key = excluded.has_api_key, last_checked_at_ms = excluded.last_checked_at_ms,
           last_check_status = excluded.last_check_status, last_check_message = excluded.last_check_message,
           updated_at_ms = excluded.updated_at_ms`,
        params.id,
        params.name,
        params.baseUrl,
        JSON.stringify(params.models),
        params.contextWindowTokens,
        hasKey,
        params.check ? nowMs : (existing?.lastCheckedAtMs ?? null),
        params.check ? params.check.status : (existing?.lastCheckStatus ?? null),
        params.check ? params.check.message.slice(0, 600) : (existing?.lastCheckMessage ?? null),
        existing?.createdAtMs ?? nowMs,
        nowMs,
      );
    });
    return this.getModelEndpoint(params.id)!;
  }

  recordModelEndpointCheck(id: string, check: { status: ModelEndpointCheckStatus; message: string }): void {
    const nowMs = this.#clock.now();
    this.#commit({}, () => {
      this.#sql.exec(
        `UPDATE model_endpoints SET last_checked_at_ms = ?, last_check_status = ?, last_check_message = ? WHERE id = ?`,
        nowMs,
        check.status,
        check.message.slice(0, 600),
        id,
      );
    });
  }

  /** Removes the endpoint and its key. Threads and presets that use it fail their next run with a fix. */
  deleteModelEndpoint(id: string): boolean {
    let removed = false;
    this.#commit({}, () => {
      removed = this.getModelEndpoint(id) !== null;
      this.#sql.exec("DELETE FROM private_model_endpoint_keys WHERE endpoint_id = ?", id);
      this.#sql.exec("DELETE FROM model_endpoints WHERE id = ?", id);
    });
    return removed;
  }

  #reserveRun(op: Extract<ThreadToUserOp, { kind: "reserve_run" }>, nowMs: number): ThreadToUserResult {
    const thread = this.getThreadMeta(op.threadId);
    if (!thread) return deny("THREAD_NOT_FOUND", "Unknown thread");
    const model = op.model ?? thread.model;
    // An endpoint model must still exist and be enabled: fail here with a fix, not mid-run.
    const endpointProblem = isEndpointModelRef(model) ? this.#endpointModelProblem(model) : null;
    if (endpointProblem) return deny(endpointProblem.code, endpointProblem.message);
    const profile = this.getProfile();
    const budgetCap = this.#effectiveMonthlyBudgetUsd(profile);
    const maxTokens = Math.min(op.maxTokens, WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun * 4);
    const amount = estimateRunReservationUsd(maxTokens, model);
    const committed = this.#committedUsd();
    if (committed + amount > budgetCap) {
      return deny(
        "MONTHLY_BUDGET_EXCEEDED",
        `Estimated monthly spend ($${committed.toFixed(2)}) plus this run's reservation would exceed your $${budgetCap.toFixed(2)} budget cap.`,
      );
    }
    this.#sql.exec(
      "INSERT OR REPLACE INTO private_reservations (run_id, thread_id, reserved_usd, created_at_ms) VALUES (?, ?, ?, ?)",
      op.runId,
      op.threadId,
      amount,
      nowMs,
    );
    this.recordUsage({ workerRequests: 1, doRequests: 2, doSqliteRowsWritten: 2, doSqliteRowsRead: 4 });
    // Persist explicit @model directives before inference. Settlement may arrive after a newer selection.
    if (model !== thread.model) this.#sql.exec("UPDATE threads SET model = ? WHERE id = ?", model, op.threadId);
    return { status: "ok", value: { reservedUsd: amount, model, effort: thread.effort } };
  }

  #settleRun(op: Extract<ThreadToUserOp, { kind: "settle_run" }>, nowMs: number): ThreadToUserResult {
    this.#sql.exec("DELETE FROM private_reservations WHERE run_id = ?", op.runId);
    const meta = this.getThreadMeta(op.threadId);
    const model = op.model ?? meta?.model ?? this.#defaultModel;
    const totalTokens = op.inputTokens + op.cachedInputTokens + op.outputTokens;
    const stepsDelta = op.stepsExecuted ?? (totalTokens > 0 ? 1 : 0);
    const runsDelta = op.stepsExecuted === 0 && totalTokens === 0 ? 0 : 1;
    // A run that fell back to another model is priced and counted per serving model.
    const servedBy = op.usageByModel?.length
      ? op.usageByModel
      : [{ model, inputTokens: op.inputTokens, cachedInputTokens: op.cachedInputTokens, outputTokens: op.outputTokens }];
    let runAiUsd = 0;
    servedBy.forEach((part, index) => {
      runAiUsd += estimateWorkersAiInferenceUsd({
        inputTokens: part.inputTokens,
        cachedInputTokens: part.cachedInputTokens,
        outputTokens: part.outputTokens,
        model: part.model,
      });
      const firstPart = index === 0;
      this.recordUsage({
        model: part.model,
        agentRuns: firstPart ? runsDelta : 0,
        agentSteps: firstPart ? stepsDelta : 0,
        agentInputTokens: part.inputTokens,
        agentCachedInputTokens: part.cachedInputTokens,
        agentOutputTokens: part.outputTokens,
        doRequests: firstPart ? (op.doRequests ?? 1) : 0,
        doDurationGbSec: firstPart ? (op.doDurationGbSec ?? 0) : 0,
        doSqliteRowsWritten: firstPart ? (op.doSqliteRowsWritten ?? 2) : 0,
        doSqliteRowsRead: firstPart ? (op.doSqliteRowsRead ?? 4) : 0,
      });
    });
    if (meta) {
      this.#sql.exec(
        `UPDATE threads
            SET agent_runs = agent_runs + ?,
                agent_steps = agent_steps + ?,
                input_tokens = input_tokens + ?,
                cached_input_tokens = cached_input_tokens + ?,
                output_tokens = output_tokens + ?,
                estimated_ai_usd = estimated_ai_usd + ?,
                updated_at_ms = ?
          WHERE id = ?`,
        runsDelta,
        stepsDelta,
        op.inputTokens,
        op.cachedInputTokens,
        op.outputTokens,
        runAiUsd,
        nowMs,
        op.threadId,
      );
      this.#syncUsageSummaryRow(nowMs);
    }
    return { status: "ok" };
  }

  #reportState(op: Extract<ThreadToUserOp, { kind: "report_state" }>, nowMs: number): ThreadToUserResult {
    const row = this.#sql
      .exec<{ agent_state_seq: number }>("SELECT agent_state_seq FROM threads WHERE id = ?", op.threadId)
      .toArray()[0];
    if (!row) return deny("THREAD_NOT_FOUND", "Unknown thread");
    // Reordered or delayed retries can never regress newer state.
    if (op.stateSeq <= row.agent_state_seq) return { status: "ok", value: { ignored: true } };

    const terminal = op.runStatus === "completed" || op.runStatus === "failed" || op.runStatus === "cancelled";
    let providerFailure: string | null = null;
    let executionFailure: string | null = null;
    if (op.runStatus === "failed") {
      if (op.providerFailureKind) {
        const f: ProviderFailureState = {
          runId: op.runId ?? undefined,
          code: op.errorCode ?? "WORKERS_AI_ERROR",
          message: redactSecrets(op.errorMessage ?? "Inference failed"),
          kind: op.providerFailureKind,
          recoverable: true,
          occurredAtMs: nowMs,
        };
        providerFailure = JSON.stringify(f);
      } else {
        executionFailure = JSON.stringify({
          runId: op.runId ?? undefined,
          code: op.errorCode ?? "RUN_FAILED",
          message: redactSecrets(op.errorMessage ?? "Agent run failed"),
          recovered: false,
          occurredAtMs: nowMs,
        });
      }
    }
    this.#sql.exec(
      `UPDATE threads SET
         agent_run_id = ?, agent_run_status = ?, agent_error_code = ?, agent_error_message = ?,
         agent_state_seq = ?, queued_count = ?, pending_approvals = ?,
         awaiting_user_feedback = ?,
         has_completed_work = CASE WHEN ? = 'completed' THEN 1 ELSE has_completed_work END,
         pending_clarification = CASE WHEN ? = 'waiting_input' THEN 1 ELSE 0 END,
         provider_failure_json = ?, execution_failure_json = ?, updated_at_ms = ?
       WHERE id = ?`,
      op.runId,
      op.runStatus,
      op.errorCode ?? null,
      op.errorMessage ? redactSecrets(op.errorMessage) : null,
      op.stateSeq,
      op.queuedCount,
      op.pendingApprovals,
      op.awaitingUserFeedback ? 1 : 0,
      op.runStatus,
      op.runStatus,
      providerFailure,
      executionFailure,
      nowMs,
      op.threadId,
    );
    if (op.runStatus === "completed") this.#maybeWakeSnooze(op.threadId, "agent_completed", undefined, nowMs);
    if (op.runStatus === "waiting_approval") this.#maybeWakeSnooze(op.threadId, "approval_requested", undefined, nowMs);
    void terminal;
    recomputeThreadLifecycleInSql(this.#sql, op.threadId, nowMs);
    this.recordUsage({ doRequests: 1, doSqliteRowsWritten: 1, doSqliteRowsRead: 2 });
    return { status: "ok" };
  }

  // ===========================================================================
  // Compute scheduling & fenced execution leases
  // ===========================================================================

  #machineCandidates(nowMs: number): MachineCandidate[] {
    return this.#sql
      .exec<{
        id: string;
        status: MachineStatus;
        arch: CpuArch;
        runtime_version: string;
        max_concurrent: number;
        leases: number;
      }>(
        `SELECT m.id, m.status, m.arch, m.runtime_version, m.max_concurrent,
                (SELECT COUNT(*) FROM private_leases l
                  WHERE l.machine_id = m.id AND l.status = 'active' AND l.expires_at_ms > ?) AS leases
         FROM machines m`,
        nowMs,
      )
      .toArray()
      .map((m) => ({
        id: m.id,
        status: m.status,
        arch: m.arch,
        runtimeVersion: m.runtime_version,
        maxConcurrent: m.max_concurrent,
        activeLeases: m.leases,
      }));
  }

  #machineAccess(machineId: string | null): MachineAccess | null {
    if (!machineId) return null;
    const s = this.#sql
      .exec<{ endpoint: string | null; api_key: string | null }>(
        "SELECT endpoint, api_key FROM private_machine_secrets WHERE machine_id = ?",
        machineId,
      )
      .toArray()[0];
    return s?.endpoint && s.api_key ? { endpoint: s.endpoint, apiKey: s.api_key } : null;
  }

  #ensureSandbox(threadId: string, nowMs: number): string {
    const existing = this.#sql
      .exec<{ sandbox_id: string }>("SELECT sandbox_id FROM private_sandbox_state WHERE thread_id = ?", threadId)
      .toArray()[0];
    if (existing) return existing.sandbox_id;
    const sandboxId = this.#ids.next("sbx").replace(/_/g, "-");
    this.#sql.exec(
      "INSERT INTO private_sandbox_state (sandbox_id, thread_id, created_at_ms) VALUES (?, ?, ?)",
      sandboxId,
      threadId,
      nowMs,
    );
    this.#sql.exec(
      "INSERT INTO sandboxes (id, thread_id, status, last_checkpoint_at_ms, created_at_ms, updated_at_ms) VALUES (?, ?, 'idle', NULL, ?, ?)",
      sandboxId,
      threadId,
      nowMs,
      nowMs,
    );
    this.#sql.exec("UPDATE threads SET sandbox_id = ? WHERE id = ?", sandboxId, threadId);
    return sandboxId;
  }

  /** Finalizes metering for the un-accounted window of a lease (cloud costs USD; own machines tracked at $0). */
  #accountLease(sandboxId: string, untilMs: number): void {
    const l = this.#sql
      .exec<{ backend: ComputeBackend; thread_id: string; accounted_until_ms: number }>(
        "SELECT backend, thread_id, accounted_until_ms FROM private_leases WHERE sandbox_id = ?",
        sandboxId,
      )
      .toArray()[0];
    if (!l) return;
    const until = Math.max(untilMs, l.accounted_until_ms);
    const deltaSeconds = (until - l.accounted_until_ms) / 1000;
    if (deltaSeconds > 0) {
      if (l.backend === "cloudflare") {
        this.recordUsage({ sandboxActiveSeconds: deltaSeconds });
        this.#sql.exec(
          "UPDATE sandboxes SET cloud_active_seconds = cloud_active_seconds + ?, updated_at_ms = ? WHERE id = ?",
          deltaSeconds,
          until,
          sandboxId,
        );
        if (this.#threadExists(l.thread_id)) {
          this.#sql.exec(
            "UPDATE threads SET sandbox_active_seconds = sandbox_active_seconds + ?, updated_at_ms = ? WHERE id = ?",
            deltaSeconds,
            until,
            l.thread_id,
          );
        }
      } else {
        this.recordUsage({ ownMachineSandboxSeconds: deltaSeconds });
        this.#sql.exec(
          "UPDATE sandboxes SET machine_active_seconds = machine_active_seconds + ?, updated_at_ms = ? WHERE id = ?",
          deltaSeconds,
          until,
          sandboxId,
        );
        if (this.#threadExists(l.thread_id)) {
          this.#sql.exec(
            "UPDATE threads SET own_machine_sandbox_seconds = own_machine_sandbox_seconds + ?, updated_at_ms = ? WHERE id = ?",
            deltaSeconds,
            until,
            l.thread_id,
          );
        }
      }
    }
    this.#sql.exec("UPDATE private_leases SET accounted_until_ms = ? WHERE sandbox_id = ?", until, sandboxId);
  }

  #fenceLease(sandboxId: string, nowMs: number): void {
    const l = this.#sql
      .exec<{
        generation: number;
        backend: ComputeBackend;
        machine_id: string | null;
        environment_id: string;
        status: string;
        expires_at_ms: number;
      }>(
        "SELECT generation, backend, machine_id, environment_id, status, expires_at_ms FROM private_leases WHERE sandbox_id = ?",
        sandboxId,
      )
      .toArray()[0];
    if (!l || l.status === "released") return;
    this.#accountLease(sandboxId, Math.min(nowMs, l.status === "active" ? l.expires_at_ms : nowMs));
    this.#sql.exec(
      `INSERT OR REPLACE INTO private_fenced_environments
         (sandbox_id, generation, backend, machine_id, environment_id, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)`,
      sandboxId,
      l.generation,
      l.backend,
      l.machine_id,
      l.environment_id,
      nowMs,
    );
    this.#sql.exec("UPDATE private_leases SET status = 'fenced' WHERE sandbox_id = ?", sandboxId);
  }

  #acquireLease(opId: string, threadId: string, nowMs: number): ThreadToUserResult {
    const thread = this.getThreadMeta(threadId);
    if (!thread) return deny("THREAD_NOT_FOUND", "Unknown thread");
    const profile = this.getProfile();
    const sandboxId = this.#ensureSandbox(threadId, nowMs);
    const state = this.#sql
      .exec<{ generation: number; arch: CpuArch | null; last_machine_id: string | null }>(
        "SELECT generation, arch, last_machine_id FROM private_sandbox_state WHERE sandbox_id = ?",
        sandboxId,
      )
      .toArray()[0]!;
    const lease = this.#sql
      .exec<{
        generation: number;
        thread_id: string;
        status: string;
        expires_at_ms: number;
        backend: ComputeBackend;
        machine_id: string | null;
        environment_id: string;
      }>(
        "SELECT generation, thread_id, status, expires_at_ms, backend, machine_id, environment_id FROM private_leases WHERE sandbox_id = ?",
        sandboxId,
      )
      .toArray()[0];

    // A still-valid lease is only ever reused by its own holder at the same generation.
    if (lease && lease.status === "active" && lease.expires_at_ms > nowMs && this.#backendAllowed(profile, lease.backend)) {
      if (lease.thread_id !== threadId) return deny("LEASE_HELD", "Sandbox is leased by another holder");
      this.#accountLease(sandboxId, nowMs);
      const budgetCap = this.#effectiveMonthlyBudgetUsd(profile);
      const expires = nowMs + LEASE_TTL_MS;
      const extensionSeconds = Math.max(0, (expires - Math.max(lease.expires_at_ms, nowMs)) / 1000);
      if (
        lease.backend === "cloudflare" &&
        this.#committedUsd() + estimateSandboxSecondsUsd(extensionSeconds) > budgetCap
      ) {
        this.#fenceLease(sandboxId, nowMs);
        this.#sql.exec(
          "UPDATE private_leases SET status = 'released', released_at_ms = ? WHERE sandbox_id = ?",
          nowMs,
          sandboxId,
        );
        this.#syncSandboxAndMachines(sandboxId, nowMs);
        return deny(
          "MONTHLY_BUDGET_EXCEEDED",
          `Estimated monthly spend would exceed your $${budgetCap.toFixed(2)} budget cap.`,
        );
      }
      this.#sql.exec("UPDATE private_leases SET expires_at_ms = ? WHERE sandbox_id = ?", expires, sandboxId);
      this.recordUsage({ doRequests: 1, doSqliteRowsWritten: 2, doSqliteRowsRead: 4 });
      this.#syncSandboxAndMachines(sandboxId, nowMs);
      return this.#grant(sandboxId, lease.generation, lease.backend, lease.machine_id, lease.environment_id, expires, profile);
    }

    // An expired or fenced predecessor is never assumed stopped: fence it and queue best-effort cleanup.
    if (lease && lease.status !== "released") this.#fenceLease(sandboxId, nowMs);

    const prefs = profile.preferences;
    const budgetCap = this.#effectiveMonthlyBudgetUsd(profile);
    const cloudAuth = checkComputeQuota({
      activeSandboxes: this.#activeCloudLeaseCount(),
      maxConcurrentSandboxes: prefs.maxConcurrentSandboxes,
      estimatedMonthlyUsd: this.#committedUsd() + estimateSandboxSecondsUsd(LEASE_TTL_MS / 1000),
      monthlyBudgetUsd: budgetCap,
    });
    const choice = selectCompute({
      preference: prefs.computePreference,
      machines: this.#machineCandidates(nowMs),
      cloudAuthorized: cloudAuth.allowed,
      affinityArch: state.arch,
      lastMachineId: state.last_machine_id,
    });
    if (choice.kind === "none") {
      const cloudDenied = !cloudAuth.allowed && prefs.computePreference !== "own_machines_only";
      return deny(cloudDenied ? cloudAuth.code : choice.code, cloudDenied ? cloudAuth.message : choice.reason);
    }

    const generation = state.generation + 1;
    const backend: ComputeBackend = choice.kind === "machine" ? "opensandbox" : "cloudflare";
    const machineId = choice.kind === "machine" ? choice.machineId : null;
    const environmentId = environmentIdFor(sandboxId, generation);
    const expires = nowMs + LEASE_TTL_MS;
    this.#sql.exec("UPDATE private_sandbox_state SET generation = ?, last_machine_id = ? WHERE sandbox_id = ?", generation, machineId, sandboxId);
    this.#sql.exec(
      `INSERT OR REPLACE INTO private_leases
         (sandbox_id, generation, thread_id, backend, machine_id, environment_id, status,
          acquired_at_ms, expires_at_ms, accounted_until_ms, released_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL)`,
      sandboxId,
      generation,
      threadId,
      backend,
      machineId,
      environmentId,
      nowMs,
      expires,
      nowMs,
    );
    this.#sql.exec(
      "UPDATE sandboxes SET compute_kind = ?, active_since_ms = COALESCE(active_since_ms, ?), updated_at_ms = ? WHERE id = ?",
      backend === "opensandbox" ? "own_machine" : "cloud",
      nowMs,
      nowMs,
      sandboxId,
    );
    this.recordUsage({ doRequests: 1, doSqliteRowsWritten: 4, doSqliteRowsRead: 6 });
    this.#syncSandboxAndMachines(sandboxId, nowMs);
    void opId;
    return this.#grant(sandboxId, generation, backend, machineId, environmentId, expires, profile);
  }

  #grant(
    sandboxId: string,
    generation: number,
    backend: ComputeBackend,
    machineId: string | null,
    environmentId: string,
    expiresAtMs: number,
    profile: UserProfile,
  ): LeaseGrant {
    const cp = this.#latestCheckpoint(sandboxId);
    const fenced = this.#sql
      .exec<{ generation: number; backend: ComputeBackend; machine_id: string | null; environment_id: string }>(
        "SELECT generation, backend, machine_id, environment_id FROM private_fenced_environments WHERE sandbox_id = ? AND generation < ?",
        sandboxId,
        generation,
      )
      .toArray();
    return {
      status: "granted",
      sandboxId,
      generation,
      target: { backend, environmentId, machineId },
      access: this.#machineAccess(machineId),
      expiresAtMs,
      idleReleaseMs: profile.preferences.inactivityTimeoutMs,
      checkpoint: cp ? { manifestKey: cp.manifest_key, generation: cp.generation, seq: cp.seq } : null,
      fencedEnvironments: fenced.map((f) => ({
        generation: f.generation,
        target: { backend: f.backend, environmentId: f.environment_id, machineId: f.machine_id },
        access: this.#machineAccess(f.machine_id),
      })),
    };
  }

  #latestCheckpoint(sandboxId: string): { manifest_key: string; generation: number; seq: number } | null {
    return (
      this.#sql
        .exec<{ manifest_key: string; generation: number; seq: number }>(
          "SELECT manifest_key, generation, seq FROM private_checkpoints WHERE sandbox_id = ? ORDER BY seq DESC LIMIT 1",
          sandboxId,
        )
        .toArray()[0] ?? null
    );
  }

  /** A compute preference change takes effect at the next renewal/placement, never silently spending where it is forbidden. */
  #backendAllowed(profile: UserProfile, backend: ComputeBackend): boolean {
    const pref = profile.preferences.computePreference;
    return !((pref === "own_machines_only" && backend === "cloudflare") || (pref === "cloud_only" && backend === "opensandbox"));
  }

  #renewLease(sandboxId: string, generation: number, nowMs: number): ThreadToUserResult {
    const state = this.#sql
      .exec<{ generation: number }>("SELECT generation FROM private_sandbox_state WHERE sandbox_id = ?", sandboxId)
      .toArray()[0];
    const lease = this.#sql
      .exec<{ status: string; generation: number }>("SELECT status, generation FROM private_leases WHERE sandbox_id = ?", sandboxId)
      .toArray()[0];
    if (!state || !lease || generation !== state.generation || lease.generation !== generation) {
      return deny("STALE_FENCE", "Lease generation is stale");
    }
    if (lease.status === "released" || lease.status === "fenced") {
      return deny("LEASE_NOT_ACTIVE", `Lease is ${lease.status}`);
    }
    const current = this.#sql
      .exec<{ backend: ComputeBackend }>("SELECT backend FROM private_leases WHERE sandbox_id = ?", sandboxId)
      .toArray()[0]!;
    const profile = this.getProfile();
    if (!this.#backendAllowed(profile, current.backend)) {
      return deny("PREFERENCE_CHANGED", "Compute preference no longer allows this backend; checkpoint and move.");
    }
    this.#accountLease(sandboxId, nowMs);
    const budgetCap = this.#effectiveMonthlyBudgetUsd(profile);
    if (
      current.backend === "cloudflare" &&
      this.#committedUsd() + estimateSandboxSecondsUsd(LEASE_TTL_MS / 1000) > budgetCap
    ) {
      return deny(
        "MONTHLY_BUDGET_EXCEEDED",
        `Estimated monthly spend would exceed your $${budgetCap.toFixed(2)} budget cap.`,
      );
    }
    // An expired-but-not-superseded lease whose holder is demonstrably alive is simply renewed.
    const expires = nowMs + LEASE_TTL_MS;
    this.#sql.exec(
      "UPDATE private_leases SET status = 'active', expires_at_ms = ? WHERE sandbox_id = ?",
      expires,
      sandboxId,
    );
    this.#sql.exec(
      "DELETE FROM private_fenced_environments WHERE sandbox_id = ? AND generation = ?",
      sandboxId,
      generation,
    );
    this.recordUsage({ doRequests: 1, doSqliteRowsWritten: 2, doSqliteRowsRead: 4 });
    this.#syncSandboxAndMachines(sandboxId, nowMs);
    return { status: "ok", value: { expiresAtMs: expires } };
  }

  #commitCheckpoint(op: Extract<ThreadToUserOp, { kind: "commit_checkpoint" }>, nowMs: number): ThreadToUserResult {
    const state = this.#sql
      .exec<{ generation: number; checkpoint_seq: number }>(
        "SELECT generation, checkpoint_seq FROM private_sandbox_state WHERE sandbox_id = ?",
        op.sandboxId,
      )
      .toArray()[0];
    if (!state) return deny("SANDBOX_NOT_FOUND", "Unknown sandbox");
    // Fencing token: only the newest generation may write checkpoints; a zombie holder cannot.
    if (op.generation !== state.generation) {
      return deny("STALE_FENCE", `Checkpoint generation ${op.generation} is not current (${state.generation})`);
    }
    // A fenced (revoked machine) or released lease can no longer write, even at the current generation.
    const lease = this.#sql
      .exec<{ status: string }>("SELECT status FROM private_leases WHERE sandbox_id = ?", op.sandboxId)
      .toArray()[0];
    if (!lease || (lease.status !== "active" && lease.status !== "expired")) {
      return deny("LEASE_NOT_ACTIVE", `Lease is ${lease?.status ?? "missing"}; checkpoint rejected`);
    }
    if (op.seq <= state.checkpoint_seq) return deny("STALE_CHECKPOINT", "Checkpoint sequence is not newer");
    this.#sql.exec(
      `INSERT INTO private_checkpoints (sandbox_id, seq, generation, manifest_key, size_bytes, arch, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      op.sandboxId,
      op.seq,
      op.generation,
      op.manifestKey,
      op.sizeBytes,
      op.arch,
      nowMs,
    );
    this.#sql.exec(
      "UPDATE private_sandbox_state SET checkpoint_seq = ?, arch = ? WHERE sandbox_id = ?",
      op.seq,
      op.arch,
      op.sandboxId,
    );
    const r2OpsDelta = op.uploadedObjects + 1;
    this.#sql.exec(
      `UPDATE sandboxes
          SET last_checkpoint_at_ms = ?,
              checkpoint_bytes = MAX(0, checkpoint_bytes + ?),
              r2_ops = r2_ops + ?,
              updated_at_ms = ?
        WHERE id = ?`,
      nowMs,
      op.uploadedBytes,
      r2OpsDelta,
      nowMs,
      op.sandboxId,
    );
    const sbxRow = this.#sql
      .exec<{ thread_id: string }>("SELECT thread_id FROM sandboxes WHERE id = ?", op.sandboxId)
      .toArray()[0];
    if (sbxRow && this.#threadExists(sbxRow.thread_id)) {
      this.#sql.exec(
        "UPDATE threads SET r2_storage_bytes = MAX(0, r2_storage_bytes + ?), r2_ops = r2_ops + ?, updated_at_ms = ? WHERE id = ?",
        op.uploadedBytes,
        r2OpsDelta,
        nowMs,
        sbxRow.thread_id,
      );
    }
    this.recordUsage({
      r2ClassAOps: r2OpsDelta,
      r2StorageBytesDelta: op.uploadedBytes,
      doRequests: 1,
      doSqliteRowsWritten: 3,
      doSqliteRowsRead: 5,
    });
    const stale = this.#sql
      .exec<{ seq: number; manifest_key: string }>(
        "SELECT seq, manifest_key FROM private_checkpoints WHERE sandbox_id = ? ORDER BY seq DESC LIMIT -1 OFFSET ?",
        op.sandboxId,
        KEEP_CHECKPOINTS,
      )
      .toArray();
    for (const s of stale) {
      this.#sql.exec("DELETE FROM private_checkpoints WHERE sandbox_id = ? AND seq = ?", op.sandboxId, s.seq);
    }
    return { status: "ok", value: { pruneManifestKeys: stale.map((s) => s.manifest_key) } };
  }

  #releaseLease(
    sandboxId: string,
    generation: number,
    nowMs: number,
    reason: "idle" | "completed" | "unreachable",
  ): ThreadToUserResult {
    const lease = this.#sql
      .exec<{ generation: number; status: string; machine_id: string | null }>(
        "SELECT generation, status, machine_id FROM private_leases WHERE sandbox_id = ?",
        sandboxId,
      )
      .toArray()[0];
    if (!lease || lease.generation !== generation) return deny("STALE_FENCE", "Lease generation is stale");
    if (lease.status === "released") return { status: "ok" };
    if (reason === "unreachable" && lease.machine_id) {
      // The holder could not reach the machine: stop scheduling onto it until re-verified in Settings.
      this.#sql.exec("UPDATE machines SET status = 'offline' WHERE id = ? AND status = 'online'", lease.machine_id);
      this.#sql.exec(
        `INSERT OR REPLACE INTO private_fenced_environments
           (sandbox_id, generation, backend, machine_id, environment_id, created_at_ms)
         SELECT sandbox_id, generation, backend, machine_id, environment_id, ? FROM private_leases WHERE sandbox_id = ?`,
        nowMs,
        sandboxId,
      );
    }
    this.#accountLease(sandboxId, nowMs);
    this.#sql.exec(
      "UPDATE private_leases SET status = 'released', released_at_ms = ? WHERE sandbox_id = ?",
      nowMs,
      sandboxId,
    );
    if (reason !== "unreachable") {
      this.#sql.exec(
        "DELETE FROM private_fenced_environments WHERE sandbox_id = ? AND generation = ?",
        sandboxId,
        generation,
      );
    }
    this.#syncSandboxAndMachines(sandboxId, nowMs);
    return { status: "ok" };
  }

  #syncSandboxAndMachines(sandboxId: string, nowMs: number): void {
    const active = this.#sql
      .exec<{ c: number }>(
        "SELECT COUNT(*) AS c FROM private_leases WHERE sandbox_id = ? AND status = 'active' AND expires_at_ms > ?",
        sandboxId,
        nowMs,
      )
      .toArray()[0]!.c;
    this.#sql.exec(
      `UPDATE sandboxes
          SET status = ?,
              active_since_ms = CASE WHEN ? > 0 THEN COALESCE(active_since_ms, ?) ELSE NULL END,
              updated_at_ms = ?
        WHERE id = ?`,
      active > 0 ? "active" : "idle",
      active,
      nowMs,
      nowMs,
      sandboxId,
    );
    this.#sql.exec(
      `UPDATE machines SET active_leases = (
         SELECT COUNT(*) FROM private_leases l
          WHERE l.machine_id = machines.id AND l.status = 'active' AND l.expires_at_ms > ?)`,
      nowMs,
    );
    this.#syncUsageSummaryRow(nowMs);
  }

  // ===========================================================================
  // Machines (user-owned compute): enrollment, verification, revocation
  // ===========================================================================

  beginEnrollment(params: {
    machineId: string;
    name: string;
    tokenHash: string;
    expiresAtMs: number;
    maxConcurrent?: number;
  }): SyncPatch | null {
    const nowMs = this.#clock.now();
    const { patch } = this.#commit({}, () => {
      this.#sql.exec(
        `INSERT INTO machines (id, name, status, arch, max_concurrent, active_leases, runtime_version, created_at_ms, last_verified_at_ms)
         VALUES (?, ?, 'pending', 'amd64', ?, 0, ?, ?, NULL)`,
        params.machineId,
        params.name.slice(0, 60),
        params.maxConcurrent ?? 2,
        RUNTIME_CONTRACT_VERSION,
        nowMs,
      );
      this.#sql.exec(
        "INSERT INTO private_enrollments (token_hash, machine_id, expires_at_ms, used_at_ms) VALUES (?, ?, ?, NULL)",
        params.tokenHash,
        params.machineId,
        params.expiresAtMs,
      );
    });
    return patch;
  }

  /** Single-use: the conditional UPDATE consumes the credential atomically. */
  redeemEnrollment(tokenHash: string): { machineId: string } | null {
    const nowMs = this.#clock.now();
    const row = this.#sql
      .exec<{ machine_id: string }>(
        "SELECT machine_id FROM private_enrollments WHERE token_hash = ? AND used_at_ms IS NULL AND expires_at_ms > ?",
        tokenHash,
        nowMs,
      )
      .toArray()[0];
    if (!row) return null;
    const machine = this.#sql
      .exec<{ status: string }>("SELECT status FROM machines WHERE id = ?", row.machine_id)
      .toArray()[0];
    if (!machine || machine.status === "revoked") return null;
    this.#sql.exec("UPDATE private_enrollments SET used_at_ms = ? WHERE token_hash = ? AND used_at_ms IS NULL", nowMs, tokenHash);
    return { machineId: row.machine_id };
  }

  attachMachineAccess(params: { machineId: string; tunnelId: string; endpoint: string; apiKey: string }): void {
    this.#sql.exec(
      `INSERT OR REPLACE INTO private_machine_secrets (machine_id, tunnel_id, endpoint, api_key) VALUES (?, ?, ?, ?)`,
      params.machineId,
      params.tunnelId,
      params.endpoint,
      params.apiKey,
    );
  }

  getMachineAccess(machineId: string): MachineAccessRecord | null {
    const row = this.#sql
      .exec<{ tunnel_id: string | null }>("SELECT tunnel_id FROM private_machine_secrets WHERE machine_id = ?", machineId)
      .toArray()[0];
    const exists = this.#sql.exec("SELECT 1 AS x FROM machines WHERE id = ?", machineId).toArray().length > 0;
    if (!exists) return null;
    return { machineId, tunnelId: row?.tunnel_id ?? null, access: this.#machineAccess(machineId) };
  }

  /** Machines whose connectivity should be (re)verified: pending enrollments. */
  listPendingMachines(): string[] {
    return this.#sql
      .exec<{ id: string }>("SELECT id FROM machines WHERE status = 'pending'")
      .toArray()
      .map((m) => m.id);
  }

  /** Called only after an authenticated probe through the machine's tunnel succeeded. */
  markMachineVerified(params: {
    machineId: string;
    arch: CpuArch;
    runtimeVersion: string;
    maxConcurrent?: number;
  }): SyncPatch | null {
    const nowMs = this.#clock.now();
    const { patch } = this.#commit({}, () => {
      this.#sql.exec(
        `UPDATE machines SET status = 'online', arch = ?, runtime_version = ?, max_concurrent = ?, last_verified_at_ms = ?
         WHERE id = ? AND status != 'revoked'`,
        params.arch,
        params.runtimeVersion,
        params.maxConcurrent ?? 2,
        nowMs,
        params.machineId,
      );
    });
    return patch;
  }

  markMachineOffline(machineId: string): SyncPatch | null {
    const { patch } = this.#commit({}, () => {
      this.#sql.exec("UPDATE machines SET status = 'offline' WHERE id = ? AND status = 'online'", machineId);
    });
    return patch;
  }

  /**
   * Revokes a machine independently of all others: deletes its secrets, voids unused enrollment
   * credentials, fences every lease it holds and tells the owning threads to stop.
   */
  revokeMachine(machineId: string): { tunnelId: string | null; fencedThreads: string[]; patch: SyncPatch | null } {
    const nowMs = this.#clock.now();
    const secret = this.#sql
      .exec<{ tunnel_id: string | null }>("SELECT tunnel_id FROM private_machine_secrets WHERE machine_id = ?", machineId)
      .toArray()[0];
    const held = this.#sql
      .exec<{ sandbox_id: string; thread_id: string; generation: number }>(
        "SELECT sandbox_id, thread_id, generation FROM private_leases WHERE machine_id = ? AND status = 'active'",
        machineId,
      )
      .toArray();
    const { patch } = this.#commit({}, () => {
      this.#sql.exec("UPDATE machines SET status = 'revoked', active_leases = 0 WHERE id = ?", machineId);
      this.#sql.exec("DELETE FROM private_machine_secrets WHERE machine_id = ?", machineId);
      this.#sql.exec("UPDATE private_enrollments SET used_at_ms = ? WHERE machine_id = ? AND used_at_ms IS NULL", nowMs, machineId);
      for (const h of held) {
        // Cleanup of the environment is unreachable once the tunnel is gone; the fence still blocks its writes.
        this.#sql.exec("UPDATE private_leases SET status = 'fenced' WHERE sandbox_id = ?", h.sandbox_id);
        this.#sql.exec(
          "UPDATE sandboxes SET status = 'idle', updated_at_ms = ? WHERE id = ?",
          nowMs,
          h.sandbox_id,
        );
        this.#enqueueCommand({
          kind: "lease_fenced",
          opId: `fence:${h.sandbox_id}:${h.generation}`,
          threadId: h.thread_id,
          sandboxId: h.sandbox_id,
          generation: h.generation,
        });
      }
    });
    return { tunnelId: secret?.tunnel_id ?? null, fencedThreads: held.map((h) => h.thread_id), patch };
  }

  // ===========================================================================
  // Sheet records are private and never enter the sync revision log.
  sheetOwner(threadId: string): string {
    const { userId } = this.getProfile();
    if (!this.#sql.exec("SELECT 1 FROM threads WHERE id = ? AND user_id = ? AND deleted_at_ms IS NULL", threadId, userId).toArray().length) {
      throw new Error("Sheet unavailable");
    }
    return userId;
  }

  saveSheet(threadId: string, id: string, scope: string, token: string,
    metadata: {spreadsheetId:string;range:string;simulated:boolean}): void {
    this.sheetOwner(threadId);
    this.#commit({}, () => {
      this.#sql.exec("INSERT INTO private_sheet_credentials (id, thread_id, scope, token) VALUES (?, ?, ?, ?)", id, threadId, scope, token);
      const now = this.#clock.now();
      for (const credential of [false,true]) {
        upsertResourceRowInSql(this.#sql,threadId,{
          id: (credential ? "credential:" : "sheets:")+id, type: credential ? "custom" : "service",
          displayName: (credential ? "Sheet access · " : "Google Sheet · ")+metadata.spreadsheetId,
          subtitle:(metadata.simulated ? "Simulated · " : "")+metadata.range,
          role:"informational",state:"connected",resolution:"resolved",source:"system",
          metadata:{credentialId:id,spreadsheetId:metadata.spreadsheetId,range:metadata.range,simulated:metadata.simulated},
          version:now,lastSyncedAtMs:now,staleAfterMs:null,availableActions:[],
        });
      }
    });
  }

  sheetCredential(threadId: string, id: string) {
    this.sheetOwner(threadId);
    return this.#sql.exec<{ scope: string; token: string | null }>(
      "SELECT scope, token FROM private_sheet_credentials WHERE id = ? AND thread_id = ?", id, threadId,
    ).one();
  }

  revokeSheet(threadId: string, id: string): void {
    this.sheetOwner(threadId);
    this.#commit({}, () => {
      this.#sql.exec("UPDATE private_sheet_credentials SET token = NULL WHERE id = ? AND thread_id = ?", id, threadId);
      this.#sql.exec("UPDATE resources SET state = 'revoked', version = version + 1, last_synced_at_ms = ? WHERE thread_id = ? AND id IN (?, ?)",
        this.#clock.now(),threadId,"credential:"+id,"sheets:"+id);
    });
  }

  auditSheet(threadId: string, id: string, event: Omit<SheetEvent, "atMs">): void {
    this.#sql.exec(
      "INSERT INTO private_sheet_events (credential_id, thread_id, user_id, action, script_id, at_ms, success, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, threadId, event.userId, event.action, event.scriptId, this.#clock.now(), Number(event.success), event.actor ?? "user",
    );
  }

  sheetHistory(threadId: string, id: string): SheetEvent[] {
    const userId = this.sheetOwner(threadId);
    return this.#sql.exec<Omit<SheetEvent, "success"> & { success: number }>(
      `SELECT action, actor, script_id AS scriptId, at_ms AS atMs, user_id AS userId, success FROM private_sheet_events
       WHERE credential_id = ? AND thread_id = ? AND user_id = ? ORDER BY seq DESC LIMIT 100`, id, threadId, userId,
    ).toArray().map((row) => ({ ...row, success: !!row.success }));
  }

  // Automation credentials (external systems trigger threads through the API)
  // ===========================================================================

  createAutomationCredential(params: { id: string; label: string; secretHash: string }): void {
    this.#sql.exec(
      "INSERT INTO private_automation_credentials (id, label, secret_hash, created_at_ms) VALUES (?, ?, ?, ?)",
      params.id,
      params.label.slice(0, 80),
      params.secretHash,
      this.#clock.now(),
    );
  }

  verifyAutomationCredential(secretHash: string): boolean {
    return (
      this.#sql
        .exec("SELECT 1 AS x FROM private_automation_credentials WHERE secret_hash = ? AND revoked_at_ms IS NULL", secretHash)
        .toArray().length > 0
    );
  }

  revokeAutomationCredential(id: string): void {
    this.#sql.exec("UPDATE private_automation_credentials SET revoked_at_ms = ? WHERE id = ?", this.#clock.now(), id);
  }

  listAutomationCredentials(): { id: string; label: string; createdAtMs: number; revoked: boolean }[] {
    return this.#sql
      .exec<{ id: string; label: string; created_at_ms: number; revoked_at_ms: number | null }>(
        "SELECT id, label, created_at_ms, revoked_at_ms FROM private_automation_credentials ORDER BY created_at_ms DESC",
      )
      .toArray()
      .map((r) => ({ id: r.id, label: r.label, createdAtMs: r.created_at_ms, revoked: r.revoked_at_ms !== null }));
  }

  // ===========================================================================
  // User → Thread command outbox (durable, at-least-once, acked)
  // ===========================================================================

  #enqueueCommand(command: UserToThreadCommand): void {
    const nowMs = this.#clock.now();
    this.#sql.exec(
      `INSERT OR IGNORE INTO private_outbox (op_id, thread_id, command_json, attempts, next_attempt_at_ms, created_at_ms)
       VALUES (?, ?, ?, 0, ?, ?)`,
      command.opId,
      command.threadId,
      JSON.stringify(command),
      nowMs,
      nowMs,
    );
  }

  enqueueInterrupt(threadId: string, reason: string): void {
    this.#enqueueCommand({ kind: "interrupt", opId: this.#ids.next("int"), threadId, reason });
  }

  dueCommands(limit = 20): UserToThreadCommand[] {
    return this.#sql
      .exec<{ command_json: string }>(
        "SELECT command_json FROM private_outbox WHERE next_attempt_at_ms <= ? ORDER BY next_attempt_at_ms ASC LIMIT ?",
        this.#clock.now(),
        limit,
      )
      .toArray()
      .map((r) => JSON.parse(r.command_json) as UserToThreadCommand);
  }

  /** Called with the delivery outcome; a failed attempt reschedules with exponential backoff. */
  settleCommand(opId: string, delivered: boolean): void {
    if (delivered) {
      const row = this.#sql
        .exec<{ command_json: string }>("SELECT command_json FROM private_outbox WHERE op_id = ?", opId)
        .toArray()[0];
      if (row && opId.startsWith("legacy:")) this.#finishLegacyImport(row.command_json);
      this.#sql.exec("DELETE FROM private_outbox WHERE op_id = ?", opId);
      return;
    }
    const row = this.#sql
      .exec<{ attempts: number }>("SELECT attempts FROM private_outbox WHERE op_id = ?", opId)
      .toArray()[0];
    if (!row) return;
    this.#sql.exec(
      "UPDATE private_outbox SET attempts = attempts + 1, next_attempt_at_ms = ? WHERE op_id = ?",
      this.#clock.now() + outboxBackoffMs(row.attempts + 1),
      opId,
    );
  }

  pendingCommandCount(): number {
    return this.#sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM private_outbox").toArray()[0]?.c ?? 0;
  }

  // ===========================================================================
  // Alarms: snooze wake, lease expiry, outbox retry (no polling, no heartbeats)
  // ===========================================================================

  nextAlarmAtMs(): number | null {
    const nowMs = this.#clock.now();
    const candidates: number[] = [];
    const push = (v: number | null | undefined) => {
      if (typeof v === "number") candidates.push(v);
    };
    push(this.#sql.exec<{ m: number | null }>("SELECT MIN(snoozed_until_ms) AS m FROM threads WHERE snoozed_until_ms IS NOT NULL").toArray()[0]?.m);
    for (const r of this.#sql
      .exec<{ last_synced_at_ms: number; stale_after_ms: number }>(
        "SELECT last_synced_at_ms, stale_after_ms FROM resources WHERE role = 'blocking' AND resolution != 'resolved' AND stale_after_ms IS NOT NULL",
      )
      .toArray()) {
      const staleAt = r.last_synced_at_ms + r.stale_after_ms;
      if (staleAt > nowMs) candidates.push(staleAt);
    }
    push(this.#sql.exec<{ m: number | null }>("SELECT MIN(expires_at_ms) AS m FROM private_leases WHERE status = 'active'").toArray()[0]?.m);
    push(this.#sql.exec<{ m: number | null }>("SELECT MIN(next_attempt_at_ms) AS m FROM private_outbox").toArray()[0]?.m);
    return candidates.length === 0 ? null : Math.min(...candidates);
  }

  onAlarm(): SyncPatch | null {
    const nowMs = this.#clock.now();
    const { patch } = this.#commit({}, () => {
      // Expired leases are NOT proof the compute stopped: mark expired, finalize metering, queue cleanup.
      const expired = this.#sql
        .exec<{ sandbox_id: string }>(
          "SELECT sandbox_id FROM private_leases WHERE status = 'active' AND expires_at_ms <= ?",
          nowMs,
        )
        .toArray();
      for (const e of expired) {
        this.#fenceLease(e.sandbox_id, nowMs);
        this.#sql.exec("UPDATE private_leases SET status = 'expired' WHERE sandbox_id = ?", e.sandbox_id);
        this.#syncSandboxAndMachines(e.sandbox_id, nowMs);
      }
      for (const t of this.#sql
        .exec<{ id: string; snooze_json: string | null }>("SELECT id, snooze_json FROM threads")
        .toArray()) {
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
      if (expired.length > 0) this.#syncUsageSummaryRow(nowMs);
    });
    return patch;
  }

  #maybeWakeSnooze(threadId: string, eventType: SnoozeWakeEventType, resourceId: string | undefined, nowMs: number): void {
    const row = this.#sql
      .exec<{ snooze_json: string | null }>("SELECT snooze_json FROM threads WHERE id = ?", threadId)
      .toArray()[0];
    if (!row?.snooze_json) return;
    const wake = evaluateSnoozeWake(JSON.parse(row.snooze_json) as SnoozeRule, {
      type: eventType,
      resourceId,
      occurredAtMs: nowMs,
    });
    if (wake.shouldWake) {
      this.#sql.exec("UPDATE threads SET snooze_json = NULL, snoozed_until_ms = NULL WHERE id = ?", threadId);
    }
  }

  #loadThreadResources(threadId: string): ResourceAssociation[] {
    return this.#sql
      .exec<Parameters<typeof mapResourceRow>[0]>("SELECT * FROM resources WHERE thread_id = ?", threadId)
      .toArray()
      .map(mapResourceRow);
  }

  // ===========================================================================
  // Introspection for the preview router and tests
  // ===========================================================================

  /** Current assignment for a logical sandbox (preview routing); null when not executing. */
  resolveSandboxTarget(sandboxId: string, generation?: number): {
    generation: number;
    backend: ComputeBackend;
    environmentId: string;
    machineId: string | null;
    access: MachineAccess | null;
  } | null {
    const nowMs = this.#clock.now();
    const l = this.#sql
      .exec<{
        generation: number;
        backend: ComputeBackend;
        environment_id: string;
        machine_id: string | null;
        status: string;
        expires_at_ms: number;
      }>(
        "SELECT generation, backend, environment_id, machine_id, status, expires_at_ms FROM private_leases WHERE sandbox_id = ?",
        sandboxId,
      )
      .toArray()[0];
    if (!l) return null;
    // Cleanup may address an expired/released generation, but never a newer holder.
    // Preview routing (no generation argument) still requires a live, unexpired lease.
    if (generation !== undefined ? l.generation !== generation : l.status !== "active" || l.expires_at_ms <= nowMs) return null;
    this.recordUsage({ workerRequests: 1, doRequests: 1 }, { emitSync: false });
    return {
      generation: l.generation,
      backend: l.backend,
      environmentId: l.environment_id,
      machineId: l.machine_id,
      access: this.#machineAccess(l.machine_id),
    };
  }

  getLeaseState(sandboxId: string): {
    generation: number;
    status: string;
    expiresAtMs: number;
    machineId: string | null;
    backend: ComputeBackend;
  } | null {
    const l = this.#sql
      .exec<{ generation: number; status: string; expires_at_ms: number; machine_id: string | null; backend: ComputeBackend }>(
        "SELECT generation, status, expires_at_ms, machine_id, backend FROM private_leases WHERE sandbox_id = ?",
        sandboxId,
      )
      .toArray()[0];
    return l
      ? { generation: l.generation, status: l.status, expiresAtMs: l.expires_at_ms, machineId: l.machine_id, backend: l.backend }
      : null;
  }

  sandboxIdForThread(threadId: string): string | null {
    return (
      this.#sql
        .exec<{ sandbox_id: string }>("SELECT sandbox_id FROM private_sandbox_state WHERE thread_id = ?", threadId)
        .toArray()[0]?.sandbox_id ?? null
    );
  }
}

function modelEndpointView(row: Row): ModelEndpointView {
  let models: string[] = [];
  try {
    const parsed = JSON.parse(String(row.models_json ?? "[]"));
    if (Array.isArray(parsed)) models = parsed.filter((m): m is string => typeof m === "string");
  } catch {
    models = [];
  }
  const status = row.last_check_status;
  return {
    id: String(row.id),
    name: String(row.name),
    baseUrl: String(row.base_url),
    models,
    contextWindowTokens: Number(row.context_window_tokens),
    hasApiKey: Number(row.has_api_key) === 1,
    lastCheckedAtMs: row.last_checked_at_ms === null || row.last_checked_at_ms === undefined ? null : Number(row.last_checked_at_ms),
    lastCheckStatus: status === "ok" || status === "warning" || status === "failed" ? status : null,
    lastCheckMessage: typeof row.last_check_message === "string" ? row.last_check_message : null,
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

function deny(code: string, message: string): ThreadToUserResult {
  return { status: "denied", code, message };
}
