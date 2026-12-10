import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  computeObligationFingerprint,
  deriveThreadLifecycle,
  evaluateSnoozeWake,
  type AgentRunStatus,
  type AgentRunSummary,
  type DeliverableStatus,
  type ExecutionFailureState,
  type ManualSettlement,
  type ProviderFailureState,
  type SnoozeRule,
  type SnoozeWakeEventType,
  type ThreadLifecycleInput,
  type ThreadSection,
  type TrackedDeliverable,
} from "../src/domain/lifecycle.ts";
import {
  canonicalResourceId,
  deriveCheckResolution,
  deriveIssueResolution,
  derivePullRequestResolution,
  deriveResourceSection,
  groupResourcesBySection,
  isResourceStale,
  upsertResourceAssociation,
  type ResourceAssociation,
  type ResourceResolution,
  type ResourceRole,
  type ResourceSource,
  type ResourceType,
} from "../src/domain/resources.ts";

const BASE_TIME = 1_700_000_000_000;

function makeResource(overrides: Partial<ResourceAssociation> & { id: string }): ResourceAssociation {
  const type: ResourceType = overrides.type ?? "github_pr";
  return {
    type,
    displayName: overrides.displayName ?? overrides.id,
    subtitle: overrides.subtitle ?? "Resource",
    state: overrides.state ?? "open_ready_for_review",
    resolution: overrides.resolution ?? "unresolved",
    role: overrides.role ?? "blocking",
    source: overrides.source ?? "webhook",
    availableActions: overrides.availableActions ?? [],
    metadata: overrides.metadata ?? {},
    lastSyncedAtMs: overrides.lastSyncedAtMs ?? BASE_TIME,
    staleAfterMs: overrides.staleAfterMs !== undefined ? overrides.staleAfterMs : 30 * 60 * 1_000,
    version: overrides.version ?? BASE_TIME,
    lastDeliveryId: overrides.lastDeliveryId,
    url: overrides.url,
    ...overrides,
  };
}

function makeInput(overrides: Partial<ThreadLifecycleInput> = {}): ThreadLifecycleInput {
  return {
    nowMs: BASE_TIME,
    runs: [],
    queuedMessagesCount: 0,
    pendingApprovalsCount: 0,
    pendingClarification: false,
    providerFailure: null,
    executionFailure: null,
    resources: [],
    deliverables: [],
    hasCompletedWork: false,
    awaitingUserFeedback: false,
    snooze: null,
    manualSettlement: null,
    ...overrides,
  };
}

function makeRun(overrides: Partial<AgentRunSummary> & { id: string; status: AgentRunStatus }): AgentRunSummary {
  return {
    startedAtMs: BASE_TIME - 5_000,
    updatedAtMs: BASE_TIME - 1_000,
    ...overrides,
  };
}

describe("Thread lifecycle derivation", () => {
  describe("Multiple repositories & multiple PRs with partial completion", () => {
    it("does NOT settle when 1 PR is merged and another PR in a second repo is still open", () => {
      const pr1 = makeResource({
        id: canonicalResourceId({ type: "github_pr", owner: "acme", repo: "api", number: 10 }),
        type: "github_pr",
        displayName: "acme/api#10",
        state: "merged",
        resolution: "resolved",
        role: "blocking",
      });
      const pr2 = makeResource({
        id: canonicalResourceId({ type: "github_pr", owner: "acme", repo: "web", number: 24 }),
        type: "github_pr",
        displayName: "acme/web#24",
        state: "open_ready_for_review",
        resolution: "unresolved",
        role: "blocking",
      });

      const decision = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [pr1, pr2],
        }),
      );

      expect(decision.section).toBe("attention");
      expect(decision.reasonCode).toBe("resource_needs_review");
      expect(decision.canAutoSettle).toBe(false);
      expect(decision.blockingResourceCount).toBe(2);
      expect(decision.unresolvedObligations).toHaveLength(1);
      expect(decision.unresolvedObligations[0]?.resourceId).toBe(pr2.id);
    });

    it("auto-settles once PRs across all repositories are merged", () => {
      const pr1 = makeResource({
        id: canonicalResourceId({ type: "github_pr", owner: "acme", repo: "api", number: 10 }),
        type: "github_pr",
        state: "merged",
        resolution: "resolved",
        role: "blocking",
      });
      const pr2 = makeResource({
        id: canonicalResourceId({ type: "github_pr", owner: "acme", repo: "web", number: 24 }),
        type: "github_pr",
        state: "merged",
        resolution: "resolved",
        role: "blocking",
      });

      const decision = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [pr1, pr2],
        }),
      );

      expect(decision.section).toBe("settled");
      expect(decision.reasonCode).toBe("auto_settled");
      expect(decision.canAutoSettle).toBe(true);
      expect(decision.blockingResourceCount).toBe(2);
      expect(decision.unresolvedObligations).toHaveLength(0);
    });

    it("stays Working when one PR is merged and the second PR has auto-merge waiting on CI", () => {
      const pr1 = makeResource({
        id: canonicalResourceId({ type: "github_pr", owner: "acme", repo: "api", number: 10 }),
        state: "merged",
        resolution: "resolved",
      });
      const pr2Derived = derivePullRequestResolution({
        state: "open",
        merged: false,
        autoMergeEnabled: true,
        checksPending: true,
      });
      const pr2 = makeResource({
        id: canonicalResourceId({ type: "github_pr", owner: "acme", repo: "web", number: 24 }),
        state: pr2Derived.state,
        resolution: pr2Derived.resolution,
      });

      const decision = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [pr1, pr2],
        }),
      );

      expect(pr2Derived).toEqual({ state: "auto_merge_waiting", resolution: "in_progress" });
      expect(decision.section).toBe("working");
      expect(decision.reasonCode).toBe("autonomous_operation_in_progress");
      expect(decision.inProgressCount).toBe(1);
    });
  });

  describe("CI failure, retry & cancelled check semantics", () => {
    it("routes failed check with no active agent to Ready (ci_failed)", () => {
      const check = makeResource({
        id: canonicalResourceId({ type: "github_check", owner: "acme", repo: "app", ref: "abc1234", name: "test" }),
        type: "github_check",
        displayName: "test",
        ...deriveCheckResolution({ status: "completed", conclusion: "failure" }),
      });

      const decision = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [check],
        }),
      );

      expect(decision.section).toBe("attention");
      expect(decision.reasonCode).toBe("ci_failed");
      expect(decision.unresolvedObligations[0]?.attentionRequired).toBe(true);
    });

    it("routes failed check with an active agent retrying the fix to Working (agent_running)", () => {
      const check = makeResource({
        id: canonicalResourceId({ type: "github_check", owner: "acme", repo: "app", ref: "abc1234", name: "test" }),
        type: "github_check",
        ...deriveCheckResolution({ status: "completed", conclusion: "failure" }),
      });

      const decision = deriveThreadLifecycle(
        makeInput({
          runs: [makeRun({ id: "run_retry", status: "running" })],
          resources: [check],
        }),
      );

      expect(decision.section).toBe("working");
      expect(decision.reasonCode).toBe("agent_running");
      const checkObligation = decision.unresolvedObligations.find((o) => o.resourceId === check.id);
      expect(checkObligation).toBeDefined();
      expect(checkObligation?.attentionRequired).toBe(false);
    });

    it("treats cancelled, timed_out, action_required, and stale checks as failed — NEVER silently resolved", () => {
      for (const conclusion of ["cancelled", "timed_out", "action_required", "stale", "failure"] as const) {
        const derived = deriveCheckResolution({ status: "completed", conclusion });
        expect(derived).toEqual({ state: conclusion, resolution: "failed" });

        const check = makeResource({
          id: canonicalResourceId({
            type: "github_check",
            owner: "acme",
            repo: "app",
            ref: "deadbeef",
            name: `job-${conclusion}`,
          }),
          type: "github_check",
          state: derived.state,
          resolution: derived.resolution,
        });

        const decision = deriveThreadLifecycle(
          makeInput({
            hasCompletedWork: true,
            resources: [check],
          }),
        );

        expect(decision.section).toBe("attention");
        expect(decision.reasonCode).toBe("ci_failed");
        expect(decision.canAutoSettle).toBe(false);
      }
    });

    it("resolves success, neutral, and skipped checks, and treats unknown conclusions conservatively", () => {
      for (const conclusion of ["success", "neutral", "skipped"] as const) {
        expect(deriveCheckResolution({ status: "completed", conclusion })).toEqual({
          state: conclusion,
          resolution: "resolved",
        });
      }
      expect(deriveCheckResolution({ status: "in_progress", conclusion: null })).toEqual({
        state: "in_progress",
        resolution: "in_progress",
      });
      expect(deriveCheckResolution({ status: "completed", conclusion: null })).toEqual({
        state: "unknown",
        resolution: "unknown",
      });
      expect(deriveCheckResolution({ status: "completed", conclusion: "custom_mystery" })).toEqual({
        state: "custom_mystery",
        resolution: "unknown",
      });
    });

    it("transitions from failed check to Working during CI re-run and to Settled once green", () => {
      const checkId = canonicalResourceId({
        type: "github_check",
        owner: "acme",
        repo: "app",
        ref: "abc1234",
        name: "ci",
      });

      const retrying = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [
            makeResource({
              id: checkId,
              type: "github_check",
              ...deriveCheckResolution({ status: "in_progress", conclusion: null }),
            }),
          ],
        }),
      );
      expect(retrying.section).toBe("working");
      expect(retrying.reasonCode).toBe("autonomous_operation_in_progress");

      const passed = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [
            makeResource({
              id: checkId,
              type: "github_check",
              ...deriveCheckResolution({ status: "completed", conclusion: "success" }),
            }),
          ],
        }),
      );
      expect(passed.section).toBe("settled");
      expect(passed.reasonCode).toBe("auto_settled");
    });
  });

  describe("Concurrent agents & queued messages", () => {
    it("keeps thread Working when multiple concurrent runs or queued messages exist", () => {
      const decision = deriveThreadLifecycle(
        makeInput({
          runs: [
            makeRun({ id: "run_1", status: "running" }),
            makeRun({ id: "run_2", status: "queued" }),
          ],
          queuedMessagesCount: 2,
        }),
      );

      expect(decision.section).toBe("working");
      expect(decision.reasonCode).toBe("agent_running");
      expect(decision.inProgressCount).toBe(3); // 2 runs + queued_message
    });

    it("stays Working (messages_queued) when no run is active yet but messages are queued", () => {
      const decision = deriveThreadLifecycle(
        makeInput({
          runs: [makeRun({ id: "run_done", status: "completed" })],
          queuedMessagesCount: 1,
          hasCompletedWork: true,
        }),
      );

      expect(decision.section).toBe("working");
      expect(decision.reasonCode).toBe("messages_queued");
      expect(decision.inProgressCount).toBe(1);
    });

    it("ignores earlier failed run once a newer run is active or succeeded", () => {
      const withNewerCompleted = deriveThreadLifecycle(
        makeInput({
          runs: [
            makeRun({ id: "run_1", status: "failed", updatedAtMs: BASE_TIME - 10_000, errorMessage: "Timeout" }),
            makeRun({ id: "run_2", status: "completed", updatedAtMs: BASE_TIME - 1_000 }),
          ],
          hasCompletedWork: true,
        }),
      );
      expect(withNewerCompleted.section).toBe("settled");

      const withLatestFailed = deriveThreadLifecycle(
        makeInput({
          runs: [
            makeRun({ id: "run_1", status: "completed", updatedAtMs: BASE_TIME - 10_000 }),
            makeRun({ id: "run_2", status: "failed", updatedAtMs: BASE_TIME - 1_000, errorMessage: "OOM" }),
          ],
          hasCompletedWork: true,
        }),
      );
      expect(withLatestFailed.section).toBe("attention");
      expect(withLatestFailed.reasonCode).toBe("execution_failure");
      expect(withLatestFailed.reason).toBe("OOM");
    });
  });

  describe("Pending approvals, clarifications & provider failures", () => {
    it("routes to Ready (approval_pending) even when background agents, queued commands, and CI are running", () => {
      const decision = deriveThreadLifecycle(
        makeInput({
          runs: [makeRun({ id: "run_bg", status: "running" })],
          queuedMessagesCount: 3,
          pendingApprovalsCount: 1,
          resources: [
            makeResource({
              id: canonicalResourceId({ type: "github_check", owner: "acme", repo: "app", ref: "abc", name: "ci" }),
              type: "github_check",
              state: "in_progress",
              resolution: "in_progress",
            }),
          ],
        }),
      );

      expect(decision.section).toBe("attention");
      expect(decision.reasonCode).toBe("approval_pending");
      expect(decision.inProgressCount).toBe(3); // agent_run + queued_message + check
    });

    it("routes to Ready (approval_pending) when a run has status waiting_approval", () => {
      const decision = deriveThreadLifecycle(
        makeInput({
          runs: [
            makeRun({ id: "run_1", status: "waiting_approval" }),
            makeRun({ id: "run_2", status: "running" }),
          ],
        }),
      );

      expect(decision.section).toBe("attention");
      expect(decision.reasonCode).toBe("approval_pending");
    });

    it("routes to Ready (clarification_needed) even when background work is running", () => {
      const decisionFromFlag = deriveThreadLifecycle(
        makeInput({
          runs: [makeRun({ id: "run_bg", status: "running" })],
          pendingClarification: true,
        }),
      );
      expect(decisionFromFlag.section).toBe("attention");
      expect(decisionFromFlag.reasonCode).toBe("clarification_needed");

      const decisionFromRun = deriveThreadLifecycle(
        makeInput({
          runs: [makeRun({ id: "run_ask", status: "waiting_input" })],
          queuedMessagesCount: 1,
        }),
      );
      expect(decisionFromRun.section).toBe("attention");
      expect(decisionFromRun.reasonCode).toBe("clarification_needed");
    });

    it("routes to Ready (provider_failure) on quota/auth errors even if queued work exists", () => {
      const decision = deriveThreadLifecycle(
        makeInput({
          queuedMessagesCount: 2,
          providerFailure: {
            code: "SUBSCRIPTION_EXHAUSTED",
            message: "ChatGPT subscription allowance exhausted",
            kind: "quota",
            recoverable: true,
            occurredAtMs: BASE_TIME,
          },
        }),
      );
      expect(decision.section).toBe("attention");
      expect(decision.reasonCode).toBe("provider_failure");
    });
  });

  describe("Snoozing & awakening", () => {
    it("snoozes until_time without cancelling active background work and sets nextAlarmAtMs", () => {
      const wakeAtMs = BASE_TIME + 120_000;
      const decision = deriveThreadLifecycle(
        makeInput({
          runs: [makeRun({ id: "run_1", status: "running" })],
          snooze: {
            kind: "until_time",
            wakeAtMs,
            createdAtMs: BASE_TIME,
            reason: "Check back in 2 minutes",
          },
        }),
      );

      expect(decision.section).toBe("snoozed");
      expect(decision.reasonCode).toBe("snoozed_until_time");
      expect(decision.snoozeExpired).toBe(false);
      expect(decision.inProgressCount).toBe(1);
      expect(decision.unresolvedObligations.some((o) => o.kind === "agent_run")).toBe(true);
      expect(decision.nextAlarmAtMs).toBe(wakeAtMs);
    });

    it("wakes from until_time snooze once nowMs >= wakeAtMs", () => {
      const wakeAtMs = BASE_TIME + 60_000;
      const decision = deriveThreadLifecycle(
        makeInput({
          nowMs: wakeAtMs,
          resources: [
            makeResource({
              id: canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 7 }),
              state: "open_ready_for_review",
              resolution: "unresolved",
              lastSyncedAtMs: wakeAtMs,
            }),
          ],
          snooze: {
            kind: "until_time",
            wakeAtMs,
            createdAtMs: BASE_TIME,
          },
        }),
      );

      expect(decision.section).toBe("attention");
      expect(decision.snoozeExpired).toBe(true);
      expect(decision.reasonCode).toBe("resource_needs_review");
    });

    it("snoozes until_event while unmatched and wakes once matchedAtMs is set", () => {
      const snooze: SnoozeRule = {
        kind: "until_event",
        eventTypes: ["ci_failed", "pr_merged"],
        createdAtMs: BASE_TIME,
      };

      const snoozed = deriveThreadLifecycle(
        makeInput({
          resources: [
            makeResource({
              id: canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 9 }),
              state: "checks_pending",
              resolution: "in_progress",
            }),
          ],
          snooze,
        }),
      );
      expect(snoozed.section).toBe("snoozed");
      expect(snoozed.reasonCode).toBe("snoozed_until_event");
      expect(snoozed.inProgressCount).toBe(1);

      const woke = deriveThreadLifecycle(
        makeInput({
          resources: [
            makeResource({
              id: canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 9 }),
              state: "checks_failing",
              resolution: "failed",
            }),
          ],
          snooze: { ...snooze, matchedAtMs: BASE_TIME + 10_000 },
        }),
      );
      expect(woke.section).toBe("attention");
      expect(woke.reasonCode).toBe("ci_failed");
      expect(woke.snoozeExpired).toBe(true);
    });

    it("auto-settles immediately if all obligations resolve while snoozed", () => {
      const pr = makeResource({
        id: canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 42 }),
        state: "merged",
        resolution: "resolved",
      });

      const decision = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [pr],
          snooze: {
            kind: "until_time",
            wakeAtMs: BASE_TIME + 3_600_000,
            createdAtMs: BASE_TIME,
          },
        }),
      );

      expect(decision.section).toBe("settled");
      expect(decision.reasonCode).toBe("auto_settled");
      expect(decision.canAutoSettle).toBe(true);
    });

    it("evaluates snooze wake events accurately for time, event type, wildcard, and resource filter", () => {
      expect(
        evaluateSnoozeWake(null, { type: "ci_completed", occurredAtMs: BASE_TIME }),
      ).toEqual({ shouldWake: false, updatedSnooze: null });

      const timeRule: SnoozeRule = {
        kind: "until_time",
        wakeAtMs: BASE_TIME + 10_000,
        createdAtMs: BASE_TIME,
      };
      expect(
        evaluateSnoozeWake(timeRule, { type: "ci_completed", occurredAtMs: BASE_TIME + 5_000 }),
      ).toEqual({ shouldWake: false, updatedSnooze: timeRule });
      expect(
        evaluateSnoozeWake(timeRule, { type: "ci_completed", occurredAtMs: BASE_TIME + 10_000 }),
      ).toEqual({ shouldWake: true, updatedSnooze: null });

      const scopedEventRule: SnoozeRule = {
        kind: "until_event",
        eventTypes: ["ci_failed"],
        resourceId: "github:pr:acme/app#1",
        createdAtMs: BASE_TIME,
      };
      // Wrong event type
      expect(
        evaluateSnoozeWake(scopedEventRule, {
          type: "pr_reviewed",
          resourceId: "github:pr:acme/app#1",
          occurredAtMs: BASE_TIME + 1_000,
        }).shouldWake,
      ).toBe(false);
      // Wrong resourceId
      expect(
        evaluateSnoozeWake(scopedEventRule, {
          type: "ci_failed",
          resourceId: "github:pr:acme/app#2",
          occurredAtMs: BASE_TIME + 1_000,
        }).shouldWake,
      ).toBe(false);
      // Exact match
      expect(
        evaluateSnoozeWake(scopedEventRule, {
          type: "ci_failed",
          resourceId: "github:pr:acme/app#1",
          occurredAtMs: BASE_TIME + 1_000,
        }),
      ).toEqual({ shouldWake: true, updatedSnooze: null });

      // Wildcard any_resource_change
      const wildcardRule: SnoozeRule = {
        kind: "until_event",
        eventTypes: ["any_resource_change"],
        createdAtMs: BASE_TIME,
      };
      expect(
        evaluateSnoozeWake(wildcardRule, {
          type: "resource_reopened",
          resourceId: "github:issue:acme/app#5",
          occurredAtMs: BASE_TIME + 1_000,
        }).shouldWake,
      ).toBe(true);
    });
  });

  describe("Reopened issues reactivating settled threads", () => {
    it("automatically reactivates a previously settled thread when an associated blocking issue is reopened", () => {
      const closed = deriveIssueResolution({ state: "closed", stateReason: "completed" });
      expect(closed).toEqual({ state: "closed_completed", resolution: "resolved" });

      const reopened = deriveIssueResolution({ state: "open", stateReason: "reopened" });
      expect(reopened).toEqual({ state: "reopened", resolution: "unresolved" });

      const issue = makeResource({
        id: canonicalResourceId({ type: "github_issue", owner: "acme", repo: "app", number: 88 }),
        type: "github_issue",
        state: reopened.state,
        resolution: reopened.resolution,
        role: "blocking",
      });

      const decision = deriveThreadLifecycle(
        makeInput({
          previousSection: "settled",
          hasCompletedWork: true,
          resources: [issue],
        }),
      );

      expect(decision.section).toBe("attention");
      expect(decision.reactivated).toBe(true);
      expect(decision.reasonCode).toBe("resource_needs_review");
      expect(decision.canAutoSettle).toBe(false);
    });
  });

  describe("Superseded pull requests (chain & cycle safety)", () => {
    it("keeps superseded PR unresolved while superseding PR is open, Working while in_progress, and settles once merged", () => {
      const pr1Id = canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 1 });
      const pr2Id = canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 2 });

      const makeSupersededPr1 = () =>
        makeResource({
          id: pr1Id,
          type: "github_pr",
          state: "superseded",
          resolution: "unresolved",
          metadata: { supersededByResourceId: pr2Id },
        });

      // Case 1: superseding PR is open -> NOT settled
      const openDecision = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [
            makeSupersededPr1(),
            makeResource({ id: pr2Id, state: "open_ready_for_review", resolution: "unresolved" }),
          ],
        }),
      );
      expect(openDecision.section).toBe("attention");
      expect(openDecision.canAutoSettle).toBe(false);

      // Case 2: superseding PR has checks running -> Working
      const inProgressDecision = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [
            makeSupersededPr1(),
            makeResource({ id: pr2Id, state: "checks_pending", resolution: "in_progress" }),
          ],
        }),
      );
      expect(inProgressDecision.section).toBe("working");
      expect(inProgressDecision.canAutoSettle).toBe(false);

      // Case 3: superseding PR is merged -> Settled!
      const mergedDecision = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [
            makeSupersededPr1(),
            makeResource({ id: pr2Id, state: "merged", resolution: "resolved" }),
          ],
        }),
      );
      expect(mergedDecision.section).toBe("settled");
      expect(mergedDecision.reasonCode).toBe("auto_settled");
    });

    it("resolves multi-hop supersession chains (PR1 -> PR2 -> PR3 merged)", () => {
      const pr1Id = canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 1 });
      const pr2Id = canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 2 });
      const pr3Id = canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 3 });

      const decision = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [
            makeResource({ id: pr1Id, state: "superseded", resolution: "unresolved", metadata: { supersededByResourceId: pr2Id } }),
            makeResource({ id: pr2Id, state: "superseded", resolution: "unresolved", metadata: { supersededByResourceId: pr3Id } }),
            makeResource({ id: pr3Id, state: "merged", resolution: "resolved" }),
          ],
        }),
      );

      expect(decision.section).toBe("settled");
      expect(decision.reasonCode).toBe("auto_settled");
    });

    it("handles cyclic PR supersession safely without infinite loops and never auto-settles", () => {
      const pr1Id = canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 101 });
      const pr2Id = canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 102 });

      const twoCycle = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [
            makeResource({ id: pr1Id, state: "superseded", resolution: "unresolved", metadata: { supersededByResourceId: pr2Id } }),
            makeResource({ id: pr2Id, state: "superseded", resolution: "unresolved", metadata: { supersededByResourceId: pr1Id } }),
          ],
        }),
      );
      expect(twoCycle.section).toBe("attention");
      expect(twoCycle.canAutoSettle).toBe(false);

      const selfCycle = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [
            makeResource({ id: pr1Id, state: "superseded", resolution: "unresolved", metadata: { supersededByResourceId: pr1Id } }),
          ],
        }),
      );
      expect(selfCycle.section).toBe("attention");
      expect(selfCycle.canAutoSettle).toBe(false);
    });
  });

  describe("Duplicate & out-of-order webhooks (upsertResourceAssociation)", () => {
    it("ignores duplicate deliveryId and out-of-order version, and merges newer updates cleanly", () => {
      const prId = canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 5 });
      const initial = makeResource({
        id: prId,
        state: "checks_pending",
        resolution: "in_progress",
        role: "blocking",
        version: 2000,
        lastDeliveryId: "del-2",
        metadata: { owner: "acme", repo: "app", number: 5, branch: "feat/x" },
      });

      // Exact duplicate deliveryId -> ignored
      const dup = upsertResourceAssociation([initial], {
        ...initial,
        state: "merged",
        resolution: "resolved",
        version: 3000,
        lastDeliveryId: "del-2",
      });
      expect(dup.changed).toBe(false);
      expect(dup.ignoredReason).toBe("duplicate_delivery");
      expect(dup.resources[0]?.state).toBe("checks_pending");

      // Out-of-order older version -> ignored
      const older = upsertResourceAssociation([initial], {
        ...initial,
        state: "draft",
        resolution: "unresolved",
        version: 1000,
        lastDeliveryId: "del-1",
      });
      expect(older.changed).toBe(false);
      expect(older.ignoredReason).toBe("out_of_order_version");
      expect(older.resources[0]?.state).toBe("checks_pending");

      // Newer version with webhook trying to downgrade role -> preserves blocking role & merges metadata
      const newer = upsertResourceAssociation([initial], {
        ...initial,
        state: "merged",
        resolution: "resolved",
        role: "informational",
        source: "webhook",
        version: 3000,
        lastDeliveryId: "del-3",
        metadata: { sha: "abc999" },
      });
      expect(newer.changed).toBe(true);
      expect(newer.resources[0]?.state).toBe("merged");
      expect(newer.resources[0]?.resolution).toBe("resolved");
      expect(newer.resources[0]?.role).toBe("blocking");
      expect(newer.resources[0]?.metadata).toMatchObject({
        owner: "acme",
        repo: "app",
        branch: "feat/x",
        sha: "abc999",
      });

      // Explicit user role downgrade IS honored
      const userDowngrade = upsertResourceAssociation(newer.resources, {
        ...newer.resources[0]!,
        role: "informational",
        source: "user",
        version: 4000,
        lastDeliveryId: undefined,
      });
      expect(userDowngrade.changed).toBe(true);
      expect(userDowngrade.resources[0]?.role).toBe("informational");
    });
  });

  describe("Unknown & stale blocking resource states", () => {
    it("treats unknown blocking resource conservatively and never auto-settles", () => {
      const unknownPr = makeResource({
        id: canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 12 }),
        state: "unknown",
        resolution: "unknown",
        role: "blocking",
      });

      const decision = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [unknownPr],
        }),
      );

      expect(decision.section).toBe("attention");
      expect(decision.reasonCode).toBe("resource_unknown_or_stale");
      expect(decision.canAutoSettle).toBe(false);
    });

    it("marks overdue blocking resource as stale and schedules nextAlarmAtMs before staleness", () => {
      const check = makeResource({
        id: canonicalResourceId({ type: "github_check", owner: "acme", repo: "app", ref: "abc", name: "build" }),
        type: "github_check",
        state: "in_progress",
        resolution: "in_progress",
        role: "blocking",
        lastSyncedAtMs: BASE_TIME,
        staleAfterMs: 15 * 60 * 1_000,
      });

      // Fresh: Working with nextAlarmAtMs at exact staleness boundary
      const fresh = deriveThreadLifecycle(
        makeInput({
          nowMs: BASE_TIME + 5 * 60 * 1_000,
          resources: [check],
        }),
      );
      expect(isResourceStale(check, BASE_TIME + 5 * 60 * 1_000)).toBe(false);
      expect(fresh.section).toBe("working");
      expect(fresh.nextAlarmAtMs).toBe(BASE_TIME + 15 * 60 * 1_000);

      // Past staleAfterMs: Ready (resource_unknown_or_stale), never auto-settles
      const staleNow = BASE_TIME + 15 * 60 * 1_000 + 1;
      expect(isResourceStale(check, staleNow)).toBe(true);
      const stale = deriveThreadLifecycle(
        makeInput({
          nowMs: staleNow,
          hasCompletedWork: true,
          resources: [check],
        }),
      );
      expect(stale.section).toBe("attention");
      expect(stale.reasonCode).toBe("resource_unknown_or_stale");
      expect(stale.canAutoSettle).toBe(false);
    });

    it("never marks resolved or informational resources as stale", () => {
      const resolvedBlocking = makeResource({
        id: "github:pr:acme/app#1",
        resolution: "resolved",
        role: "blocking",
        lastSyncedAtMs: BASE_TIME,
        staleAfterMs: 1_000,
      });
      const openInfo = makeResource({
        id: "github:issue:acme/app#2",
        type: "github_issue",
        resolution: "unresolved",
        role: "informational",
        lastSyncedAtMs: BASE_TIME,
        staleAfterMs: 1_000,
      });
      expect(isResourceStale(resolvedBlocking, BASE_TIME + 999_999)).toBe(false);
      expect(isResourceStale(openInfo, BASE_TIME + 999_999)).toBe(false);
    });
  });

  describe("Informational vs blocking resource roles", () => {
    it("allows settlement when only informational resources remain open, failed, or stale", () => {
      const openInfoIssue = makeResource({
        id: canonicalResourceId({ type: "github_issue", owner: "acme", repo: "app", number: 77 }),
        type: "github_issue",
        state: "open",
        resolution: "unresolved",
        role: "informational",
      });
      const failedInfoCheck = makeResource({
        id: canonicalResourceId({ type: "github_check", owner: "acme", repo: "app", ref: "abc", name: "optional-lint" }),
        type: "github_check",
        state: "failure",
        resolution: "failed",
        role: "informational",
      });

      const decision = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [openInfoIssue, failedInfoCheck],
        }),
      );

      expect(decision.section).toBe("settled");
      expect(decision.reasonCode).toBe("auto_settled");
      expect(decision.blockingResourceCount).toBe(0);
      expect(decision.unresolvedObligations).toHaveLength(0);
    });
  });

  describe("Threads without GitHub resources", () => {
    it("starts as Ready (new_thread) and settles cleanly once requested work completes", () => {
      const brandNew = deriveThreadLifecycle(makeInput());
      expect(brandNew.section).toBe("attention");
      expect(brandNew.reasonCode).toBe("new_thread");
      expect(brandNew.canAutoSettle).toBe(false);

      const completed = deriveThreadLifecycle(
        makeInput({
          runs: [makeRun({ id: "run_1", status: "completed" })],
          hasCompletedWork: true,
          awaitingUserFeedback: false,
        }),
      );
      expect(completed.section).toBe("settled");
      expect(completed.reasonCode).toBe("auto_settled");
      expect(completed.canAutoSettle).toBe(true);
      expect(completed.blockingResourceCount).toBe(0);
    });

    it("stays Ready when work completed but explicitly awaiting user feedback", () => {
      const awaiting = deriveThreadLifecycle(
        makeInput({
          runs: [makeRun({ id: "run_1", status: "completed" })],
          hasCompletedWork: true,
          awaitingUserFeedback: true,
        }),
      );
      expect(awaiting.section).toBe("attention");
      expect(awaiting.reasonCode).toBe("awaiting_user_feedback");
      expect(awaiting.unresolvedObligations).toHaveLength(1);
    });

    it("tracks explicit deliverables without GitHub resources", () => {
      const inProgress = deriveThreadLifecycle(
        makeInput({
          deliverables: [{ id: "del_1", title: "Write design doc", status: "in_progress" }],
        }),
      );
      expect(inProgress.section).toBe("working");
      expect(inProgress.reasonCode).toBe("autonomous_operation_in_progress");

      const done = deriveThreadLifecycle(
        makeInput({
          deliverables: [{ id: "del_1", title: "Write design doc", status: "completed" }],
        }),
      );
      expect(done.section).toBe("settled");
      expect(done.reasonCode).toBe("auto_settled");
    });
  });

  describe("Manual settlement acknowledgement & automatic reactivation", () => {
    it("requires acknowledging ALL unresolved obligations and auto-reactivates when a new obligation appears", () => {
      const pr1 = makeResource({
        id: canonicalResourceId({ type: "github_pr", owner: "acme", repo: "app", number: 15 }),
        state: "open_ready_for_review",
        resolution: "unresolved",
      });
      const initial = deriveThreadLifecycle(makeInput({ hasCompletedWork: true, resources: [pr1] }));
      expect(initial.unresolvedObligations).toHaveLength(1);
      const pr1ObligationId = initial.unresolvedObligations[0]!.id;

      // Partial / empty acknowledgement is NOT valid -> rejected/invalidated
      const unacked = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [pr1],
          manualSettlement: {
            settledAtMs: BASE_TIME,
            settledByUserId: "user_1",
            acknowledgedObligations: [],
            obligationFingerprint: initial.obligationFingerprint,
          },
        }),
      );
      expect(unacked.section).toBe("attention");
      expect(unacked.manualSettlementInvalidated).toBe(true);
      expect(unacked.reactivated).toBe(true);

      // Full explicit acknowledgement -> Settled (manually_settled)
      const validSettlement: ManualSettlement = {
        settledAtMs: BASE_TIME,
        settledByUserId: "user_1",
        acknowledgedObligations: [pr1ObligationId],
        obligationFingerprint: initial.obligationFingerprint,
        note: "Tracking externally",
      };
      const manuallySettled = deriveThreadLifecycle(
        makeInput({
          hasCompletedWork: true,
          resources: [pr1],
          manualSettlement: validSettlement,
        }),
      );
      expect(manuallySettled.section).toBe("settled");
      expect(manuallySettled.reasonCode).toBe("manually_settled");
      expect(manuallySettled.manualSettlementInvalidated).toBe(false);

      // New obligation appears (CI failure on PR) -> automatically reactivates!
      const failedCheck = makeResource({
        id: canonicalResourceId({ type: "github_check", owner: "acme", repo: "app", ref: "abc", name: "unit" }),
        type: "github_check",
        state: "failure",
        resolution: "failed",
      });
      const reactivated = deriveThreadLifecycle(
        makeInput({
          previousSection: "settled",
          hasCompletedWork: true,
          resources: [pr1, failedCheck],
          manualSettlement: validSettlement,
        }),
      );
      expect(reactivated.section).toBe("attention");
      expect(reactivated.reasonCode).toBe("ci_failed");
      expect(reactivated.manualSettlementInvalidated).toBe(true);
      expect(reactivated.reactivated).toBe(true);
    });
  });

  describe("fast-check property-based invariants", () => {
    const runStatusArb: fc.Arbitrary<AgentRunStatus> = fc.constantFrom(
      "queued",
      "running",
      "waiting_approval",
      "waiting_input",
      "completed",
      "failed",
      "cancelled",
    );

    const runArb: fc.Arbitrary<AgentRunSummary> = fc.record({
      id: fc.stringMatching(/^run_[a-z0-9]{1,6}$/),
      status: runStatusArb,
      startedAtMs: fc.integer({ min: BASE_TIME - 100_000, max: BASE_TIME }),
      updatedAtMs: fc.integer({ min: BASE_TIME - 50_000, max: BASE_TIME }),
      errorMessage: fc.option(fc.constant("Agent run error"), { nil: undefined }),
    });

    const resolutionArb: fc.Arbitrary<ResourceResolution> = fc.constantFrom(
      "unresolved",
      "in_progress",
      "resolved",
      "failed",
      "unknown",
      "stale",
    );

    const resourceTypeArb: fc.Arbitrary<ResourceType> = fc.constantFrom(
      "github_pr",
      "github_issue",
      "github_check",
      "github_repo",
      "sandbox",
      "preview",
    );

    const roleArb: fc.Arbitrary<ResourceRole> = fc.constantFrom("blocking", "informational");

    const resourceArb: fc.Arbitrary<ResourceAssociation> = fc
      .record({
        idNum: fc.integer({ min: 1, max: 50 }),
        type: resourceTypeArb,
        resolution: resolutionArb,
        role: roleArb,
        lastSyncedDelta: fc.integer({ min: 0, max: 120_000 }),
        staleAfterMs: fc.option(fc.integer({ min: 10_000, max: 60_000 }), { nil: null }),
      })
      .map(({ idNum, type, resolution, role, lastSyncedDelta, staleAfterMs }) =>
        makeResource({
          id: `${type}:${idNum}`,
          type,
          state: resolution,
          resolution,
          role,
          lastSyncedAtMs: BASE_TIME - lastSyncedDelta,
          staleAfterMs,
        }),
      );

    const deliverableStatusArb: fc.Arbitrary<DeliverableStatus> = fc.constantFrom(
      "pending",
      "in_progress",
      "completed",
      "failed",
      "cancelled",
    );

    const deliverableArb: fc.Arbitrary<TrackedDeliverable> = fc.record({
      id: fc.stringMatching(/^del_[0-9]{1,4}$/),
      title: fc.constant("Deliverable"),
      status: deliverableStatusArb,
    });

    const providerFailureArb: fc.Arbitrary<ProviderFailureState | null> = fc.option(
      fc.record({
        code: fc.constantFrom("AUTH_EXPIRED", "RATE_LIMITED", "QUOTA_EXCEEDED", "PROVIDER_ERR"),
        message: fc.constant("Provider failure"),
        kind: fc.constantFrom("auth", "rate_limit", "quota", "provider_error"),
        recoverable: fc.boolean(),
        occurredAtMs: fc.constant(BASE_TIME),
      }),
      { nil: null },
    );

    const executionFailureArb: fc.Arbitrary<ExecutionFailureState | null> = fc.option(
      fc.record({
        code: fc.constant("EXEC_ERR"),
        message: fc.constant("Execution failure"),
        recovered: fc.boolean(),
        occurredAtMs: fc.constant(BASE_TIME),
      }),
      { nil: null },
    );

    const wakeEventArb: fc.Arbitrary<SnoozeWakeEventType> = fc.constantFrom(
      "ci_completed",
      "ci_failed",
      "pr_reviewed",
      "pr_merged",
      "agent_completed",
      "approval_requested",
      "resource_reopened",
      "any_resource_change",
    );

    const snoozeArb: fc.Arbitrary<SnoozeRule | null> = fc.option(
      fc.oneof(
        fc.record({
          kind: fc.constant("until_time" as const),
          wakeAtMs: fc.integer({ min: BASE_TIME - 30_000, max: BASE_TIME + 60_000 }),
          createdAtMs: fc.constant(BASE_TIME - 60_000),
        }),
        fc.record({
          kind: fc.constant("until_event" as const),
          eventTypes: fc.array(wakeEventArb, { minLength: 1, maxLength: 3 }),
          createdAtMs: fc.constant(BASE_TIME - 60_000),
          matchedAtMs: fc.option(fc.constant(BASE_TIME), { nil: undefined }),
        }),
      ),
      { nil: null },
    );

    const sectionArb: fc.Arbitrary<ThreadSection | undefined> = fc.option(
      fc.constantFrom("attention", "working", "snoozed", "settled"),
      { nil: undefined },
    );

    const lifecycleInputArb: fc.Arbitrary<ThreadLifecycleInput> = fc
      .record({
        nowMs: fc.constant(BASE_TIME),
        previousSection: sectionArb,
        runs: fc.array(runArb, { maxLength: 5 }),
        queuedMessagesCount: fc.integer({ min: 0, max: 3 }),
        pendingApprovalsCount: fc.integer({ min: 0, max: 3 }),
        pendingClarification: fc.boolean(),
        providerFailure: providerFailureArb,
        executionFailure: executionFailureArb,
        resources: fc
          .array(resourceArb, { maxLength: 6 })
          .map((arr) => Array.from(new Map(arr.map((r) => [r.id, r])).values())),
        deliverables: fc
          .array(deliverableArb, { maxLength: 3 })
          .map((arr) => Array.from(new Map(arr.map((d) => [d.id, d])).values())),
        hasCompletedWork: fc.boolean(),
        awaitingUserFeedback: fc.boolean(),
        snooze: snoozeArb,
        ackMode: fc.constantFrom("none", "partial", "all"),
      })
      .map(({ ackMode, ...base }) => {
        if (ackMode === "none") {
          return { ...base, manualSettlement: null };
        }
        const probe = deriveThreadLifecycle({ ...base, manualSettlement: null });
        const allIds = probe.unresolvedObligations.map((o) => o.id);
        const acked = ackMode === "all" ? allIds : allIds.slice(0, Math.max(0, allIds.length - 1));
        return {
          ...base,
          manualSettlement: {
            settledAtMs: BASE_TIME - 1_000,
            settledByUserId: "u1",
            acknowledgedObligations: acked,
            obligationFingerprint: computeObligationFingerprint(probe.unresolvedObligations),
          },
        };
      });

    it("is 100% pure & deterministic across 1,500 random inputs", () => {
      fc.assert(
        fc.property(lifecycleInputArb, (input) => {
          const d1 = deriveThreadLifecycle(input);
          const d2 = deriveThreadLifecycle(input);
          expect(d1).toEqual(d2);
        }),
        { numRuns: 1_500 },
      );
    });

    it("invariant: settled ALWAYS implies zero unacknowledged blocking unresolved obligations", () => {
      fc.assert(
        fc.property(lifecycleInputArb, (input) => {
          const decision = deriveThreadLifecycle(input);
          if (decision.section !== "settled") return;

          if (decision.reasonCode === "auto_settled") {
            expect(decision.unresolvedObligations).toHaveLength(0);
            expect(decision.canAutoSettle).toBe(true);
            for (const res of input.resources) {
              if (res.role === "blocking") {
                expect(res.resolution).toBe("resolved");
                expect(isResourceStale(res, input.nowMs)).toBe(false);
              }
            }
          } else {
            expect(decision.reasonCode).toBe("manually_settled");
            expect(input.manualSettlement).not.toBeNull();
            const acked = new Set(input.manualSettlement!.acknowledgedObligations);
            for (const ob of decision.unresolvedObligations) {
              expect(acked.has(ob.id)).toBe(true);
            }
          }
        }),
        { numRuns: 1_500 },
      );
    });

    it("invariant: adding arbitrary informational resources NEVER changes lifecycle section or obligations", () => {
      const infoResourcesArb = fc.array(
        resourceArb.map((r) => ({ ...r, id: `info_${r.id}`, role: "informational" as const })),
        { minLength: 1, maxLength: 4 },
      );

      fc.assert(
        fc.property(lifecycleInputArb, infoResourcesArb, (input, extraInfo) => {
          const base = deriveThreadLifecycle(input);
          const withInfo = deriveThreadLifecycle({
            ...input,
            resources: [...input.resources, ...extraInfo],
          });
          expect(withInfo.section).toBe(base.section);
          expect(withInfo.reasonCode).toBe(base.reasonCode);
          expect(withInfo.blockingResourceCount).toBe(base.blockingResourceCount);
          expect(withInfo.unresolvedObligations).toEqual(base.unresolvedObligations);
        }),
        { numRuns: 1_000 },
      );
    });

    it("invariant: unknown or stale blocking resource NEVER auto-settles", () => {
      fc.assert(
        fc.property(lifecycleInputArb, (input) => {
          const decision = deriveThreadLifecycle(input);
          const hasUnknownOrStaleBlocking = input.resources.some(
            (r) =>
              r.role === "blocking" &&
              (r.resolution === "unknown" || r.resolution === "stale" || isResourceStale(r, input.nowMs)),
          );
          if (hasUnknownOrStaleBlocking) {
            expect(decision.canAutoSettle).toBe(false);
            expect(decision.reasonCode).not.toBe("auto_settled");
          }
        }),
        { numRuns: 1_000 },
      );
    });

    it("invariant: pending approvals/clarifications/provider failures always route to Ready unless snoozed or validly manually settled", () => {
      fc.assert(
        fc.property(lifecycleInputArb, (input) => {
          const decision = deriveThreadLifecycle({
            ...input,
            snooze: null,
            manualSettlement: null,
          });
          const hasWaitingApproval =
            input.pendingApprovalsCount > 0 ||
            input.runs.some((r) => r.status === "waiting_approval");
          const hasClarification =
            input.pendingClarification || input.runs.some((r) => r.status === "waiting_input");
          const hasProviderFailure = input.providerFailure !== null;

          if (hasWaitingApproval || hasClarification || hasProviderFailure) {
            expect(decision.section).toBe("attention");
          }
        }),
        { numRuns: 1_000 },
      );
    });

    it("invariant: upsertResourceAssociation is monotonic on version and idempotent on deliveryId", () => {
      const sourceArb: fc.Arbitrary<ResourceSource> = fc.constantFrom(
        "user",
        "agent_tool",
        "webhook",
        "system",
      );

      fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 10_000 }),
          fc.integer({ min: 1, max: 10_000 }),
          fc.stringMatching(/^del_[0-9]{1,3}$/),
          fc.stringMatching(/^del_[0-9]{1,3}$/),
          sourceArb,
          (v1, v2, d1, d2, src) => {
            const r1 = makeResource({
              id: "github:pr:acme/app#1",
              state: "state_1",
              version: v1,
              lastDeliveryId: d1,
            });
            const r2 = makeResource({
              id: "github:pr:acme/app#1",
              state: "state_2",
              version: v2,
              lastDeliveryId: d2,
              source: src,
            });

            const merged = upsertResourceAssociation([r1], r2);
            if (d1 === d2) {
              expect(merged.changed).toBe(false);
              expect(merged.ignoredReason).toBe("duplicate_delivery");
            } else if (v2 < v1) {
              expect(merged.changed).toBe(false);
              expect(merged.ignoredReason).toBe("out_of_order_version");
              expect(merged.resources[0]?.version).toBe(v1);
            } else {
              expect(merged.changed).toBe(true);
              expect(merged.resources[0]?.version).toBe(v2);
            }
          },
        ),
        { numRuns: 1_000 },
      );
    });
  });

  describe("Resource section derivation (Attention | Settled)", () => {
    it("keeps every live resource in Attention whatever its resolution", () => {
      const resolutions: readonly ResourceResolution[] = [
        "unresolved",
        "failed",
        "stale",
        "unknown",
        "in_progress",
        "resolved",
      ];
      for (const resolution of resolutions) {
        const resource = makeResource({
          id: `res:${resolution}`,
          resolution,
          state: "open",
          lastSyncedAtMs: BASE_TIME,
        });
        expect(deriveResourceSection(resource, BASE_TIME)).toBe("attention");
      }
    });

    it("keeps a running sandbox, an open PR, an open issue and a cloned repo in Attention", () => {
      const live = [
        makeResource({ id: "sandbox:1", type: "sandbox", state: "ready", resolution: "resolved", role: "informational" }),
        makeResource({ id: "pr:1", type: "github_pr", state: "open_ready_for_review", resolution: "unresolved" }),
        makeResource({ id: "issue:1", type: "github_issue", state: "open", resolution: "unresolved" }),
        makeResource({ id: "repo:1", type: "github_repo", state: "active", resolution: "resolved", role: "informational" }),
      ];
      for (const resource of live) expect(deriveResourceSection(resource, BASE_TIME)).toBe("attention");
    });

    it("settles only terminal resources", () => {
      const terminal = [
        makeResource({ id: "pr:merged", type: "github_pr", state: "merged", resolution: "resolved" }),
        makeResource({ id: "pr:closed", type: "github_pr", state: "closed_unmerged", resolution: "failed" }),
        makeResource({ id: "issue:closed", type: "github_issue", state: "closed_completed", resolution: "resolved" }),
        makeResource({ id: "ci:ok", type: "github_check", state: "success", resolution: "resolved" }),
        makeResource({ id: "rel:1", type: "github_release", state: "published", resolution: "resolved" }),
      ];
      for (const resource of terminal) expect(deriveResourceSection(resource, BASE_TIME)).toBe("settled");
    });

    it("promotes a stale blocking resource to Attention", () => {
      const staleCheck = makeResource({
        id: "github:check:acme/app@abc:ci",
        type: "github_check",
        resolution: "in_progress",
        role: "blocking",
        lastSyncedAtMs: BASE_TIME - 60 * 60 * 1_000,
        staleAfterMs: 30 * 60 * 1_000,
      });

      expect(deriveResourceSection(staleCheck, BASE_TIME)).toBe("attention");
    });

    it("groups resources into Attention and Settled preserving order", () => {
      const prAttention = makeResource({ id: "pr:1", state: "open", resolution: "unresolved" });
      const ciRunning = makeResource({ id: "ci:1", type: "github_check", state: "in_progress", resolution: "in_progress" });
      const prMerged = makeResource({ id: "pr:2", type: "github_pr", state: "merged", resolution: "resolved" });
      const failedCi = makeResource({ id: "ci:2", type: "github_check", state: "failure", resolution: "failed" });

      const grouped = groupResourcesBySection([prAttention, ciRunning, prMerged, failedCi], BASE_TIME);

      expect(grouped.attention.map((r) => r.id)).toEqual(["pr:1", "ci:1", "ci:2"]);
      expect(grouped.settled.map((r) => r.id)).toEqual(["pr:2"]);
    });
  });
});
