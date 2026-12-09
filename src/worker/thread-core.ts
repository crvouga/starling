import {
  deriveThreadLifecycle,
  evaluateSnoozeWake,
  type AgentRunSummary,
  type ExecutionFailureState,
  type ManualSettlement,
  type ProviderFailureState,
  type SnoozeRule,
  type SnoozeWakeEventType,
  type ThreadLifecycleDecision,
  type TrackedDeliverable,
} from "../domain/lifecycle.ts";
import {
  buildResourcesFromMentions,
  parseMessageMentions,
  stripMessageMentions,
} from "../domain/mentions.ts";
import {
  upsertResourceAssociation,
  type ResourceAssociation,
  type ResourceRole,
} from "../domain/resources.ts";
import { assertTenantOwnsResource, redactSecrets } from "../domain/security.ts";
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
  createRandomIdGenerator,
  systemClock,
  type Clock,
  type IdGenerator,
  type ReasoningEffort,
} from "../domain/types.ts";
import type { AgentEvent } from "../integrations/agent/port.ts";
import type { ParsedWebhookEffect } from "../integrations/github/webhooks.ts";
import type { SqlStoragePort } from "./storage.ts";

export interface ThreadBroadcastEvent {
  readonly type:
    | "snapshot_updated"
    | "message_delta"
    | "timeline_updated"
    | "lifecycle_changed"
    | "approval_requested";
  readonly threadId: string;
  readonly payload: unknown;
  readonly timestampMs: number;
}

export interface ThreadHooks {
  onSummaryChanged?: (summary: ThreadSummary, resourceIds: readonly string[]) => void | Promise<void>;
  onBroadcast?: (event: ThreadBroadcastEvent) => void;
  onScheduleAlarm?: (atMs: number) => void | Promise<void>;
}

interface StoredMetaRow {
  thread_id: string;
  parent_thread_id: string | null;
  user_id: string;
  title: string;
  model: string;
  effort: ReasoningEffort;
  created_at_ms: number;
  updated_at_ms: number;
  has_completed_work: number;
  awaiting_user_feedback: number;
  pending_clarification: number;
  previous_section: string | null;
  snooze_json: string | null;
  manual_settlement_json: string | null;
  provider_failure_json: string | null;
  execution_failure_json: string | null;
  rate_limits_json: string | null;
  input_tokens: number;
  output_tokens: number;
}

/**
 * Authoritative SQLite-backed Thread workflow engine (backing `ThreadDO`).
 * - Persists every state transition before performing external side effects.
 * - Deduplicates commands (`commandId`) and webhook deliveries (`deliveryId`).
 * - Derives thread lifecycle deterministically from authoritative state (zero LLM).
 * - Never starts sandbox compute merely to read history or browse threads.
 */
export class ThreadCore {
  readonly #sql: SqlStoragePort;
  readonly #clock: Clock;
  readonly #ids: IdGenerator;
  readonly #hooks: ThreadHooks;

  constructor(
    sql: SqlStoragePort,
    options?: { clock?: Clock; ids?: IdGenerator; hooks?: ThreadHooks },
  ) {
    this.#sql = sql;
    this.#clock = options?.clock ?? systemClock;
    this.#ids = options?.ids ?? createRandomIdGenerator();
    this.#hooks = options?.hooks ?? {};
    this.#initSchema();
  }

  #initSchema(): void {
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS thread_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        thread_id TEXT NOT NULL,
        parent_thread_id TEXT,
        user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        model TEXT NOT NULL,
        effort TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        has_completed_work INTEGER NOT NULL DEFAULT 0,
        awaiting_user_feedback INTEGER NOT NULL DEFAULT 0,
        pending_clarification INTEGER NOT NULL DEFAULT 0,
        previous_section TEXT,
        snooze_json TEXT,
        manual_settlement_json TEXT,
        provider_failure_json TEXT,
        execution_failure_json TEXT,
        rate_limits_json TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS timeline_items (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS queued_commands (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS resources (
        id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deliverables (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS processed_commands (
        command_id TEXT PRIMARY KEY,
        result_json TEXT NOT NULL,
        processed_at_ms INTEGER NOT NULL
      );
    `);
  }

  exists(): boolean {
    return (
      this.#sql.exec<{ id: number }>("SELECT id FROM thread_meta WHERE id = 1").toArray().length >
      0
    );
  }

  create(params: {
    threadId: string;
    parentThreadId?: string | null;
    userId: string;
    title: string;
    model: string;
    effort: ReasoningEffort;
    initialResources?: readonly ResourceAssociation[];
  }): ThreadSnapshot {
    if (this.exists()) {
      const snap = this.getSnapshot(params.userId);
      return snap;
    }
    const nowMs = this.#clock.now();
    this.#sql.exec(
      `INSERT INTO thread_meta (
        id, thread_id, parent_thread_id, user_id, title, model, effort, created_at_ms, updated_at_ms
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params.threadId,
      params.parentThreadId ?? null,
      params.userId,
      params.title.trim() || "New thread",
      params.model,
      params.effort,
      nowMs,
      nowMs,
    );

    for (const resource of params.initialResources ?? []) {
      this.#sql.exec(
        "INSERT OR REPLACE INTO resources (id, payload_json) VALUES (?, ?)",
        resource.id,
        JSON.stringify(resource),
      );
    }

    return this.#reconcileAndPublish(params.userId);
  }

  getSnapshot(actorUserId: string): ThreadSnapshot {
    const meta = this.#requireMeta(actorUserId);
    const messages = this.#loadTable<ThreadMessage>("messages");
    const timeline = this.#loadTable<TimelineItem>("timeline_items");
    const runs = this.#loadTable<AgentRunSummary>("runs");
    const queuedCommands = this.#loadTable<QueuedCommand>("queued_commands");
    const approvals = this.#loadTable<ApprovalRequest>("approvals");
    const resources = this.#loadResources();
    const deliverables = this.#loadTable<TrackedDeliverable>("deliverables");

    const snooze = meta.snooze_json ? (JSON.parse(meta.snooze_json) as SnoozeRule) : null;
    const manualSettlement = meta.manual_settlement_json
      ? (JSON.parse(meta.manual_settlement_json) as ManualSettlement)
      : null;
    const providerFailure = meta.provider_failure_json
      ? (JSON.parse(meta.provider_failure_json) as ProviderFailureState)
      : null;
    const executionFailure = meta.execution_failure_json
      ? (JSON.parse(meta.execution_failure_json) as ExecutionFailureState)
      : null;
    const rateLimits = meta.rate_limits_json
      ? (JSON.parse(meta.rate_limits_json) as ThreadSnapshot["rateLimits"])
      : null;

    const pendingApprovalsCount = approvals.filter((a) => a.status === "pending").length;
    const rawPrev = meta.previous_section as string | null;
    const previousSection = (
      rawPrev === "ready" ? "attention" : rawPrev
    ) as ThreadLifecycleDecision["section"] | null;
    const lifecycle = deriveThreadLifecycle({
      nowMs: this.#clock.now(),
      previousSection: previousSection ?? undefined,
      runs,
      queuedMessagesCount: queuedCommands.length,
      pendingApprovalsCount,
      pendingClarification: meta.pending_clarification === 1,
      providerFailure,
      executionFailure,
      resources,
      deliverables,
      hasCompletedWork: meta.has_completed_work === 1,
      awaitingUserFeedback: meta.awaiting_user_feedback === 1,
      snooze,
      manualSettlement,
    });

    return {
      id: meta.thread_id,
      parentThreadId: meta.parent_thread_id ?? null,
      userId: meta.user_id,
      title: meta.title,
      createdAtMs: meta.created_at_ms,
      updatedAtMs: meta.updated_at_ms,
      model: meta.model,
      effort: meta.effort,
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
        inputTokens: meta.input_tokens,
        outputTokens: meta.output_tokens,
      },
      rateLimits,
    };
  }

  /**
   * Idempotent user message submission (agent command).
   * If an agent run is already active, queues the message unless `steer: true` is requested.
   * Persists all state transitions BEFORE external agent execution starts.
   */
  submitMessage(params: {
    actorUserId: string;
    commandId: string;
    text: string;
    model?: string;
    effort?: ReasoningEffort;
    attachments?: readonly MessageAttachment[];
    mode?: "send" | "queue" | "steer";
  }): {
    snapshot: ThreadSnapshot;
    action: "started_run" | "queued" | "steered" | "deduplicated";
    runId?: string;
    messageId: string;
  } {
    const meta = this.#requireMeta(params.actorUserId);

    // Idempotency guard against duplicate retries or reconnects.
    const existingCmd = this.#sql
      .exec<{ result_json: string }>(
        "SELECT result_json FROM processed_commands WHERE command_id = ?",
        params.commandId,
      )
      .toArray();
    if (existingCmd.length > 0) {
      const prior = JSON.parse(existingCmd[0]!.result_json) as {
        messageId: string;
        runId?: string;
      };
      return {
        snapshot: this.getSnapshot(params.actorUserId),
        action: "deduplicated",
        messageId: prior.messageId,
        runId: prior.runId,
      };
    }

    const nowMs = this.#clock.now();
    const safeText = redactSecrets(params.text.trim());
    const directives = parseMessageMentions(safeText);
    const model = directives.model ?? params.model ?? meta.model;
    const effort = directives.effort ?? params.effort ?? meta.effort;
    const messageId = this.#ids.next("msg");
    const runs = this.#loadTable<AgentRunSummary>("runs");
    const activeRun = runs.find(
      (r) => r.status === "running" || r.status === "queued" || r.status === "waiting_approval",
    );

    // Automatically associate agents, repositories, and files referenced via `@` mentions.
    const mentionResources = buildResourcesFromMentions({
      parsed: directives,
      activeModel: model,
      activeEffort: effort,
      nowMs,
    });
    if (mentionResources.length > 0) {
      let currentResources = this.#loadResources();
      for (const incoming of mentionResources) {
        const merged = upsertResourceAssociation(currentResources, incoming);
        if (merged.changed) {
          currentResources = merged.resources;
          const stored = currentResources.find((r) => r.id === incoming.id)!;
          this.#sql.exec(
            "INSERT OR REPLACE INTO resources (id, payload_json) VALUES (?, ?)",
            stored.id,
            JSON.stringify(stored),
          );
        }
      }
    }
    // Derive a clean title from the first message (stripping @kind:value resource directives).
    const titleSource = stripMessageMentions(safeText) || safeText;
    const nextTitle =
      meta.title === "New thread" && titleSource.length > 0
        ? titleSource.split("\n")[0]!.slice(0, 72)
        : meta.title;

    // Clear manual settlement, snooze, and clarification when user actively sends a message.
    this.#sql.exec(
      `UPDATE thread_meta SET
        title = ?,
        model = ?,
        effort = ?,
        updated_at_ms = ?,
        awaiting_user_feedback = 0,
        pending_clarification = 0,
        snooze_json = NULL,
        manual_settlement_json = NULL,
        provider_failure_json = NULL
      WHERE id = 1`,
      nextTitle,
      model,
      effort,
      nowMs,
    );

    const userMsg: ThreadMessage = {
      id: messageId,
      role: "user",
      text: safeText,
      createdAtMs: nowMs,
      attachments: params.attachments,
      inlineResourceIds:
        mentionResources.length > 0 ? mentionResources.map((r) => r.id) : undefined,
    };
    this.#insertOrdered("messages", messageId, userMsg);

    let action: "started_run" | "queued" | "steered" = "started_run";
    let runId: string | undefined;

    if (activeRun && params.mode === "steer") {
      action = "steered";
      runId = activeRun.id;
      const steerItem: TimelineItem = {
        id: this.#ids.next("tl"),
        runId: activeRun.id,
        kind: "resource_event",
        title: "Steered active turn",
        summary: safeText.slice(0, 140),
        status: "completed",
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      this.#insertOrdered("timeline_items", steerItem.id, steerItem);
    } else if (activeRun || params.mode === "queue") {
      action = "queued";
      const queued: QueuedCommand = {
        id: this.#ids.next("qcmd"),
        commandId: params.commandId,
        text: safeText,
        model,
        effort,
        attachments: params.attachments ?? [],
        createdAtMs: nowMs,
      };
      this.#insertOrdered("queued_commands", queued.id, queued);
    } else {
      runId = this.#ids.next("run");
      const newRun: AgentRunSummary = {
        id: runId,
        status: "running",
        startedAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      this.#insertOrdered("runs", runId, newRun);
    }

    this.#sql.exec(
      "INSERT INTO processed_commands (command_id, result_json, processed_at_ms) VALUES (?, ?, ?)",
      params.commandId,
      JSON.stringify({ messageId, runId }),
      nowMs,
    );

    const snapshot = this.#reconcileAndPublish(params.actorUserId);
    return { snapshot, action, runId, messageId };
  }

  interruptActiveRun(actorUserId: string): ThreadSnapshot {
    this.#requireMeta(actorUserId);
    const nowMs = this.#clock.now();
    const runs = this.#loadTable<AgentRunSummary>("runs");
    for (const run of runs) {
      if (run.status === "running" || run.status === "queued" || run.status === "waiting_approval") {
        const updated: AgentRunSummary = {
          ...run,
          status: "cancelled",
          updatedAtMs: nowMs,
        };
        this.#updateTablePayload("runs", run.id, updated);
      }
    }
    this.#sql.exec("DELETE FROM queued_commands");
    this.#sql.exec(
      "UPDATE thread_meta SET awaiting_user_feedback = 1, updated_at_ms = ? WHERE id = 1",
      nowMs,
    );
    return this.#reconcileAndPublish(actorUserId);
  }

  dequeueNextCommand(actorUserId: string): { command: QueuedCommand; runId: string } | null {
    this.#requireMeta(actorUserId);
    const queued = this.#loadTable<QueuedCommand>("queued_commands");
    if (queued.length === 0) return null;
    const next = queued[0]!;
    this.#sql.exec("DELETE FROM queued_commands WHERE id = ?", next.id);
    const nowMs = this.#clock.now();
    const runId = this.#ids.next("run");
    const run: AgentRunSummary = {
      id: runId,
      status: "running",
      startedAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    this.#insertOrdered("runs", runId, run);
    this.#reconcileAndPublish(actorUserId);
    return { command: next, runId };
  }

  recordAssistantMessage(params: {
    actorUserId: string;
    runId: string;
    text: string;
    streaming?: boolean;
    messageId?: string;
    inlineResourceIds?: readonly string[];
  }): { messageId: string; snapshot: ThreadSnapshot } {
    this.#requireMeta(params.actorUserId);
    const nowMs = this.#clock.now();
    const messageId = params.messageId ?? this.#ids.next("msg");
    const safeText = redactSecrets(params.text);
    const existing = this.#sql
      .exec<{ payload_json: string }>("SELECT payload_json FROM messages WHERE id = ?", messageId)
      .toArray();

    if (existing.length > 0) {
      const prev = JSON.parse(existing[0]!.payload_json) as ThreadMessage;
      const updated: ThreadMessage = {
        ...prev,
        text: safeText,
        streaming: params.streaming ?? false,
        inlineResourceIds: params.inlineResourceIds ?? prev.inlineResourceIds,
      };
      this.#updateTablePayload("messages", messageId, updated);
    } else {
      const msg: ThreadMessage = {
        id: messageId,
        role: "assistant",
        text: safeText,
        createdAtMs: nowMs,
        runId: params.runId,
        streaming: params.streaming ?? false,
        inlineResourceIds: params.inlineResourceIds,
      };
      this.#insertOrdered("messages", messageId, msg);
    }

    this.#sql.exec("UPDATE thread_meta SET updated_at_ms = ? WHERE id = 1", nowMs);
    const snapshot = this.#reconcileAndPublish(params.actorUserId);
    return { messageId, snapshot };
  }

  upsertTimelineItem(actorUserId: string, item: TimelineItem): ThreadSnapshot {
    this.#requireMeta(actorUserId);
    const sanitized: TimelineItem = {
      ...item,
      output: item.output ? redactSecrets(item.output) : undefined,
      summary: item.summary ? redactSecrets(item.summary) : undefined,
    };
    const existing = this.#sql
      .exec<{ id: string }>("SELECT id FROM timeline_items WHERE id = ?", sanitized.id)
      .toArray();
    if (existing.length > 0) {
      this.#updateTablePayload("timeline_items", sanitized.id, sanitized);
    } else {
      this.#insertOrdered("timeline_items", sanitized.id, sanitized);
    }
    this.#sql.exec("UPDATE thread_meta SET updated_at_ms = ? WHERE id = 1", this.#clock.now());
    return this.#reconcileAndPublish(actorUserId);
  }

  requestApproval(
    actorUserId: string,
    request: Omit<ApprovalRequest, "status" | "createdAtMs">,
  ): ThreadSnapshot {
    this.#requireMeta(actorUserId);
    const nowMs = this.#clock.now();
    const approval: ApprovalRequest = {
      ...request,
      status: "pending",
      createdAtMs: nowMs,
    };
    this.#insertOrdered("approvals", approval.id, approval);

    // Move run to waiting_approval.
    const runs = this.#loadTable<AgentRunSummary>("runs");
    const run = runs.find((r) => r.id === request.runId);
    if (run) {
      this.#updateTablePayload("runs", run.id, {
        ...run,
        status: "waiting_approval",
        updatedAtMs: nowMs,
      });
    }

    // Wake snooze if listening for approvals.
    this.#maybeWakeSnooze("approval_requested", undefined, nowMs);

    const snapshot = this.#reconcileAndPublish(actorUserId);
    this.#hooks.onBroadcast?.({
      type: "approval_requested",
      threadId: snapshot.id,
      payload: approval,
      timestampMs: nowMs,
    });
    return snapshot;
  }

  resolveApproval(params: {
    actorUserId: string;
    approvalId: string;
    decision: "approved" | "denied";
  }): ThreadSnapshot {
    this.#requireMeta(params.actorUserId);
    const nowMs = this.#clock.now();
    const rows = this.#sql
      .exec<{ payload_json: string }>(
        "SELECT payload_json FROM approvals WHERE id = ?",
        params.approvalId,
      )
      .toArray();
    if (rows.length === 0) throw new Error(`Approval '${params.approvalId}' not found`);
    const prev = JSON.parse(rows[0]!.payload_json) as ApprovalRequest;
    const updated: ApprovalRequest = {
      ...prev,
      status: params.decision,
      resolvedAtMs: nowMs,
    };
    this.#updateTablePayload("approvals", prev.id, updated);

    const runs = this.#loadTable<AgentRunSummary>("runs");
    const run = runs.find((r) => r.id === prev.runId);
    if (run && run.status === "waiting_approval") {
      this.#updateTablePayload("runs", run.id, {
        ...run,
        status: params.decision === "approved" ? "running" : "cancelled",
        updatedAtMs: nowMs,
      });
    }
    this.#sql.exec("UPDATE thread_meta SET updated_at_ms = ? WHERE id = 1", nowMs);
    return this.#reconcileAndPublish(params.actorUserId);
  }

  completeRun(params: {
    actorUserId: string;
    runId: string;
    status: "completed" | "failed" | "cancelled";
    awaitingUserFeedback?: boolean;
    errorCode?: string;
    errorMessage?: string;
  }): ThreadSnapshot {
    this.#requireMeta(params.actorUserId);
    const nowMs = this.#clock.now();
    const runs = this.#loadTable<AgentRunSummary>("runs");
    const run = runs.find((r) => r.id === params.runId);
    if (run) {
      this.#updateTablePayload("runs", run.id, {
        ...run,
        status: params.status,
        errorCode: params.errorCode,
        errorMessage: params.errorMessage,
        updatedAtMs: nowMs,
      });
    }

    const completedFlag = params.status === "completed" ? 1 : 0;
    const feedbackFlag = params.awaitingUserFeedback ? 1 : 0;
    this.#sql.exec(
      `UPDATE thread_meta SET
        has_completed_work = MAX(has_completed_work, ?),
        awaiting_user_feedback = ?,
        updated_at_ms = ?
      WHERE id = 1`,
      completedFlag,
      feedbackFlag,
      nowMs,
    );

    if (params.status === "completed") {
      this.#maybeWakeSnooze("agent_completed", undefined, nowMs);
    }

    return this.#reconcileAndPublish(params.actorUserId);
  }

  applyAgentEvent(actorUserId: string, runId: string, event: AgentEvent): ThreadSnapshot {
    this.#requireMeta(actorUserId);
    const nowMs = this.#clock.now();

    switch (event.type) {
      case "message_delta": {
        const msgId = `assistant_${runId}_${event.itemId || "main"}`;
        const rows = this.#sql
          .exec<{ payload_json: string }>("SELECT payload_json FROM messages WHERE id = ?", msgId)
          .toArray();
        const prevText =
          rows.length > 0 ? (JSON.parse(rows[0]!.payload_json) as ThreadMessage).text : "";
        this.recordAssistantMessage({
          actorUserId,
          runId,
          messageId: msgId,
          text: prevText + event.delta,
          streaming: true,
        });
        this.#hooks.onBroadcast?.({
          type: "message_delta",
          threadId: this.#requireMeta(actorUserId).thread_id,
          payload: { messageId: msgId, delta: redactSecrets(event.delta) },
          timestampMs: nowMs,
        });
        return this.getSnapshot(actorUserId);
      }

      case "reasoning_delta": {
        const tlId = `reasoning_${runId}_${event.itemId || "main"}`;
        const prev = this.#findTimeline(tlId);
        return this.upsertTimelineItem(actorUserId, {
          id: tlId,
          runId,
          kind: "reasoning",
          title: "Reasoning",
          status: "running",
          output: (prev?.output ?? "") + event.delta,
          createdAtMs: prev?.createdAtMs ?? nowMs,
          updatedAtMs: nowMs,
        });
      }

      case "command_output_delta": {
        const tlId = `cmd_${runId}_${event.itemId || "main"}`;
        const prev = this.#findTimeline(tlId);
        return this.upsertTimelineItem(actorUserId, {
          id: tlId,
          runId,
          kind: "command_execution",
          title: event.command ?? prev?.title ?? "Command execution",
          status: "running",
          output: (prev?.output ?? "") + event.delta,
          createdAtMs: prev?.createdAtMs ?? nowMs,
          updatedAtMs: nowMs,
        });
      }

      case "file_change_delta":
      case "turn_diff_updated": {
        const tlId = `diff_${runId}`;
        const prev = this.#findTimeline(tlId);
        return this.upsertTimelineItem(actorUserId, {
          id: tlId,
          runId,
          kind: "file_change",
          title: "File changes",
          status: "completed",
          diff: event.diff,
          createdAtMs: prev?.createdAtMs ?? nowMs,
          updatedAtMs: nowMs,
        });
      }

      case "approval_requested": {
        return this.requestApproval(actorUserId, {
          id: `apr_${String(event.requestId)}`,
          runId,
          kind:
            event.kind === "file_change"
              ? "file_change"
              : event.kind === "command_execution"
                ? "command_execution"
                : "destructive_action",
          title: event.title,
          description: event.description,
          command: event.command,
          filePaths: event.filePaths,
        });
      }

      case "token_usage_updated": {
        this.#sql.exec(
          "UPDATE thread_meta SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, updated_at_ms = ? WHERE id = 1",
          event.inputTokens,
          event.outputTokens,
          nowMs,
        );
        return this.#reconcileAndPublish(actorUserId);
      }

      case "rate_limits_updated": {
        this.#sql.exec(
          "UPDATE thread_meta SET rate_limits_json = ?, updated_at_ms = ? WHERE id = 1",
          JSON.stringify({
            primaryUsedPercent: event.primaryUsedPercent,
            resetAtMs: event.resetAtMs,
            planType: event.planType,
          }),
          nowMs,
        );
        return this.#reconcileAndPublish(actorUserId);
      }

      case "provider_error": {
        const failure: ProviderFailureState = {
          code: event.code,
          message: redactSecrets(event.message),
          kind: event.kind,
          recoverable: event.recoverable,
          occurredAtMs: nowMs,
        };
        this.#sql.exec(
          "UPDATE thread_meta SET provider_failure_json = ?, updated_at_ms = ? WHERE id = 1",
          JSON.stringify(failure),
          nowMs,
        );
        return this.#reconcileAndPublish(actorUserId);
      }

      case "turn_completed": {
        return this.completeRun({
          actorUserId,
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
        return this.getSnapshot(actorUserId);
    }
  }

  upsertResource(actorUserId: string, incoming: ResourceAssociation): ThreadSnapshot {
    this.#requireMeta(actorUserId);
    const current = this.#loadResources();
    const { resources, changed } = upsertResourceAssociation(current, incoming);
    if (!changed) return this.getSnapshot(actorUserId);

    for (const r of resources) {
      if (r.id === incoming.id) {
        this.#sql.exec(
          "INSERT OR REPLACE INTO resources (id, payload_json) VALUES (?, ?)",
          r.id,
          JSON.stringify(r),
        );
      }
    }
    this.#sql.exec("UPDATE thread_meta SET updated_at_ms = ? WHERE id = 1", this.#clock.now());
    return this.#reconcileAndPublish(actorUserId);
  }

  setResourceRole(actorUserId: string, resourceId: string, role: ResourceRole): ThreadSnapshot {
    this.#requireMeta(actorUserId);
    const rows = this.#sql
      .exec<{ payload_json: string }>("SELECT payload_json FROM resources WHERE id = ?", resourceId)
      .toArray();
    if (rows.length === 0) throw new Error(`Resource '${resourceId}' not found`);
    const prev = JSON.parse(rows[0]!.payload_json) as ResourceAssociation;
    const updated: ResourceAssociation = {
      ...prev,
      role,
      source: "user",
      availableActions: prev.availableActions.map((a) =>
        a.kind === "toggle_role"
          ? { ...a, label: role === "blocking" ? "Make informational" : "Require for settlement" }
          : a,
      ),
    };
    this.#sql.exec(
      "INSERT OR REPLACE INTO resources (id, payload_json) VALUES (?, ?)",
      resourceId,
      JSON.stringify(updated),
    );
    this.#sql.exec("UPDATE thread_meta SET updated_at_ms = ? WHERE id = 1", this.#clock.now());
    return this.#reconcileAndPublish(actorUserId);
  }

  applyWebhookEffect(actorUserId: string, effect: ParsedWebhookEffect): {
    snapshot: ThreadSnapshot;
    changed: boolean;
  } {
    this.#requireMeta(actorUserId);
    const nowMs = this.#clock.now();
    let anyChanged = false;
    let current = this.#loadResources();

    for (const incoming of effect.resourceUpdates) {
      const merged = upsertResourceAssociation(current, incoming);
      if (merged.changed) {
        anyChanged = true;
        current = merged.resources;
        const stored = current.find((r) => r.id === incoming.id)!;
        this.#sql.exec(
          "INSERT OR REPLACE INTO resources (id, payload_json) VALUES (?, ?)",
          stored.id,
          JSON.stringify(stored),
        );
        this.#maybeWakeSnooze(effect.wakeEventType, stored.id, nowMs);
      }
    }

    if (anyChanged) {
      const item: TimelineItem = {
        id: this.#ids.next("tl"),
        kind: "resource_event",
        title: effect.summary,
        summary: `GitHub webhook (${effect.eventName})`,
        status: "completed",
        resourceId: effect.resourceUpdates[0]?.id,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      this.#insertOrdered("timeline_items", item.id, item);
      this.#sql.exec("UPDATE thread_meta SET updated_at_ms = ? WHERE id = 1", nowMs);
    }

    const snapshot = this.#reconcileAndPublish(actorUserId);
    return { snapshot, changed: anyChanged };
  }

  upsertDeliverable(actorUserId: string, deliverable: TrackedDeliverable): ThreadSnapshot {
    this.#requireMeta(actorUserId);
    const existing = this.#sql
      .exec<{ id: string }>("SELECT id FROM deliverables WHERE id = ?", deliverable.id)
      .toArray();
    if (existing.length > 0) {
      this.#updateTablePayload("deliverables", deliverable.id, deliverable);
    } else {
      this.#insertOrdered("deliverables", deliverable.id, deliverable);
    }
    this.#sql.exec("UPDATE thread_meta SET updated_at_ms = ? WHERE id = 1", this.#clock.now());
    return this.#reconcileAndPublish(actorUserId);
  }

  snooze(actorUserId: string, rule: SnoozeRule): ThreadSnapshot {
    this.#requireMeta(actorUserId);
    const nowMs = this.#clock.now();
    this.#sql.exec(
      "UPDATE thread_meta SET snooze_json = ?, updated_at_ms = ? WHERE id = 1",
      JSON.stringify(rule),
      nowMs,
    );
    return this.#reconcileAndPublish(actorUserId);
  }

  unsnooze(actorUserId: string): ThreadSnapshot {
    this.#requireMeta(actorUserId);
    this.#sql.exec(
      "UPDATE thread_meta SET snooze_json = NULL, updated_at_ms = ? WHERE id = 1",
      this.#clock.now(),
    );
    return this.#reconcileAndPublish(actorUserId);
  }

  settleManually(params: {
    actorUserId: string;
    acknowledgedObligations: readonly string[];
    note?: string;
  }): ThreadSnapshot {
    const snap = this.getSnapshot(params.actorUserId);
    const requiredIds = snap.lifecycle.unresolvedObligations.map((o) => o.id);
    const ackSet = new Set(params.acknowledgedObligations);
    const missing = requiredIds.filter((id) => !ackSet.has(id));
    if (missing.length > 0) {
      throw new Error(
        `Manual settlement requires explicitly acknowledging all unresolved obligations (${missing.length} unacknowledged)`,
      );
    }

    const nowMs = this.#clock.now();
    const settlement: ManualSettlement = {
      settledAtMs: nowMs,
      settledByUserId: params.actorUserId,
      acknowledgedObligations: requiredIds,
      obligationFingerprint: snap.lifecycle.obligationFingerprint,
      note: params.note,
    };
    this.#sql.exec(
      "UPDATE thread_meta SET manual_settlement_json = ?, snooze_json = NULL, updated_at_ms = ? WHERE id = 1",
      JSON.stringify(settlement),
      nowMs,
    );
    return this.#reconcileAndPublish(params.actorUserId);
  }

  reactivate(actorUserId: string): ThreadSnapshot {
    this.#requireMeta(actorUserId);
    this.#sql.exec(
      "UPDATE thread_meta SET manual_settlement_json = NULL, snooze_json = NULL, awaiting_user_feedback = 1, updated_at_ms = ? WHERE id = 1",
      this.#clock.now(),
    );
    return this.#reconcileAndPublish(actorUserId);
  }

  recordExecutionFailure(actorUserId: string, failure: ExecutionFailureState | null): ThreadSnapshot {
    this.#requireMeta(actorUserId);
    this.#sql.exec(
      "UPDATE thread_meta SET execution_failure_json = ?, updated_at_ms = ? WHERE id = 1",
      failure ? JSON.stringify(failure) : null,
      this.#clock.now(),
    );
    return this.#reconcileAndPublish(actorUserId);
  }

  /**
   * Durable alarm handler: awakens expired snoozes and re-evaluates stale resources.
   */
  onAlarm(actorUserId: string): ThreadSnapshot {
    return this.#reconcileAndPublish(actorUserId);
  }

  #maybeWakeSnooze(
    eventType: SnoozeWakeEventType,
    resourceId: string | undefined,
    nowMs: number,
  ): void {
    const rows = this.#sql
      .exec<{ snooze_json: string | null }>("SELECT snooze_json FROM thread_meta WHERE id = 1")
      .toArray();
    const raw = rows[0]?.snooze_json;
    if (!raw) return;
    const snooze = JSON.parse(raw) as SnoozeRule;
    const res = evaluateSnoozeWake(snooze, {
      type: eventType,
      resourceId,
      occurredAtMs: nowMs,
    });
    if (res.shouldWake) {
      this.#sql.exec("UPDATE thread_meta SET snooze_json = NULL WHERE id = 1");
    }
  }

  #reconcileAndPublish(actorUserId: string): ThreadSnapshot {
    const snap = this.getSnapshot(actorUserId);
    const meta = this.#requireMeta(actorUserId);

    // Clear expired snooze or invalidated manual settlement durably.
    if (snap.lifecycle.snoozeExpired) {
      this.#sql.exec("UPDATE thread_meta SET snooze_json = NULL WHERE id = 1");
    }
    if (snap.lifecycle.manualSettlementInvalidated) {
      this.#sql.exec("UPDATE thread_meta SET manual_settlement_json = NULL WHERE id = 1");
    }
    if (meta.previous_section !== snap.lifecycle.section) {
      this.#sql.exec(
        "UPDATE thread_meta SET previous_section = ? WHERE id = 1",
        snap.lifecycle.section,
      );
      this.#hooks.onBroadcast?.({
        type: "lifecycle_changed",
        threadId: snap.id,
        payload: snap.lifecycle,
        timestampMs: this.#clock.now(),
      });
    }

    if (snap.lifecycle.nextAlarmAtMs !== null) {
      void this.#hooks.onScheduleAlarm?.(snap.lifecycle.nextAlarmAtMs);
    }

    const summary = threadSnapshotToSummary(snap);
    void this.#hooks.onSummaryChanged?.(
      summary,
      snap.resources.map((r) => r.id),
    );
    this.#hooks.onBroadcast?.({
      type: "snapshot_updated",
      threadId: snap.id,
      payload: snap,
      timestampMs: this.#clock.now(),
    });
    return snap;
  }

  #requireMeta(actorUserId: string): StoredMetaRow {
    const rows = this.#sql.exec<StoredMetaRow>("SELECT * FROM thread_meta WHERE id = 1").toArray();
    if (rows.length === 0) throw new Error("Thread does not exist");
    const meta = rows[0]!;
    assertTenantOwnsResource(actorUserId, meta.user_id, `thread ${meta.thread_id}`);
    return meta;
  }

  #loadTable<T>(table: string): T[] {
    return this.#sql
      .exec<{ payload_json: string }>(`SELECT payload_json FROM ${table} ORDER BY seq ASC`)
      .toArray()
      .map((r) => JSON.parse(r.payload_json) as T);
  }

  #loadResources(): ResourceAssociation[] {
    return this.#sql
      .exec<{ payload_json: string }>("SELECT payload_json FROM resources ORDER BY id ASC")
      .toArray()
      .map((r) => JSON.parse(r.payload_json) as ResourceAssociation);
  }

  #findTimeline(id: string): TimelineItem | null {
    const rows = this.#sql
      .exec<{ payload_json: string }>("SELECT payload_json FROM timeline_items WHERE id = ?", id)
      .toArray();
    return rows.length > 0 ? (JSON.parse(rows[0]!.payload_json) as TimelineItem) : null;
  }

  #insertOrdered(table: string, id: string, payload: unknown): void {
    const seqRow = this.#sql
      .exec<{ next_seq: number }>(`SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM ${table}`)
      .one();
    this.#sql.exec(
      `INSERT INTO ${table} (id, seq, payload_json) VALUES (?, ?, ?)`,
      id,
      seqRow.next_seq,
      JSON.stringify(payload),
    );
  }

  #updateTablePayload(table: string, id: string, payload: unknown): void {
    this.#sql.exec(
      `UPDATE ${table} SET payload_json = ? WHERE id = ?`,
      JSON.stringify(payload),
      id,
    );
  }
}

export function threadSnapshotToSummary(snap: ThreadSnapshot): ThreadSummary {
  const resourceBadges = snap.resources.slice(0, 3).map((r) => r.displayName);
  return {
    id: snap.id,
    parentThreadId: snap.parentThreadId ?? null,
    title: snap.title,
    section: snap.lifecycle.section,
    reasonCode: snap.lifecycle.reasonCode,
    statusLabel: snap.lifecycle.reason,
    updatedAtMs: snap.updatedAtMs,
    createdAtMs: snap.createdAtMs,
    blockingCount: snap.lifecycle.blockingResourceCount,
    resourceBadges,
    hasPendingApproval: snap.approvals.some((a) => a.status === "pending"),
    hasActiveAgent: snap.runs.some((r) => r.status === "running" || r.status === "queued"),
    snoozedUntilMs:
      snap.snooze?.kind === "until_time" ? snap.snooze.wakeAtMs : null,
  };
}
