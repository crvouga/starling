import { assertNever } from "./types.ts";

export type ResourceType =
  | "github_repo"
  | "github_branch"
  | "github_pr"
  | "github_issue"
  | "github_check"
  | "github_release"
  | "agent_session"
  | "sandbox"
  | "preview"
  | "mockingbird_fleet"
  | "artifact";

export type ResourceRole = "blocking" | "informational";

export type ResourceResolution =
  | "unresolved"
  | "in_progress"
  | "resolved"
  | "failed"
  | "unknown"
  | "stale";

export type ResourceSource = "user" | "agent_tool" | "webhook" | "system";

export type ResourceActionKind =
  | "inspect"
  | "open_external"
  | "open_preview"
  | "enable_automerge"
  | "rerun_checks"
  | "toggle_role"
  | "wake_sandbox"
  | "sleep_sandbox"
  | "checkpoint_sandbox"
  | "reset_fleet"
  | "export_fleet_snapshot"
  | "capture_screenshot"
  | "remove_association";

export interface ResourceAction {
  readonly kind: ResourceActionKind;
  readonly label: string;
  readonly destructive?: boolean;
  readonly requiresApproval?: boolean;
}

export interface InspectionCapabilities {
  readonly surface:
    | "preview"
    | "services"
    | "changes"
    | "pull_request"
    | "issue"
    | "checks"
    | "logs"
    | "artifacts"
    | "none";
  readonly canInspectDiff: boolean;
  readonly canInspectLogs: boolean;
  readonly canInspectPreview: boolean;
  readonly canInspectServices: boolean;
  readonly canInspectChecks: boolean;
  readonly canInspectArtifact: boolean;
}

export interface ResourceMetadata {
  readonly owner?: string;
  readonly repo?: string;
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly number?: number;
  readonly sha?: string;
  readonly mergeable?: boolean | null;
  readonly mergeableState?: string;
  readonly autoMergeEnabled?: boolean;
  readonly branchProtected?: boolean;
  readonly requiredChecks?: readonly string[];
  readonly reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | "NONE";
  readonly supersededByResourceId?: string;
  readonly sandboxId?: string;
  readonly port?: number;
  readonly previewUrl?: string;
  readonly services?: readonly string[];
  readonly dashboardUrl?: string;
  readonly artifactKey?: string;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
  readonly checkName?: string;
  readonly conclusion?: string | null;
  readonly workflowUrl?: string;
  readonly releaseTag?: string;
  readonly environment?: string;
}

export interface ResourceAssociation {
  readonly id: string;
  readonly type: ResourceType;
  readonly displayName: string;
  readonly subtitle: string;
  readonly state: string;
  readonly resolution: ResourceResolution;
  readonly role: ResourceRole;
  readonly source: ResourceSource;
  readonly url?: string;
  readonly availableActions: readonly ResourceAction[];
  readonly inspection: InspectionCapabilities;
  readonly metadata: ResourceMetadata;
  readonly lastSyncedAtMs: number;
  readonly staleAfterMs: number | null;
  readonly version: number;
  readonly lastDeliveryId?: string;
}

export type CanonicalResourceKeyInput =
  | { type: "github_repo"; owner: string; repo: string }
  | { type: "github_branch"; owner: string; repo: string; branch: string }
  | { type: "github_pr"; owner: string; repo: string; number: number }
  | { type: "github_issue"; owner: string; repo: string; number: number }
  | { type: "github_check"; owner: string; repo: string; ref: string; name: string }
  | { type: "github_release"; owner: string; repo: string; tag: string }
  | { type: "agent_session"; provider: string; sessionId: string }
  | { type: "sandbox"; sandboxId: string }
  | { type: "preview"; sandboxId: string; port: number }
  | { type: "mockingbird_fleet"; sandboxId: string; fleetId?: string }
  | { type: "artifact"; artifactId: string };

export function canonicalResourceId(input: CanonicalResourceKeyInput): string {
  switch (input.type) {
    case "github_repo":
      return `github:repo:${input.owner.toLowerCase()}/${input.repo.toLowerCase()}`;
    case "github_branch":
      return `github:branch:${input.owner.toLowerCase()}/${input.repo.toLowerCase()}@${input.branch}`;
    case "github_pr":
      return `github:pr:${input.owner.toLowerCase()}/${input.repo.toLowerCase()}#${input.number}`;
    case "github_issue":
      return `github:issue:${input.owner.toLowerCase()}/${input.repo.toLowerCase()}#${input.number}`;
    case "github_check":
      return `github:check:${input.owner.toLowerCase()}/${input.repo.toLowerCase()}@${input.ref}:${input.name}`;
    case "github_release":
      return `github:release:${input.owner.toLowerCase()}/${input.repo.toLowerCase()}@${input.tag}`;
    case "agent_session":
      return `agent:${input.provider}:${input.sessionId}`;
    case "sandbox":
      return `sandbox:${input.sandboxId}`;
    case "preview":
      return `preview:${input.sandboxId}:${input.port}`;
    case "mockingbird_fleet":
      return `mockingbird:${input.sandboxId}:${input.fleetId ?? "default"}`;
    case "artifact":
      return `artifact:${input.artifactId}`;
    default:
      return assertNever(input, "Unknown resource key type");
  }
}

export function defaultInspectionForType(type: ResourceType): InspectionCapabilities {
  switch (type) {
    case "preview":
      return {
        surface: "preview",
        canInspectDiff: false,
        canInspectLogs: true,
        canInspectPreview: true,
        canInspectServices: false,
        canInspectChecks: false,
        canInspectArtifact: false,
      };
    case "mockingbird_fleet":
      return {
        surface: "services",
        canInspectDiff: false,
        canInspectLogs: true,
        canInspectPreview: false,
        canInspectServices: true,
        canInspectChecks: false,
        canInspectArtifact: false,
      };
    case "github_branch":
    case "github_repo":
      return {
        surface: "changes",
        canInspectDiff: true,
        canInspectLogs: false,
        canInspectPreview: false,
        canInspectServices: false,
        canInspectChecks: false,
        canInspectArtifact: false,
      };
    case "github_pr":
      return {
        surface: "pull_request",
        canInspectDiff: true,
        canInspectLogs: false,
        canInspectPreview: false,
        canInspectServices: false,
        canInspectChecks: true,
        canInspectArtifact: false,
      };
    case "github_issue":
      return {
        surface: "issue",
        canInspectDiff: false,
        canInspectLogs: false,
        canInspectPreview: false,
        canInspectServices: false,
        canInspectChecks: false,
        canInspectArtifact: false,
      };
    case "github_check":
    case "github_release":
      return {
        surface: "checks",
        canInspectDiff: false,
        canInspectLogs: true,
        canInspectPreview: false,
        canInspectServices: false,
        canInspectChecks: true,
        canInspectArtifact: false,
      };
    case "sandbox":
    case "agent_session":
      return {
        surface: "logs",
        canInspectDiff: type === "sandbox",
        canInspectLogs: true,
        canInspectPreview: false,
        canInspectServices: type === "sandbox",
        canInspectChecks: false,
        canInspectArtifact: false,
      };
    case "artifact":
      return {
        surface: "artifacts",
        canInspectDiff: false,
        canInspectLogs: false,
        canInspectPreview: false,
        canInspectServices: false,
        canInspectChecks: false,
        canInspectArtifact: true,
      };
    default:
      return assertNever(type, "Unknown resource type");
  }
}

export function derivePullRequestResolution(params: {
  state: "open" | "closed";
  merged: boolean;
  draft?: boolean;
  mergeable?: boolean | null;
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | "NONE";
  autoMergeEnabled?: boolean;
  checksPending?: boolean;
  checksFailed?: boolean;
  supersededByResolved?: boolean;
}): { state: string; resolution: ResourceResolution } {
  if (params.merged) {
    return { state: "merged", resolution: "resolved" };
  }
  if (params.state === "closed") {
    if (params.supersededByResolved) {
      return { state: "superseded", resolution: "resolved" };
    }
    return { state: "closed_unmerged", resolution: "failed" };
  }
  if (params.checksFailed) {
    return { state: "checks_failing", resolution: "failed" };
  }
  if (params.mergeable === false) {
    return { state: "merge_conflict", resolution: "failed" };
  }
  if (params.reviewDecision === "CHANGES_REQUESTED") {
    return { state: "changes_requested", resolution: "unresolved" };
  }
  if (params.autoMergeEnabled && params.checksPending) {
    return { state: "auto_merge_waiting", resolution: "in_progress" };
  }
  if (params.checksPending) {
    return { state: "checks_pending", resolution: "in_progress" };
  }
  if (params.draft) {
    return { state: "draft", resolution: "unresolved" };
  }
  return { state: "open_ready_for_review", resolution: "unresolved" };
}

export function deriveIssueResolution(params: {
  state: "open" | "closed";
  stateReason?: "completed" | "not_planned" | "reopened" | null;
}): { state: string; resolution: ResourceResolution } {
  if (params.state === "closed") {
    if (params.stateReason === "not_planned") {
      return { state: "closed_not_planned", resolution: "resolved" };
    }
    return { state: "closed_completed", resolution: "resolved" };
  }
  return {
    state: params.stateReason === "reopened" ? "reopened" : "open",
    resolution: "unresolved",
  };
}

export function deriveCheckResolution(params: {
  status: "queued" | "in_progress" | "completed" | "waiting" | "pending";
  conclusion?: string | null;
}): { state: string; resolution: ResourceResolution } {
  if (params.status !== "completed") {
    return { state: params.status, resolution: "in_progress" };
  }
  switch (params.conclusion) {
    case "success":
    case "neutral":
    case "skipped":
      return { state: params.conclusion, resolution: "resolved" };
    case "failure":
    case "timed_out":
    case "action_required":
    case "cancelled":
    case "stale":
      // Cancelling or failing a check NEVER silently counts as successful completion.
      return { state: params.conclusion, resolution: "failed" };
    default:
      return { state: params.conclusion ?? "unknown", resolution: "unknown" };
  }
}

export function isResourceStale(resource: ResourceAssociation, nowMs: number): boolean {
  if (resource.role !== "blocking") return false;
  if (resource.resolution === "resolved") return false;
  if (resource.staleAfterMs === null) return false;
  return nowMs - resource.lastSyncedAtMs > resource.staleAfterMs;
}

/**
 * Pure, deduplicating, monotonic merge for resource associations.
 * Protects against duplicate and out-of-order webhook deliveries:
 * - Duplicate delivery IDs are ignored.
 * - Older event timestamps (`version`) never overwrite newer state.
 */
export function upsertResourceAssociation(
  existing: readonly ResourceAssociation[],
  incoming: ResourceAssociation,
): { resources: ResourceAssociation[]; changed: boolean; ignoredReason?: string } {
  const index = existing.findIndex((item) => item.id === incoming.id);
  if (index === -1) {
    return { resources: [...existing, incoming], changed: true };
  }
  const current = existing[index]!;
  if (
    incoming.lastDeliveryId !== undefined &&
    current.lastDeliveryId !== undefined &&
    incoming.lastDeliveryId === current.lastDeliveryId
  ) {
    return { resources: [...existing], changed: false, ignoredReason: "duplicate_delivery" };
  }
  if (incoming.version < current.version) {
    return { resources: [...existing], changed: false, ignoredReason: "out_of_order_version" };
  }
  const merged: ResourceAssociation = {
    ...current,
    ...incoming,
    // Preserve explicit blocking role if upgraded by user or system unless explicitly changed by user
    role: incoming.source === "user" ? incoming.role : current.role === "blocking" ? "blocking" : incoming.role,
    metadata: { ...current.metadata, ...incoming.metadata },
  };
  const next = [...existing];
  next[index] = merged;
  return { resources: next, changed: true };
}
