import type { ModelEndpointView } from "../domain/model-endpoints.ts";
import { workspaceResources, type Resource } from "../domain/workspace.ts";
import { WORKERS_AI_RUN_LIMITS } from "../domain/ai-config.ts";
import {
  clampMonthlyBudgetUsd,
  CONTAINER_PROFILES,
  createEmptyUsageCounters,
  deriveBudgetStatus,
  estimateMonthlyCost,
  estimateR2UsageUsd,
  estimateSandboxSecondsUsd,
  estimateThreadCostBreakdown,
  MAX_MONTHLY_BUDGET_USD,
  roundUsd,
  type BudgetStatus,
  type CostBreakdown,
  type ModelUsageCounters,
  type UsageCounters,
} from "../domain/cost.ts";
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
import type { ProviderActionHint, ResourceAssociation, ResourceMetadata } from "../domain/resources.ts";
import type {
  ApprovalRequest,
  MessageAttachment,
  QueuedCommand,
  ThreadMessage,
  ThreadSnapshot,
  ThreadSummary,
  ThreadUsageMetrics,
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
  origin?: ThreadMessage["origin"] | null;
  from_thread_id?: string | null;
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
    availableActions: safeJsonParse<ProviderActionHint[]>(row.available_actions_json, []),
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
    origin: row.origin ?? undefined,
    fromThreadId: row.from_thread_id ?? undefined,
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
        monthlyBudgetUsd: clampMonthlyBudgetUsd(
          row.monthly_budget_usd ?? DEFAULT_USER_PREFERENCES.monthlyBudgetUsd,
          MAX_MONTHLY_BUDGET_USD,
        ),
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

function threadUsageFromRow(row: ThreadRow): ThreadUsageMetrics {
  const inputTokens = row.input_tokens ?? 0;
  const cachedInputTokens = row.cached_input_tokens ?? 0;
  const outputTokens = row.output_tokens ?? 0;
  const sandboxActiveSeconds = row.sandbox_active_seconds ?? 0;
  const ownMachineSandboxSeconds = row.own_machine_sandbox_seconds ?? 0;
  const r2StorageBytes = row.r2_storage_bytes ?? 0;
  const r2Ops = row.r2_ops ?? 0;
  const breakdown = estimateThreadCostBreakdown({
    inputTokens,
    cachedInputTokens,
    outputTokens,
    model: row.model,
    estimatedAiUsd: row.estimated_ai_usd ?? 0,
    sandboxActiveSeconds,
    r2StorageBytes,
    r2Ops,
  });
  return {
    agentRuns: row.agent_runs ?? 0,
    agentSteps: row.agent_steps ?? 0,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    sandboxActiveSeconds,
    ownMachineSandboxSeconds,
    r2StorageBytes,
    r2Ops,
    ...breakdown,
  };
}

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
             WHERE t.deleted_at_ms IS NULL AND (lower(t.title) LIKE ? OR lower(t.status_label) LIKE ?
               OR EXISTS (
                 SELECT 1 FROM resources r2
                 WHERE r2.thread_id = t.id AND lower(r2.display_name) LIKE ?
               ))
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
             FROM threads t WHERE t.deleted_at_ms IS NULL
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
        model: row.model,
        sandboxId: row.sandbox_id,
        usage: threadUsageFromRow(row),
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
      .exec<ThreadRow>("SELECT * FROM threads WHERE id = ? AND deleted_at_ms IS NULL", params.threadId)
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
      usage: threadUsageFromRow(row),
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

/** Settings → Models and the composer's model picker: the user's own endpoints (never their keys). */
export const getModelEndpoints = defineQuery<Record<string, never>, ModelEndpointView[]>({
  name: "getModelEndpoints",
  tables: ["model_endpoints"],
  run(sql) {
    return sql
      .exec<{
        id: string;
        name: string;
        base_url: string;
        models_json: string;
        context_window_tokens: number;
        has_api_key: number;
        last_checked_at_ms: number | null;
        last_check_status: string | null;
        last_check_message: string | null;
        created_at_ms: number;
        updated_at_ms: number;
      }>("SELECT * FROM model_endpoints ORDER BY created_at_ms, id")
      .toArray()
      .map((row) => ({
        id: row.id,
        name: row.name,
        baseUrl: row.base_url,
        models: safeJsonParse<string[]>(row.models_json, []).filter((m) => typeof m === "string"),
        contextWindowTokens: row.context_window_tokens,
        hasApiKey: row.has_api_key === 1,
        lastCheckedAtMs: row.last_checked_at_ms,
        lastCheckStatus:
          row.last_check_status === "ok" || row.last_check_status === "warning" || row.last_check_status === "failed"
            ? row.last_check_status
            : null,
        lastCheckMessage: row.last_check_message,
        createdAtMs: row.created_at_ms,
        updatedAtMs: row.updated_at_ms,
      }));
  },
});

export interface ThreadSandboxView {
  readonly id: string;
  readonly threadId: string;
  readonly status: string;
  readonly computeKind: "cloud" | "own_machine";
  readonly cloudActiveSeconds: number;
  readonly machineActiveSeconds: number;
  readonly checkpointBytes: number;
  readonly r2Ops: number;
  readonly activeSinceMs: number | null;
  readonly lastCheckpointAtMs: number | null;
  readonly estimatedUsd: number;
}

/** Whether a thread has a logical sandbox yet (never allocates one). */
export const getThreadSandbox = defineQuery<
  { threadId: string | null },
  ThreadSandboxView | null
>({
  name: "getThreadSandbox",
  tables: ["sandboxes"],
  run(sql, params) {
    if (!params.threadId) return null;
    const row = sql
      .exec<{
        id: string;
        thread_id: string;
        status: string;
        compute_kind: string;
        cloud_active_seconds: number;
        machine_active_seconds: number;
        checkpoint_bytes: number;
        r2_ops: number;
        active_since_ms: number | null;
        last_checkpoint_at_ms: number | null;
      }>("SELECT * FROM sandboxes WHERE thread_id = ?", params.threadId)
      .toArray()[0];
    if (!row) return null;
    const cloudSec = row.cloud_active_seconds ?? 0;
    const r2Bytes = row.checkpoint_bytes ?? 0;
    const r2Ops = row.r2_ops ?? 0;
    return {
      id: row.id,
      threadId: row.thread_id,
      status: row.status,
      computeKind: row.compute_kind === "own_machine" ? "own_machine" : "cloud",
      cloudActiveSeconds: cloudSec,
      machineActiveSeconds: row.machine_active_seconds ?? 0,
      checkpointBytes: r2Bytes,
      r2Ops,
      activeSinceMs: row.active_since_ms,
      lastCheckpointAtMs: row.last_checkpoint_at_ms,
      estimatedUsd: roundUsd(estimateSandboxSecondsUsd(cloudSec) + estimateR2UsageUsd(r2Bytes, r2Ops, 0)),
    };
  },
});

export interface SandboxUsageView extends ThreadSandboxView {
  readonly threadTitle: string;
  readonly updatedAtMs: number;
}

/** All sandboxes with metered compute duration, R2 checkpoints, and estimated USD cost. */
export const getAllSandboxes = defineQuery<Record<string, never>, SandboxUsageView[]>({
  name: "getAllSandboxes",
  tables: ["sandboxes", "threads"],
  run(sql) {
    return sql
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
        active_since_ms: number | null;
        last_checkpoint_at_ms: number | null;
        updated_at_ms: number;
      }>(
        `SELECT s.*, t.title AS thread_title
         FROM sandboxes s
         LEFT JOIN threads t ON t.id = s.thread_id
         ORDER BY s.updated_at_ms DESC`,
      )
      .toArray()
      .map((row) => {
        const cloudSec = row.cloud_active_seconds ?? 0;
        const r2Bytes = row.checkpoint_bytes ?? 0;
        const r2Ops = row.r2_ops ?? 0;
        return {
          id: row.id,
          threadId: row.thread_id,
          threadTitle: row.thread_title ?? "Thread",
          status: row.status,
          computeKind: row.compute_kind === "own_machine" ? "own_machine" : "cloud",
          cloudActiveSeconds: cloudSec,
          machineActiveSeconds: row.machine_active_seconds ?? 0,
          checkpointBytes: r2Bytes,
          r2Ops,
          activeSinceMs: row.active_since_ms,
          lastCheckpointAtMs: row.last_checkpoint_at_ms,
          updatedAtMs: row.updated_at_ms,
          estimatedUsd: roundUsd(
            estimateSandboxSecondsUsd(cloudSec) + estimateR2UsageUsd(r2Bytes, r2Ops, 0),
          ),
        };
      });
  },
});

interface UsageSummaryRow {
  period_key: string;
  worker_requests: number;
  do_requests: number;
  do_duration_gb_sec: number;
  do_sqlite_rows_written: number;
  do_sqlite_rows_read: number;
  sandbox_active_seconds: number;
  sandbox_active_vcpu_seconds: number;
  sandbox_memory_gib_seconds: number;
  sandbox_disk_gb_seconds: number;
  own_machine_sandbox_seconds: number;
  r2_storage_bytes: number;
  r2_class_a_ops: number;
  r2_class_b_ops: number;
  agent_runs: number;
  agent_steps: number;
  agent_input_tokens: number;
  agent_cached_input_tokens: number;
  agent_output_tokens: number;
  by_model_json: string;
  reserved_usd: number;
  active_cloud_sandboxes: number;
  active_own_machine_sandboxes: number;
  max_monthly_budget_usd: number;
  updated_at_ms: number;
}

export interface ClientUsageSummary {
  readonly periodKey: string;
  readonly counters: UsageCounters;
  readonly cost: CostBreakdown;
  readonly models: readonly ModelUsageCounters[];
  readonly reservedUsd: number;
  readonly committedUsd: number;
  readonly remainingBudgetUsd: number;
  readonly budgetUtilizationPct: number;
  readonly budgetStatus: BudgetStatus;
  readonly monthlyBudgetUsd: number;
  readonly maxMonthlyBudgetUsd: number;
  readonly activeCloudSandboxes: number;
  readonly activeOwnMachineSandboxes: number;
  readonly maxConcurrentSandboxes: number;
  readonly inactivityTimeoutMs: number;
  readonly limits: {
    readonly maxStepsPerRun: number;
    readonly maxTotalTokensPerRun: number;
    readonly maxOutputTokensPerStep: number;
  };
  readonly updatedAtMs: number;
}

/** Reactive monthly Cloudflare & agent cost/usage summary replicated straight to the browser SQLite DB. */
export const getUsageSummary = defineQuery<
  { periodKey?: string },
  ClientUsageSummary
>({
  name: "getUsageSummary",
  tables: ["usage_summary", "user_profile"],
  run(sql, params) {
    const periodKey = params.periodKey ?? new Date().toISOString().slice(0, 7);
    const row = sql
      .exec<UsageSummaryRow>("SELECT * FROM usage_summary WHERE period_key = ?", periodKey)
      .toArray()[0];
    const profileRow = sql
      .exec<{
        monthly_budget_usd: number;
        max_concurrent_sandboxes: number;
        inactivity_timeout_ms: number;
      }>("SELECT monthly_budget_usd, max_concurrent_sandboxes, inactivity_timeout_ms FROM user_profile LIMIT 1")
      .toArray()[0];

    const byModel = row
      ? safeJsonParse<Record<string, ModelUsageCounters>>(row.by_model_json, {})
      : {};
    const counters: UsageCounters = row
      ? {
          periodKey: row.period_key,
          workerRequests: row.worker_requests ?? 0,
          doRequests: row.do_requests ?? 0,
          doDurationGbSec: row.do_duration_gb_sec ?? 0,
          doSqliteRowsWritten: row.do_sqlite_rows_written ?? 0,
          doSqliteRowsRead: row.do_sqlite_rows_read ?? 0,
          sandboxActiveSeconds: row.sandbox_active_seconds ?? 0,
          sandboxActiveVCpuSeconds: row.sandbox_active_vcpu_seconds ?? 0,
          sandboxMemoryGiBSeconds: row.sandbox_memory_gib_seconds ?? 0,
          sandboxDiskGbSeconds: row.sandbox_disk_gb_seconds ?? 0,
          ownMachineSandboxSeconds: row.own_machine_sandbox_seconds ?? 0,
          r2StorageBytes: row.r2_storage_bytes ?? 0,
          r2ClassAOps: row.r2_class_a_ops ?? 0,
          r2ClassBOps: row.r2_class_b_ops ?? 0,
          agentRuns: row.agent_runs ?? 0,
          agentSteps: row.agent_steps ?? 0,
          agentInputTokens: row.agent_input_tokens ?? 0,
          agentCachedInputTokens: row.agent_cached_input_tokens ?? 0,
          agentOutputTokens: row.agent_output_tokens ?? 0,
          byModel,
        }
      : createEmptyUsageCounters(periodKey);

    const cost = estimateMonthlyCost(counters, CONTAINER_PROFILES.basic, false);
    const maxMonthlyBudgetUsd = row?.max_monthly_budget_usd ?? MAX_MONTHLY_BUDGET_USD;
    const monthlyBudgetUsd = clampMonthlyBudgetUsd(
      profileRow?.monthly_budget_usd ?? DEFAULT_USER_PREFERENCES.monthlyBudgetUsd,
      maxMonthlyBudgetUsd,
    );
    const reservedUsd = roundUsd(row?.reserved_usd ?? 0);
    const committedUsd = roundUsd(cost.totalVariableUsd + reservedUsd);
    const budget = deriveBudgetStatus(committedUsd, monthlyBudgetUsd);
    const models = Object.values(byModel).sort((a, b) => b.estimatedUsd - a.estimatedUsd);

    return {
      periodKey,
      counters,
      cost,
      models,
      reservedUsd,
      committedUsd,
      remainingBudgetUsd: budget.remainingUsd,
      budgetUtilizationPct: budget.utilizationPct,
      budgetStatus: budget.status,
      monthlyBudgetUsd,
      maxMonthlyBudgetUsd,
      activeCloudSandboxes: row?.active_cloud_sandboxes ?? 0,
      activeOwnMachineSandboxes: row?.active_own_machine_sandboxes ?? 0,
      maxConcurrentSandboxes:
        profileRow?.max_concurrent_sandboxes ?? DEFAULT_USER_PREFERENCES.maxConcurrentSandboxes,
      inactivityTimeoutMs:
        profileRow?.inactivity_timeout_ms ?? DEFAULT_USER_PREFERENCES.inactivityTimeoutMs,
      limits: {
        maxStepsPerRun: WORKERS_AI_RUN_LIMITS.maxStepsPerRun,
        maxTotalTokensPerRun: WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun,
        maxOutputTokensPerStep: WORKERS_AI_RUN_LIMITS.maxOutputTokensPerStep,
      },
      updatedAtMs: row?.updated_at_ms ?? 0,
    };
  },
});

/** Both the replica and the agent use the same tenant-local projection. No second resource table. */
export const getWorkspaceResources = defineQuery<{threadId?:string | null; resourceId?:string}, Resource[]>({
  name:"getWorkspaceResources",
  tables:["user_profile","threads","resources"],
  run(sql,{threadId,resourceId}) {
    const owner = getProfile.run(sql,{});
    if (!owner) return [];
    const threads = sql.exec<ThreadRow>(
      `SELECT id,title,parent_thread_id,section,model,agent_run_status FROM threads
       WHERE user_id = ? AND deleted_at_ms IS NULL
       ORDER BY (id = ?) DESC, updated_at_ms DESC, id LIMIT 500`,owner.userId,threadId ?? ""
    ).toArray().map(r=>({id:r.id,title:r.title,parentThreadId:r.parent_thread_id,model:r.model,
      section:r.section,agentState:r.agent_run_status}));
    const attachments = sql.exec<ResourceRow>(
      `SELECT r.* FROM resources r JOIN threads t ON t.id = r.thread_id
       WHERE t.user_id = ? AND t.deleted_at_ms IS NULL
       ORDER BY (r.thread_id = ?) DESC, (r.id = ?) DESC, r.last_synced_at_ms DESC, r.id LIMIT 1000`,
      owner.userId,threadId ?? "", resourceId ?? ""
    ).toArray().map(r=>({threadId:r.thread_id,resource:mapResourceRow(r)}));
    return workspaceResources({owner,threads,attachments});
  },
});
