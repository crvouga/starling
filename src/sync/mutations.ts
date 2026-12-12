import { z } from "zod";
import { DEFAULT_WORKERS_AI_MODEL } from "../domain/ai-config.ts";
import { MAX_MONTHLY_BUDGET_USD, MIN_MONTHLY_BUDGET_USD } from "../domain/cost.ts";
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
import {
  AttachResourceInput, RemoveResourceInput, SetResourceRoleInput, UpdateResourceInput,
  type ResourceMutation,
} from "../domain/resource-actions.ts";
import { upsertResourceAssociation, type ResourceAssociation } from "../domain/resources.ts";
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
 * Deterministic lifecycle recomputation. Reads ONLY user-source tables (`threads`, `resources`,
 * `deliverables`), so it runs identically inside the User Durable Object's transactions and in
 * the browser replica's optimistic mutations. The agent's latest run is mirrored onto the thread
 * row by the Thread DO (`report_state`), keeping lifecycle derivation one relational transaction.
 */
export function recomputeThreadLifecycleInSql(
  sql: SqlStoragePort,
  threadId: string,
  nowMs: number,
): void {
  const row = sql
    .exec<{
      section: string;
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
      queued_count: number;
      pending_approvals: number;
      updated_at_ms: number;
    }>(
      `SELECT section, snooze_json, manual_settlement_json, provider_failure_json, execution_failure_json,
              has_completed_work, awaiting_user_feedback, pending_clarification, agent_run_id,
              agent_run_status, agent_error_code, agent_error_message, queued_count, pending_approvals,
              updated_at_ms
       FROM threads WHERE id = ?`,
      threadId,
    )
    .toArray()[0];
  if (!row) return;

  const runs: AgentRunSummary[] =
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
    row.pending_approvals > 0 ? 1 : 0,
    hasActiveAgent,
    snoozedUntilMs,
    threadId,
  );
}

export function upsertResourceRowInSql(
  sql: SqlStoragePort,
  threadId: string,
  resource: ResourceAssociation,
  preserveExisting = false,
): void {
  sql.exec(
    `INSERT OR ${preserveExisting ? "IGNORE" : "REPLACE"} INTO resources (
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

/** Pure parse of a user's message into its normalized, redacted text, directives and resources. */
export function interpretUserMessage(params: {
  text: string;
  effort: "low" | "medium" | "high" | "xhigh";
  model: string;
  nowMs: number;
}): {
  safeText: string;
  effort: "low" | "medium" | "high" | "xhigh";
  model: string;
  mentionResources: ResourceAssociation[];
  titleCandidate: string;
} {
  const safeText = redactSecrets(params.text.trim());
  const directives = parseMessageMentions(safeText);
  const mentionResources = buildResourcesFromMentions({ parsed: directives, nowMs: params.nowMs });
  const firstLine = safeText.split("\n").find((line) => line.trim().length > 0) ?? "";
  const titleSource = stripMessageMentions(firstLine) || firstLine.trim();
  return {
    safeText,
    effort: directives.effort ?? params.effort,
    model: directives.model ?? params.model,
    mentionResources,
    titleCandidate: titleSource.slice(0, 72),
  };
}

export const createThreadMutation = defineMutation({
  name: "createThread",
  source: "user",
  tables: ["threads"],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
    parentThreadId: z.string().max(128).nullable().optional(),
    title: z.string().max(120).optional(),
    effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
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
        agent_runs, agent_steps, input_tokens, cached_input_tokens, output_tokens,
        sandbox_active_seconds, own_machine_sandbox_seconds, r2_storage_bytes, r2_ops, estimated_ai_usd,
        created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 'attention', 'awaiting_user_feedback', 'Ready for your next instruction', 0, 0, 0, NULL, NULL, NULL, NULL, NULL, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ?, ?)`,
      input.threadId,
      input.parentThreadId ?? null,
      ctx.userId,
      title,
      model,
      effort,
      ctx.nowMs,
      ctx.nowMs,
    );
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

export const sendMessageMutation = defineMutation({
  name: "sendMessage",
  source: "thread",
  tables: ["threads", "messages", "runs", "resources", "queued_commands"],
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
  /** Client-side preview only. The Thread DO is authoritative for conversation rows. */
  optimistic(sql, input, ctx) {
    const existing = sql
      .exec<{
        model: string;
        effort: "low" | "medium" | "high" | "xhigh";
        title: string;
        agent_run_status: string | null;
        queued_count: number;
      }>(
        "SELECT model, effort, title, agent_run_status, queued_count FROM threads WHERE id = ?",
        input.threadId,
      )
      .toArray()[0];
    if (!existing) return;
    const parsed = interpretUserMessage({
      text: input.text,
      effort: input.effort ?? existing.effort,
      model: existing.model,
      nowMs: ctx.nowMs,
    });
    for (const res of parsed.mentionResources) upsertResourceRowInSql(sql, input.threadId, res, true);
    const active =
      existing.agent_run_status === "running" ||
      existing.agent_run_status === "queued" ||
      existing.agent_run_status === "waiting_approval";
    const runId = input.runId ?? `run_${ctx.mutationId}`;
    sql.exec(
      `INSERT OR REPLACE INTO messages (
        id, thread_id, seq, role, text, run_id, streaming, attachments_json, inline_resource_ids_json, created_at_ms, origin
      ) VALUES (?, ?, ?, 'user', ?, ?, 0, ?, ?, ?, 'user')`,
      input.messageId,
      input.threadId,
      nextSeq(sql, "messages", input.threadId),
      parsed.safeText,
      active || input.mode === "queue" ? null : runId,
      input.attachments ? JSON.stringify(input.attachments) : null,
      parsed.mentionResources.length > 0
        ? JSON.stringify(parsed.mentionResources.map((r) => r.id))
        : null,
      ctx.nowMs,
    );
    const nextTitle =
      existing.title === "New thread" && parsed.titleCandidate.length > 0
        ? parsed.titleCandidate
        : existing.title;
    if (active || input.mode === "queue") {
      sql.exec(
        `INSERT OR REPLACE INTO queued_commands (
          id, thread_id, seq, command_id, text, effort, attachments_json, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        input.queuedId ?? `qcmd_${input.messageId}`,
        input.threadId,
        nextSeq(sql, "queued_commands", input.threadId),
        ctx.mutationId,
        parsed.safeText,
        parsed.effort,
        JSON.stringify(input.attachments ?? []),
        ctx.nowMs,
      );
      sql.exec(
        "UPDATE threads SET title = ?, queued_count = queued_count + 1, updated_at_ms = ? WHERE id = ?",
        nextTitle,
        ctx.nowMs,
        input.threadId,
      );
    } else {
      sql.exec(
        `INSERT OR REPLACE INTO runs (
          id, thread_id, seq, status, error_code, error_message, started_at_ms, updated_at_ms, completed_at_ms
        ) VALUES (?, ?, ?, 'running', NULL, NULL, ?, ?, NULL)`,
        runId,
        input.threadId,
        nextSeq(sql, "runs", input.threadId),
        ctx.nowMs,
        ctx.nowMs,
      );
      sql.exec(
        `UPDATE threads SET title = ?, model = ?, effort = ?, agent_run_id = ?, agent_run_status = 'running',
           awaiting_user_feedback = 0, pending_clarification = 0, snooze_json = NULL,
           manual_settlement_json = NULL, provider_failure_json = NULL, updated_at_ms = ? WHERE id = ?`,
        nextTitle,
        parsed.model,
        parsed.effort,
        runId,
        ctx.nowMs,
        input.threadId,
      );
    }
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

export const interruptRunMutation = defineMutation({
  name: "interruptRun",
  source: "thread",
  tables: ["threads", "runs"],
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
      "UPDATE threads SET agent_run_status = 'cancelled', awaiting_user_feedback = 1, updated_at_ms = ? WHERE id = ? AND agent_run_status IN ('running', 'queued', 'waiting_approval')",
      ctx.nowMs,
      input.threadId,
    );
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

/**
 * The transcript row written in the same transaction as a queued command (sendMessage inserts the user
 * message immediately and queues the run). Same text, same timestamp; the latest one wins.
 */
export function findQueuedMessageId(
  sql: SqlStoragePort,
  threadId: string,
  queued: { readonly text: string; readonly created_at_ms: number },
): string | null {
  return (
    sql
      .exec<{ id: string }>(
        `SELECT id FROM messages
          WHERE thread_id = ? AND role = 'user' AND text = ? AND created_at_ms = ?
          ORDER BY seq DESC LIMIT 1`,
        threadId,
        queued.text,
        queued.created_at_ms,
      )
      .toArray()[0]?.id ?? null
  );
}

/**
 * Asks the model for a fresh title from the conversation so far. The new title arrives as an
 * ordinary update to the thread's row once the model answers; nothing changes optimistically.
 */
export const regenerateThreadTitleMutation = defineMutation({
  name: "regenerateThreadTitle",
  source: "thread",
  tables: [],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
  }),
});

/** Removes a follow-up (and its transcript message) before the agent picks it up. */
export const cancelQueuedCommandMutation = defineMutation({
  name: "cancelQueuedCommand",
  source: "thread",
  tables: ["threads", "queued_commands", "messages"],
  inputSchema: z.object({
    threadId: z.string().min(1).max(128),
    queuedId: z.string().min(1).max(128),
  }),
  optimistic(sql, input, ctx) {
    const queued = sql
      .exec<{ text: string; created_at_ms: number }>(
        "SELECT text, created_at_ms FROM queued_commands WHERE id = ? AND thread_id = ?",
        input.queuedId,
        input.threadId,
      )
      .toArray()[0];
    if (!queued) return;
    const messageId = findQueuedMessageId(sql, input.threadId, queued);
    if (messageId) sql.exec("DELETE FROM messages WHERE id = ?", messageId);
    sql.exec("DELETE FROM queued_commands WHERE id = ? AND thread_id = ?", input.queuedId, input.threadId);
    sql.exec(
      "UPDATE threads SET queued_count = MAX(queued_count - 1, 0), updated_at_ms = ? WHERE id = ?",
      ctx.nowMs,
      input.threadId,
    );
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

export const resolveApprovalMutation = defineMutation({
  name: "resolveApproval",
  source: "thread",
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
    const next = input.decision === "approved" ? "running" : "cancelled";
    sql.exec(
      "UPDATE runs SET status = ?, updated_at_ms = ?, completed_at_ms = ? WHERE id = ? AND thread_id = ?",
      next,
      ctx.nowMs,
      input.decision === "denied" ? ctx.nowMs : null,
      row.run_id,
      input.threadId,
    );
    sql.exec(
      "UPDATE threads SET agent_run_status = ?, pending_approvals = MAX(0, pending_approvals - 1), updated_at_ms = ? WHERE id = ?",
      next,
      ctx.nowMs,
      input.threadId,
    );
    recomputeThreadLifecycleInSql(sql, input.threadId, ctx.nowMs);
  },
});

export const snoozeThreadMutation = defineMutation({
  name: "snoozeThread",
  source: "user",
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
  source: "user",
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
  source: "user",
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
  source: "user",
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

export class ResourceActionError extends Error {
  readonly code: "THREAD_NOT_FOUND" | "RESOURCE_NOT_FOUND";
  constructor(code: ResourceActionError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

/** One transaction path for optimistic sync, authoritative replay and agent operations. */
export function applyResourceMutationInSql(
  sql: SqlStoragePort,
  threadId: string,
  action: ResourceMutation,
  ctx: { userId: string; nowMs: number; sourceThreadId?: string },
): ResourceAssociation | undefined {
  const owns = (id: string) => sql.exec(
    "SELECT 1 FROM threads WHERE id = ? AND user_id = ? AND deleted_at_ms IS NULL",
    id, ctx.userId,
  ).toArray().length > 0;
  if (!owns(threadId) || (ctx.sourceThreadId !== undefined && ctx.sourceThreadId !== threadId && !owns(ctx.sourceThreadId))) {
    throw new ResourceActionError("THREAD_NOT_FOUND", "Unknown thread");
  }

  const id = action.kind === "associate" ? action.resource.id : action.resourceId;
  const row = sql.exec<Parameters<typeof mapResourceRow>[0]>(
    "SELECT * FROM resources WHERE thread_id = ? AND id = ?", threadId, id,
  ).toArray()[0];
  const current = row && mapResourceRow(row);
  if (/^(credential|sheets):/.test(id) && !(action.kind === "remove" && current?.state === "revoked")) {
    throw new ResourceActionError("RESOURCE_NOT_FOUND", "Manage access from the connected sheet.");
  }
  let next: ResourceAssociation | undefined;
  switch (action.kind) {
    case "associate": {
      // A repeated user reference must preserve observations and explicit edits.
      if (current && action.resource.source === "user") return current;
      const merged = upsertResourceAssociation(current ? [current] : [], action.resource);
      if (!merged.changed) return current;
      next = merged.resources[0]!;
      break;
    }
    case "update":
      if (!current) throw new ResourceActionError("RESOURCE_NOT_FOUND", "Unknown resource");
      next = {
        ...current,
        displayName: action.displayName ?? current.displayName,
        subtitle: action.subtitle ?? current.subtitle,
        role: action.role ?? current.role,
        source: ctx.sourceThreadId === undefined ? "user" : current.source,
        version: Math.max(current.version + 1, ctx.nowMs),
      };
      break;
    case "remove":
      if (!current) return;
      sql.exec("DELETE FROM resources WHERE id = ? AND thread_id = ?", id, threadId);
      break;
  }
  if (next) upsertResourceRowInSql(sql, threadId, next);
  sql.exec("UPDATE threads SET updated_at_ms = ? WHERE id = ?", ctx.nowMs, threadId);
  recomputeThreadLifecycleInSql(sql, threadId, ctx.nowMs);
  return next;
}

/** Attach a reference without submitting a message or starting a run. */
export const attachResourceMutation = defineMutation({
  name: "attachResource",
  source: "user",
  tables: ["resources", "threads"],
  inputSchema: AttachResourceInput,
  optimistic(sql, input, ctx) {
    const parsed = parseMessageMentions(redactSecrets(input.reference));
    const resources = buildResourcesFromMentions({ parsed, nowMs: ctx.nowMs });
    if (resources.length !== 1 || parsed.mentions[0]?.raw !== input.reference) throw new Error("Check the resource reference");
    applyResourceMutationInSql(sql, input.threadId, { kind: "associate", resource: resources[0]! }, ctx);
  },
});

export const updateResourceMutation = defineMutation({
  name: "updateResource",
  source: "user",
  tables: ["resources", "threads"],
  inputSchema: UpdateResourceInput,
  optimistic(sql, { threadId, ...changes }, ctx) {
    applyResourceMutationInSql(sql, threadId, { kind: "update", ...changes }, ctx);
  },
});

/** Keep queued role-only mutations from earlier clients replayable. */
export const setResourceRoleMutation = defineMutation({
  name: "setResourceRole",
  source: "user",
  tables: ["resources", "threads"],
  inputSchema: SetResourceRoleInput,
  optimistic: updateResourceMutation.optimistic,
});

export const removeResourceMutation = defineMutation({
  name: "removeResource",
  source: "user",
  tables: ["resources", "threads"],
  inputSchema: RemoveResourceInput,
  optimistic(sql, input, ctx) {
    applyResourceMutationInSql(sql, input.threadId, { kind: "remove", resourceId: input.resourceId }, ctx);
  },
});

export const updatePreferencesMutation = defineMutation({
  name: "updatePreferences",
  source: "user",
  tables: ["user_profile"],
  inputSchema: z.object({
    theme: z.enum(["system", "light", "dark"]).optional(),
    defaultEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
    inactivityTimeoutMs: z.number().int().min(60_000).max(24 * 60 * 60 * 1_000).optional(),
    maxConcurrentSandboxes: z.number().int().min(1).max(10).optional(),
    monthlyBudgetUsd: z.number().min(MIN_MONTHLY_BUDGET_USD).max(MAX_MONTHLY_BUDGET_USD).optional(),
    issueAutomationRepos: z.array(z.string().max(140)).max(20).optional(),
    issueAutomationTrustedActors: z.array(z.string().max(80)).max(50).optional(),
    computePreference: z.enum(["automatic", "cloud_only", "own_machines_only"]).optional(),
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
    if (input.computePreference !== undefined) {
      sets.push("compute_preference = ?");
      args.push(input.computePreference);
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
  cancelQueuedCommand: cancelQueuedCommandMutation,
  regenerateThreadTitle: regenerateThreadTitleMutation,
  resolveApproval: resolveApprovalMutation,
  snoozeThread: snoozeThreadMutation,
  unsnoozeThread: unsnoozeThreadMutation,
  settleThread: settleThreadMutation,
  reactivateThread: reactivateThreadMutation,
  attachResource: attachResourceMutation,
  updateResource: updateResourceMutation,
  setResourceRole: setResourceRoleMutation,
  removeResource: removeResourceMutation,
  updatePreferences: updatePreferencesMutation,
} as const;

export type SyncMutationName = keyof typeof MUTATION_REGISTRY;

/**
 * Which Durable Object owns a mutation: the User DO (`user`) or the addressed thread's own object.
 * Pure routing, shared by the Worker and the local host so they can never disagree.
 */
export function mutationTarget(
  name: string,
  input: unknown,
): { readonly source: "user" } | { readonly source: "thread"; readonly threadId: string } {
  const def = (MUTATION_REGISTRY as Record<string, { source: "user" | "thread" } | undefined>)[name];
  if (!def) throw new Error(`Unknown mutation '${name}'`);
  if (def.source === "user") return { source: "user" };
  const threadId = (input as { threadId?: unknown } | null)?.threadId;
  if (typeof threadId !== "string" || threadId.length === 0) {
    throw new Error(`Mutation '${name}' must name a thread`);
  }
  return { source: "thread", threadId };
}
