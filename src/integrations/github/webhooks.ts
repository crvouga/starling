import type { UserPreferences } from "../../domain/types.ts";
import type { SnoozeWakeEventType } from "../../domain/lifecycle.ts";
import {
  canonicalResourceId,
  type ResourceAssociation,
} from "../../domain/resources.ts";
import { wrapUntrustedExternalContent } from "../../domain/security.ts";
import {
  checkRunToResource,
  issueToResource,
  pullRequestToResource,
} from "./client.ts";

export interface ParsedWebhookEffect {
  readonly deliveryId: string;
  readonly eventName: string;
  readonly resourceUpdates: readonly ResourceAssociation[];
  readonly lookupResourceIds: readonly string[];
  readonly wakeEventType: SnoozeWakeEventType;
  readonly summary: string;
  readonly automatedIssueCandidate?: {
    readonly repoFullName: string;
    readonly issueNumber: number;
    readonly authorLogin: string;
    readonly title: string;
    readonly untrustedPromptEnvelope: string;
    readonly issueResource: ResourceAssociation;
  };
}

/**
 * Pure GitHub webhook payload translator.
 * Maps GitHub webhook events into deduplicated, monotonic ResourceAssociation updates
 * and snooze wake event signals without performing I/O or trusting free text as authorization.
 */
export function parseGitHubWebhookEvent(params: {
  eventName: string;
  deliveryId: string;
  payload: Record<string, unknown>;
  receivedAtMs: number;
}): ParsedWebhookEffect | null {
  const repoObj = params.payload.repository as
    | { name?: string; full_name?: string; owner?: { login?: string } }
    | undefined;
  const owner = repoObj?.owner?.login ?? repoObj?.full_name?.split("/")[0];
  const repo = repoObj?.name ?? repoObj?.full_name?.split("/")[1];
  if (!owner || !repo) return null;

  const repoId = canonicalResourceId({ type: "github_repo", owner, repo });

  switch (params.eventName) {
    case "pull_request": {
      const pr = params.payload.pull_request as Record<string, unknown> | undefined;
      if (!pr || typeof pr.number !== "number") return null;
      const head = (pr.head ?? {}) as Record<string, unknown>;
      const base = (pr.base ?? {}) as Record<string, unknown>;
      const updatedAtMs = parseTimestamp(pr.updated_at, params.receivedAtMs);
      const resource = pullRequestToResource({
        owner,
        repo,
        pr: {
          number: pr.number,
          title: String(pr.title ?? `PR #${pr.number}`),
          body: typeof pr.body === "string" ? pr.body : null,
          state: pr.state === "closed" ? "closed" : "open",
          merged: Boolean(pr.merged),
          draft: Boolean(pr.draft),
          headRef: String(head.ref ?? ""),
          headSha: String(head.sha ?? ""),
          baseRef: String(base.ref ?? "main"),
          htmlUrl: String(pr.html_url ?? ""),
          mergeable: typeof pr.mergeable === "boolean" ? pr.mergeable : null,
          mergeableState: typeof pr.mergeable_state === "string" ? pr.mergeable_state : null,
          autoMergeEnabled: Boolean(pr.auto_merge),
          reviewDecision: "NONE",
        },
        role: "blocking",
        source: "webhook",
        nowMs: params.receivedAtMs,
        version: updatedAtMs,
        deliveryId: params.deliveryId,
      });

      const action = String(params.payload.action ?? "updated");
      const wakeEventType: SnoozeWakeEventType =
        Boolean(pr.merged)
          ? "pr_merged"
          : action === "reopened"
            ? "resource_reopened"
            : "any_resource_change";

      return {
        deliveryId: params.deliveryId,
        eventName: params.eventName,
        resourceUpdates: [resource],
        lookupResourceIds: [resource.id, repoId],
        wakeEventType,
        summary: `PR ${owner}/${repo}#${pr.number} ${Boolean(pr.merged) ? "merged" : action}`,
      };
    }

    case "pull_request_review": {
      const pr = params.payload.pull_request as Record<string, unknown> | undefined;
      const review = params.payload.review as Record<string, unknown> | undefined;
      if (!pr || typeof pr.number !== "number" || !review) return null;
      const head = (pr.head ?? {}) as Record<string, unknown>;
      const base = (pr.base ?? {}) as Record<string, unknown>;
      const reviewState = String(review.state ?? "").toUpperCase();
      const reviewDecision =
        reviewState === "APPROVED"
          ? "APPROVED"
          : reviewState === "CHANGES_REQUESTED"
            ? "CHANGES_REQUESTED"
            : "REVIEW_REQUIRED";
      const submittedAtMs = parseTimestamp(review.submitted_at, params.receivedAtMs);

      const resource = pullRequestToResource({
        owner,
        repo,
        pr: {
          number: pr.number,
          title: String(pr.title ?? `PR #${pr.number}`),
          body: typeof pr.body === "string" ? pr.body : null,
          state: pr.state === "closed" ? "closed" : "open",
          merged: Boolean(pr.merged),
          draft: Boolean(pr.draft),
          headRef: String(head.ref ?? ""),
          headSha: String(head.sha ?? ""),
          baseRef: String(base.ref ?? "main"),
          htmlUrl: String(pr.html_url ?? ""),
          mergeable: typeof pr.mergeable === "boolean" ? pr.mergeable : null,
          mergeableState: typeof pr.mergeable_state === "string" ? pr.mergeable_state : null,
          autoMergeEnabled: Boolean(pr.auto_merge),
          reviewDecision,
        },
        role: "blocking",
        source: "webhook",
        nowMs: params.receivedAtMs,
        version: submittedAtMs,
        deliveryId: params.deliveryId,
      });

      return {
        deliveryId: params.deliveryId,
        eventName: params.eventName,
        resourceUpdates: [resource],
        lookupResourceIds: [resource.id, repoId],
        wakeEventType: "pr_reviewed",
        summary: `PR ${owner}/${repo}#${pr.number} reviewed (${reviewState.toLowerCase()})`,
      };
    }

    case "issues": {
      const issue = params.payload.issue as Record<string, unknown> | undefined;
      if (!issue || typeof issue.number !== "number") return null;
      const action = String(params.payload.action ?? "edited");
      const updatedAtMs = parseTimestamp(issue.updated_at, params.receivedAtMs);
      const login = (issue.user as Record<string, unknown> | undefined)?.login;
      const authorLogin = typeof login === "string" && login.trim() ? login : undefined;
      const issueResource = issueToResource({
        owner,
        repo,
        issue: {
          number: issue.number,
          title: String(issue.title ?? `Issue #${issue.number}`),
          body: typeof issue.body === "string" ? issue.body : null,
          state: issue.state === "closed" ? "closed" : "open",
          stateReason:
            action === "reopened"
              ? "reopened"
              : ((issue.state_reason as "completed" | "not_planned" | "reopened" | null) ?? null),
          htmlUrl: String(issue.html_url ?? ""),
          authorLogin: authorLogin ?? "unknown",
          labels: Array.isArray(issue.labels)
            ? issue.labels.map((l) => String((l as Record<string, unknown>)?.name ?? l))
            : [],
        },
        role: "blocking",
        source: "webhook",
        nowMs: params.receivedAtMs,
        version: updatedAtMs,
        deliveryId: params.deliveryId,
      });

      return {
        deliveryId: params.deliveryId,
        eventName: params.eventName,
        resourceUpdates: [issueResource],
        lookupResourceIds: [issueResource.id, repoId],
        wakeEventType: action === "reopened" ? "resource_reopened" : "any_resource_change",
        summary: `Issue ${owner}/${repo}#${issue.number} ${action}`,
        automatedIssueCandidate:
          authorLogin && (action === "opened" || action === "labeled")
            ? {
                repoFullName: `${owner}/${repo}`,
                issueNumber: issue.number,
                authorLogin,
                title: String(issue.title ?? `Issue #${issue.number}`),
                untrustedPromptEnvelope: wrapUntrustedExternalContent({
                  source: "github_issue",
                  identifier: `${owner}/${repo}#${issue.number}`,
                  body: `${String(issue.title ?? "")}\n\n${String(issue.body ?? "")}`,
                }),
                issueResource,
              }
            : undefined,
      };
    }

    case "check_run": {
      const check = params.payload.check_run as Record<string, unknown> | undefined;
      if (!check) return null;
      const headSha = String(check.head_sha ?? "HEAD");
      const version = parseTimestamp(
        check.completed_at ?? check.started_at,
        params.receivedAtMs,
      );
      const resource = checkRunToResource({
        owner,
        repo,
        ref: headSha,
        check: {
          id: Number(check.id ?? 0),
          name: String(check.name ?? "CI"),
          status: (check.status as "queued" | "in_progress" | "completed") ?? "queued",
          conclusion: typeof check.conclusion === "string" ? check.conclusion : null,
          htmlUrl: typeof check.html_url === "string" ? check.html_url : null,
        },
        role: "blocking",
        source: "webhook",
        nowMs: params.receivedAtMs,
        version,
        deliveryId: params.deliveryId,
      });

      const prNumbers = Array.isArray(check.pull_requests)
        ? (check.pull_requests as Array<{ number?: number }>)
            .map((p) => p.number)
            .filter((n): n is number => typeof n === "number")
        : [];
      const prIds = prNumbers.map((num) =>
        canonicalResourceId({ type: "github_pr", owner, repo, number: num }),
      );

      const wakeEventType: SnoozeWakeEventType =
        resource.resolution === "failed"
          ? "ci_failed"
          : resource.resolution === "resolved"
            ? "ci_completed"
            : "any_resource_change";

      return {
        deliveryId: params.deliveryId,
        eventName: params.eventName,
        resourceUpdates: [resource],
        lookupResourceIds: [resource.id, ...prIds, repoId],
        wakeEventType,
        summary: `Check '${resource.displayName}' ${resource.state}`,
      };
    }

    case "release": {
      const release = params.payload.release as Record<string, unknown> | undefined;
      if (!release || typeof release.tag_name !== "string") return null;
      const resource: ResourceAssociation = {
        id: canonicalResourceId({
          type: "github_release",
          owner,
          repo,
          tag: release.tag_name,
        }),
        type: "github_release",
        displayName: `${owner}/${repo} ${release.tag_name}`,
        subtitle: String(release.name ?? release.tag_name),
        state: String(params.payload.action ?? "published"),
        resolution: params.payload.action === "published" ? "resolved" : "in_progress",
        role: "informational",
        source: "webhook",
        url: typeof release.html_url === "string" ? release.html_url : undefined,
        availableActions: [{ kind: "open_external", label: "Open on GitHub" }],
        metadata: { owner, repo, releaseTag: release.tag_name },
        lastSyncedAtMs: params.receivedAtMs,
        staleAfterMs: null,
        version: params.receivedAtMs,
        lastDeliveryId: params.deliveryId,
      };
      return {
        deliveryId: params.deliveryId,
        eventName: params.eventName,
        resourceUpdates: [resource],
        lookupResourceIds: [resource.id, repoId],
        wakeEventType: "any_resource_change",
        summary: `Release ${release.tag_name} ${String(params.payload.action ?? "updated")}`,
      };
    }

    default:
      return null;
  }
}

/** Resource subscriptions authorize updates independently of permission to start a run. */
export function authorizedGitHubActions(
  event: ParsedWebhookEffect,
  subscribedThreadIds: readonly string[],
  preferences?: Pick<UserPreferences, "issueAutomationRepos" | "issueAutomationTrustedActors">,
) {
  const updates = subscribedThreadIds.map((threadId) => ({
    threadId,
    resourceUpdates: event.resourceUpdates,
    wakeEventType: event.wakeEventType,
  }));
  const issue = event.automatedIssueCandidate;
  const createThread = issue && preferences && isAuthorizedIssueAutomation({
    repoFullName: issue.repoFullName,
    authorLogin: issue.authorLogin,
    enabledRepos: preferences.issueAutomationRepos,
    trustedActors: preferences.issueAutomationTrustedActors,
  }) ? {
    opId: `wh_${event.deliveryId}`,
    title: `${issue.repoFullName}#${issue.issueNumber}: ${issue.title}`,
    prompt: `Investigate and resolve this issue:\n\n${issue.untrustedPromptEnvelope}`,
    origin: "webhook" as const,
    resource: issue.issueResource,
  } : undefined;
  return { updates, createThread };
}

export function isAuthorizedIssueAutomation(params: {
  repoFullName: string;
  authorLogin: string;
  enabledRepos: readonly string[];
  trustedActors: readonly string[];
}): boolean {
  const repoMatch = params.enabledRepos.some(
    (r) => r.toLowerCase() === params.repoFullName.toLowerCase(),
  );
  const actorMatch = params.trustedActors.some(
    (a) => a.toLowerCase() === params.authorLogin.toLowerCase(),
  );
  return repoMatch && actorMatch;
}

function parseTimestamp(value: unknown, fallbackMs: number): number {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}
