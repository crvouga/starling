import type { SnoozeRule, ThreadLifecycleDecision } from "../domain/lifecycle.ts";
import type { ResourceAssociation, ResourceRole } from "../domain/resources.ts";
import type { CheckpointManifest, SandboxLifecycleSnapshot } from "../domain/sandbox.ts";
import type {
  MessageAttachment,
  ThreadSnapshot,
  ThreadSummary,
} from "../domain/thread.ts";
import type { ReasoningEffort, UserPreferences } from "../domain/types.ts";
import type { MockingbirdFleetStatus, MockingbirdNotification } from "../integrations/mockingbird/client.ts";
import type {
  GitHubIssueSummary,
  GitHubPullRequestSummary,
  GitHubRepoSummary,
} from "../integrations/github/client.ts";
import type { ParsedWebhookEffect } from "../integrations/github/webhooks.ts";
import type { SiwcFeatureStatus } from "../integrations/openai/siwc.ts";
import type { StoredProviderCredentials, UserProfile, UserUsageReport } from "./user-core.ts";

export interface InspectionPayload {
  readonly surface: string;
  readonly threadId: string;
  readonly preview?: {
    readonly url: string;
    readonly isolatedOrigin: string;
    readonly port: number;
    readonly sandboxId: string;
    readonly sandboxState: SandboxLifecycleSnapshot["state"];
    readonly running: boolean;
  };
  readonly services?: {
    readonly sandboxId: string;
    readonly fleet: MockingbirdFleetStatus | null;
    readonly notifications: readonly MockingbirdNotification[];
    readonly journal: readonly unknown[];
  };
  readonly changes?: {
    readonly files: readonly {
      readonly repo: string;
      readonly path: string;
      readonly additions: number;
      readonly deletions: number;
      readonly patch: string;
    }[];
  };
  readonly pullRequests?: readonly ResourceAssociation[];
  readonly issues?: readonly ResourceAssociation[];
  readonly checks?: readonly ResourceAssociation[];
  readonly logs?: {
    readonly streams: readonly {
      readonly name: string;
      readonly source: "app" | "agent" | "mockingbird";
      readonly lines: readonly string[];
    }[];
  };
  readonly artifacts?: {
    readonly checkpoints: readonly CheckpointManifest[];
    readonly items: readonly ResourceAssociation[];
  };
}

export type LocalWebhookSimulationKind =
  | "pr_merged"
  | "ci_passed"
  | "ci_failed"
  | "pr_review_requested"
  | "issue_reopened";

export interface LocalWebhookSimulationInput {
  readonly kind: LocalWebhookSimulationKind;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly sha?: string;
  readonly checkName?: string;
}

export interface LocalWebhookSimulationResult {
  readonly ok: boolean;
  readonly kind?: LocalWebhookSimulationKind;
  readonly eventName: string;
  readonly deliveryId: string;
  readonly deliveredThreads: number;
  readonly deduplicated: boolean;
  readonly automatedThreadId?: string;
  readonly summary?: string;
  readonly affectedThreads?: readonly {
    readonly id: string;
    readonly section: string;
    readonly statusLabel: string;
  }[];
}

/**
 * Control-plane port implemented by:
 * 1. Cloudflare Durable Object bindings (`CloudflareControlPlane` in `src/worker/index.ts`)
 * 2. Local SQLite + Mockingbird + Codex runtime (`LocalControlPlane` in `scripts/dev-server.ts`)
 * 3. Deterministic in-process test harness (`tests/`)
 */
export interface StarlingControlPlane {
  readonly appOrigin: string;
  readonly previewOrigin: string;
  readonly sessionSecret: string;
  readonly githubWebhookSecret: string;
  readonly githubClientId: string | null;
  readonly githubClientSecret: string | null;
  readonly openaiSiwcStatus: SiwcFeatureStatus;
  readonly openaiSiwcIssuer: string;
  readonly openaiSiwcClientId: string | null;
  readonly openaiSiwcClientSecret: string | null;
  readonly allowLocalDevLogin: boolean;
  readonly emulatorMode?: boolean;

  ensureUser(params: {
    userId: string;
    login: string;
    name?: string | null;
    avatarUrl?: string | null;
  }): Promise<UserProfile>;
  getUserProfile(userId: string): Promise<UserProfile>;
  updatePreferences(userId: string, patch: Partial<UserPreferences>): Promise<UserProfile>;
  getUserCredentials(userId: string): Promise<StoredProviderCredentials>;
  updateUserCredentials(userId: string, patch: Partial<StoredProviderCredentials>): Promise<void>;
  getUsage(userId: string): Promise<UserUsageReport>;

  saveOAuthTx(
    userId: string,
    state: string,
    provider: "github" | "openai_siwc",
    payload: Record<string, unknown>,
    expiresAtMs: number,
  ): Promise<void>;
  consumeOAuthTx(
    userId: string,
    state: string,
    provider: "github" | "openai_siwc",
  ): Promise<Record<string, unknown> | null>;

  listThreads(
    userId: string,
    search?: string,
  ): Promise<{
    attention: ThreadSummary[];
    working: ThreadSummary[];
    snoozed: ThreadSummary[];
    settled: ThreadSummary[];
    total: number;
  }>;

  createThread(params: {
    userId: string;
    title?: string;
    initialMessage?: string;
    commandId?: string;
    model?: string;
    effort?: ReasoningEffort;
    attachments?: readonly MessageAttachment[];
  }): Promise<ThreadSnapshot>;

  getThread(userId: string, threadId: string): Promise<ThreadSnapshot>;

  submitMessage(params: {
    userId: string;
    threadId: string;
    commandId: string;
    text: string;
    model?: string;
    effort?: ReasoningEffort;
    attachments?: readonly MessageAttachment[];
    mode?: "send" | "queue" | "steer";
  }): Promise<{ snapshot: ThreadSnapshot; action: string; runId?: string; messageId: string }>;

  interruptThread(userId: string, threadId: string): Promise<ThreadSnapshot>;

  resolveApproval(params: {
    userId: string;
    threadId: string;
    approvalId: string;
    decision: "approved" | "denied";
  }): Promise<ThreadSnapshot>;

  snoozeThread(userId: string, threadId: string, rule: SnoozeRule): Promise<ThreadSnapshot>;
  unsnoozeThread(userId: string, threadId: string): Promise<ThreadSnapshot>;

  settleThread(params: {
    userId: string;
    threadId: string;
    acknowledgedObligations: readonly string[];
    note?: string;
  }): Promise<ThreadSnapshot>;

  reactivateThread(userId: string, threadId: string): Promise<ThreadSnapshot>;

  attachResource(
    userId: string,
    threadId: string,
    resource: ResourceAssociation,
  ): Promise<ThreadSnapshot>;

  setResourceRole(
    userId: string,
    threadId: string,
    resourceId: string,
    role: ResourceRole,
  ): Promise<ThreadSnapshot>;

  inspectThreadSurface(
    userId: string,
    threadId: string,
    surface: string,
  ): Promise<InspectionPayload>;

  controlMockingbird(
    userId: string,
    threadId: string,
    action:
      | { type: "reset" }
      | { type: "clock_advance"; value: string | number }
      | { type: "clock_freeze"; frozen: boolean }
      | { type: "clock_set"; value: string }
      | { type: "snapshot_export" }
      | { type: "inject_fault"; service: string; status: number; path?: string },
  ): Promise<{ ok: true; detail?: unknown }>;

  controlSandbox(
    userId: string,
    sandboxId: string,
    action: "wake" | "sleep" | "checkpoint" | "status",
  ): Promise<SandboxLifecycleSnapshot>;

  handleGitHubWebhook(params: {
    deliveryId: string;
    eventName: string;
    effect: ParsedWebhookEffect;
    rawPayload: Record<string, unknown>;
  }): Promise<{ deliveredThreads: number; deduplicated: boolean; automatedThreadId?: string }>;

  listGitHubRepos(userId: string): Promise<readonly GitHubRepoSummary[]>;
  listGitHubIssues(userId: string, owner: string, repo: string): Promise<readonly GitHubIssueSummary[]>;
  listGitHubPulls(userId: string, owner: string, repo: string): Promise<readonly GitHubPullRequestSummary[]>;

  proxyPreviewRequest?(
    sandboxId: string,
    port: number,
    request: Request,
  ): Promise<Response>;

  connectThreadWebSocket?(userId: string, threadId: string, request: Request): Promise<Response>;

  getThreadLifecycle?(userId: string, threadId: string): Promise<ThreadLifecycleDecision>;

  simulateLocalWebhook?(
    userId: string,
    input: LocalWebhookSimulationInput,
  ): Promise<LocalWebhookSimulationResult>;

  simulateRawWebhook?(
    userId: string,
    input: {
      readonly eventName: "check_run" | "pull_request" | "pull_request_review" | "issues" | "release";
      readonly payload: Record<string, unknown>;
    },
  ): Promise<LocalWebhookSimulationResult>;

  connectEmulatorGitHub?(userId: string): Promise<UserProfile>;
}
