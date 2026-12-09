import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_WORKERS_AI_MODEL } from "../src/domain/ai-config.ts";
import { canonicalResourceId, type ResourceAssociation } from "../src/domain/resources.ts";
import { AuthorizationError } from "../src/domain/security.ts";
import { createDeterministicIdGenerator, type Clock } from "../src/domain/types.ts";
import { pullRequestToResource } from "../src/integrations/github/client.ts";
import { parseGitHubWebhookEvent } from "../src/integrations/github/webhooks.ts";
import type { SyncPatch } from "../src/sync/schema.ts";
import { SandboxCore, type SandboxRuntimePort } from "../src/worker/sandbox-core.ts";
import {
  InMemoryObjectStore,
  type ObjectStorePort,
  type SqlCursor,
  type SqlStoragePort,
} from "../src/worker/storage.ts";
import { UserStore } from "../src/worker/user-store.ts";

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
      if (bindings.length === 0 && /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(trimmed)) {
        db.exec(trimmed);
        return {
          toArray: () => [],
          one: () => {
            throw new Error("Transaction statement returned no rows");
          },
        };
      }
      const stmt = db.prepare(trimmed);
      const normalized = bindings.map((b) => (b === undefined ? null : b) as SQLInputValue);
      if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(...normalized) as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length === 0) throw new Error("Expected single row, got none");
            return rows[0]!;
          },
        };
      }
      stmt.run(...normalized);
      return {
        toArray: () => [],
        one: () => {
          throw new Error("Non-SELECT statement returned no rows");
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

class FakeSandboxRuntime implements SandboxRuntimePort {
  running = false;
  destroyCount = 0;
  startCalls: Array<{ platformSnapshotId?: string | null; inactivityTimeoutMs: number }> = [];
  restored: {
    gitBundle: string | null;
    patch: string | null;
    agentSessionState: string | null;
    mockingbirdArchive: string | null;
    startupConfig: string | null;
    directoryBackupId: string | null;
  } = {
    gitBundle: null,
    patch: null,
    agentSessionState: null,
    mockingbirdArchive: null,
    startupConfig: null,
    directoryBackupId: null,
  };

  readonly trace: string[];
  readonly #clock: FakeClock;
  platformSnapshotTtlMs: number | null;
  gitBundlePayload = "GIT-BUNDLE-DATA-v1";
  patchPayload = "diff --git a/app.ts b/app.ts\n+console.log('hello');\n";
  dirtyFilesCount = 2;
  agentSessionPayload = JSON.stringify({ threadId: "thr_1", step: 4 });
  mockingbirdPayload = JSON.stringify({ fleet: "commerce", services: ["postgres", "stripe", "resend", "aws"] });
  startupConfigPayload = JSON.stringify({ devCommand: "npm run dev", port: 3000 });

  constructor(options: { clock: FakeClock; platformSnapshotTtlMs?: number | null; trace?: string[] }) {
    this.#clock = options.clock;
    this.platformSnapshotTtlMs = options.platformSnapshotTtlMs ?? null;
    this.trace = options.trace ?? [];
  }

  isRunning(): boolean {
    return this.running;
  }

  crashUnexpectedly(): void {
    this.running = false;
  }

  async start(options: { platformSnapshotId?: string | null; inactivityTimeoutMs: number }): Promise<void> {
    this.trace.push(`runtime.start(${options.platformSnapshotId ?? "fresh"})`);
    this.startCalls.push(options);
    this.running = true;
  }

  async destroy(): Promise<void> {
    this.trace.push("runtime.destroy");
    this.destroyCount += 1;
    this.running = false;
  }

  async exec(): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  async quiesceMockingbird(): Promise<void> {
    this.trace.push("runtime.quiesceMockingbird");
  }

  async readGitBundleAndPatch(): Promise<{
    gitBundle: string | null;
    patch: string | null;
    dirtyFilesCount: number;
  }> {
    this.trace.push("runtime.readGitBundleAndPatch");
    return {
      gitBundle: this.gitBundlePayload,
      patch: this.patchPayload,
      dirtyFilesCount: this.dirtyFilesCount,
    };
  }

  async restoreGitBundleAndPatch(gitBundle: string | null, patch: string | null): Promise<void> {
    this.trace.push("runtime.restoreGitBundleAndPatch");
    this.restored.gitBundle = gitBundle;
    this.restored.patch = patch;
  }

  async createDirectoryBackup(dir: string): Promise<{ id: string; sizeBytes: number }> {
    this.trace.push(`runtime.createDirectoryBackup(${dir})`);
    return { id: `dirbak_${this.#clock.now()}`, sizeBytes: 4096 };
  }

  async restoreDirectoryBackup(backupId: string, dir: string): Promise<void> {
    this.trace.push(`runtime.restoreDirectoryBackup(${backupId},${dir})`);
    this.restored.directoryBackupId = backupId;
  }

  async readAgentSessionState(): Promise<string | null> {
    this.trace.push("runtime.readAgentSessionState");
    return this.agentSessionPayload;
  }

  async writeAgentSessionState(stateJson: string): Promise<void> {
    this.trace.push("runtime.writeAgentSessionState");
    this.restored.agentSessionState = stateJson;
  }

  async exportMockingbirdArchive(): Promise<string | null> {
    this.trace.push("runtime.exportMockingbirdArchive");
    return this.mockingbirdPayload;
  }

  async importMockingbirdArchive(archiveJson: string): Promise<void> {
    this.trace.push("runtime.importMockingbirdArchive");
    this.restored.mockingbirdArchive = archiveJson;
  }

  async readStartupConfig(): Promise<string | null> {
    this.trace.push("runtime.readStartupConfig");
    return this.startupConfigPayload;
  }

  async writeStartupConfig(configJson: string): Promise<void> {
    this.trace.push("runtime.writeStartupConfig");
    this.restored.startupConfig = configJson;
  }

  async snapshotContainer(): Promise<{ id: string; expiresAtMs: number; sizeBytes: number } | null> {
    this.trace.push("runtime.snapshotContainer");
    if (this.platformSnapshotTtlMs === null) return null;
    return {
      id: `cf_snap_${this.#clock.now()}`,
      expiresAtMs: this.#clock.now() + this.platformSnapshotTtlMs,
      sizeBytes: 8192,
    };
  }
}

function traceObjectStore(inner: ObjectStorePort, trace: string[]): ObjectStorePort {
  return {
    async put(key, value, options) {
      trace.push(`r2.put:${key.split("/").pop()}`);
      return inner.put(key, value, options);
    },
    async get(key) {
      trace.push(`r2.get:${key.split("/").pop()}`);
      return inner.get(key);
    },
    async head(key) {
      trace.push(`r2.head:${key.split("/").pop()}`);
      return inner.head(key);
    },
    async delete(keys) {
      trace.push(`r2.delete:${Array.isArray(keys) ? keys.length : 1}`);
      return inner.delete(keys);
    },
    async list(options) {
      return inner.list(options);
    },
  };
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("UserStore Durable Object core (single authoritative per-user SQLite)", () => {
  it("groups threads across Attention / Working / Snoozed / Settled and supports search filtering", () => {
    const clock = new FakeClock();
    const store = new UserStore(wrapNodeSqlite(new DatabaseSync(":memory:")), {
      clock,
      ids: createDeterministicIdGenerator(1),
    });
    store.ensureProfile({ userId: "user_1", login: "alice", name: "Alice" });

    // 1. Attention thread (brand new)
    store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_1",
      name: "createThread",
      input: { threadId: "thr_ready", title: "Investigate checkout latency" },
    });
    clock.advance(1_000);

    // 2. Working thread (active agent run)
    store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_2",
      name: "createThread",
      input: {
        threadId: "thr_working",
        title: "Implement Stripe webhook retries",
        initialMessage: "Add exponential backoff to Stripe webhook handler",
        messageId: "msg_work",
        runId: "run_work",
      },
    });
    clock.advance(1_000);

    // 3. Snoozed thread (waiting on PR merge)
    const prRes = makeOpenPrResource({
      owner: "acme",
      repo: "payments",
      number: 77,
      nowMs: clock.now(),
    });
    store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_3",
      name: "createThread",
      input: { threadId: "thr_snoozed", title: "Upgrade Postgres driver" },
    });
    store.upsertResource("thr_snoozed", prRes);
    store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_4",
      name: "snoozeThread",
      input: {
        threadId: "thr_snoozed",
        rule: {
          kind: "until_time",
          wakeAtMs: clock.now() + 3_600_000,
          reason: "Check after lunch",
        },
      },
    });
    clock.advance(1_000);

    // 4. Settled thread (work completed, no open obligations)
    store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_5",
      name: "createThread",
      input: {
        threadId: "thr_settled",
        title: "Fix typo in README",
        initialMessage: "Fix README typo",
        messageId: "msg_done",
        runId: "run_done",
      },
    });
    store.completeRun({
      threadId: "thr_settled",
      runId: "run_done",
      status: "completed",
    });

    const listed = store.listThreads();
    expect(listed.total).toBe(4);
    expect(listed.attention.map((t) => t.id)).toEqual(["thr_ready"]);
    expect(listed.working.map((t) => t.id)).toEqual(["thr_working"]);
    expect(listed.snoozed.map((t) => t.id)).toEqual(["thr_snoozed"]);
    expect(listed.settled.map((t) => t.id)).toEqual(["thr_settled"]);

    // Search by title (case-insensitive)
    const stripeSearch = store.listThreads("STRIPE");
    expect(stripeSearch.total).toBe(1);
    expect(stripeSearch.working[0]?.id).toBe("thr_working");

    // Search by resource display_name ("acme/payments#77")
    const badgeSearch = store.listThreads("payments#77");
    expect(badgeSearch.total).toBe(1);
    expect(badgeSearch.snoozed[0]?.id).toBe("thr_snoozed");

    // Reverse lookup by resource ID
    expect(store.findThreadsByResourceIds([prRes.id])).toEqual(["thr_snoozed"]);
  });

  it("handles idempotent mutations, message queueing, steering, approvals, interruption, and dequeueing", () => {
    const clock = new FakeClock();
    const patches: SyncPatch[] = [];
    const store = new UserStore(wrapNodeSqlite(new DatabaseSync(":memory:")), {
      clock,
      ids: createDeterministicIdGenerator(1),
      hooks: { onPatch: (p) => patches.push(p) },
    });
    store.ensureProfile({ userId: "user_1", login: "alice" });

    store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_create",
      name: "createThread",
      input: { threadId: "thr_idem", title: "New thread", effort: "high" },
    });

    // First message starts a run and derives thread title
    const first = store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_msg_1",
      name: "sendMessage",
      input: {
        threadId: "thr_idem",
        messageId: "msg_1",
        runId: "run_1",
        text: "Add unit tests for checkout flow",
      },
    });
    expect(first.deduplicated).toBe(false);
    expect(first.result.action).toBe("started_run");
    expect(first.result.runId).toBe("run_1");

    let snap = store.getThread("thr_idem")!;
    expect(snap.title).toBe("Add unit tests for checkout flow");
    expect(snap.messages).toHaveLength(1);
    expect(snap.runs).toHaveLength(1);
    expect(snap.lifecycle.section).toBe("working");

    // Duplicate retry with identical mutationId MUST deduplicate and not add a second message/run
    const retry = store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_msg_1",
      name: "sendMessage",
      input: {
        threadId: "thr_idem",
        messageId: "msg_1",
        runId: "run_1",
        text: "Add unit tests for checkout flow",
      },
    });
    expect(retry.deduplicated).toBe(true);
    expect(retry.result).toEqual(first.result);
    expect(store.getThread("thr_idem")!.messages).toHaveLength(1);
    expect(store.getThread("thr_idem")!.runs).toHaveLength(1);

    // Second message while run is active gets queued (and its retry deduplicates)
    const queued = store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_queue_1",
      name: "sendMessage",
      input: {
        threadId: "thr_idem",
        messageId: "msg_2",
        queuedId: "qcmd_1",
        text: "Also add negative-price validation",
      },
    });
    expect(queued.result.action).toBe("queued");
    expect(store.getThread("thr_idem")!.queuedCommands).toHaveLength(1);

    const queuedRetry = store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_queue_1",
      name: "sendMessage",
      input: {
        threadId: "thr_idem",
        messageId: "msg_2",
        queuedId: "qcmd_1",
        text: "Also add negative-price validation",
      },
    });
    expect(queuedRetry.deduplicated).toBe(true);
    expect(store.getThread("thr_idem")!.queuedCommands).toHaveLength(1);

    // Steering attaches to active run and records a timeline event
    const steered = store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_steer_1",
      name: "sendMessage",
      input: {
        threadId: "thr_idem",
        messageId: "msg_3",
        text: "Make sure to use vitest",
        mode: "steer",
      },
    });
    expect(steered.result.action).toBe("steered");
    expect(
      store.getThread("thr_idem")!.timeline.some((t) => t.title === "Steered active turn"),
    ).toBe(true);

    // Approval requested moves run to waiting_approval & section to attention
    store.requestApproval("thr_idem", {
      id: "apr_1",
      runId: "run_1",
      kind: "command_execution",
      title: "Run database migration",
      description: "Execute pnpm migrate",
      command: "pnpm migrate",
    });
    snap = store.getThread("thr_idem")!;
    expect(snap.lifecycle.section).toBe("attention");
    expect(snap.lifecycle.reasonCode).toBe("approval_pending");
    expect(snap.approvals[0]?.status).toBe("pending");

    // Resolving approval -> approved resumes active run in working
    store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_approve_1",
      name: "resolveApproval",
      input: { threadId: "thr_idem", approvalId: "apr_1", decision: "approved" },
    });
    snap = store.getThread("thr_idem")!;
    expect(snap.approvals[0]?.status).toBe("approved");
    expect(snap.lifecycle.section).toBe("working");

    // Complete first run -> dequeue queued command -> starts run #2
    store.completeRun({ threadId: "thr_idem", runId: "run_1", status: "completed" });
    const next = store.dequeueNextCommand("thr_idem");
    expect(next).not.toBeNull();
    expect(next?.commandId).toBe("mut_queue_1");
    expect(store.getThread("thr_idem")!.queuedCommands).toHaveLength(0);
    expect(store.getThread("thr_idem")!.runs).toHaveLength(2);

    // Interrupt active run cancels it and moves thread to attention (awaiting user feedback)
    store.executeClientMutation({
      actorUserId: "user_1",
      mutationId: "mut_interrupt",
      name: "interruptRun",
      input: { threadId: "thr_idem" },
    });
    snap = store.getThread("thr_idem")!;
    expect(snap.runs.at(-1)?.status).toBe("cancelled");
    expect(snap.lifecycle.section).toBe("attention");
    expect(patches.length).toBeGreaterThan(5);
  });

  it("enforces tenant isolation on UserStore mutations", () => {
    const store = new UserStore(wrapNodeSqlite(new DatabaseSync(":memory:")), {
      clock: new FakeClock(),
      ids: createDeterministicIdGenerator(1),
    });
    store.ensureProfile({ userId: "user_a", login: "alice" });
    store.executeClientMutation({
      actorUserId: "user_a",
      mutationId: "mut_1",
      name: "createThread",
      input: { threadId: "thr_private", title: "Secret work" },
    });

    expect(() =>
      store.executeClientMutation({
        actorUserId: "user_b",
        mutationId: "mut_evil_1",
        name: "sendMessage",
        input: { threadId: "thr_private", messageId: "m_evil", text: "hijack" },
      }),
    ).toThrow(/forbidden/i);

    expect(() =>
      store.executeClientMutation({
        actorUserId: "user_b",
        mutationId: "mut_evil_2",
        name: "interruptRun",
        input: { threadId: "thr_private" },
      }),
    ).toThrow(/forbidden/i);

    expect(() =>
      store.executeClientMutation({
        actorUserId: "user_b",
        mutationId: "mut_evil_3",
        name: "updatePreferences",
        input: { theme: "dark" },
      }),
    ).toThrow(/forbidden/i);
  });

  it("performs webhook replay protection, reverse-index multi-thread fan-out, and monotonic version guarding", () => {
    const clock = new FakeClock();
    const store = new UserStore(wrapNodeSqlite(new DatabaseSync(":memory:")), {
      clock,
      ids: createDeterministicIdGenerator(1),
    });
    store.ensureProfile({ userId: "gh:100", login: "octocat" });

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

    for (const [id, res] of [
      ["thr_a", sharedPr],
      ["thr_b", sharedPr],
      ["thr_c", unrelatedPr],
    ] as const) {
      store.executeClientMutation({
        actorUserId: "gh:100",
        mutationId: `mut_${id}`,
        name: "createThread",
        input: { threadId: id, title: `Thread ${id}` },
      });
      store.upsertResource(id, res);
    }

    expect(store.getThread("thr_a")!.lifecycle.section).toBe("attention");
    expect(store.getThread("thr_b")!.lifecycle.section).toBe("attention");
    expect(store.getThread("thr_c")!.lifecycle.section).toBe("attention");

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
    expect(store.recordWebhookDeliveryIfNew(mergedEffect.deliveryId)).toBe(true);

    // 2. Reverse lookup finds BOTH thr_a & thr_b, excluding thr_c
    const targets = store.findThreadsByResourceIds(mergedEffect.lookupResourceIds);
    expect(new Set(targets)).toEqual(new Set(["thr_a", "thr_b"]));

    // 3. Fan out -> both thr_a and thr_b auto-settle!
    for (const tid of targets) {
      const res = store.applyWebhookEffect(tid, mergedEffect);
      expect(res.changed).toBe(true);
      const snap = store.getThread(tid)!;
      expect(snap.lifecycle.section).toBe("settled");
      expect(snap.lifecycle.reasonCode).toBe("auto_settled");
    }
    expect(store.getThread("thr_c")!.lifecycle.section).toBe("attention");
    expect(store.listThreads().settled.map((t) => t.id).sort()).toEqual(["thr_a", "thr_b"]);

    // 4. Exact replay blocked by both delivery table and resource merge
    expect(store.recordWebhookDeliveryIfNew(mergedEffect.deliveryId)).toBe(false);
    expect(store.applyWebhookEffect("thr_a", mergedEffect).changed).toBe(false);

    // 5. Out-of-order older webhook cannot regress merged PR back to open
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
          updated_at: new Date(clock.now() - 5_000).toISOString(),
          head: { ref: "feat/42", sha: "sha42" },
          base: { ref: "main" },
          html_url: "https://github.com/acme/core/pull/42",
        },
      },
    })!;
    expect(store.applyWebhookEffect("thr_a", staleOpenEffect).changed).toBe(false);
    expect(store.getThread("thr_a")!.lifecycle.section).toBe("settled");
  });

  it("handles snooze alarm wakeup (until_time), stale resource reconciliation, and until_event webhook wake", () => {
    const clock = new FakeClock(1_700_000_000_000);
    const scheduledAlarms: number[] = [];
    const db = new DatabaseSync(":memory:");
    const store = new UserStore(wrapNodeSqlite(db), {
      clock,
      ids: createDeterministicIdGenerator(1),
      hooks: {
        onScheduleAlarm: (atMs) => {
          scheduledAlarms.push(atMs);
        },
      },
    });
    store.ensureProfile({ userId: "user_alarm", login: "alarm_tester" });

    const pr = makeOpenPrResource({
      owner: "acme",
      repo: "app",
      number: 55,
      nowMs: clock.now(),
      state: "checks_pending",
      resolution: "in_progress",
      staleAfterMs: 300_000,
    });
    store.executeClientMutation({
      actorUserId: "user_alarm",
      mutationId: "mut_alarm_create",
      name: "createThread",
      input: { threadId: "thr_alarm", title: "Monitor CI check" },
    });
    store.upsertResource("thr_alarm", pr);
    expect(store.getThread("thr_alarm")!.lifecycle.section).toBe("working");
    expect(scheduledAlarms.at(-1)).toBe(clock.now() + 300_000);

    // 1. Snooze until T0 + 60s -> schedules earlier alarm
    const wakeAtMs = clock.now() + 60_000;
    store.executeClientMutation({
      actorUserId: "user_alarm",
      mutationId: "mut_alarm_snooze",
      name: "snoozeThread",
      input: {
        threadId: "thr_alarm",
        rule: { kind: "until_time", wakeAtMs, reason: "Wait 1 minute" },
      },
    });
    expect(store.getThread("thr_alarm")!.lifecycle.section).toBe("snoozed");
    expect(scheduledAlarms.at(-1)).toBe(wakeAtMs);
    expect(store.listThreads().snoozed.map((t) => t.id)).toEqual(["thr_alarm"]);

    // 2. Advance clock to wakeAtMs and fire onAlarm -> wakes into working & clears snooze durably
    clock.advance(60_000);
    const wakePatch = store.onAlarm();
    expect(wakePatch).not.toBeNull();
    expect(store.getThread("thr_alarm")!.lifecycle.section).toBe("working");
    expect(store.getThread("thr_alarm")!.snooze).toBeNull();
    expect(store.listThreads().working.map((t) => t.id)).toEqual(["thr_alarm"]);

    // Verify cleared durably across fresh UserStore instance on same SQLite handle
    const reloaded = new UserStore(wrapNodeSqlite(db), { clock });
    expect(reloaded.getThread("thr_alarm")!.snooze).toBeNull();

    // 3. Advance clock past staleAfterMs -> onAlarm reconciles to attention (stale)!
    clock.advance(240_001);
    store.onAlarm();
    const staleSnap = store.getThread("thr_alarm")!;
    expect(staleSnap.lifecycle.section).toBe("attention");
    expect(staleSnap.lifecycle.reasonCode).toBe("resource_unknown_or_stale");
    expect(store.listThreads().attention.map((t) => t.id)).toEqual(["thr_alarm"]);

    // 4. Event-based snooze wakes immediately on matching failing check webhook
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
      metadata: { owner: "acme", repo: "app", sha: "deadbeef", checkName: "e2e" },
      lastSyncedAtMs: clock.now(),
      staleAfterMs: 900_000,
      version: clock.now(),
    };
    store.executeClientMutation({
      actorUserId: "user_alarm",
      mutationId: "mut_ev_thr",
      name: "createThread",
      input: { threadId: "thr_ev_snooze", title: "Wait for E2E" },
    });
    store.upsertResource("thr_ev_snooze", check);
    store.executeClientMutation({
      actorUserId: "user_alarm",
      mutationId: "mut_ev_snz",
      name: "snoozeThread",
      input: {
        threadId: "thr_ev_snooze",
        rule: { kind: "until_event", eventTypes: ["ci_failed"], resourceId: check.id },
      },
    });
    expect(store.getThread("thr_ev_snooze")!.lifecycle.section).toBe("snoozed");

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
    const afterFail = store.applyWebhookEffect("thr_ev_snooze", failEffect);
    expect(afterFail.changed).toBe(true);
    const evSnap = store.getThread("thr_ev_snooze")!;
    expect(evSnap.snooze).toBeNull();
    expect(evSnap.lifecycle.section).toBe("attention");
    expect(evSnap.lifecycle.reasonCode).toBe("ci_failed");
  });

  it("persists full UserStore state cleanly across Durable Object eviction & reinstantiation on file-backed SQLite", () => {
    const dir = mkdtempSync(join(tmpdir(), "starling-userstore-do-"));
    tempDirs.push(dir);
    const userDbPath = join(dir, "user.sqlite");
    const clock = new FakeClock(1_700_000_000_000);

    let snapshotBeforeEviction;
    let revBeforeEviction = 0;

    // --- Phase 1: Initial DO instantiation ---
    {
      const db = new DatabaseSync(userDbPath);
      const store = new UserStore(wrapNodeSqlite(db), {
        clock,
        ids: createDeterministicIdGenerator(10),
      });
      store.ensureProfile({
        userId: "user_persist",
        login: "chris",
        name: "Chris",
        githubConnected: true,
        githubLogin: "chris",
      });
      store.updatePreferences({
        theme: "dark",
        defaultEffort: "high",
        monthlyBudgetUsd: 50,
      });
      expect(store.recordWebhookDeliveryIfNew("del_persisted_1")).toBe(true);
      expect(store.checkAndRegisterSandboxStart("sbx_persist_1", "thr_persist").allowed).toBe(true);
      store.recordUsage({ workerRequests: 42, agentInputTokens: 1500, agentOutputTokens: 700 });

      const pr = makeOpenPrResource({ owner: "acme", repo: "starling", number: 7, nowMs: clock.now() });
      store.executeClientMutation({
        actorUserId: "user_persist",
        mutationId: "mut_create_persist",
        name: "createThread",
        input: {
          threadId: "thr_persist",
          title: "Persist across DO eviction",
          initialMessage: "Build durable storage",
          messageId: "msg_persist_1",
          runId: "run_persist_1",
          effort: "high",
        },
      });
      store.upsertResource("thr_persist", pr);
      store.recordAssistantMessage({
        threadId: "thr_persist",
        runId: "run_persist_1",
        messageId: "msg_asst_1",
        text: "Working on durable SQLite schema...",
        streaming: false,
      });
      store.applyAgentEvent("thr_persist", "run_persist_1", {
        type: "token_usage_updated",
        inputTokens: 1200,
        cachedInputTokens: 600,
        outputTokens: 350,
      });
      store.upsertTimelineItem("thr_persist", {
        id: "tl_persist_1",
        runId: "run_persist_1",
        kind: "tool_call",
        title: "fs_read package.json",
        status: "completed",
        summary: "Read package.json",
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      });

      snapshotBeforeEviction = store.getThread("thr_persist");
      revBeforeEviction = store.getCurrentRev();
      db.close();
    }

    // --- Phase 2: Re-instantiate fresh UserStore on reopened SQLite file ---
    {
      const db2 = new DatabaseSync(userDbPath);
      const store2 = new UserStore(wrapNodeSqlite(db2), {
        clock,
        ids: createDeterministicIdGenerator(100),
      });

      const profile = store2.getProfile("user_persist");
      expect(profile.login).toBe("chris");
      expect(profile.preferences.theme).toBe("dark");
      expect(profile.preferences.defaultEffort).toBe("high");
      expect(profile.preferences.monthlyBudgetUsd).toBe(50);
      expect(profile.githubConnected).toBe(true);
      expect(profile.githubLogin).toBe("chris");
      expect(store2.getCurrentRev()).toBe(revBeforeEviction);

      // Replay protection survives eviction
      expect(store2.recordWebhookDeliveryIfNew("del_persisted_1")).toBe(false);

      // Thread listing & reverse resource lookup survive eviction
      const listed = store2.listThreads();
      expect(listed.total).toBe(1);
      expect(listed.working[0]?.id).toBe("thr_persist");
      expect(
        store2.findThreadsByResourceIds([
          canonicalResourceId({ type: "github_pr", owner: "acme", repo: "starling", number: 7 }),
        ]),
      ).toEqual(["thr_persist"]);

      // Usage counters & active sandbox registry survive eviction
      const usage = store2.getUsageReport();
      expect(usage.counters.workerRequests).toBe(42);
      expect(usage.counters.agentInputTokens).toBe(2700);
      expect(usage.counters.agentCachedInputTokens).toBe(600);
      expect(usage.activeSandboxes).toEqual(["sbx_persist_1"]);

      // Full ThreadSnapshot matches identically after eviction!
      const snapshotAfterEviction = store2.getThread("thr_persist");
      expect(snapshotAfterEviction).toEqual(snapshotBeforeEviction);
      expect(snapshotAfterEviction?.model).toBe(DEFAULT_WORKERS_AI_MODEL);

      // Mutation deduplication survives eviction!
      const dupAfterEviction = store2.executeClientMutation({
        actorUserId: "user_persist",
        mutationId: "mut_create_persist",
        name: "createThread",
        input: {
          threadId: "thr_persist",
          title: "Persist across DO eviction",
          initialMessage: "Build durable storage",
          messageId: "msg_persist_1",
          runId: "run_persist_1",
        },
      });
      expect(dupAfterEviction.deduplicated).toBe(true);
      expect(store2.getThread("thr_persist")!.messages).toHaveLength(
        snapshotBeforeEviction!.messages.length,
      );

      db2.close();
    }
  });
});

describe("SandboxCore Durable Object (8-step R2 checkpoint, sleep, restore, crash recovery & inactivity alarm)", () => {
  it("executes strict 8-step checkpoint-before-sleep into R2, verifies all objects before destroying compute, and restores when platform snapshot expires", async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const trace: string[] = [];
    const innerR2 = new InMemoryObjectStore();
    const r2 = traceObjectStore(innerR2, trace);
    const runtime = new FakeSandboxRuntime({
      clock,
      platformSnapshotTtlMs: 60_000, // expires in 1 minute
      trace,
    });
    const alarms: number[] = [];

    const core = new SandboxCore({
      sql: wrapNodeSqlite(new DatabaseSync(":memory:")),
      r2,
      runtime,
      clock,
      ids: createDeterministicIdGenerator(1),
      onScheduleAlarm: (atMs) => {
        alarms.push(atMs);
      },
    });

    core.initialize({
      sandboxId: "sbx_do_1",
      ownerUserId: "user_1",
      inactivityTimeoutMs: 600_000,
    });
    await core.ensureReady("user_1");
    expect(core.getSnapshot("user_1").state).toBe("ready");
    expect(alarms.at(-1)).toBe(clock.now() + 600_000);

    trace.length = 0;
    const { snapshot, manifest } = await core.checkpointAndSleep("user_1");
    expect(snapshot.state).toBe("sleeping");
    expect(runtime.isRunning()).toBe(false);
    expect(runtime.destroyCount).toBe(1);
    expect(manifest.verifiedAtMs).toBe(manifest.createdAtMs);
    expect(manifest.gitBundleKey).toContain("tenants/user_1/checkpoints/sbx_do_1/");
    expect(manifest.mockingbirdArchiveKey).toContain("mockingbird.json");
    expect(manifest.platformSnapshotId).not.toBeNull();

    // Verify strict ordering: quiesce -> git -> session -> mockingbird -> startup -> R2 head verify -> manifest -> destroy!
    const quiesceIdx = trace.indexOf("runtime.quiesceMockingbird");
    const gitIdx = trace.indexOf("runtime.readGitBundleAndPatch");
    const sessionIdx = trace.indexOf("runtime.readAgentSessionState");
    const mbIdx = trace.indexOf("runtime.exportMockingbirdArchive");
    const startupIdx = trace.indexOf("runtime.readStartupConfig");
    const headIdx = trace.findIndex((t) => t.startsWith("r2.head:"));
    const manifestPutIdx = trace.indexOf("r2.put:manifest.json");
    const destroyIdx = trace.indexOf("runtime.destroy");

    expect(quiesceIdx).toBeGreaterThanOrEqual(0);
    expect(quiesceIdx).toBeLessThan(gitIdx);
    expect(gitIdx).toBeLessThan(sessionIdx);
    expect(sessionIdx).toBeLessThan(mbIdx);
    expect(mbIdx).toBeLessThan(startupIdx);
    expect(startupIdx).toBeLessThan(headIdx);
    expect(headIdx).toBeLessThan(manifestPutIdx);
    expect(manifestPutIdx).toBeLessThan(destroyIdx);

    // Advance past platform snapshot TTL (60s) -> wake MUST restore every durable R2 artifact + surface recoveryReport!
    clock.advance(120_000);
    const restoredSnap = await core.ensureReady("user_1");
    expect(restoredSnap.state).toBe("ready");
    expect(restoredSnap.recovery?.reason).toBe("platform_snapshot_expired");
    expect(runtime.startCalls.at(-1)?.platformSnapshotId).toBeNull();
    expect(runtime.restored.gitBundle).toBe(runtime.gitBundlePayload);
    expect(runtime.restored.patch).toBe(runtime.patchPayload);
    expect(runtime.restored.agentSessionState).toBe(runtime.agentSessionPayload);
    expect(runtime.restored.mockingbirdArchive).toBe(runtime.mockingbirdPayload);
    expect(runtime.restored.startupConfig).toBe(runtime.startupConfigPayload);
    expect(runtime.restored.directoryBackupId).toBe(manifest.directoryBackupId);
  });

  it("never destroys compute if R2 checkpoint upload fails, and recovers cleanly from unexpected container crash", async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const r2 = new InMemoryObjectStore();
    const runtime = new FakeSandboxRuntime({ clock });
    const core = new SandboxCore({
      sql: wrapNodeSqlite(new DatabaseSync(":memory:")),
      r2,
      runtime,
      clock,
      ids: createDeterministicIdGenerator(1),
    });

    core.initialize({ sandboxId: "sbx_crash", ownerUserId: "user_1" });
    await core.ensureReady("user_1");

    // 1. First take a clean verified checkpoint, then wake back up
    await core.checkpointAndSleep("user_1");
    await core.ensureReady("user_1");
    expect(runtime.destroyCount).toBe(1);

    // 2. Simulate R2 failure during checkpoint -> compute MUST NOT be destroyed!
    r2.failNextPut("Simulated R2 write failure");
    await expect(core.checkpointAndSleep("user_1")).rejects.toThrow("Simulated R2 write failure");
    expect(runtime.destroyCount).toBe(1);
    expect(runtime.isRunning()).toBe(true);

    // 3. Recover from unexpected container crash using the last verified R2 checkpoint
    const crashedDir = mkdtempSync(join(tmpdir(), "starling-sbx-do-"));
    tempDirs.push(crashedDir);
    const sbxDbPath = join(crashedDir, "sandbox.sqlite");
    const fileDb = new DatabaseSync(sbxDbPath);
    const fileR2 = new InMemoryObjectStore();
    const fileRuntime = new FakeSandboxRuntime({ clock });

    const sbx1 = new SandboxCore({
      sql: wrapNodeSqlite(fileDb),
      r2: fileR2,
      runtime: fileRuntime,
      clock,
      ids: createDeterministicIdGenerator(1),
    });
    sbx1.initialize({ sandboxId: "sbx_file", ownerUserId: "user_1" });
    await sbx1.ensureReady("user_1");
    await sbx1.checkpointAndSleep("user_1");
    await sbx1.ensureReady("user_1");

    // Simulate container crash + DO eviction simultaneously!
    fileRuntime.crashUnexpectedly();
    fileDb.close();

    const fileDb2 = new DatabaseSync(sbxDbPath);
    const sbx2 = new SandboxCore({
      sql: wrapNodeSqlite(fileDb2),
      r2: fileR2,
      runtime: fileRuntime,
      clock,
      ids: createDeterministicIdGenerator(50),
    });

    const detected = sbx2.getSnapshot("user_1");
    expect(detected.state).toBe("failed");

    const recovered = await sbx2.ensureReady("user_1");
    expect(recovered.state).toBe("ready");
    expect(recovered.recovery?.reason).toBe("unexpected_termination");
    expect(fileRuntime.restored.gitBundle).toBe(fileRuntime.gitBundlePayload);
    expect(fileRuntime.restored.mockingbirdArchive).toBe(fileRuntime.mockingbirdPayload);

    fileDb2.close();
  });

  it("enforces inactivity alarm (never sleeps during active run), garbage-collects expired checkpoints, enforces leases & tenant isolation", async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const r2 = new InMemoryObjectStore();
    const runtime = new FakeSandboxRuntime({ clock });
    const core = new SandboxCore({
      sql: wrapNodeSqlite(new DatabaseSync(":memory:")),
      r2,
      runtime,
      clock,
      ids: createDeterministicIdGenerator(1),
    });

    core.initialize({
      sandboxId: "sbx_alarm",
      ownerUserId: "user_owner",
      inactivityTimeoutMs: 600_000,
    });
    await core.ensureReady("user_owner");

    // Tenant isolation on every SandboxCore call
    expect(() => core.getSnapshot("user_other")).toThrow(AuthorizationError);
    await expect(core.ensureReady("user_other")).rejects.toThrow(AuthorizationError);
    await expect(core.checkpointAndSleep("user_other")).rejects.toThrow(AuthorizationError);
    await expect(core.onAlarm("user_other")).rejects.toThrow(AuthorizationError);
    expect(() =>
      core.acquireMutationLease({ actorUserId: "user_other", sessionId: "sess_evil" }),
    ).toThrow(AuthorizationError);

    // Mutation lease coordination across sessions
    const leaseA = core.acquireMutationLease({
      actorUserId: "user_owner",
      sessionId: "sess_a",
      ttlMs: 30_000,
    });
    expect(leaseA.acquired).toBe(true);
    const leaseBBlocked = core.acquireMutationLease({
      actorUserId: "user_owner",
      sessionId: "sess_b",
      ttlMs: 30_000,
    });
    expect(leaseBBlocked).toEqual({ acquired: false, heldBy: "sess_a" });
    core.releaseMutationLease("user_owner", "sess_a");
    expect(
      core.acquireMutationLease({ actorUserId: "user_owner", sessionId: "sess_b" }).acquired,
    ).toBe(true);

    // Active agent run MUST NEVER be interrupted by inactivity alarm
    core.beginAgentRun("user_owner");
    clock.advance(3_600_000);
    const duringRun = await core.onAlarm("user_owner");
    expect(duringRun.slept).toBe(false);
    expect(core.getSnapshot("user_owner").state).toBe("running");

    // End run -> advance past inactivity timeout -> alarm sleeps cleanly!
    core.endAgentRun("user_owner");
    clock.advance(600_001);
    const idleAlarm = await core.onAlarm("user_owner");
    expect(idleAlarm.slept).toBe(true);
    expect(core.getSnapshot("user_owner").state).toBe("sleeping");

    // Take a second checkpoint with short retention, advance past retention, verify GC keeps latest
    await core.ensureReady("user_owner");
    await core.checkpointAndSleep("user_owner", { retentionMs: 1_000 });
    expect(core.listCheckpoints("user_owner")).toHaveLength(2);

    // Advance 15 days -> first checkpoint expires and is GC'd, latest checkpoint is always preserved!
    clock.advance(15 * 24 * 60 * 60 * 1_000);
    const gcRes = await core.onAlarm("user_owner");
    expect(gcRes.gcCount).toBe(1);
    expect(core.listCheckpoints("user_owner")).toHaveLength(1);
  });
});
