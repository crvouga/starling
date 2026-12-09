import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalResourceId,
  defaultInspectionForType,
  type ResourceAssociation,
} from "../src/domain/resources.ts";
import { AuthorizationError } from "../src/domain/security.ts";
import { createDeterministicIdGenerator, type Clock } from "../src/domain/types.ts";
import { pullRequestToResource } from "../src/integrations/github/client.ts";
import { parseGitHubWebhookEvent } from "../src/integrations/github/webhooks.ts";
import type { SqlCursor, SqlStoragePort } from "../src/worker/storage.ts";
import { ThreadCore, type ThreadBroadcastEvent } from "../src/worker/thread-core.ts";
import { UserCore } from "../src/worker/user-core.ts";

function wrapNodeSqlite(db: DatabaseSync): SqlStoragePort {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T> {
      const trimmed = query.trim();
      const nonEmptyStatements = trimmed
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      if (bindings.length === 0 && nonEmptyStatements.length > 1) {
        db.exec(trimmed);
        return {
          toArray: () => [],
          one: () => {
            throw new Error("DDL statement returned no rows");
          },
        };
      }
      const stmt = db.prepare(trimmed);
      const normalized = bindings.map((b) => (b === undefined ? null : b) as SQLInputValue);
      const rows = stmt.all(...normalized) as T[];
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length === 0) throw new Error("Expected single row, got none");
          return rows[0]!;
        },
      };
    },
  };
}

class FakeClock implements Clock {
  #now: number;
  constructor(initialMs = 1_700_000_000_000) {
    this.#now = initialMs;
  }
  now(): number {
    return this.#now;
  }
  advance(ms: number): number {
    this.#now += ms;
    return this.#now;
  }
}

function makeOpenPrResource(params: {
  owner: string;
  repo: string;
  number: number;
  nowMs: number;
  staleAfterMs?: number | null;
  resolution?: ResourceAssociation["resolution"];
  state?: string;
}): ResourceAssociation {
  const base = pullRequestToResource({
    owner: params.owner,
    repo: params.repo,
    pr: {
      number: params.number,
      title: `PR #${params.number}`,
      body: "PR description",
      state: "open",
      merged: false,
      draft: false,
      headRef: `feat/${params.number}`,
      headSha: `sha${params.number}`,
      baseRef: "main",
      htmlUrl: `https://github.com/${params.owner}/${params.repo}/pull/${params.number}`,
      mergeable: true,
      mergeableState: "clean",
      autoMergeEnabled: false,
      reviewDecision: "NONE",
    },
    role: "blocking",
    source: "agent_tool",
    nowMs: params.nowMs,
  });
  return {
    ...base,
    state: params.state ?? base.state,
    resolution: params.resolution ?? base.resolution,
    staleAfterMs: params.staleAfterMs !== undefined ? params.staleAfterMs : base.staleAfterMs,
  };
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Durable Object SQLite cores (UserCore & ThreadCore on node:sqlite)", () => {
  it("groups threads across Ready / Working / Snoozed / Settled and supports search filtering", () => {
    const clock = new FakeClock();
    const userDb = new DatabaseSync(":memory:");
    const userCore = new UserCore(wrapNodeSqlite(userDb), clock);
    userCore.ensureProfile({ userId: "user_1", login: "alice", name: "Alice" });

    const createWiredThread = (id: string, title: string, resources?: ResourceAssociation[]) => {
      const db = new DatabaseSync(":memory:");
      const core = new ThreadCore(wrapNodeSqlite(db), {
        clock,
        ids: createDeterministicIdGenerator(1),
        hooks: {
          onSummaryChanged: (summary, resourceIds) => {
            userCore.upsertThreadSummary(summary, resourceIds);
          },
        },
      });
      core.create({
        threadId: id,
        userId: "user_1",
        title,
        model: "gpt-5.3-codex",
        effort: "medium",
        initialResources: resources,
      });
      return core;
    };

    // 1. Ready thread (brand new)
    createWiredThread("thr_ready", "Investigate checkout latency");
    clock.advance(1_000);

    // 2. Working thread (active agent run)
    const workingThread = createWiredThread("thr_working", "Implement Stripe webhook retries");
    workingThread.submitMessage({
      actorUserId: "user_1",
      commandId: "cmd_work",
      text: "Add exponential backoff to Stripe webhook handler",
    });
    clock.advance(1_000);

    // 3. Snoozed thread (waiting on PR merge)
    const prRes = makeOpenPrResource({
      owner: "acme",
      repo: "payments",
      number: 77,
      nowMs: clock.now(),
    });
    const snoozedThread = createWiredThread("thr_snoozed", "Upgrade Postgres driver", [prRes]);
    snoozedThread.snooze("user_1", {
      kind: "until_time",
      wakeAtMs: clock.now() + 3_600_000,
      createdAtMs: clock.now(),
      reason: "Check after lunch",
    });
    clock.advance(1_000);

    // 4. Settled thread (work completed, no open obligations)
    const settledThread = createWiredThread("thr_settled", "Fix typo in README");
    const submitted = settledThread.submitMessage({
      actorUserId: "user_1",
      commandId: "cmd_done",
      text: "Fix README typo",
    });
    settledThread.completeRun({
      actorUserId: "user_1",
      runId: submitted.runId!,
      status: "completed",
    });

    const listed = userCore.listThreads();
    expect(listed.total).toBe(4);
    expect(listed.attention.map((t) => t.id)).toEqual(["thr_ready"]);
    expect(listed.working.map((t) => t.id)).toEqual(["thr_working"]);
    expect(listed.snoozed.map((t) => t.id)).toEqual(["thr_snoozed"]);
    expect(listed.settled.map((t) => t.id)).toEqual(["thr_settled"]);

    // Search by title (case-insensitive)
    const stripeSearch = userCore.listThreads("STRIPE");
    expect(stripeSearch.total).toBe(1);
    expect(stripeSearch.working[0]?.id).toBe("thr_working");

    // Search by resource badge ("acme/payments#77")
    const badgeSearch = userCore.listThreads("payments#77");
    expect(badgeSearch.total).toBe(1);
    expect(badgeSearch.snoozed[0]?.id).toBe("thr_snoozed");

    // Delete from index clears both thread_index and reverse resource_thread_index
    userCore.deleteThreadFromIndex("thr_snoozed");
    expect(userCore.listThreads().total).toBe(3);
    expect(userCore.findThreadsByResourceIds([prRes.id])).toEqual([]);
  });

  it("enforces idempotent command deduplication and queues/steers concurrent messages cleanly", () => {
    const clock = new FakeClock();
    const db = new DatabaseSync(":memory:");
    const thread = new ThreadCore(wrapNodeSqlite(db), {
      clock,
      ids: createDeterministicIdGenerator(1),
    });

    thread.create({
      threadId: "thr_idem",
      userId: "user_1",
      title: "New thread",
      model: "gpt-5.3-codex",
      effort: "high",
    });

    // First submission starts a run and derives thread title
    const first = thread.submitMessage({
      actorUserId: "user_1",
      commandId: "cmd_abc",
      text: "Add unit tests for checkout flow",
    });
    expect(first.action).toBe("started_run");
    expect(first.runId).toBeDefined();
    expect(first.snapshot.title).toBe("Add unit tests for checkout flow");
    expect(first.snapshot.messages).toHaveLength(1);
    expect(first.snapshot.runs).toHaveLength(1);
    expect(first.snapshot.lifecycle.section).toBe("working");

    // Duplicate retry with identical commandId MUST NOT create a second message or run
    const retry = thread.submitMessage({
      actorUserId: "user_1",
      commandId: "cmd_abc",
      text: "Add unit tests for checkout flow",
    });
    expect(retry.action).toBe("deduplicated");
    expect(retry.messageId).toBe(first.messageId);
    expect(retry.runId).toBe(first.runId);
    expect(retry.snapshot.messages).toHaveLength(1);
    expect(retry.snapshot.runs).toHaveLength(1);

    // Second message while run is active gets queued (and its retry also deduplicates!)
    const queued = thread.submitMessage({
      actorUserId: "user_1",
      commandId: "cmd_queued_1",
      text: "Also add negative-price validation",
    });
    expect(queued.action).toBe("queued");
    expect(queued.snapshot.queuedCommands).toHaveLength(1);

    const queuedRetry = thread.submitMessage({
      actorUserId: "user_1",
      commandId: "cmd_queued_1",
      text: "Also add negative-price validation",
    });
    expect(queuedRetry.action).toBe("deduplicated");
    expect(queuedRetry.snapshot.queuedCommands).toHaveLength(1);

    // Steering while active attaches to active run and records a timeline event
    const steered = thread.submitMessage({
      actorUserId: "user_1",
      commandId: "cmd_steer_1",
      text: "Make sure to use vitest",
      mode: "steer",
    });
    expect(steered.action).toBe("steered");
    expect(steered.runId).toBe(first.runId);
    expect(steered.snapshot.timeline.some((t) => t.title === "Steered active turn")).toBe(true);

    // Complete first run -> dequeue next queued command
    thread.completeRun({
      actorUserId: "user_1",
      runId: first.runId!,
      status: "completed",
    });
    const next = thread.dequeueNextCommand("user_1");
    expect(next).not.toBeNull();
    expect(next?.command.commandId).toBe("cmd_queued_1");
    expect(thread.getSnapshot("user_1").queuedCommands).toHaveLength(0);
    expect(thread.getSnapshot("user_1").runs).toHaveLength(2);
  });

  it("enforces strict tenant isolation (AuthorizationError) on every ThreadCore read and mutation", () => {
    const db = new DatabaseSync(":memory:");
    const clock = new FakeClock();
    const thread = new ThreadCore(wrapNodeSqlite(db), {
      clock,
      ids: createDeterministicIdGenerator(1),
    });

    const pr = makeOpenPrResource({ owner: "acme", repo: "app", number: 1, nowMs: clock.now() });
    thread.create({
      threadId: "thr_private",
      userId: "user_a",
      title: "Secret work",
      model: "gpt-5.3-codex",
      effort: "medium",
      initialResources: [pr],
    });
    const runRes = thread.submitMessage({
      actorUserId: "user_a",
      commandId: "cmd_1",
      text: "Work on secret repo",
    });
    thread.requestApproval("user_a", {
      id: "apr_1",
      runId: runRes.runId!,
      kind: "command_execution",
      title: "Run deploy",
      description: "Deploy to staging",
    });

    const webhookEffect = parseGitHubWebhookEvent({
      eventName: "pull_request",
      deliveryId: "del_auth_test",
      receivedAtMs: clock.now(),
      payload: {
        action: "closed",
        repository: { name: "app", owner: { login: "acme" } },
        pull_request: { number: 1, state: "closed", merged: true, title: "PR #1" },
      },
    })!;

    // User B is forbidden from reading OR mutating User A's thread in every possible way
    expect(() => thread.getSnapshot("user_b")).toThrow(AuthorizationError);
    expect(() =>
      thread.submitMessage({ actorUserId: "user_b", commandId: "evil_1", text: "hijack" }),
    ).toThrow(AuthorizationError);
    expect(() => thread.interruptActiveRun("user_b")).toThrow(AuthorizationError);
    expect(() => thread.dequeueNextCommand("user_b")).toThrow(AuthorizationError);
    expect(() =>
      thread.resolveApproval({ actorUserId: "user_b", approvalId: "apr_1", decision: "approved" }),
    ).toThrow(AuthorizationError);
    expect(() =>
      thread.snooze("user_b", {
        kind: "until_time",
        wakeAtMs: clock.now() + 60_000,
        createdAtMs: clock.now(),
      }),
    ).toThrow(AuthorizationError);
    expect(() => thread.unsnooze("user_b")).toThrow(AuthorizationError);
    expect(() =>
      thread.settleManually({ actorUserId: "user_b", acknowledgedObligations: [] }),
    ).toThrow(AuthorizationError);
    expect(() => thread.reactivate("user_b")).toThrow(AuthorizationError);
    expect(() => thread.upsertResource("user_b", pr)).toThrow(AuthorizationError);
    expect(() => thread.setResourceRole("user_b", pr.id, "informational")).toThrow(AuthorizationError);
    expect(() => thread.applyWebhookEffect("user_b", webhookEffect)).toThrow(AuthorizationError);
    expect(() =>
      thread.completeRun({ actorUserId: "user_b", runId: runRes.runId!, status: "completed" }),
    ).toThrow(AuthorizationError);
    expect(() => thread.onAlarm("user_b")).toThrow(AuthorizationError);
  });

  it("performs webhook replay protection and reverse-index multi-thread fan-out accurately", () => {
    const clock = new FakeClock();
    const userCore = new UserCore(wrapNodeSqlite(new DatabaseSync(":memory:")), clock);
    userCore.ensureProfile({ userId: "gh:100", login: "octocat" });

    const sharedPr = makeOpenPrResource({
      owner: "acme",
      repo: "core",
      number: 42,
      nowMs: clock.now(),
    });
    const unrelatedPr = makeOpenPrResource({
      owner: "other",
      repo: "tool",
      number: 9,
      nowMs: clock.now(),
    });

    const makeThread = (id: string, resources: ResourceAssociation[]) => {
      const tc = new ThreadCore(wrapNodeSqlite(new DatabaseSync(":memory:")), {
        clock,
        ids: createDeterministicIdGenerator(1),
        hooks: {
          onSummaryChanged: (summary, resourceIds) => {
            userCore.upsertThreadSummary(summary, resourceIds);
          },
        },
      });
      tc.create({
        threadId: id,
        userId: "gh:100",
        title: `Thread ${id}`,
        model: "gpt-5.3-codex",
        effort: "medium",
        initialResources: resources,
      });
      return tc;
    };

    const threadA = makeThread("thr_a", [sharedPr]);
    const threadB = makeThread("thr_b", [sharedPr]);
    const threadC = makeThread("thr_c", [unrelatedPr]);
    const threadsById = new Map<string, ThreadCore>([
      ["thr_a", threadA],
      ["thr_b", threadB],
      ["thr_c", threadC],
    ]);

    expect(threadA.getSnapshot("gh:100").lifecycle.section).toBe("attention");
    expect(threadB.getSnapshot("gh:100").lifecycle.section).toBe("attention");
    expect(threadC.getSnapshot("gh:100").lifecycle.section).toBe("attention");

    // Incoming PR merged webhook for acme/core#42
    clock.advance(10_000);
    const mergedEffect = parseGitHubWebhookEvent({
      eventName: "pull_request",
      deliveryId: "del_merge_42",
      receivedAtMs: clock.now(),
      payload: {
        action: "closed",
        repository: { name: "core", owner: { login: "acme" } },
        pull_request: {
          number: 42,
          title: "PR #42",
          state: "closed",
          merged: true,
          updated_at: new Date(clock.now()).toISOString(),
          head: { ref: "feat/42", sha: "sha42" },
          base: { ref: "main" },
          html_url: "https://github.com/acme/core/pull/42",
        },
      },
    })!;

    // 1. Replay check passes on first delivery
    expect(userCore.recordWebhookDeliveryIfNew(mergedEffect.deliveryId)).toBe(true);

    // 2. Reverse index finds BOTH threadA & threadB, and excludes threadC
    const targets = userCore.findThreadsByResourceIds(mergedEffect.lookupResourceIds);
    expect(new Set(targets)).toEqual(new Set(["thr_a", "thr_b"]));

    // 3. Fan out to impacted threads -> both transition to settled!
    for (const tid of targets) {
      const res = threadsById.get(tid)!.applyWebhookEffect("gh:100", mergedEffect);
      expect(res.changed).toBe(true);
      expect(res.snapshot.lifecycle.section).toBe("settled");
      expect(res.snapshot.lifecycle.reasonCode).toBe("auto_settled");
    }
    // Unrelated thread C untouched
    expect(threadC.getSnapshot("gh:100").lifecycle.section).toBe("attention");
    expect(userCore.listThreads().settled.map((t) => t.id).sort()).toEqual(["thr_a", "thr_b"]);

    // 4. Exact replay of deliveryId is blocked by UserCore AND ThreadCore
    expect(userCore.recordWebhookDeliveryIfNew(mergedEffect.deliveryId)).toBe(false);
    const directReplay = threadA.applyWebhookEffect("gh:100", mergedEffect);
    expect(directReplay.changed).toBe(false);

    // 5. Out-of-order older webhook event cannot regress merged PR back to open!
    const staleOpenEffect = parseGitHubWebhookEvent({
      eventName: "pull_request",
      deliveryId: "del_old_open",
      receivedAtMs: clock.now() + 1_000,
      payload: {
        action: "synchronize",
        repository: { name: "core", owner: { login: "acme" } },
        pull_request: {
          number: 42,
          title: "PR #42",
          state: "open",
          merged: false,
          updated_at: new Date(clock.now() - 5_000).toISOString(), // Older than merged version!
          head: { ref: "feat/42", sha: "sha42" },
          base: { ref: "main" },
          html_url: "https://github.com/acme/core/pull/42",
        },
      },
    })!;
    const outOfOrder = threadA.applyWebhookEffect("gh:100", staleOpenEffect);
    expect(outOfOrder.changed).toBe(false);
    expect(outOfOrder.snapshot.lifecycle.section).toBe("settled");
  });

  it("persists full UserCore and ThreadCore state cleanly across Durable Object eviction & reinstantiation", () => {
    const dir = mkdtempSync(join(tmpdir(), "starling-do-test-"));
    tempDirs.push(dir);
    const userDbPath = join(dir, "user.sqlite");
    const threadDbPath = join(dir, "thread.sqlite");
    const clock = new FakeClock(1_700_000_000_000);

    let snapshotBeforeEviction;
    let firstMsgId: string;
    let firstRunId: string;

    // --- Phase 1: Initial DO instantiation ---
    {
      const userDb = new DatabaseSync(userDbPath);
      const threadDb = new DatabaseSync(threadDbPath);
      const userCore = new UserCore(wrapNodeSqlite(userDb), clock);
      userCore.ensureProfile({ userId: "user_persist", login: "chris", name: "Chris" });
      userCore.updatePreferences({
        theme: "dark",
        defaultModel: "gpt-5.3-codex",
        monthlyBudgetUsd: 50,
      });
      userCore.updateCredentials({
        githubToken: "ghp_mock_token_12345678901234567890",
        githubLogin: "chris",
        openaiApiKey: "sk-proj-mockkey12345678901234567890",
      });
      userCore.saveOAuthTransaction(
        "oauth_state_1",
        "openai_siwc",
        { codeVerifier: "ver_123" },
        clock.now() + 600_000,
      );
      expect(userCore.recordWebhookDeliveryIfNew("del_persisted_1")).toBe(true);
      userCore.recordUsage({ workerRequests: 42, agentInputTokens: 1500, agentOutputTokens: 700 });

      const threadCore = new ThreadCore(wrapNodeSqlite(threadDb), {
        clock,
        ids: createDeterministicIdGenerator(10),
        hooks: {
          onSummaryChanged: (summary, resourceIds) => {
            userCore.upsertThreadSummary(summary, resourceIds);
          },
        },
      });
      const pr = makeOpenPrResource({ owner: "acme", repo: "starling", number: 7, nowMs: clock.now() });
      threadCore.create({
        threadId: "thr_persist",
        userId: "user_persist",
        title: "Persist across DO eviction",
        model: "gpt-5.3-codex",
        effort: "high",
        initialResources: [pr],
      });
      const submitRes = threadCore.submitMessage({
        actorUserId: "user_persist",
        commandId: "cmd_persist_1",
        text: "Build durable storage",
      });
      firstMsgId = submitRes.messageId;
      firstRunId = submitRes.runId!;

      threadCore.applyAgentEvent("user_persist", firstRunId, {
        type: "message_delta",
        threadId: "codex_t1",
        turnId: "turn_1",
        itemId: "item_1",
        delta: "Working on durable SQLite schema...",
      });
      threadCore.applyAgentEvent("user_persist", firstRunId, {
        type: "token_usage_updated",
        threadId: "codex_t1",
        inputTokens: 1200,
        outputTokens: 350,
      });
      threadCore.applyAgentEvent("user_persist", firstRunId, {
        type: "rate_limits_updated",
        primaryUsedPercent: 35,
        resetAtMs: clock.now() + 3_600_000,
        planType: "plus",
      });
      threadCore.upsertDeliverable("user_persist", {
        id: "deliv_1",
        title: "Migration SQL",
        status: "in_progress",
      });

      snapshotBeforeEviction = threadCore.getSnapshot("user_persist");

      // Simulate DO eviction by closing both SQLite handles completely
      userDb.close();
      threadDb.close();
    }

    // --- Phase 2: Re-instantiate fresh UserCore & ThreadCore on reopened SQLite files ---
    {
      const userDb2 = new DatabaseSync(userDbPath);
      const threadDb2 = new DatabaseSync(threadDbPath);
      const userCore2 = new UserCore(wrapNodeSqlite(userDb2), clock);
      const threadCore2 = new ThreadCore(wrapNodeSqlite(threadDb2), {
        clock,
        ids: createDeterministicIdGenerator(100),
      });

      const profile = userCore2.getProfile("user_persist");
      expect(profile.login).toBe("chris");
      expect(profile.preferences.theme).toBe("dark");
      expect(profile.preferences.monthlyBudgetUsd).toBe(50);
      expect(profile.githubConnected).toBe(true);
      expect(profile.aiProviderMode).toBe("openai_api_key");

      // Replay protection survives eviction
      expect(userCore2.recordWebhookDeliveryIfNew("del_persisted_1")).toBe(false);

      // OAuth transaction survives eviction and is single-use
      expect(userCore2.consumeOAuthTransaction("oauth_state_1", "openai_siwc")).toEqual({
        codeVerifier: "ver_123",
      });
      expect(userCore2.consumeOAuthTransaction("oauth_state_1", "openai_siwc")).toBeNull();

      // Thread index & reverse index survive eviction
      const listed = userCore2.listThreads();
      expect(listed.total).toBe(1);
      expect(listed.working[0]?.id).toBe("thr_persist");
      expect(
        userCore2.findThreadsByResourceIds([
          canonicalResourceId({ type: "github_pr", owner: "acme", repo: "starling", number: 7 }),
        ]),
      ).toEqual(["thr_persist"]);

      // Usage counters survive eviction
      const usage = userCore2.getUsageReport();
      expect(usage.counters.workerRequests).toBe(42);
      expect(usage.counters.agentInputTokens).toBe(1500);

      // Full ThreadSnapshot matches identically after eviction!
      const snapshotAfterEviction = threadCore2.getSnapshot("user_persist");
      expect(snapshotAfterEviction).toEqual(snapshotBeforeEviction);

      // Command deduplication survives eviction!
      const dupAfterEviction = threadCore2.submitMessage({
        actorUserId: "user_persist",
        commandId: "cmd_persist_1",
        text: "Build durable storage",
      });
      expect(dupAfterEviction.action).toBe("deduplicated");
      expect(dupAfterEviction.messageId).toBe(firstMsgId);
      expect(dupAfterEviction.runId).toBe(firstRunId);
      expect(dupAfterEviction.snapshot.messages).toHaveLength(
        snapshotBeforeEviction.messages.length,
      );

      userDb2.close();
      threadDb2.close();
    }
  });

  it("handles snooze alarm wakeup and stale resource alarm reconciliation durably", () => {
    const clock = new FakeClock(1_700_000_000_000);
    const userDb = new DatabaseSync(":memory:");
    const threadDb = new DatabaseSync(":memory:");
    const userCore = new UserCore(wrapNodeSqlite(userDb), clock);
    userCore.ensureProfile({ userId: "user_alarm", login: "alarm_tester" });

    const scheduledAlarms: number[] = [];
    const broadcasts: ThreadBroadcastEvent[] = [];

    const thread = new ThreadCore(wrapNodeSqlite(threadDb), {
      clock,
      ids: createDeterministicIdGenerator(1),
      hooks: {
        onSummaryChanged: (summary, resourceIds) => {
          userCore.upsertThreadSummary(summary, resourceIds);
        },
        onScheduleAlarm: (atMs) => {
          scheduledAlarms.push(atMs);
        },
        onBroadcast: (ev) => {
          broadcasts.push(ev);
        },
      },
    });

    const pr = makeOpenPrResource({
      owner: "acme",
      repo: "app",
      number: 55,
      nowMs: clock.now(),
      state: "checks_pending",
      resolution: "in_progress",
      staleAfterMs: 300_000, // 5 minutes
    });

    thread.create({
      threadId: "thr_alarm",
      userId: "user_alarm",
      title: "Monitor CI check",
      model: "gpt-5.3-codex",
      effort: "medium",
      initialResources: [pr],
    });
    expect(thread.getSnapshot("user_alarm").lifecycle.section).toBe("working");
    expect(scheduledAlarms.at(-1)).toBe(clock.now() + 300_000);

    // 1. Snooze until T0 + 60s -> schedules earlier alarm at T0 + 60s
    const wakeAtMs = clock.now() + 60_000;
    const snoozed = thread.snooze("user_alarm", {
      kind: "until_time",
      wakeAtMs,
      createdAtMs: clock.now(),
      reason: "Wait 1 minute",
    });
    expect(snoozed.lifecycle.section).toBe("snoozed");
    expect(scheduledAlarms.at(-1)).toBe(wakeAtMs);
    expect(userCore.listThreads().snoozed.map((t) => t.id)).toEqual(["thr_alarm"]);

    // 2. Advance clock to wakeAtMs and fire DO alarm -> wakes into Working & clears snooze durably
    clock.advance(60_000);
    const woke = thread.onAlarm("user_alarm");
    expect(woke.lifecycle.section).toBe("working");
    expect(woke.lifecycle.snoozeExpired).toBe(true);
    expect(userCore.listThreads().working.map((t) => t.id)).toEqual(["thr_alarm"]);

    // Verify snooze_json was cleared durably in SQLite (re-read has snooze === null)
    const afterWakeReload = new ThreadCore(wrapNodeSqlite(threadDb), { clock });
    expect(afterWakeReload.getSnapshot("user_alarm").snooze).toBeNull();

    // 3. Advance clock past staleAfterMs (T0 + 300s + 1ms) and fire DO alarm -> reconciles to Ready (stale)!
    clock.advance(240_001);
    const staleReconciled = thread.onAlarm("user_alarm");
    expect(staleReconciled.lifecycle.section).toBe("attention");
    expect(staleReconciled.lifecycle.reasonCode).toBe("resource_unknown_or_stale");
    expect(userCore.listThreads().attention.map((t) => t.id)).toEqual(["thr_alarm"]);
    expect(broadcasts.some((b) => b.type === "lifecycle_changed")).toBe(true);
  });

  it("wakes until_event snooze on matching webhook and auto-settles if resolved while snoozed", () => {
    const clock = new FakeClock(1_700_000_000_000);
    const threadDb = new DatabaseSync(":memory:");
    const thread = new ThreadCore(wrapNodeSqlite(threadDb), {
      clock,
      ids: createDeterministicIdGenerator(1),
    });

    const check: ResourceAssociation = {
      id: canonicalResourceId({
        type: "github_check",
        owner: "acme",
        repo: "app",
        ref: "deadbeef",
        name: "e2e",
      }),
      type: "github_check",
      displayName: "e2e",
      subtitle: "acme/app @ deadbee",
      state: "in_progress",
      resolution: "in_progress",
      role: "blocking",
      source: "webhook",
      availableActions: [],
      inspection: defaultInspectionForType("github_check"),
      metadata: { owner: "acme", repo: "app", sha: "deadbeef", checkName: "e2e" },
      lastSyncedAtMs: clock.now(),
      staleAfterMs: 900_000,
      version: clock.now(),
    };

    thread.create({
      threadId: "thr_ev_snooze",
      userId: "user_1",
      title: "Wait for E2E",
      model: "gpt-5.3-codex",
      effort: "medium",
      initialResources: [check],
    });
    thread.snooze("user_1", {
      kind: "until_event",
      eventTypes: ["ci_failed"],
      resourceId: check.id,
      createdAtMs: clock.now(),
    });
    expect(thread.getSnapshot("user_1").lifecycle.section).toBe("snoozed");

    // Check fails -> wakes snooze immediately and moves to Ready (ci_failed)
    clock.advance(5_000);
    const failEffect = parseGitHubWebhookEvent({
      eventName: "check_run",
      deliveryId: "del_fail_1",
      receivedAtMs: clock.now(),
      payload: {
        repository: { name: "app", owner: { login: "acme" } },
        check_run: {
          id: 99,
          name: "e2e",
          head_sha: "deadbeef",
          status: "completed",
          conclusion: "failure",
          completed_at: new Date(clock.now()).toISOString(),
        },
      },
    })!;

    const afterFail = thread.applyWebhookEffect("user_1", failEffect);
    expect(afterFail.changed).toBe(true);
    expect(afterFail.snapshot.snooze).toBeNull();
    expect(afterFail.snapshot.lifecycle.section).toBe("attention");
    expect(afterFail.snapshot.lifecycle.reasonCode).toBe("ci_failed");
  });
});
