import type { SqlStoragePort } from "../worker/storage.ts";

export const SYNC_SCHEMA_VERSION = 6;

export function resourceRowId(threadId: string, resourceId: string): string {
  return `${threadId}\x1f${resourceId}`;
}

/**
 * Two authoritative sources replicate into ONE local SQLite database, each with its own
 * independent monotonic revision:
 *  - `user`:        the User Durable Object (relational application metadata)
 *  - `thread:<id>`: one Thread Durable Object (conversation + agent execution), loaded on demand
 */
export type SyncSource = "user" | `thread:${string}`;

export function threadSource(threadId: string): SyncSource {
  return `thread:${threadId}`;
}

export function isThreadSource(source: string): source is `thread:${string}` {
  return source.startsWith("thread:") && source.length > "thread:".length;
}

export function threadIdOfSource(source: SyncSource): string | null {
  return isThreadSource(source) ? source.slice("thread:".length) : null;
}

export const USER_SOURCE_TABLES = [
  "user_profile",
  "threads",
  "resources",
  "deliverables",
  "sandboxes",
  "machines",
  "model_endpoints",
  "usage_summary",
] as const;

export const THREAD_SOURCE_TABLES = [
  "messages",
  "timeline_items",
  "runs",
  "queued_commands",
  "approvals",
] as const;

/**
 * Explicit mechanical allowlist of normalized client-visible tables.
 */
export const REPLICATED_TABLES = [...USER_SOURCE_TABLES, ...THREAD_SOURCE_TABLES] as const;

export type ReplicatedTable = (typeof REPLICATED_TABLES)[number];
export type UserSourceTable = (typeof USER_SOURCE_TABLES)[number];
export type ThreadSourceTable = (typeof THREAD_SOURCE_TABLES)[number];

export const REPLICATED_TABLE_SET: ReadonlySet<string> = new Set(REPLICATED_TABLES);
export const USER_SOURCE_TABLE_SET: ReadonlySet<string> = new Set(USER_SOURCE_TABLES);
export const THREAD_SOURCE_TABLE_SET: ReadonlySet<string> = new Set(THREAD_SOURCE_TABLES);

export function sourceOfTable(table: ReplicatedTable): "user" | "thread" {
  return THREAD_SOURCE_TABLE_SET.has(table) ? "thread" : "user";
}

/**
 * Private server-only tables that MUST NEVER be replicated to clients.
 * Mechanically enforced by `assertTableReplicable()` and replication policy tests.
 */
export const PRIVATE_SERVER_TABLES = [
  "private_webhook_deliveries",
  "private_usage_monthly",
  "private_sandbox_state",
  "private_leases",
  "private_checkpoints",
  "private_reservations",
  "private_machine_secrets",
  "private_enrollments",
  "private_automation_credentials",
  "private_sheet_credentials",
  "private_sheet_events",
  "private_model_presets",
  "private_model_endpoint_keys",
  "private_processed_ops",
  "private_fenced_environments",
  "private_outbox",
  "_server_revisions",
  "_server_processed_mutations",
] as const;

export const FORBIDDEN_REPLICATED_COLUMNS: ReadonlySet<string> = new Set([
  "github_token",
  "access_token",
  "refresh_token",
  "api_key",
  "session_secret",
  "clerk_secret_key",
  "webhook_secret",
  "password",
  "api_key_hash",
  "access_client_secret",
  "enrollment_token_hash",
  "secret_hash",
]);

export interface TableSchemaMeta {
  readonly pkColumn: string;
  readonly columns: readonly string[];
}

export const REPLICATED_TABLE_SCHEMAS: Record<ReplicatedTable, TableSchemaMeta> = {
  user_profile: {
    pkColumn: "user_id",
    columns: [
      "user_id",
      "login",
      "name",
      "avatar_url",
      "github_connected",
      "github_login",
      "theme",
      "default_effort",
      "inactivity_timeout_ms",
      "max_concurrent_sandboxes",
      "monthly_budget_usd",
      "issue_automation_repos_json",
      "issue_automation_trusted_actors_json",
      "compute_preference",
      "updated_at_ms",
    ],
  },
  threads: {
    pkColumn: "id",
    columns: [
      "id",
      "parent_thread_id",
      "deleted_at_ms",
      "user_id",
      "title",
      "model",
      "effort",
      "section",
      "reason_code",
      "status_label",
      "blocking_count",
      "has_pending_approval",
      "has_active_agent",
      "snoozed_until_ms",
      "snooze_json",
      "manual_settlement_json",
      "provider_failure_json",
      "execution_failure_json",
      "has_completed_work",
      "awaiting_user_feedback",
      "pending_clarification",
      "agent_run_id",
      "agent_run_status",
      "agent_error_code",
      "agent_error_message",
      "agent_state_seq",
      "queued_count",
      "pending_approvals",
      "sandbox_id",
      "agent_runs",
      "agent_steps",
      "input_tokens",
      "cached_input_tokens",
      "output_tokens",
      "sandbox_active_seconds",
      "own_machine_sandbox_seconds",
      "r2_storage_bytes",
      "r2_ops",
      "estimated_ai_usd",
      "created_at_ms",
      "updated_at_ms",
    ],
  },
  messages: {
    pkColumn: "id",
    columns: [
      "id",
      "thread_id",
      "seq",
      "role",
      "text",
      "run_id",
      "streaming",
      "attachments_json",
      "inline_resource_ids_json",
      "origin",
      "from_thread_id",
      "created_at_ms",
    ],
  },
  timeline_items: {
    pkColumn: "id",
    columns: [
      "id",
      "thread_id",
      "seq",
      "run_id",
      "kind",
      "title",
      "status",
      "summary",
      "output",
      "diff",
      "file_path",
      "resource_id",
      "created_at_ms",
      "updated_at_ms",
    ],
  },
  runs: {
    pkColumn: "id",
    columns: [
      "id",
      "thread_id",
      "seq",
      "status",
      "error_code",
      "error_message",
      "started_at_ms",
      "updated_at_ms",
      "completed_at_ms",
    ],
  },
  queued_commands: {
    pkColumn: "id",
    columns: [
      "id",
      "thread_id",
      "seq",
      "command_id",
      "text",
      "effort",
      "attachments_json",
      "created_at_ms",
    ],
  },
  approvals: {
    pkColumn: "id",
    columns: [
      "id",
      "thread_id",
      "seq",
      "run_id",
      "kind",
      "title",
      "description",
      "command",
      "file_paths_json",
      "status",
      "created_at_ms",
      "resolved_at_ms",
    ],
  },
  resources: {
    pkColumn: "row_id",
    columns: [
      "row_id",
      "id",
      "thread_id",
      "type",
      "display_name",
      "subtitle",
      "state",
      "resolution",
      "role",
      "source",
      "url",
      "available_actions_json",
      "metadata_json",
      "last_synced_at_ms",
      "stale_after_ms",
      "version",
      "last_delivery_id",
    ],
  },
  deliverables: {
    pkColumn: "id",
    columns: [
      "id",
      "thread_id",
      "seq",
      "label",
      "status",
      "required",
      "updated_at_ms",
    ],
  },
  sandboxes: {
    pkColumn: "id",
    columns: [
      "id",
      "thread_id",
      "status",
      "compute_kind",
      "cloud_active_seconds",
      "machine_active_seconds",
      "checkpoint_bytes",
      "r2_ops",
      "active_since_ms",
      "last_checkpoint_at_ms",
      "created_at_ms",
      "updated_at_ms",
    ],
  },
  machines: {
    pkColumn: "id",
    columns: [
      "id",
      "name",
      "status",
      "arch",
      "max_concurrent",
      "active_leases",
      "runtime_version",
      "created_at_ms",
      "last_verified_at_ms",
    ],
  },
  /** Settings → Models: user-supplied OpenAI-compatible endpoints. The API key is never replicated. */
  model_endpoints: {
    pkColumn: "id",
    columns: [
      "id",
      "name",
      "base_url",
      "models_json",
      "context_window_tokens",
      "has_api_key",
      "last_checked_at_ms",
      "last_check_status",
      "last_check_message",
      "created_at_ms",
      "updated_at_ms",
    ],
  },
  usage_summary: {
    pkColumn: "period_key",
    columns: [
      "period_key",
      "worker_requests",
      "do_requests",
      "do_duration_gb_sec",
      "do_sqlite_rows_written",
      "do_sqlite_rows_read",
      "sandbox_active_seconds",
      "sandbox_active_vcpu_seconds",
      "sandbox_memory_gib_seconds",
      "sandbox_disk_gb_seconds",
      "own_machine_sandbox_seconds",
      "r2_storage_bytes",
      "r2_class_a_ops",
      "r2_class_b_ops",
      "agent_runs",
      "agent_steps",
      "agent_input_tokens",
      "agent_cached_input_tokens",
      "agent_output_tokens",
      "by_model_json",
      "reserved_usd",
      "active_cloud_sandboxes",
      "active_own_machine_sandboxes",
      "max_monthly_budget_usd",
      "updated_at_ms",
    ],
  },
};

/**
 * Identical normalized SQLite schema applied to BOTH the authoritative User SQLite
 * database and each client's local SQLite WASM replica.
 */
const REPLICATED_DDL_ALL = `
  CREATE TABLE IF NOT EXISTS user_profile (
    user_id TEXT PRIMARY KEY,
    login TEXT NOT NULL,
    name TEXT,
    avatar_url TEXT,
    github_connected INTEGER NOT NULL DEFAULT 0,
    github_login TEXT,
    theme TEXT NOT NULL DEFAULT 'system',
    default_effort TEXT NOT NULL DEFAULT 'medium',
    inactivity_timeout_ms INTEGER NOT NULL DEFAULT 600000,
    max_concurrent_sandboxes INTEGER NOT NULL DEFAULT 2,
    monthly_budget_usd REAL NOT NULL DEFAULT 10,
    issue_automation_repos_json TEXT NOT NULL DEFAULT '[]',
    issue_automation_trusted_actors_json TEXT NOT NULL DEFAULT '[]',
    compute_preference TEXT NOT NULL DEFAULT 'automatic',
    updated_at_ms INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    parent_thread_id TEXT,
    deleted_at_ms INTEGER,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    model TEXT NOT NULL,
    effort TEXT NOT NULL,
    section TEXT NOT NULL DEFAULT 'attention',
    reason_code TEXT NOT NULL DEFAULT 'awaiting_user_feedback',
    status_label TEXT NOT NULL DEFAULT 'Ready for your next instruction',
    blocking_count INTEGER NOT NULL DEFAULT 0,
    has_pending_approval INTEGER NOT NULL DEFAULT 0,
    has_active_agent INTEGER NOT NULL DEFAULT 0,
    snoozed_until_ms INTEGER,
    snooze_json TEXT,
    manual_settlement_json TEXT,
    provider_failure_json TEXT,
    execution_failure_json TEXT,
    has_completed_work INTEGER NOT NULL DEFAULT 0,
    awaiting_user_feedback INTEGER NOT NULL DEFAULT 0,
    pending_clarification INTEGER NOT NULL DEFAULT 0,
    agent_run_id TEXT,
    agent_run_status TEXT,
    agent_error_code TEXT,
    agent_error_message TEXT,
    agent_state_seq INTEGER NOT NULL DEFAULT 0,
    queued_count INTEGER NOT NULL DEFAULT 0,
    pending_approvals INTEGER NOT NULL DEFAULT 0,
    sandbox_id TEXT,
    agent_runs INTEGER NOT NULL DEFAULT 0,
    agent_steps INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cached_input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    sandbox_active_seconds REAL NOT NULL DEFAULT 0,
    own_machine_sandbox_seconds REAL NOT NULL DEFAULT 0,
    r2_storage_bytes INTEGER NOT NULL DEFAULT 0,
    r2_ops INTEGER NOT NULL DEFAULT 0,
    estimated_ai_usd REAL NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_threads_section_updated ON threads(section, updated_at_ms DESC);

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    run_id TEXT,
    streaming INTEGER NOT NULL DEFAULT 0,
    attachments_json TEXT,
    inline_resource_ids_json TEXT,
    origin TEXT,
    from_thread_id TEXT,
    created_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_thread_seq ON messages(thread_id, seq ASC);

  CREATE TABLE IF NOT EXISTS timeline_items (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    run_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT,
    output TEXT,
    diff TEXT,
    file_path TEXT,
    resource_id TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_timeline_thread_seq ON timeline_items(thread_id, seq ASC);

  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    status TEXT NOT NULL,
    error_code TEXT,
    error_message TEXT,
    started_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    completed_at_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_runs_thread_seq ON runs(thread_id, seq ASC);

  CREATE TABLE IF NOT EXISTS queued_commands (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    command_id TEXT NOT NULL,
    text TEXT NOT NULL,
    effort TEXT NOT NULL,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    created_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_queued_thread_seq ON queued_commands(thread_id, seq ASC);

  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    run_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    command TEXT,
    file_paths_json TEXT,
    status TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    resolved_at_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_approvals_thread_seq ON approvals(thread_id, seq ASC);

  CREATE TABLE IF NOT EXISTS resources (
    row_id TEXT PRIMARY KEY,
    id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    type TEXT NOT NULL,
    display_name TEXT NOT NULL,
    subtitle TEXT NOT NULL,
    state TEXT NOT NULL,
    resolution TEXT NOT NULL,
    role TEXT NOT NULL,
    source TEXT NOT NULL,
    url TEXT,
    available_actions_json TEXT NOT NULL DEFAULT '[]',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    last_synced_at_ms INTEGER NOT NULL,
    stale_after_ms INTEGER,
    version INTEGER NOT NULL,
    last_delivery_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_resources_thread ON resources(thread_id, role ASC, last_synced_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_resources_id ON resources(id);

  CREATE TABLE IF NOT EXISTS deliverables (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    label TEXT NOT NULL,
    status TEXT NOT NULL,
    required INTEGER NOT NULL DEFAULT 1,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_deliverables_thread_seq ON deliverables(thread_id, seq ASC);

  CREATE TABLE IF NOT EXISTS sandboxes (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    status TEXT NOT NULL,
    compute_kind TEXT NOT NULL DEFAULT 'cloud',
    cloud_active_seconds REAL NOT NULL DEFAULT 0,
    machine_active_seconds REAL NOT NULL DEFAULT 0,
    checkpoint_bytes INTEGER NOT NULL DEFAULT 0,
    r2_ops INTEGER NOT NULL DEFAULT 0,
    active_since_ms INTEGER,
    last_checkpoint_at_ms INTEGER,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_sandboxes_thread ON sandboxes(thread_id);

  CREATE TABLE IF NOT EXISTS machines (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    arch TEXT NOT NULL,
    max_concurrent INTEGER NOT NULL,
    active_leases INTEGER NOT NULL DEFAULT 0,
    runtime_version TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    last_verified_at_ms INTEGER
  );

  CREATE TABLE IF NOT EXISTS model_endpoints (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    models_json TEXT NOT NULL DEFAULT '[]',
    context_window_tokens INTEGER NOT NULL,
    has_api_key INTEGER NOT NULL DEFAULT 0,
    last_checked_at_ms INTEGER,
    last_check_status TEXT,
    last_check_message TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS usage_summary (
    period_key TEXT PRIMARY KEY,
    worker_requests INTEGER NOT NULL DEFAULT 0,
    do_requests INTEGER NOT NULL DEFAULT 0,
    do_duration_gb_sec REAL NOT NULL DEFAULT 0,
    do_sqlite_rows_written INTEGER NOT NULL DEFAULT 0,
    do_sqlite_rows_read INTEGER NOT NULL DEFAULT 0,
    sandbox_active_seconds REAL NOT NULL DEFAULT 0,
    sandbox_active_vcpu_seconds REAL NOT NULL DEFAULT 0,
    sandbox_memory_gib_seconds REAL NOT NULL DEFAULT 0,
    sandbox_disk_gb_seconds REAL NOT NULL DEFAULT 0,
    own_machine_sandbox_seconds REAL NOT NULL DEFAULT 0,
    r2_storage_bytes INTEGER NOT NULL DEFAULT 0,
    r2_class_a_ops INTEGER NOT NULL DEFAULT 0,
    r2_class_b_ops INTEGER NOT NULL DEFAULT 0,
    agent_runs INTEGER NOT NULL DEFAULT 0,
    agent_steps INTEGER NOT NULL DEFAULT 0,
    agent_input_tokens INTEGER NOT NULL DEFAULT 0,
    agent_cached_input_tokens INTEGER NOT NULL DEFAULT 0,
    agent_output_tokens INTEGER NOT NULL DEFAULT 0,
    by_model_json TEXT NOT NULL DEFAULT '{}',
    reserved_usd REAL NOT NULL DEFAULT 0,
    active_cloud_sandboxes INTEGER NOT NULL DEFAULT 0,
    active_own_machine_sandboxes INTEGER NOT NULL DEFAULT 0,
    max_monthly_budget_usd REAL NOT NULL DEFAULT 10,
    updated_at_ms INTEGER NOT NULL
  );
`;

function ddlFor(tables: readonly string[]): string {
  const stmts = REPLICATED_DDL_ALL.split(";")
    .map((x) => x.trim())
    .filter(Boolean)
    .filter((stmt) => {
      const m = /(?:TABLE IF NOT EXISTS|ON)\s+(\w+)/i.exec(stmt);
      return m !== null && tables.includes(m[1]!);
    });
  return stmts.map((x) => `${x};`).join("\n");
}

/** Additive on both replicas. Rebuilding the client here would discard pending mutations. */
export function ensureMessageAttribution(sql: SqlStoragePort): void {
  const columns = new Set(sql.exec<{ name: string }>("PRAGMA table_info(messages)").toArray().map((row) => row.name));
  for (const column of ["origin", "from_thread_id"]) {
    if (!columns.has(column)) sql.exec(`ALTER TABLE messages ADD COLUMN ${column} TEXT`);
  }
}

/** DDL for the User Durable Object's replicated tables. */
export const USER_SOURCE_DDL = ddlFor(USER_SOURCE_TABLES);
/** DDL for each Thread Durable Object's replicated tables. */
export const THREAD_SOURCE_DDL = ddlFor(THREAD_SOURCE_TABLES);
/** The browser replica holds both sources in one database. */
export const REPLICATED_SCHEMA_DDL = `${USER_SOURCE_DDL}\n${THREAD_SOURCE_DDL}`;

export const CLIENT_SYNC_META_DDL = `
  CREATE TABLE IF NOT EXISTS _sync_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _sync_base_rows (
    table_name TEXT NOT NULL,
    row_pk TEXT NOT NULL,
    row_json TEXT NOT NULL,
    PRIMARY KEY (table_name, row_pk)
  );
  CREATE TABLE IF NOT EXISTS _sync_mutations (
    mutation_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    name TEXT NOT NULL,
    input_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_sync_mutations_seq ON _sync_mutations(seq ASC);
`;

export type SyncRowOp =
  | {
      readonly table: ReplicatedTable;
      readonly op: "upsert";
      readonly pk: string;
      readonly row: Record<string, unknown>;
    }
  | {
      readonly table: ReplicatedTable;
      readonly op: "delete";
      readonly pk: string;
    };

export interface SyncPatch {
  /** Which authoritative source produced this patch; revisions are independent per source. */
  readonly source: SyncSource;
  readonly rev: number;
  readonly ops: readonly SyncRowOp[];
  readonly ackedMutationId?: string;
  readonly createdAtMs: number;
}

export interface SyncSnapshot {
  readonly source: SyncSource;
  readonly schemaVersion: number;
  readonly userId: string;
  readonly rev: number;
  /** True when older rows were omitted (bounded conversation payloads). */
  readonly bounded: boolean;
  /** Only the tables owned by `source` are populated. */
  readonly tables: Partial<Record<ReplicatedTable, Record<string, unknown>[]>>;
}

export type SyncServerMessage =
  | { readonly type: "snapshot"; readonly snapshot: SyncSnapshot }
  | { readonly type: "patch"; readonly patch: SyncPatch }
  | { readonly type: "mutation_rejected"; readonly mutationId: string; readonly error: string }
  | {
      readonly type: "stream_delta";
      readonly threadId: string;
      readonly messageId: string;
      readonly runId: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly createdAtMs: number;
    }
  | { readonly type: "pong"; readonly timestampMs: number };

export function assertTableReplicable(table: string): asserts table is ReplicatedTable {
  if (!REPLICATED_TABLE_SET.has(table)) {
    throw new Error(`Replication policy violation: table '${table}' is not replicable`);
  }
}

export function sanitizeRowForReplication(
  table: ReplicatedTable,
  rawRow: Record<string, unknown>,
): Record<string, unknown> {
  assertTableReplicable(table);
  const schema = REPLICATED_TABLE_SCHEMAS[table];
  const out: Record<string, unknown> = {};
  for (const col of schema.columns) {
    if (FORBIDDEN_REPLICATED_COLUMNS.has(col.toLowerCase())) {
      throw new Error(`Replication policy violation: forbidden column '${col}' in '${table}'`);
    }
    const val = rawRow[col];
    out[col] = val === undefined ? null : val;
  }
  return out;
}

export function applyRowOpToSql(sql: SqlStoragePort, op: SyncRowOp): void {
  assertTableReplicable(op.table);
  const schema = REPLICATED_TABLE_SCHEMAS[op.table];
  if (op.op === "delete") {
    sql.exec(`DELETE FROM ${op.table} WHERE ${schema.pkColumn} = ?`, op.pk);
    return;
  }
  const clean = sanitizeRowForReplication(op.table, op.row);
  const cols = schema.columns;
  const placeholders = cols.map(() => "?").join(", ");
  const values = cols.map((c) => clean[c] ?? null);
  sql.exec(
    `INSERT OR REPLACE INTO ${op.table} (${cols.join(", ")}) VALUES (${placeholders})`,
    ...values,
  );
}
