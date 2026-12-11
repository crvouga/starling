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
  | "folder"
  | "process"
  | "service"
  | "custom"
  | "artifact"
  | "url";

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
  | "remove_association";

export interface ResourceAction {
  readonly kind: ResourceActionKind;
  readonly label: string;
  readonly destructive?: boolean;
  readonly requiresApproval?: boolean;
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

/**
 * A resource attached to a thread, with a stable identity and optional external destination.
 */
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
  | { type: "artifact"; artifactId: string }
  | { type: "url"; url: string };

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
    case "url":
      return `url:${input.url.trim().toLowerCase()}`;
    default:
      return assertNever(input, "Unknown resource key type");
  }
}

/**
 * Resolves the browser-tab destination URL for any associated resource.
 * External resources open directly on GitHub / Mockingbird / isolated Preview origins;
 * internal resources (files, artifacts, sandbox logs) open on a standalone, directly
 * addressable authenticated route in a new browser tab.
 */
export function resolveResourceDestinationUrl(
  resource: ResourceAssociation,
  threadId: string,
  appOrigin = "",
): string {
  const direct =
    resource.url ??
    resource.metadata.previewUrl ??
    resource.metadata.dashboardUrl ??
    resource.metadata.workflowUrl;
  if (direct && (direct.startsWith("https://") || direct.startsWith("http://") || direct.startsWith("/"))) {
    return direct;
  }
  const base = appOrigin.replace(/\/+$/, "");
  return `${base}/resources/${encodeURIComponent(threadId)}/${encodeURIComponent(resource.id)}`;
}

/**
 * Hosts that always refuse to be shown inside another site's frame (X-Frame-Options / CSP
 * frame-ancestors), so their resources open in a browser tab without asking the server.
 */
const NEVER_FRAMED_HOSTS: readonly RegExp[] = [/(^|\.)github\.com$/i];

/** True when `url` is on a host known to refuse framing (e.g. github.com). */
export function isKnownUnframeableUrl(url: string): boolean {
  try {
    const { hostname, protocol } = new URL(url);
    if (protocol !== "https:" && protocol !== "http:") return true;
    return NEVER_FRAMED_HOSTS.some((host) => host.test(hostname));
  } catch {
    return false;
  }
}

/**
 * Whether a page with these response headers may be framed by `embedderOrigin`.
 * `X-Frame-Options` DENY / SAMEORIGIN (the embedder is always another origin here) and any
 * `frame-ancestors` that does not name the embedder (or `*`) refuse it.
 */
export function allowsFraming(
  headers: { readonly xFrameOptions?: string | null; readonly contentSecurityPolicy?: string | null },
  embedderOrigin: string,
): boolean {
  const csp = headers.contentSecurityPolicy ?? "";
  const directive = csp
    .split(",")
    .flatMap((policy) => policy.split(";"))
    .map((d) => d.trim())
    .find((d) => /^frame-ancestors\b/i.test(d));
  if (directive) {
    // frame-ancestors overrides X-Frame-Options in every current browser.
    const sources = directive.split(/\s+/).slice(1).map((source) => source.replace(/^'|'$/g, "").toLowerCase());
    if (sources.includes("none")) return false;
    if (sources.includes("*")) return true;
    let embedder: URL;
    try {
      embedder = new URL(embedderOrigin);
    } catch {
      return false;
    }
    return sources.some((source) => {
      if (source === "self") return false;
      if (source === `${embedder.protocol}` || source === embedder.protocol.replace(/:$/, "")) return true;
      const pattern = source.replace(/\/$/, "");
      if (pattern === embedder.origin.toLowerCase()) return true;
      const host = pattern.replace(/^[a-z]+:\/\//, "");
      if (host.startsWith("*.")) return embedder.hostname.endsWith(host.slice(1));
      return host === embedder.host.toLowerCase();
    });
  }
  const xfo = (headers.xFrameOptions ?? "").trim().toLowerCase();
  return !(xfo === "deny" || xfo === "sameorigin" || xfo.startsWith("allow-from"));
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

export type ResourceSection = "attention" | "settled";

export interface ResourcesBySection {
  readonly attention: ResourceAssociation[];
  readonly settled: ResourceAssociation[];
}

export function isResourceStale(resource: ResourceAssociation, nowMs: number): boolean {
  if (resource.role !== "blocking") return false;
  if (resource.resolution === "resolved") return false;
  if (resource.staleAfterMs === null) return false;
  return nowMs - resource.lastSyncedAtMs > resource.staleAfterMs;
}

/** States after which a resource can no longer change on its own: merged/closed PRs, closed issues, deleted things. */
const TERMINAL_RESOURCE_STATE =
  /^(?:merged|closed(?:_.*)?|superseded|deleted|destroyed|archived)$/;

/** One-shot results: once resolved (a passing check, a published release, a produced artifact) they are done. */
const ONE_SHOT_RESOURCE_TYPES: ReadonlySet<ResourceType> = new Set(["github_check", "github_release", "artifact"]);

export function isResourceTerminal(resource: ResourceAssociation): boolean {
  if (TERMINAL_RESOURCE_STATE.test(resource.state)) return true;
  return resource.resolution === "resolved" && ONE_SHOT_RESOURCE_TYPES.has(resource.type);
}

/**
 * Pure, deterministic section for a resource in the Resources pane — two sections only.
 *
 * Resources do not settle just because nothing is wrong with them: a running sandbox, an open
 * pull request or issue, a live preview or a cloned repository is part of the work in flight and
 * stays in `attention`. A resource settles only once it is terminal (merged, closed, deleted, a
 * passed check, a published release). A stale blocking resource is always `attention`.
 */
export function deriveResourceSection(
  resource: ResourceAssociation,
  nowMs: number = Date.now(),
): ResourceSection {
  if (isResourceStale(resource, nowMs)) return "attention";
  return isResourceTerminal(resource) ? "settled" : "attention";
}

export function groupResourcesBySection(
  resources: readonly ResourceAssociation[],
  nowMs: number = Date.now(),
): ResourcesBySection {
  const grouped: ResourcesBySection = {
    attention: [],
    settled: [],
  };
  for (const resource of resources) {
    grouped[deriveResourceSection(resource, nowMs)].push(resource);
  }
  return grouped;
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
    role: incoming.source === "user" ? incoming.role : current.role === "blocking" ? "blocking" : incoming.role,
    metadata: { ...current.metadata, ...incoming.metadata },
  };
  const next = [...existing];
  next[index] = merged;
  return { resources: next, changed: true };
}

const RESOURCE_TYPE_LABEL: Readonly<Record<ResourceType, string>> = {
  github_repo: "Repository",
  github_branch: "Branch",
  github_pr: "Pull request",
  github_issue: "Issue",
  github_check: "Check",
  github_release: "Release",
  agent_session: "Agent session",
  sandbox: "Workspace",
  preview: "Preview",
  mockingbird_fleet: "Emulator",
  folder: "Folder",
  service: "Service",
  process: "Process",
  custom: "Resource",
  artifact: "File",
  url: "Link",
};

/** What kind of entity a resource is, in a word or two: "Repository", "Pull request", "Workspace". */
export function resourceTypeLabel(type: ResourceType): string {
  return RESOURCE_TYPE_LABEL[type];
}

/**
 * The secondary line under a resource's name in the Resources pane. It always says what the entity
 * is (repository, pull request, workspace, ...) and adds the resource's own detail (a PR title, a
 * branch, a port) unless that detail already says it.
 */
export function describeResource(resource: Pick<ResourceAssociation, "type" | "subtitle">): string {
  const label = resourceTypeLabel(resource.type);
  const detail = (resource.subtitle ?? "").trim();
  if (!detail) return label;
  if (detail.toLowerCase().includes(label.toLowerCase())) return detail;
  return `${label} · ${detail}`;
}

const GITHUB_SLUG = "[A-Za-z0-9](?:[A-Za-z0-9._-]*)";

/**
 * The canonical identity for what an agent calls a GitHub repository, pull request or issue, so the
 * agent's own `resource_associate` call and a user's `@repo:` mention (or a later webhook) are one
 * row, not two. Anything it cannot recognise is left as the agent named it.
 */
export function canonicalizeAgentResource(input: {
  readonly id: string;
  readonly type: ResourceType;
  readonly displayName: string;
  readonly url?: string;
}): { readonly id: string; readonly metadata: ResourceMetadata } {
  if (["folder", "service", "process", "custom"].includes(input.type)) {
    const value = input.displayName.trim();
    return { id: input.type + ":" + value, metadata: input.type === "folder" ? { artifactKey: value } : {} };
  }
  const candidates = [input.url ?? "", input.id, input.displayName].map((v) => v.trim());
  const first = <T>(read: (text: string) => T | null): T | null => {
    for (const candidate of candidates) {
      const hit = read(candidate);
      if (hit) return hit;
    }
    return null;
  };
  if (input.type === "github_repo") {
    const repo = first((text) => {
      const m = new RegExp(`^(?:https?://github\\.com/|github:repo:)?(${GITHUB_SLUG})/(${GITHUB_SLUG})/?$`, "i").exec(text);
      const repo = m?.[2]?.replace(/\.git$/i, "");
      return m && repo ? { owner: m[1]!, repo } : null;
    });
    if (repo) return { id: canonicalResourceId({ type: "github_repo", ...repo }), metadata: repo };
  }
  if (input.type === "github_pr" || input.type === "github_issue") {
    const kind = input.type === "github_pr" ? "pull" : "issues";
    const ref = first((text) => {
      const m =
        new RegExp(`github\\.com/(${GITHUB_SLUG})/(${GITHUB_SLUG})/${kind}/(\\d+)`, "i").exec(text) ??
        new RegExp(`^(?:github:(?:pr|issue):)?(${GITHUB_SLUG})/(${GITHUB_SLUG})#(\\d+)$`, "i").exec(text);
      return m ? { owner: m[1]!, repo: m[2]!, number: Number(m[3]) } : null;
    });
    if (ref) {
      return {
        id: canonicalResourceId({ type: input.type, ...ref }),
        metadata: ref,
      };
    }
  }
  return { id: input.id, metadata: {} };
}

const DEDUPED_TYPES: ReadonlySet<ResourceType> = new Set(["github_repo", "github_branch", "github_pr", "github_issue", "github_release"]);

/**
 * Collapses rows that name the same GitHub entity under different ids (older threads hold both a
 * user's `@repo:` row and the agent's own). Keeps the newest row, at the position of the first.
 */
export function dedupeResourcesForDisplay(resources: readonly ResourceAssociation[]): ResourceAssociation[] {
  const winner = new Map<string, ResourceAssociation>();
  const keyOf = (r: ResourceAssociation) => (DEDUPED_TYPES.has(r.type) ? `${r.type}:${r.displayName.trim().toLowerCase()}` : r.id);
  for (const r of resources) {
    const key = keyOf(r);
    const current = winner.get(key);
    if (!current || r.version >= current.version) winner.set(key, r);
  }
  const emitted = new Set<string>();
  const out: ResourceAssociation[] = [];
  for (const r of resources) {
    const key = keyOf(r);
    if (emitted.has(key)) continue;
    emitted.add(key);
    out.push(winner.get(key)!);
  }
  return out;
}
