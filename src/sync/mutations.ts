import { z } from "zod";
import { DEFAULT_WORKERS_AI_MODEL } from "../domain/ai-config.ts";
import {
  deriveThreadLifecycle,
  type AgentRunSummary,
  type ExecutionFailureState,
  type ManualSettlement,
  type ProviderFailureState,
  type SnoozeRule,
  type TrackedDeliverable,
} from "../domain/lifecycle.ts";
import {
  buildResourcesFromMentions,
  parseMessageMentions,
  stripMessageMentions,
} from "../domain/mentions.ts";
import type { ResourceAssociation } from "../domain/resources.ts";
import { redactSecrets } from "../domain/security.ts";
import type { SqlStoragePort } from "../worker/storage.ts";
import { defineMutation } from "./primitives.ts";
import { mapResourceRow } from "./queries.ts";
import { resourceRowId } from "./schema.ts";

const AttachmentSchema = z.object({
  kind: z.enum(["github_repo", "github_pr", "github_issue", "image", "file"]),
  label: z.string().min(1).max(200),
  resourceId: z.string().optional(),
  url: z.string().optional(),
  artifactKey: z.string().optional(),
  mimeType: z.string().optional(),
});

const SnoozeRuleSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("until_time"),
    wakeAtMs: z.number().int().positive(),
    reason: z.string().max(200).optional(),
  }),
  z.object({
    kind: z.literal("until_event"),
    eventTypes: z
      .array(
        z.enum([
          "ci_completed",
          "ci_failed",
          "pr_reviewed",
          "pr_merged",
          "agent_completed",
          "approval_requested",
          "resource_reopened",
          "any_resource_change",
        ]),
      )
      .min(1),
    resourceId: z.string().optional(),
    reason: z.string().max(200).optional(),
  }),
]);

export function nextSeq(sql: SqlStoragePort, table: string, threadId: string): number {
  const rows = sql
    .exec<{ m: number | null }>(`SELECT MAX(seq) AS m FROM ${table} WHERE thread_id = ?`, threadId)
    .toArray();
  return (rows[0]?.m ?? 0) + 1;
}

/**
 * Shared deterministic lifecycle recomputation executed inside BOTH:
 * - Client SQLite WASM optimistic mutations
 * - Authoritative server UserDO SQLite transactions
 */
export function recomputeThreadLifecycleInSql(
  sql: SqlStoragePort,
  threadId: string,
  nowMs: number,
): void {
  const rows = sql
    .exec<{
      section: string;
      snooze_json: string | null;
      manual_settlement_json: string | null;
      provider_failure_json: string | null;
      execution_failure_json: string | null;
      has_completed_work: number;
      awaiting_user_feedback: number;
      pending_clarification: number;
    }>("SELECT section, snooze_json, manual_settlement_json, provider_failure_json, execution_failure_json, has_completed_work, awaiting_user_feedback, pending_clarification FROM threads WHERE id = ?", threadId)
    .toArray();
  const row = rows[0];
  if (!row) return;

  const runs = sql
    .exec<{
      id: string;
      status: AgentRunSummary["status"];
      error_code: string | null;
      error_message: string | null;
      started_at_ms: number;
      updated_at_ms: number;
      completed_at_ms: number | null;
    }>("SELECT id, status, error_code, error_message, started_at_ms, updated_at_ms, completed_at_ms FROM runs WHERE thread_id = ? ORDER BY seq ASC", threadId)
    .toArray()
    .map((r) => ({
      id: r.id,
      status: r.status,
      errorCode: r.error_code ?? undefined,
      errorMessage: r.error_message ?? undefined,
      startedAtMs: r.started_at_ms,
      updatedAtMs: r.updated_at_ms,
      completedAtMs: r.completed_at_ms ?? undefined,
    }));

  const queuedCount =
    sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM queued_commands WHERE thread_id = ?", threadId)
      .toArray()[0]?.c ?? 0;

  const pendingApprovalsCount =
    sql
      .exec<{ c: number }>(
        "SELECT COUNT(*) AS c FROM approvals WHERE thread_id = ? AND status = 'pending'",
        threadId,
      )
      .toArray()[0]?.c ?? 0;

  const resources = sql
    .exec<Parameters<typeof mapResourceRow>[0]>(
      "SELECT * FROM resources WHERE thread_id = ?",
      threadId,
    )
    .toArray()
    .map(mapResourceRow);

  const deliverables: TrackedDeliverable[] = sql
    .exec<{
      id: string;
      label: string;
      status: TrackedDeliverable["status"];
    }>("SELECT id, label, status FROM deliverables WHERE thread_id = ?", threadId)
    .toArray()
    .map((d) => ({
      id: d.id,
      title: d.label,
      status: d.status,
    }));

  const snooze = row.snooze_json ? (JSON.parse(row.snooze_json) as SnoozeRule) : null;
  const manualSettlement = row.manual_settlement_json
    ? (JSON.parse(row.manual_settlement_json) as ManualSettlement)
    : null;
  const providerFailure = row.provider_failure_json
    ? (JSON.parse(row.provider_failure_json) as ProviderFailureState)
    : null;
  const executionFailure = row.execution_failure_json
    ? (JSON.parse(row.execution_failure_json) as ExecutionFailureState)
    : null;

  const prevSection = (row.section === "ready" ? "attention" : row.section) as
    | "attention"
    | "working"
    | "snoozed"
    | "settled";

  const decision = deriveThreadLifecycle({
    nowMs,
    previousSection: prevSection,
    runs,
    queuedMessagesCount: queuedCount,
    pendingApprovalsCount,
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

  const blockingCount = resources.filter(
    (r) => r.role === "blocking" && r.resolution !== "resolved",
  ).length;
  const hasActiveAgent = runs.some((r) => r.status === "running" || r.status === "queued") ? 1 : 0;
  const snoozedUntilMs =
    decision.section === "snoozed" && snooze?.kind === "until_time" ? snooze.wakeAtMs : null;

  sql.exec(
    `UPDATE threads SET
      section = ?,
      reason_code = ?,
      status_label = ?,
      blocking_count = ?,
      has_pending_approval = ?,
      has_active_agent = ?,
      snoozed_until_ms = ?
     WHERE id = ?`,
    decision.section,
    decision.reasonCode,
    decision.reason,
    blockingCount,
    pendingApprovalsCount > 0 ? 1 : 0,
    hasActiveAgent,
    snoozedUntilMs,
    threadId,
  );
}

export function upsertResourceRowInSql(
  sql: SqlStoragePort,
  threadId: string,
  resource: ResourceAssociation,
): void {
  sql.exec(
    `INSERT OR REPLACE INTO resources (
      row_id, id, thread_id, type, display_name, subtitle, state, resolution, role, source,
      url, available_actions_json, metadata_json, last_synced_at_ms, stale_after_ms, version, last_delivery_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    resourceRowId(threadId, resource.id),
    resource.id,
    threadId,
    resource.type,
    resource.displayName,
    resource.subtitle,
    resource.state,
    resource.resolution,
    resource.role,
    resource.source,
    resource.url ?? null,
    JSON.stringify(resource.availableActions),
    JSON.stringify(resource.metadata),
    resource.lastSyncedAtMs,
    resource.staleAfterMs,
    resource.version,
    resource.lastDeliveryId ?? null,
  );
}

function applyMentionResourcesAndMessage(
  sql: SqlStoragePort,
  params: {
    threadId: string;
    messageId: string;
    runId?: string;
    queuedId?: string;
    commandId: string;
    text: string;
    effort: "low" | "medium" | "high" | "xhigh";
    mode: "send" | "queue" | "steer";
    attachments?: readonly z.infer<typeof AttachmentSchema>[];
    model: string;
    nowMs: number;
  },
): { action: "started_run" | "queued" | "steered"; runId?: string } {
  const safeText = redactSecrets(params.text.trim());
  const directives = parseMessageMentions(safeText);
  const effort = directives.effort ?? params.effort;
  const model = directives.model ?? params.model;

  const mentionResources = buildResourcesFromMentions({
    parsed: directives,
    nowMs: params.nowMs,
  });
  for (const res of mentionResources) {
    upsertResourceRowInSql(sql, params.threadId, res);
  }

  const currentMeta = sql
    .exec<{ title: string }>("SELECT title FROM threads WHERE id = ?", params.threadId)
    .toArray()[0];
  const titleSource = stripMessageMentions(safeText) || safeText;
  const nextTitle =
    currentMeta && currentMeta.title === "New thread" && titleSource.length > 0
      ? titleSource.split("\n")[0]!.slice(0, 72)
      : (currentMeta?.title ?? "New thread");

  sql.exec(
    `UPDATE threads SET
      title = ?,
      model = ?,
      effort = ?,
      updated_at_ms = ?,
      awaiting_user_feedback = 0,
      pending_clarification = 0,
      snooze_json = NULL,
      manual_settlement_json = NULL,
      provider_failure_json = NULL
     WHERE id = ?`,
    nextTitle,
    model,
    effort,
    params.nowMs,
    params.threadId,
  );

  const msgSeq = nextSeq(sql, "messages", params.threadId);
  sql.exec(
    `INSERT OR REPLACE INTO messages (
      id, thread_id, seq, role, text, run_id, streaming, attachments_json, inline_resource_ids_json, created_at_ms
    ) VALUES (?, ?, ?, 'user', ?, NULL, 0, ?, ?, ?)`,
    params.messageId,
    params.threadId,
    msgSeq,
    safeText,
    params.attachments ? JSON.stringify(params.attachments) : null,
    mentionResources.length > 0 ? JSON.stringify(mentionResources.map((r) => r.id)) : null,
    params.nowMs,
  );

  const activeRun = sql
    .exec<{ id: string }>(
      "SELECT id FROM runs WHERE thread_id = ? AND status IN ('running', 'queued', 'waiting_approval') LIMIT 1",
      params.threadId,
    )
    .toArray()[0];

  let action: "started_run" | "queued" | "steered" = "started_run";
  let runId: string | undefined;

  if (activeRun && params.mode === "steer") {
    action = "steered";
    runId = activeRun.id;
    const tlSeq = nextSeq(sql, "timeline_items", params.threadId);
    sql.exec(
      `INSERT OR REPLACE INTO timeline_items (
        id, thread_id, seq, run_id, kind, title, status, summary, output, diff, file_path, resource_id, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, 'resource_event', 'Steered active turn', 'completed', ?, NULL, NULL, NULL, NULL, ?, ?)`,
      `tl_steer_${params.messageId}`,
      params.threadId,
      tlSeq,
      activeRun.id,
      safeText.slice(0, 140),
      params.nowMs,
      params.nowMs,
    );
  } else if (activeRun || params.mode === "queue") {
    action = "queued";
    const qSeq = nextSeq(sql, "queued_commands", params.threadId);
    sql.exec(
      `INSERT OR REPLACE INTO queued_commands (
        id, thread_id, seq, command_id, text, effort, attachments_json, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      params.queuedId ?? `qcmd_${params.messageId}`,
      params.threadId,
      qSeq,
      params.commandId,
      safeText,
      effort,
      JSON.stringify(params.attachments ?? []),
      params.nowMs,
    );
  } else {
    runId = params.runId ?? `run_${params.messageId}`;
    const rSeq = nextSeq(sql, "runs", params.threadId);
    sql.exec(
      `INSERT OR REPLACE INTO runs (
        id, thread_id, seq, status, error_code, error_message, started_at_ms, updated_at_ms, completed_at_ms
      ) VALUES (?, ?, ?, 'running', NULL, NULL, ?, ?, NULL)`,
      runId,
      params.threadId,
      rSeq,
      params.nowMs,
      params.nowMs,
    );
  }

  recomputeThreadLifecycleInSql(sql, params.threadId, params.nowMs);
  return { action, runId };
}

export const createThreadMutation = defineMutation({
  name: "createThread",
  tables: ["threads", "messages", "runs", "resources", "timeline_items", "queued_commands"],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
    parentThreadId: z.string().max(128).nullable().optional(),
    title: z.string().max(120).optional(),
    initialMessage: z.string().max(50_000).optional(),
    messageId: z.string().min(1).max(128).optional(),
    runId: z.string().min(1).max(128).optional(),
    effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
    attachments: z.array(AttachmentSchema).optional(),
  }),
  optimistic(sql, input, ctx) {
    const model = ctx.defaultModel || DEFAULT_WORKERS_AI_MODEL;
    const effort = input.effort ?? "medium";
    const title = input.title?.trim() || "New thread";
    sql.exec(
      `INSERT OR IGNORE INTO threads (
        id, parent_thread_id, user_id, title, model, effort, section, reason_code, status_label,
        blocking_count, has_pending_approval, has_active_agent, snoozed_until_ms,
        snooze_json, manual_settlement_json, provider_failure_json, execution_failure_json,
        has_completed_work, awaiting_user_feedback, pending_clarification,
        input_tokens, cached_input_tokens, output_tokens, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 'attention', 'awaiting_user_feedback', 'Ready for your next instruction', 0, 0, 0, NULL, NULL, NULL, NULL, NULL, 0, 0, 0, 0, 0, 0, ?, ?)`,
      input.threadId,
      input.parentThreadId ?? null,
      ctx.userId,
      title,
      model,
      effort,
      ctx.nowMs,
      ctx.nowMs,
    );
    if (input.initialMessage && input.initialMessage.trim().length > 0) {
      applyMentionResourcesAndMessage(sql, {
        threadId: input.threadId,
        messageId: input.messageId ?? `msg_${ctx.mutationId}`,
        runId: input.runId ?? `run_${ctx.mutationId}`,
        commandId: ctx.mutationId,
        text: input.initialMessage,
        effort,
        mode: "send",
        attachments: input.attachments,
        model,
        nowMs: ctx.nowMs,
      });
    } else {
      recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
    }
  },
});

export const sendMessageMutation = defineMutation({
  name: "sendMessage",
  tables: ["threads", "messages", "runs", "resources", "timeline_items", "queued_commands"],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
    messageId: z.string().min(1).max(128),
    runId: z.string().min(1).max(128).optional(),
    queuedId: z.string().min(1).max(128).optional(),
    text: z.string().min(1).max(50_000),
    effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
    mode: z.enum(["send", "queue", "steer"]).optional(),
    attachments: z.array(AttachmentSchema).optional(),
  }),
  optimistic(sql, input, ctx) {
    const existing = sql
      .exec<{ model: string; effort: "low" | "medium" | "high" | "xhigh" }>(
        "SELECT model, effort FROM threads WHERE id = ?",
        input.threadId,
      )
      .toArray()[0];
    if (!existing) return;
    applyMentionResourcesAndMessage(sql, {
      threadId: input.threadId,
      messageId: input.messageId,
      runId: input.runId ?? `run_${ctx.mutationId}`,
      queuedId: input.queuedId ?? `qcmd_${ctx.mutationId}`,
      commandId: ctx.mutationId,
      text: input.text,
      effort: input.effort ?? existing.effort,
      mode: input.mode ?? "send",
      attachments: input.attachments,
      model: existing.model,
      nowMs: ctx.nowMs,
    });
  },
});

export const interruptRunMutation = defineMutation({
  name: "interruptRun",
  tables: ["threads", "runs", "timeline_items"],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
  }),
  optimistic(sql, input, ctx) {
    sql.exec(
      "UPDATE runs SET status = 'cancelled', updated_at_ms = ?, completed_at_ms = ? WHERE thread_id = ? AND status IN ('running', 'queued', 'waiting_approval')",
      ctx.nowMs,
      ctx.nowMs,
      input.threadId,
    );
    sql.exec(
      "UPDATE threads SET awaiting_user_feedback = 1, updated_at_ms = ? WHERE id = ?",
      ctx.nowMs,
      input.threadId,
    );
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

export const resolveApprovalMutation = defineMutation({
  name: "resolveApproval",
  tables: ["threads", "approvals", "runs"],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
    approvalId: z.string().min(1).max(128),
    decision: z.enum(["approved", "denied"]),
  }),
  optimistic(sql, input, ctx) {
    const row = sql
      .exec<{ run_id: string }>(
        "SELECT run_id FROM approvals WHERE id = ? AND thread_id = ?",
        input.approvalId,
        input.threadId,
      )
      .toArray()[0];
    if (!row) return;
    sql.exec(
      "UPDATE approvals SET status = ?, resolved_at_ms = ? WHERE id = ? AND thread_id = ?",
      input.decision,
      ctx.nowMs,
      input.approvalId,
      input.threadId,
    );
    sql.exec(
      "UPDATE runs SET status = ?, updated_at_ms = ?, completed_at_ms = ? WHERE id = ? AND thread_id = ?",
      input.decision === "approved" ? "running" : "cancelled",
      ctx.nowMs,
      input.decision === "denied" ? ctx.nowMs : null,
      row.run_id,
      input.threadId,
    );
    sql.exec("UPDATE threads SET updated_at_ms = ? WHERE id = ?", ctx.nowMs, input.threadId);
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

export const snoozeThreadMutation = defineMutation({
  name: "snoozeThread",
  tables: ["threads"],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
    rule: SnoozeRuleSchema,
  }),
  optimistic(sql, input, ctx) {
    const storedRule: SnoozeRule =
      input.rule.kind === "until_time"
        ? {
            kind: "until_time",
            wakeAtMs: input.rule.wakeAtMs,
            reason: input.rule.reason,
            createdAtMs: ctx.nowMs,
          }
        : {
            kind: "until_event",
            eventTypes: input.rule.eventTypes,
            resourceId: input.rule.resourceId,
            reason: input.rule.reason,
            createdAtMs: ctx.nowMs,
          };
    sql.exec(
      "UPDATE threads SET snooze_json = ?, updated_at_ms = ? WHERE id = ?",
      JSON.stringify(storedRule),
      ctx.nowMs,
      input.threadId,
    );
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

export const unsnoozeThreadMutation = defineMutation({
  name: "unsnoozeThread",
  tables: ["threads"],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
  }),
  optimistic(sql, input, ctx) {
    sql.exec(
      "UPDATE threads SET snooze_json = NULL, snoozed_until_ms = NULL, updated_at_ms = ? WHERE id = ?",
      ctx.nowMs,
      input.threadId,
    );
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

export const settleThreadMutation = defineMutation({
  name: "settleThread",
  tables: ["threads"],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
    acknowledgedObligations: z.array(z.string()),
    note: z.string().max(500).optional(),
  }),
  optimistic(sql, input, ctx) {
    const sortedAck = [...input.acknowledgedObligations].sort();
    const manual: ManualSettlement = {
      settledAtMs: ctx.nowMs,
      settledByUserId: ctx.userId,
      acknowledgedObligations: sortedAck,
      obligationFingerprint: sortedAck.join("|"),
      note: input.note,
    };
    sql.exec(
      "UPDATE threads SET manual_settlement_json = ?, snooze_json = NULL, awaiting_user_feedback = 0, updated_at_ms = ? WHERE id = ?",
      JSON.stringify(manual),
      ctx.nowMs,
      input.threadId,
    );
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

export const reactivateThreadMutation = defineMutation({
  name: "reactivateThread",
  tables: ["threads"],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
  }),
  optimistic(sql, input, ctx) {
    sql.exec(
      "UPDATE threads SET manual_settlement_json = NULL, awaiting_user_feedback = 1, updated_at_ms = ? WHERE id = ?",
      ctx.nowMs,
      input.threadId,
    );
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

export const setResourceRoleMutation = defineMutation({
  name: "setResourceRole",
  tables: ["resources", "threads"],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
    resourceId: z.string().min(1).max(512),
    role: z.enum(["blocking", "informational"]),
  }),
  optimistic(sql, input, ctx) {
    sql.exec(
      "UPDATE resources SET role = ?, source = 'user' WHERE id = ? AND thread_id = ?",
      input.role,
      input.resourceId,
      input.threadId,
    );
    sql.exec("UPDATE threads SET updated_at_ms = ? WHERE id = ?", ctx.nowMs, input.threadId);
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

export const removeResourceMutation = defineMutation({
  name: "removeResource",
  tables: ["resources", "threads"],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
    resourceId: z.string().min(1).max(512),
  }),
  optimistic(sql, input, ctx) {
    sql.exec(
      "DELETE FROM resources WHERE id = ? AND thread_id = ?",
      input.resourceId,
      input.threadId,
    );
    sql.exec("UPDATE threads SET updated_at_ms = ? WHERE id = ?", ctx.nowMs, input.threadId);
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

export const updatePreferencesMutation = defineMutation({
  name: "updatePreferences",
  tables: ["user_profile"],
  inputSchema: z.object({
    theme: z.enum(["system", "light", "dark"]).optional(),
    defaultEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
    inactivityTimeoutMs: z.number().int().min(60_000).max(24 * 60 * 60 * 1_000).optional(),
    maxConcurrentSandboxes: z.number().int().min(1).max(10).optional(),
    monthlyBudgetUsd: z.number().min(1).max(1000).optional(),
    issueAutomationRepos: z.array(z.string().max(140)).max(20).optional(),
    issueAutomationTrustedActors: z.array(z.string().max(80)).max(50).optional(),
  }),
  optimistic(sql, input, ctx) {
    const sets: string[] = ["updated_at_ms = ?"];
    const args: unknown[] = [ctx.nowMs];
    if (input.theme !== undefined) {
      sets.push("theme = ?");
      args.push(input.theme);
    }
    if (input.defaultEffort !== undefined) {
      sets.push("default_effort = ?");
      args.push(input.defaultEffort);
    }
    if (input.inactivityTimeoutMs !== undefined) {
      sets.push("inactivity_timeout_ms = ?");
      args.push(input.inactivityTimeoutMs);
    }
    if (input.maxConcurrentSandboxes !== undefined) {
      sets.push("max_concurrent_sandboxes = ?");
      args.push(input.maxConcurrentSandboxes);
    }
    if (input.monthlyBudgetUsd !== undefined) {
      sets.push("monthly_budget_usd = ?");
      args.push(input.monthlyBudgetUsd);
    }
    if (input.issueAutomationRepos !== undefined) {
      sets.push("issue_automation_repos_json = ?");
      args.push(JSON.stringify(input.issueAutomationRepos));
    }
    if (input.issueAutomationTrustedActors !== undefined) {
      sets.push("issue_automation_trusted_actors_json = ?");
      args.push(JSON.stringify(input.issueAutomationTrustedActors));
    }
    args.push(ctx.userId);
    sql.exec(`UPDATE user_profile SET ${sets.join(", ")} WHERE user_id = ?`, ...args);
  },
});

export const MUTATION_REGISTRY = {
  createThread: createThreadMutation,
  sendMessage: sendMessageMutation,
  interruptRun: interruptRunMutation,
  resolveApproval: resolveApprovalMutation,
  snoozeThread: snoozeThreadMutation,
  unsnoozeThread: unsnoozeThreadMutation,
  settleThread: settleThreadMutation,
  reactivateThread: reactivateThreadMutation,
  setResourceRole: setResourceRoleMutation,
  removeResource: removeResourceMutation,
  updatePreferences: updatePreferencesMutation,
} as const;

export type SyncMutationName = keyof typeof MUTATION_REGISTRY;
