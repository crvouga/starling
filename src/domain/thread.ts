import type {
  AgentRunSummary,
  ExecutionFailureState,
  ManualSettlement,
  ProviderFailureState,
  SnoozeRule,
  ThreadLifecycleDecision,
  ThreadSection,
  TrackedDeliverable,
} from "./lifecycle.ts";
import type { ResourceAssociation } from "./resources.ts";
import type { ReasoningEffort } from "./types.ts";

export interface MessageAttachment {
  readonly kind: "github_repo" | "github_pr" | "github_issue" | "image" | "file";
  readonly label: string;
  readonly resourceId?: string;
  readonly url?: string;
  readonly artifactKey?: string;
  readonly mimeType?: string;
}

export interface ThreadMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly createdAtMs: number;
  readonly runId?: string;
  /** Set by the receiving thread. Older rows only carry the model-facing role. */
  readonly origin?: "user" | "automation" | "webhook" | "parent_thread" | "child_thread";
  readonly fromThreadId?: string;
  readonly streaming?: boolean;
  readonly attachments?: readonly MessageAttachment[];
  readonly inlineResourceIds?: readonly string[];
}

export type TimelineItemKind =
  | "reasoning"
  | "command_execution"
  | "file_change"
  | "tool_call"
  | "resource_event"
  | "checkpoint"
  | "recovery"
  | "error";

export interface TimelineItem {
  readonly id: string;
  readonly runId?: string;
  readonly kind: TimelineItemKind;
  readonly title: string;
  readonly status: "running" | "completed" | "failed" | "waiting_approval";
  readonly summary?: string;
  readonly output?: string;
  readonly diff?: string;
  readonly filePath?: string;
  readonly resourceId?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ApprovalRequest {
  readonly id: string;
  readonly runId: string;
  readonly kind: "command_execution" | "file_change" | "auto_merge" | "destructive_action";
  readonly title: string;
  readonly description: string;
  readonly command?: string;
  readonly filePaths?: readonly string[];
  readonly status: "pending" | "approved" | "denied";
  readonly createdAtMs: number;
  readonly resolvedAtMs?: number;
}

export interface QueuedCommand {
  readonly id: string;
  readonly commandId: string; // idempotency key
  readonly text: string;
  readonly model: string;
  readonly effort: ReasoningEffort;
  readonly attachments: readonly MessageAttachment[];
  readonly createdAtMs: number;
}

export interface ThreadUsageMetrics {
  readonly agentRuns: number;
  readonly agentSteps: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly sandboxActiveSeconds: number;
  readonly ownMachineSandboxSeconds: number;
  readonly r2StorageBytes: number;
  readonly r2Ops: number;
  readonly aiUsd: number;
  readonly sandboxUsd: number;
  readonly r2Usd: number;
  readonly totalUsd: number;
}

export interface ThreadSummary {
  readonly id: string;
  readonly parentThreadId?: string | null;
  readonly title: string;
  readonly section: ThreadSection;
  readonly reasonCode: ThreadLifecycleDecision["reasonCode"];
  readonly statusLabel: string;
  readonly updatedAtMs: number;
  readonly createdAtMs: number;
  readonly blockingCount: number;
  readonly resourceBadges: readonly string[];
  readonly hasPendingApproval: boolean;
  readonly hasActiveAgent: boolean;
  readonly snoozedUntilMs?: number | null;
  readonly model?: string;
  readonly sandboxId?: string | null;
  readonly usage: ThreadUsageMetrics;
}

export interface ThreadSnapshot {
  readonly id: string;
  readonly parentThreadId?: string | null;
  readonly userId: string;
  readonly title: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly model: string;
  readonly effort: ReasoningEffort;
  readonly lifecycle: ThreadLifecycleDecision;
  readonly messages: readonly ThreadMessage[];
  readonly timeline: readonly TimelineItem[];
  readonly runs: readonly AgentRunSummary[];
  readonly queuedCommands: readonly QueuedCommand[];
  readonly approvals: readonly ApprovalRequest[];
  readonly resources: readonly ResourceAssociation[];
  readonly deliverables: readonly TrackedDeliverable[];
  readonly snooze: SnoozeRule | null;
  readonly manualSettlement: ManualSettlement | null;
  readonly providerFailure: ProviderFailureState | null;
  readonly executionFailure: ExecutionFailureState | null;
  readonly tokenUsage: {
    readonly inputTokens: number;
    readonly cachedInputTokens: number;
    readonly outputTokens: number;
  };
  readonly usage: ThreadUsageMetrics;
}
