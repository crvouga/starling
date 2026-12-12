import {
  isResourceStale,
  type ResourceAssociation,
  type ResourceResolution,
} from "./resources.ts";
import { assertNever } from "./types.ts";

export type ThreadSection = "attention" | "working" | "snoozed" | "settled";

export type AgentRunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_input"
  | "completed"
  | "failed"
  | "cancelled";

export interface AgentRunSummary {
  readonly id: string;
  readonly status: AgentRunStatus;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export type DeliverableStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled";

export interface TrackedDeliverable {
  readonly id: string;
  readonly title: string;
  readonly status: DeliverableStatus;
}

export type SnoozeWakeEventType =
  | "ci_completed"
  | "ci_failed"
  | "pr_reviewed"
  | "pr_merged"
  | "agent_completed"
  | "approval_requested"
  | "resource_reopened"
  | "any_resource_change";

export type SnoozeRuleInput =
  | {
      readonly kind: "until_time";
      readonly wakeAtMs: number;
      readonly reason?: string;
    }
  | {
      readonly kind: "until_event";
      readonly eventTypes: readonly SnoozeWakeEventType[];
      readonly resourceId?: string;
      readonly reason?: string;
    };

export type SnoozeRule =
  | {
      readonly kind: "until_time";
      readonly wakeAtMs: number;
      readonly createdAtMs: number;
      readonly reason?: string;
    }
  | {
      readonly kind: "until_event";
      readonly eventTypes: readonly SnoozeWakeEventType[];
      readonly resourceId?: string;
      readonly createdAtMs: number;
      readonly matchedAtMs?: number;
      readonly reason?: string;
    };

export interface ManualSettlement {
  readonly settledAtMs: number;
  readonly settledByUserId: string;
  readonly acknowledgedObligations: readonly string[];
  readonly obligationFingerprint: string;
  readonly note?: string;
}

export interface ProviderFailureState {
  readonly runId?: string;
  readonly code: string;
  readonly message: string;
  readonly kind: "auth" | "rate_limit" | "quota" | "provider_error";
  readonly recoverable: boolean;
  readonly occurredAtMs: number;
}

export interface ExecutionFailureState {
  readonly runId?: string;
  readonly code: string;
  readonly message: string;
  readonly recovered: boolean;
  readonly occurredAtMs: number;
}

export interface UnresolvedObligation {
  readonly id: string;
  readonly kind:
    | "agent_run"
    | "queued_message"
    | "approval"
    | "clarification"
    | "provider_failure"
    | "execution_failure"
    | "resource"
    | "deliverable"
    | "user_feedback";
  readonly label: string;
  readonly blocking: boolean;
  readonly autonomous: boolean;
  readonly attentionRequired: boolean;
  readonly resourceId?: string;
}

export interface ThreadLifecycleInput {
  readonly nowMs: number;
  readonly previousSection?: ThreadSection;
  readonly runs: readonly AgentRunSummary[];
  readonly queuedMessagesCount: number;
  readonly pendingApprovalsCount: number;
  readonly pendingClarification: boolean;
  readonly providerFailure: ProviderFailureState | null;
  readonly executionFailure: ExecutionFailureState | null;
  readonly resources: readonly ResourceAssociation[];
  readonly deliverables: readonly TrackedDeliverable[];
  readonly hasCompletedWork: boolean;
  readonly awaitingUserFeedback: boolean;
  readonly snooze: SnoozeRule | null;
  readonly manualSettlement: ManualSettlement | null;
}

export type LifecycleReasonCode =
  | "new_thread"
  | "approval_pending"
  | "clarification_needed"
  | "provider_failure"
  | "execution_failure"
  | "ci_failed"
  | "resource_failed"
  | "resource_needs_review"
  | "resource_unknown_or_stale"
  | "awaiting_user_feedback"
  | "agent_running"
  | "messages_queued"
  | "autonomous_operation_in_progress"
  | "snoozed_until_time"
  | "snoozed_until_event"
  | "auto_settled"
  | "manually_settled";

export interface ThreadLifecycleDecision {
  readonly section: ThreadSection;
  readonly reasonCode: LifecycleReasonCode;
  readonly reason: string;
  readonly unresolvedObligations: readonly UnresolvedObligation[];
  readonly obligationFingerprint: string;
  readonly blockingResourceCount: number;
  readonly inProgressCount: number;
  readonly reactivated: boolean;
  readonly manualSettlementInvalidated: boolean;
  readonly snoozeExpired: boolean;
  readonly canAutoSettle: boolean;
  readonly nextAlarmAtMs: number | null;
}

export function computeObligationFingerprint(
  obligations: readonly UnresolvedObligation[],
): string {
  const parts = obligations
    .map((o) => `${o.kind}:${o.id}:${o.attentionRequired ? "1" : "0"}:${o.autonomous ? "1" : "0"}`)
    .sort();
  return parts.join("|");
}

function resolveEffectiveResourceResolution(
  resource: ResourceAssociation,
  resourcesById: ReadonlyMap<string, ResourceAssociation>,
  nowMs: number,
): ResourceResolution {
  // Check superseded PR resolution chain safely (no cycles).
  if (
    resource.type === "github_pr" &&
    resource.metadata.supersededByResourceId !== undefined
  ) {
    const visited = new Set<string>([resource.id]);
    let cursor: ResourceAssociation | undefined = resourcesById.get(
      resource.metadata.supersededByResourceId,
    );
    while (cursor !== undefined && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      if (cursor.resolution === "resolved") {
        return "resolved";
      }
      if (cursor.metadata.supersededByResourceId === undefined) break;
      cursor = resourcesById.get(cursor.metadata.supersededByResourceId);
    }
    // If the superseding PR is not resolved yet, the superseded PR is not resolved either.
    if (resource.state === "superseded") {
      return cursor?.resolution === "in_progress" ? "in_progress" : "unresolved";
    }
  }

  if (isResourceStale(resource, nowMs)) {
    return "stale";
  }
  return resource.resolution;
}

export function evaluateSnoozeWake(
  snooze: SnoozeRule | null,
  event: { type: SnoozeWakeEventType; resourceId?: string; occurredAtMs: number },
): { shouldWake: boolean; updatedSnooze: SnoozeRule | null } {
  if (snooze === null) return { shouldWake: false, updatedSnooze: null };
  if (snooze.kind === "until_time") {
    if (event.occurredAtMs >= snooze.wakeAtMs) {
      return { shouldWake: true, updatedSnooze: null };
    }
    return { shouldWake: false, updatedSnooze: snooze };
  }
  const matchesType =
    snooze.eventTypes.includes(event.type) ||
    snooze.eventTypes.includes("any_resource_change");
  const matchesResource =
    snooze.resourceId === undefined ||
    event.resourceId === undefined ||
    snooze.resourceId === event.resourceId;
  if (matchesType && matchesResource) {
    return { shouldWake: true, updatedSnooze: null };
  }
  return { shouldWake: false, updatedSnooze: snooze };
}

/**
 * Pure, deterministic thread lifecycle derivation engine.
 * Never uses an LLM. Never performs I/O.
 * Derives section (`attention` | `working` | `snoozed` | `settled`) from authoritative state.
 */
export function deriveThreadLifecycle(
  input: ThreadLifecycleInput,
): ThreadLifecycleDecision {
  const obligations: UnresolvedObligation[] = [];
  const resourcesById = new Map<string, ResourceAssociation>(
    input.resources.map((r) => [r.id, r]),
  );

  // 1. Inspect agent runs.
  let hasActiveAgent = false;
  let hasWaitingApprovalRun = false;
  let hasWaitingInputRun = false;
  let hasUnaddressedFailedRun = false;

  for (const run of input.runs) {
    switch (run.status) {
      case "running":
      case "queued":
        hasActiveAgent = true;
        obligations.push({
          id: `run:${run.id}`,
          kind: "agent_run",
          label: run.status === "running" ? "Agent executing" : "Agent run queued",
          blocking: true,
          autonomous: true,
          attentionRequired: false,
        });
        break;
      case "waiting_approval":
        hasWaitingApprovalRun = true;
        obligations.push({
          id: `run:${run.id}`,
          kind: "approval",
          label: "Agent awaiting approval",
          blocking: true,
          autonomous: false,
          attentionRequired: true,
        });
        break;
      case "waiting_input":
        hasWaitingInputRun = true;
        obligations.push({
          id: `run:${run.id}`,
          kind: "clarification",
          label: "Agent awaiting clarification",
          blocking: true,
          autonomous: false,
          attentionRequired: true,
        });
        break;
      case "failed":
        hasUnaddressedFailedRun = true;
        break;
      case "completed":
      case "cancelled":
        break;
      default:
        assertNever(run.status, "Unknown agent run status");
    }
  }

  // Only surface the latest failed run as an unresolved failure if no newer run succeeded or is running.
  const latestRun = input.runs.reduce<AgentRunSummary | null>(
    (latest, run) => (latest === null || run.updatedAtMs >= latest.updatedAtMs ? run : latest),
    null,
  );
  if (
    hasUnaddressedFailedRun &&
    !hasActiveAgent &&
    latestRun !== null &&
    latestRun.status === "failed"
  ) {
    obligations.push({
      id: `run_failed:${latestRun.id}`,
      kind: "execution_failure",
      label: latestRun.errorMessage ?? "Agent execution failed",
      blocking: true,
      autonomous: false,
      attentionRequired: true,
    });
  }

  // 2. Queued messages.
  if (input.queuedMessagesCount > 0) {
    obligations.push({
      id: `queued:${input.queuedMessagesCount}`,
      kind: "queued_message",
      label: `${input.queuedMessagesCount} queued message${input.queuedMessagesCount === 1 ? "" : "s"}`,
      blocking: true,
      autonomous: true,
      attentionRequired: false,
    });
  }

  // 3. Pending approvals & clarifications.
  if (input.pendingApprovalsCount > 0) {
    obligations.push({
      id: `approvals:${input.pendingApprovalsCount}`,
      kind: "approval",
      label: `${input.pendingApprovalsCount} approval${input.pendingApprovalsCount === 1 ? "" : "s"} pending`,
      blocking: true,
      autonomous: false,
      attentionRequired: true,
    });
  }

  if (input.pendingClarification || hasWaitingInputRun) {
    obligations.push({
      id: "clarification:pending",
      kind: "clarification",
      label: "Clarification requested",
      blocking: true,
      autonomous: false,
      attentionRequired: true,
    });
  }

  // 4. Provider & execution failures.
  if (input.providerFailure !== null) {
    obligations.push({
      id: `provider:${input.providerFailure.code}`,
      kind: "provider_failure",
      label: input.providerFailure.message,
      blocking: true,
      autonomous: false,
      attentionRequired: true,
    });
  }

  if (input.executionFailure !== null && !input.executionFailure.recovered) {
    obligations.push({
      id: `exec:${input.executionFailure.code}`,
      kind: "execution_failure",
      label: input.executionFailure.message,
      blocking: true,
      autonomous: false,
      attentionRequired: true,
    });
  }

  // 5. Blocking associated resources (informational resources NEVER block settlement).
  let blockingResourceCount = 0;
  let hasFailedCheck = false;
  let hasFailedResource = false;
  let hasReviewResource = false;
  let hasUnknownOrStaleResource = false;
  let hasInProgressResource = false;
  let nextStaleAtMs: number | null = null;

  for (const resource of input.resources) {
    if (resource.role !== "blocking") continue;
    blockingResourceCount += 1;

    const effectiveResolution = resolveEffectiveResourceResolution(
      resource,
      resourcesById,
      input.nowMs,
    );

    if (
      effectiveResolution !== "resolved" &&
      resource.staleAfterMs !== null &&
      effectiveResolution !== "stale"
    ) {
      const candidateStale = resource.lastSyncedAtMs + resource.staleAfterMs;
      if (nextStaleAtMs === null || candidateStale < nextStaleAtMs) {
        nextStaleAtMs = candidateStale;
      }
    }

    switch (effectiveResolution) {
      case "resolved":
        break;
      case "in_progress":
        hasInProgressResource = true;
        obligations.push({
          id: `resource:${resource.id}:${resource.state}`,
          kind: "resource",
          label: `${resource.displayName} (${resource.state})`,
          blocking: true,
          autonomous: true,
          attentionRequired: false,
          resourceId: resource.id,
        });
        break;
      case "failed":
        if (resource.type === "github_check" || resource.state === "checks_failing") {
          hasFailedCheck = true;
        } else {
          hasFailedResource = true;
        }
        obligations.push({
          id: `resource:${resource.id}:${resource.state}`,
          kind: "resource",
          label: `${resource.displayName} (${resource.state})`,
          blocking: true,
          autonomous: false,
          attentionRequired: !hasActiveAgent,
          resourceId: resource.id,
        });
        break;
      case "unresolved":
        hasReviewResource = true;
        obligations.push({
          id: `resource:${resource.id}:${resource.state}`,
          kind: "resource",
          label: `${resource.displayName} (${resource.state})`,
          blocking: true,
          autonomous: false,
          attentionRequired: !hasActiveAgent,
          resourceId: resource.id,
        });
        break;
      case "unknown":
      case "stale":
        hasUnknownOrStaleResource = true;
        obligations.push({
          id: `resource:${resource.id}:${effectiveResolution}`,
          kind: "resource",
          label: `${resource.displayName} (${effectiveResolution} state)`,
          blocking: true,
          autonomous: false,
          attentionRequired: !hasActiveAgent,
          resourceId: resource.id,
        });
        break;
      default:
        assertNever(effectiveResolution, "Unknown effective resource resolution");
    }
  }

  // 6. Explicitly tracked deliverables.
  let hasInProgressDeliverable = false;
  for (const deliverable of input.deliverables) {
    switch (deliverable.status) {
      case "completed":
        break;
      case "in_progress":
        hasInProgressDeliverable = true;
        obligations.push({
          id: `deliverable:${deliverable.id}:in_progress`,
          kind: "deliverable",
          label: deliverable.title,
          blocking: true,
          autonomous: true,
          attentionRequired: false,
        });
        break;
      case "pending":
      case "failed":
      case "cancelled":
        obligations.push({
          id: `deliverable:${deliverable.id}:${deliverable.status}`,
          kind: "deliverable",
          label: `${deliverable.title} (${deliverable.status})`,
          blocking: true,
          autonomous: false,
          attentionRequired: !hasActiveAgent,
        });
        break;
      default:
        assertNever(deliverable.status, "Unknown deliverable status");
    }
  }

  // 7. User feedback requirement (for threads that finished work but explicitly await human review).
  if (input.awaitingUserFeedback && !hasActiveAgent && input.queuedMessagesCount === 0) {
    obligations.push({
      id: "feedback:awaiting_user",
      kind: "user_feedback",
      label: "Ready for your feedback",
      blocking: true,
      autonomous: false,
      attentionRequired: true,
    });
  }

  const fingerprint = computeObligationFingerprint(obligations);
  const inProgressCount = obligations.filter((o) => o.autonomous).length;

  // 8. Check if manual settlement still holds or has been invalidated by new/reopened obligations.
  let manualSettlementValid = false;
  let manualSettlementInvalidated = false;
  if (input.manualSettlement !== null) {
    const acked = new Set(input.manualSettlement.acknowledgedObligations);
    const hasNewUnackedObligation = obligations.some((o) => !acked.has(o.id));
    if (!hasNewUnackedObligation) {
      manualSettlementValid = true;
    } else {
      manualSettlementInvalidated = true;
    }
  }

  // 9. Determine automatic settlement eligibility.
  const canAutoSettle =
    obligations.length === 0 &&
    (input.hasCompletedWork || blockingResourceCount > 0 || input.deliverables.length > 0);

  if (canAutoSettle) {
    return {
      section: "settled",
      reasonCode: "auto_settled",
      reason:
        blockingResourceCount > 0
          ? "All required resources and checks resolved"
          : "Requested work completed with no open obligations",
      unresolvedObligations: [],
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount: 0,
      reactivated: false,
      manualSettlementInvalidated: false,
      snoozeExpired: false,
      canAutoSettle: true,
      nextAlarmAtMs: null,
    };
  }

  if (manualSettlementValid) {
    return {
      section: "settled",
      reasonCode: "manually_settled",
      reason: "Manually settled with acknowledged obligations",
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated: false,
      manualSettlementInvalidated: false,
      snoozeExpired: false,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  // 10. Evaluate active snooze (only applies when unresolved obligations remain).
  let snoozeExpired = false;
  let nextSnoozeWakeMs: number | null = null;
  if (input.snooze !== null) {
    if (input.snooze.kind === "until_time") {
      if (input.nowMs < input.snooze.wakeAtMs) {
        nextSnoozeWakeMs = input.snooze.wakeAtMs;
        return {
          section: "snoozed",
          reasonCode: "snoozed_until_time",
          reason: input.snooze.reason ?? "Snoozed until scheduled time",
          unresolvedObligations: obligations,
          obligationFingerprint: fingerprint,
          blockingResourceCount,
          inProgressCount,
          reactivated: false,
          manualSettlementInvalidated,
          snoozeExpired: false,
          canAutoSettle: false,
          nextAlarmAtMs: minNonNull(nextSnoozeWakeMs, nextStaleAtMs),
        };
      }
      snoozeExpired = true;
    } else {
      if (input.snooze.matchedAtMs === undefined) {
        return {
          section: "snoozed",
          reasonCode: "snoozed_until_event",
          reason:
            input.snooze.reason ??
            `Snoozed until ${input.snooze.eventTypes.join(", ")}`,
          unresolvedObligations: obligations,
          obligationFingerprint: fingerprint,
          blockingResourceCount,
          inProgressCount,
          reactivated: false,
          manualSettlementInvalidated,
          snoozeExpired: false,
          canAutoSettle: false,
          nextAlarmAtMs: nextStaleAtMs,
        };
      }
      snoozeExpired = true;
    }
  }

  // 11. Derive Attention vs Working strictly from obligations.
  const reactivated =
    input.previousSection === "settled" || manualSettlementInvalidated;

  // Immediate human attention blockers take precedence even if background operations exist
  // (e.g., an agent is paused waiting for an approval or clarification, or hit a provider/auth failure).
  if (input.pendingApprovalsCount > 0 || hasWaitingApprovalRun) {
    return {
      section: "attention",
      reasonCode: "approval_pending",
      reason: "Approval required to continue",
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated,
      manualSettlementInvalidated,
      snoozeExpired,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  if (input.pendingClarification || hasWaitingInputRun) {
    return {
      section: "attention",
      reasonCode: "clarification_needed",
      reason: "Agent needs clarification",
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated,
      manualSettlementInvalidated,
      snoozeExpired,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  if (input.providerFailure !== null) {
    return {
      section: "attention",
      reasonCode: "provider_failure",
      reason: input.providerFailure.message,
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated,
      manualSettlementInvalidated,
      snoozeExpired,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  // Active autonomous agent execution or queued commands -> Working.
  if (hasActiveAgent) {
    return {
      section: "working",
      reasonCode: "agent_running",
      reason: "Agent is working",
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated,
      manualSettlementInvalidated,
      snoozeExpired,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  if (input.queuedMessagesCount > 0) {
    return {
      section: "working",
      reasonCode: "messages_queued",
      reason: `${input.queuedMessagesCount} queued command${input.queuedMessagesCount === 1 ? "" : "s"}`,
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated,
      manualSettlementInvalidated,
      snoozeExpired,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  // Execution or CI failures with no active agent -> Attention.
  if (
    (input.executionFailure !== null && !input.executionFailure.recovered) ||
    (latestRun !== null && latestRun.status === "failed")
  ) {
    return {
      section: "attention",
      reasonCode: "execution_failure",
      reason:
        input.executionFailure?.message ??
        latestRun?.errorMessage ??
        "Execution failed and needs attention",
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated,
      manualSettlementInvalidated,
      snoozeExpired,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  if (hasFailedCheck) {
    return {
      section: "attention",
      reasonCode: "ci_failed",
      reason: "CI check failed",
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated,
      manualSettlementInvalidated,
      snoozeExpired,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  if (hasFailedResource) {
    return {
      section: "attention",
      reasonCode: "resource_failed",
      reason: "Associated resource failed or closed unsuccessfully",
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated,
      manualSettlementInvalidated,
      snoozeExpired,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  // Ongoing external autonomous operations (CI pending, auto-merge waiting, deliverable in progress) -> Working.
  if (hasInProgressResource || hasInProgressDeliverable) {
    return {
      section: "working",
      reasonCode: "autonomous_operation_in_progress",
      reason: "Waiting on CI or automated checks",
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated,
      manualSettlementInvalidated,
      snoozeExpired,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  if (hasUnknownOrStaleResource) {
    return {
      section: "attention",
      reasonCode: "resource_unknown_or_stale",
      reason: "Required resource state is stale or unknown",
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated,
      manualSettlementInvalidated,
      snoozeExpired,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  if (hasReviewResource) {
    return {
      section: "attention",
      reasonCode: "resource_needs_review",
      reason: "Pull request or issue needs review",
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated,
      manualSettlementInvalidated,
      snoozeExpired,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  if (input.awaitingUserFeedback || obligations.length > 0) {
    return {
      section: "attention",
      reasonCode: "awaiting_user_feedback",
      reason: "Ready for your next instruction",
      unresolvedObligations: obligations,
      obligationFingerprint: fingerprint,
      blockingResourceCount,
      inProgressCount,
      reactivated,
      manualSettlementInvalidated,
      snoozeExpired,
      canAutoSettle: false,
      nextAlarmAtMs: nextStaleAtMs,
    };
  }

  // Brand-new thread with no runs, no resources, and no completed work yet.
  return {
    section: "attention",
    reasonCode: "new_thread",
    reason: "Start by sending a message",
    unresolvedObligations: [],
    obligationFingerprint: fingerprint,
    blockingResourceCount: 0,
    inProgressCount: 0,
    reactivated: false,
    manualSettlementInvalidated: false,
    snoozeExpired: false,
    canAutoSettle: false,
    nextAlarmAtMs: null,
  };
}

function minNonNull(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}
