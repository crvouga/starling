import type { SqlStoragePort } from "../worker/storage.ts";

export const SYNC_SCHEMA_VERSION = 2;

export function resourceRowId(threadId: string, resourceId: string): string {
  return `${threadId}\x1f${resourceId}`;
}

/**
 * Explicit mechanical allowlist of normalized client-visible tables replicated
 * between the authoritative User Durable Object SQLite database and each client's
 * local SQLite WASM replica.
 */
export const REPLICATED_TABLES = [
  "user_profile",
  "threads",
  "messages",
  "timeline_items",
  "runs",
  "queued_commands",
  "approvals",
  "resources",
  "deliverables",
] as const;

export type ReplicatedTable = (typeof REPLICATED_TABLES)[number];

export const REPLICATED_TABLE_SET: ReadonlySet<string> = new Set(REPLICATED_TABLES);

/**
 * Private server-only tables that MUST NEVER be replicated to clients.
 * Mechanically enforced by `assertTableReplicable()` and replication policy tests.
 */
export const PRIVATE_SERVER_TABLES = [
  "private_webhook_deliveries",
  "private_active_sandboxes",
  "private_usage_monthly",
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
      "updated_at_ms",
    ],
  },
  threads: {
    pkColumn: "id",
    columns: [
      "id",
      "parent_thread_id",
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
      "input_tokens",
      "cached_input_tokens",
      "output_tokens",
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
};

/**
 * Identical normalized SQLite schema applied to BOTH the authoritative UserDO SQLite
 * database and each client's local SQLite WASM replica.
 */
export const REPLICATED_SCHEMA_DDL = `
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
    monthly_budget_usd REAL NOT NULL DEFAULT 25,
    issue_automation_repos_json TEXT NOT NULL DEFAULT '[]',
    issue_automation_trusted_actors_json TEXT NOT NULL DEFAULT '[]',
    updated_at_ms INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    parent_thread_id TEXT,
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
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cached_input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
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
`;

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
  readonly rev: number;
  readonly ops: readonly SyncRowOp[];
  readonly ackedMutationId?: string;
  readonly createdAtMs: number;
}

export interface SyncSnapshot {
  readonly schemaVersion: number;
  readonly userId: string;
  readonly rev: number;
  readonly bounded: boolean;
  readonly tables: Record<ReplicatedTable, Record<string, unknown>[]>;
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
