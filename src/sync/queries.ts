import {
  deriveThreadLifecycle,
  type AgentRunSummary,
  type ExecutionFailureState,
  type ManualSettlement,
  type ProviderFailureState,
  type SnoozeRule,
  type ThreadLifecycleDecision,
  type ThreadSection,
  type TrackedDeliverable,
} from "../domain/lifecycle.ts";
import type { ResourceAction, ResourceAssociation, ResourceMetadata } from "../domain/resources.ts";
import type {
  ApprovalRequest,
  MessageAttachment,
  QueuedCommand,
  ThreadMessage,
  ThreadSnapshot,
  ThreadSummary,
  TimelineItem,
} from "../domain/thread.ts";
import {
  DEFAULT_USER_PREFERENCES,
  type ReasoningEffort,
  type ThemeMode,
  type UserProfile,
} from "../domain/types.ts";
import type { ComputePreference, MachineStatus, CpuArch } from "../domain/compute.ts";
import { defineQuery } from "./primitives.ts";

interface UserProfileRow {
  user_id: string;
  login: string;
  name: string | null;
  avatar_url: string | null;
  github_connected: number;
  github_login: string | null;
  theme: ThemeMode;
  default_effort: ReasoningEffort;
  inactivity_timeout_ms: number;
  max_concurrent_sandboxes: number;
  monthly_budget_usd: number;
  issue_automation_repos_json: string;
  issue_automation_trusted_actors_json: string;
  compute_preference: ComputePreference;
  updated_at_ms: number;
}

interface ThreadRow {
  id: string;
  parent_thread_id: string | null;
  user_id: string;
  title: string;
  model: string;
  effort: ReasoningEffort;
  section: string;
  reason_code: ThreadLifecycleDecision["reasonCode"];
  status_label: string;
  blocking_count: number;
  has_pending_approval: number;
  has_active_agent: number;
  snoozed_until_ms: number | null;
  snooze_json: string | null;
  manual_settlement_json: string | null;
  provider_failure_json: string | null;
  execution_failure_json: string | null;
  has_completed_work: number;
  awaiting_user_feedback: number;
  pending_clarification: number;
  agent_run_id: string | null;
  agent_run_status: AgentRunSummary["status"] | null;
  agent_error_code: string | null;
  agent_error_message: string | null;
  agent_state_seq: number;
  queued_count: number;
  pending_approvals: number;
  sandbox_id: string | null;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  created_at_ms: number;
  updated_at_ms: number;
  resource_badges_joined?: string | null;
}

interface MessageRow {
  id: string;
  thread_id: string;
  seq: number;
  role: "user" | "assistant" | "system";
  text: string;
  run_id: string | null;
  streaming: number;
  attachments_json: string | null;
  inline_resource_ids_json: string | null;
  created_at_ms: number;
}

interface TimelineRow {
  id: string;
  thread_id: string;
  seq: number;
  run_id: string | null;
  kind: TimelineItem["kind"];
  title: string;
  status: TimelineItem["status"];
  summary: string | null;
  output: string | null;
  diff: string | null;
  file_path: string | null;
  resource_id: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface RunRow {
  id: string;
  thread_id: string;
  seq: number;
  status: AgentRunSummary["status"];
  error_code: string | null;
  error_message: string | null;
  started_at_ms: number;
  updated_at_ms: number;
  completed_at_ms: number | null;
}

interface QueuedCommandRow {
  id: string;
  thread_id: string;
  seq: number;
  command_id: string;
  text: string;
  effort: ReasoningEffort;
  attachments_json: string;
  created_at_ms: number;
}

interface ApprovalRow {
  id: string;
  thread_id: string;
  seq: number;
  run_id: string;
  kind: ApprovalRequest["kind"];
  title: string;
  description: string;
  command: string | null;
  file_paths_json: string | null;
  status: ApprovalRequest["status"];
  created_at_ms: number;
  resolved_at_ms: number | null;
}

interface ResourceRow {
  id: string;
  thread_id: string;
  type: ResourceAssociation["type"];
  display_name: string;
  subtitle: string;
  state: string;
  resolution: ResourceAssociation["resolution"];
  role: ResourceAssociation["role"];
  source: ResourceAssociation["source"];
  url: string | null;
  available_actions_json: string;
  metadata_json: string;
  last_synced_at_ms: number;
  stale_after_ms: number | null;
  version: number;
  last_delivery_id: string | null;
}

interface DeliverableRow {
  id: string;
  thread_id: string;
  seq: number;
  label: string;
  status: TrackedDeliverable["status"];
  required: number;
  updated_at_ms: number;
}

function normalizeSection(section: string): ThreadSection {
  if (section === "ready" || section === "attention") return "attention";
  if (section === "working" || section === "snoozed" || section === "settled") return section;
  return "attention";
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapResourceRow(row: ResourceRow): ResourceAssociation {
  return {
    id: row.id,
    type: row.type,
    displayName: row.display_name,
    subtitle: row.subtitle,
    state: row.state,
    resolution: row.resolution,
    role: row.role,
    source: row.source,
    url: row.url ?? undefined,
    availableActions: safeJsonParse<ResourceAction[]>(row.available_actions_json, []),
    metadata: safeJsonParse<ResourceMetadata>(row.metadata_json, {}),
    lastSyncedAtMs: row.last_synced_at_ms,
    staleAfterMs: row.stale_after_ms,
    version: row.version,
    lastDeliveryId: row.last_delivery_id ?? undefined,
  };
}

export function mapMessageRow(row: MessageRow): ThreadMessage {
  return {
    id: row.id,
    role: row.role,
    text: row.text,
    createdAtMs: row.created_at_ms,
    runId: row.run_id ?? undefined,
    streaming: row.streaming === 1 ? true : undefined,
    attachments: row.attachments_json
      ? safeJsonParse<MessageAttachment[]>(row.attachments_json, [])
      : undefined,
    inlineResourceIds: row.inline_resource_ids_json
      ? safeJsonParse<string[]>(row.inline_resource_ids_json, [])
      : undefined,
  };
}

export function mapTimelineRow(row: TimelineRow): TimelineItem {
  return {
    id: row.id,
    runId: row.run_id ?? undefined,
    kind: row.kind,
    title: row.title,
    status: row.status,
    summary: row.summary ?? undefined,
    output: row.output ?? undefined,
    diff: row.diff ?? undefined,
    filePath: row.file_path ?? undefined,
    resourceId: row.resource_id ?? undefined,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

export function mapRunRow(row: RunRow): AgentRunSummary {
  return {
    id: row.id,
    status: row.status,
    errorCode: row.error_code ?? undefined,
    errorMessage: row.error_message ?? undefined,
    startedAtMs: row.started_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

export function mapApprovalRow(row: ApprovalRow): ApprovalRequest {
  return {
    id: row.id,
    runId: row.run_id,
    kind: row.kind,
    title: row.title,
    description: row.description,
    command: row.command ?? undefined,
    filePaths: row.file_paths_json
      ? safeJsonParse<string[]>(row.file_paths_json, [])
      : undefined,
    status: row.status,
    createdAtMs: row.created_at_ms,
    resolvedAtMs: row.resolved_at_ms ?? undefined,
  };
}

export function mapQueuedCommandRow(row: QueuedCommandRow, model: string): QueuedCommand {
  return {
    id: row.id,
    commandId: row.command_id,
    text: row.text,
    model,
    effort: row.effort,
    attachments: safeJsonParse<MessageAttachment[]>(row.attachments_json, []),
    createdAtMs: row.created_at_ms,
  };
}

export function mapDeliverableRow(row: DeliverableRow): TrackedDeliverable {
  return {
    id: row.id,
    title: row.label,
    status: row.status,
  };
}

/**
 * Local SQLite query: current authenticated user profile & preferences.
 */
export const getProfile = defineQuery<Record<string, never>, UserProfile | null>({
  name: "getProfile",
  tables: ["user_profile"],
  run(sql) {
    const rows = sql.exec<UserProfileRow>("SELECT * FROM user_profile LIMIT 1").toArray();
    const row = rows[0];
    if (!row) return null;
    return {
      userId: row.user_id,
      login: row.login,
      name: row.name,
      avatarUrl: row.avatar_url,
      githubConnected: row.github_connected === 1,
      githubLogin: row.github_login,
      preferences: {
        theme: row.theme ?? DEFAULT_USER_PREFERENCES.theme,
        defaultEffort: row.default_effort ?? DEFAULT_USER_PREFERENCES.defaultEffort,
        inactivityTimeoutMs:
          row.inactivity_timeout_ms ?? DEFAULT_USER_PREFERENCES.inactivityTimeoutMs,
        maxConcurrentSandboxes:
          row.max_concurrent_sandboxes ?? DEFAULT_USER_PREFERENCES.maxConcurrentSandboxes,
        monthlyBudgetUsd: row.monthly_budget_usd ?? DEFAULT_USER_PREFERENCES.monthlyBudgetUsd,
        issueAutomationRepos: safeJsonParse<string[]>(row.issue_automation_repos_json, []),
        issueAutomationTrustedActors: safeJsonParse<string[]>(
          row.issue_automation_trusted_actors_json,
          [],
        ),
        computePreference: row.compute_preference ?? DEFAULT_USER_PREFERENCES.computePreference,
      },
    };
  },
});

export interface ThreadsBySectionResult {
  readonly attention: ThreadSummary[];
  readonly working: ThreadSummary[];
  readonly snoozed: ThreadSummary[];
  readonly settled: ThreadSummary[];
  readonly total: number;
}

/**
 * Local SQLite relational JOIN query: lists threads grouped by section with aggregated
 * resource badges, supporting optional case-insensitive search and pagination.
 */
export const getThreads = defineQuery<
  { search?: string; limit?: number; offset?: number },
  ThreadsBySectionResult
>({
  name: "getThreads",
  tables: ["threads", "resources"],
  run(sql, params) {
    const limit = Math.min(Math.max(1, params.limit ?? 250), 500);
    const offset = Math.max(0, params.offset ?? 0);
    const needle = params.search?.trim().toLowerCase() ?? "";

    const rows = needle
      ? sql
          .exec<ThreadRow>(
            `SELECT t.*,
              (SELECT GROUP_CONCAT(r.display_name, char(31))
               FROM (SELECT display_name FROM resources WHERE thread_id = t.id ORDER BY role ASC, last_synced_at_ms DESC LIMIT 4) r
              ) AS resource_badges_joined
             FROM threads t
             WHERE lower(t.title) LIKE ? OR lower(t.status_label) LIKE ?
               OR EXISTS (
                 SELECT 1 FROM resources r2
                 WHERE r2.thread_id = t.id AND lower(r2.display_name) LIKE ?
               )
             ORDER BY t.updated_at_ms DESC
             LIMIT ? OFFSET ?`,
            `%${needle}%`,
            `%${needle}%`,
            `%${needle}%`,
            limit,
            offset,
          )
          .toArray()
      : sql
          .exec<ThreadRow>(
            `SELECT t.*,
              (SELECT GROUP_CONCAT(r.display_name, char(31))
               FROM (SELECT display_name FROM resources WHERE thread_id = t.id ORDER BY role ASC, last_synced_at_ms DESC LIMIT 4) r
              ) AS resource_badges_joined
             FROM threads t
             ORDER BY t.updated_at_ms DESC
             LIMIT ? OFFSET ?`,
            limit,
            offset,
          )
          .toArray();

    const grouped: Record<ThreadSection, ThreadSummary[]> = {
      attention: [],
      working: [],
      snoozed: [],
      settled: [],
    };

    for (const row of rows) {
      const section = normalizeSection(row.section);
      const badges = row.resource_badges_joined
        ? row.resource_badges_joined.split("\x1f").filter(Boolean)
        : [];
      grouped[section].push({
        id: row.id,
        parentThreadId: row.parent_thread_id,
        title: row.title,
        section,
        reasonCode: row.reason_code,
        statusLabel: row.status_label,
        updatedAtMs: row.updated_at_ms,
        createdAtMs: row.created_at_ms,
        blockingCount: row.blocking_count,
        resourceBadges: badges,
        hasPendingApproval: row.has_pending_approval === 1,
        hasActiveAgent: row.has_active_agent === 1,
        snoozedUntilMs: row.snoozed_until_ms,
      });
    }

    return {
      attention: grouped.attention,
      working: grouped.working,
      snoozed: grouped.snoozed,
      settled: grouped.settled,
      total: rows.length,
    };
  },
});

/**
 * Local SQLite query: messages for a thread (supports pagination).
 */
export const getMessages = defineQuery<
  { threadId: string | null; limit?: number; offset?: number },
  ThreadMessage[]
>({
  name: "getMessages",
  tables: ["messages"],
  run(sql, params) {
    if (!params.threadId) return [];
    const limit = Math.min(Math.max(1, params.limit ?? 500), 1000);
    const offset = Math.max(0, params.offset ?? 0);
    return sql
      .exec<MessageRow>(
        "SELECT * FROM messages WHERE thread_id = ? ORDER BY seq ASC LIMIT ? OFFSET ?",
        params.threadId,
        limit,
        offset,
      )
      .toArray()
      .map(mapMessageRow);
  },
});

/**
 * Local SQLite query: resources associated with a thread.
 */
export const getResources = defineQuery<{ threadId: string | null }, ResourceAssociation[]>({
  name: "getResources",
  tables: ["resources"],
  run(sql, params) {
    if (!params.threadId) return [];
    return sql
      .exec<ResourceRow>(
        "SELECT * FROM resources WHERE thread_id = ? ORDER BY role ASC, last_synced_at_ms DESC",
        params.threadId,
      )
      .toArray()
      .map(mapResourceRow);
  },
});

/**
 * Local SQLite relational snapshot query: reconstructs a complete `ThreadSnapshot`
 * directly from normalized local SQLite tables with zero network requests.
 */
export const getThreadSnapshot = defineQuery<
  { threadId: string | null; nowMs?: number },
  ThreadSnapshot | null
>({
  name: "getThreadSnapshot",
  tables: [
    "threads",
    "messages",
    "timeline_items",
    "runs",
    "queued_commands",
    "approvals",
    "resources",
    "deliverables",
  ],
  run(sql, params) {
    if (!params.threadId) return null;
    const rows = sql
      .exec<ThreadRow>("SELECT * FROM threads WHERE id = ?", params.threadId)
      .toArray();
    const row = rows[0];
    if (!row) return null;

    const messages = sql
      .exec<MessageRow>(
        "SELECT * FROM messages WHERE thread_id = ? ORDER BY seq ASC",
        params.threadId,
      )
      .toArray()
      .map(mapMessageRow);

    const timeline = sql
      .exec<TimelineRow>(
        "SELECT * FROM timeline_items WHERE thread_id = ? ORDER BY seq ASC",
        params.threadId,
      )
      .toArray()
      .map(mapTimelineRow);

    const runs = sql
      .exec<RunRow>("SELECT * FROM runs WHERE thread_id = ? ORDER BY seq ASC", params.threadId)
      .toArray()
      .map(mapRunRow);

    const queuedCommands = sql
      .exec<QueuedCommandRow>(
        "SELECT * FROM queued_commands WHERE thread_id = ? ORDER BY seq ASC",
        params.threadId,
      )
      .toArray()
      .map((r) => mapQueuedCommandRow(r, row.model));

    const approvals = sql
      .exec<ApprovalRow>(
        "SELECT * FROM approvals WHERE thread_id = ? ORDER BY seq ASC",
        params.threadId,
      )
      .toArray()
      .map(mapApprovalRow);

    const resources = sql
      .exec<ResourceRow>(
        "SELECT * FROM resources WHERE thread_id = ? ORDER BY role ASC, last_synced_at_ms DESC",
        params.threadId,
      )
      .toArray()
      .map(mapResourceRow);

    const deliverables = sql
      .exec<DeliverableRow>(
        "SELECT * FROM deliverables WHERE thread_id = ? ORDER BY seq ASC",
        params.threadId,
      )
      .toArray()
      .map(mapDeliverableRow);

    const snooze = safeJsonParse<SnoozeRule | null>(row.snooze_json, null);
    const manualSettlement = safeJsonParse<ManualSettlement | null>(
      row.manual_settlement_json,
      null,
    );
    const providerFailure = safeJsonParse<ProviderFailureState | null>(
      row.provider_failure_json,
      null,
    );
    const executionFailure = safeJsonParse<ExecutionFailureState | null>(
      row.execution_failure_json,
      null,
    );

    // Lifecycle is authoritative on the thread row (derived by the User DO from the Thread DO's
    // reported agent state); the client re-derives with the identical pure function over the
    // same user-source columns so optimistic and authoritative views agree.
    const agentRuns: AgentRunSummary[] =
      row.agent_run_id && row.agent_run_status
        ? [
            {
              id: row.agent_run_id,
              status: row.agent_run_status,
              errorCode: row.agent_error_code ?? undefined,
              errorMessage: row.agent_error_message ?? undefined,
              startedAtMs: row.updated_at_ms,
              updatedAtMs: row.updated_at_ms,
            },
          ]
        : [];
    const lifecycle = deriveThreadLifecycle({
      nowMs: params.nowMs ?? Math.max(row.updated_at_ms, Date.now()),
      previousSection: normalizeSection(row.section),
      runs: agentRuns,
      queuedMessagesCount: row.queued_count,
      pendingApprovalsCount: row.pending_approvals,
      pendingClarification: row.pending_clarification === 1,
      providerFailure,
      executionFailure,
      resources,
      deliverables,
      hasCompletedWork: row.has_completed_work === 1,
      awaitingUserFeedback: row.awaiting_user_feedback === 1,
      snooze,
      manualSettlement,
    });

    return {
      id: row.id,
      parentThreadId: row.parent_thread_id,
      userId: row.user_id,
      title: row.title,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
      model: row.model,
      effort: row.effort,
      lifecycle,
      messages,
      timeline,
      runs,
      queuedCommands,
      approvals,
      resources,
      deliverables,
      snooze,
      manualSettlement,
      providerFailure,
      executionFailure,
      tokenUsage: {
        inputTokens: row.input_tokens,
        cachedInputTokens: row.cached_input_tokens,
        outputTokens: row.output_tokens,
      },
    };
  },
});

export interface MachineView {
  readonly id: string;
  readonly name: string;
  readonly status: MachineStatus;
  readonly arch: CpuArch;
  readonly maxConcurrent: number;
  readonly activeLeases: number;
  readonly runtimeVersion: string;
  readonly createdAtMs: number;
  readonly lastVerifiedAtMs: number | null;
}

/** Settings → Compute: registered user-owned machines (no secrets are ever replicated). */
export const getMachines = defineQuery<Record<string, never>, MachineView[]>({
  name: "getMachines",
  tables: ["machines"],
  run(sql) {
    return sql
      .exec<{
        id: string;
        name: string;
        status: MachineStatus;
        arch: CpuArch;
        max_concurrent: number;
        active_leases: number;
        runtime_version: string;
        created_at_ms: number;
        last_verified_at_ms: number | null;
      }>("SELECT * FROM machines ORDER BY created_at_ms DESC")
      .toArray()
      .map((m) => ({
        id: m.id,
        name: m.name,
        status: m.status,
        arch: m.arch,
        maxConcurrent: m.max_concurrent,
        activeLeases: m.active_leases,
        runtimeVersion: m.runtime_version,
        createdAtMs: m.created_at_ms,
        lastVerifiedAtMs: m.last_verified_at_ms,
      }));
  },
});

/** Whether a thread has a logical sandbox yet (never allocates one). */
export const getThreadSandbox = defineQuery<
  { threadId: string | null },
  { id: string; status: string; lastCheckpointAtMs: number | null } | null
>({
  name: "getThreadSandbox",
  tables: ["sandboxes"],
  run(sql, params) {
    if (!params.threadId) return null;
    const row = sql
      .exec<{ id: string; status: string; last_checkpoint_at_ms: number | null }>(
        "SELECT id, status, last_checkpoint_at_ms FROM sandboxes WHERE thread_id = ?",
        params.threadId,
      )
      .toArray()[0];
    return row
      ? { id: row.id, status: row.status, lastCheckpointAtMs: row.last_checkpoint_at_ms }
      : null;
  },
});
