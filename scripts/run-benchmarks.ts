import { cpus, platform, arch, release } from "node:os";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  createFleet,
  postgresParticipant,
} from "@crvouga/mockingbird-fleet/in-process";
import { createRuntime as createAwsRuntime } from "@crvouga/mockingbird-service-aws";
import { Database, Snapshot } from "@crvouga/mockingbird-service-postgres";
import { createRuntime as createResendRuntime } from "@crvouga/mockingbird-service-resend";
import { createRuntime as createStripeRuntime } from "@crvouga/mockingbird-service-stripe";
import {
  deriveThreadLifecycle,
  type ThreadLifecycleInput,
} from "../src/domain/lifecycle.ts";
import {
  canonicalResourceId,
  type ResourceAssociation,
} from "../src/domain/resources.ts";
import type { Clock, IdGenerator } from "../src/domain/types.ts";
import { MockingbirdFleetClient } from "../src/integrations/mockingbird/client.ts";
import {
  compactConversationMessages,
  consumeWorkersAiResponse,
  STARLING_SYSTEM_PROMPT,
  type WorkersAiChatMessage,
} from "../src/integrations/workers-ai/agent.ts";
import { LocalReplicaEngine } from "../src/sync/client-engine.ts";
import {
  createThreadMutation,
  sendMessageMutation,
  type SyncMutationName,
} from "../src/sync/mutations.ts";
import { getThreads, getThreadSnapshot } from "../src/sync/queries.ts";
import type { SqlStoragePort } from "../src/worker/storage.ts";
import { UserStore } from "../src/worker/user-store.ts";

interface BenchmarkResult {
  readonly name: string;
  readonly category: "domain" | "sync_sqlite" | "workers_ai" | "mockingbird_fleet";
  readonly samples: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly meanMs: number;
  readonly budgetP95Ms: number;
  readonly passed: boolean;
}

interface BenchmarkReport {
  readonly generatedAt: string;
  readonly environment: {
    readonly nodeVersion: string;
    readonly platform: string;
    readonly arch: string;
    readonly osRelease: string;
    readonly cpuModel: string;
    readonly cpuCores: number;
  };
  readonly allPassed: boolean;
  readonly results: readonly BenchmarkResult[];
}

function wrapNodeSqlite(db: DatabaseSync): SqlStoragePort {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      const nonEmpty = trimmed
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      if (bindings.length === 0 && nonEmpty.length > 1) {
        db.exec(trimmed);
        return {
          toArray: () => [] as T[],
          one: () => ({}) as T,
        };
      }
      if (bindings.length === 0 && /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(trimmed)) {
        db.exec(trimmed);
        return {
          toArray: () => [] as T[],
          one: () => ({}) as T,
        };
      }
      const stmt = db.prepare(trimmed);
      const sqlBindings = bindings.map((b) => (b === undefined ? null : b) as SQLInputValue);
      if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(...sqlBindings) as T[];
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length === 0) {
              throw new Error("Expected one SQL row, got zero");
            }
            return rows[0]!;
          },
        };
      }
      stmt.run(...sqlBindings);
      return {
        toArray: () => [] as T[],
        one: () => ({}) as T,
      };
    },
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx]!;
}

function roundMs(value: number): number {
  return Number(value.toFixed(4));
}

function summarizeSamples(params: {
  name: string;
  category: BenchmarkResult["category"];
  samples: readonly number[];
  budgetP95Ms: number;
}): BenchmarkResult {
  const sorted = [...params.samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const p95Ms = roundMs(percentile(sorted, 95));
  return {
    name: params.name,
    category: params.category,
    samples: sorted.length,
    minMs: roundMs(sorted[0] ?? 0),
    p50Ms: roundMs(percentile(sorted, 50)),
    p95Ms,
    p99Ms: roundMs(percentile(sorted, 99)),
    maxMs: roundMs(sorted[sorted.length - 1] ?? 0),
    meanMs: roundMs(sorted.length > 0 ? sum / sorted.length : 0),
    budgetP95Ms: params.budgetP95Ms,
    passed: p95Ms <= params.budgetP95Ms,
  };
}

function buildFiftyResourceLifecycleInput(
  seed: number,
  nowMs: number,
): ThreadLifecycleInput {
  const resources: ResourceAssociation[] = [];
  for (let i = 0; i < 50; i++) {
    const idx = i + 1;
    if (i % 5 === 0) {
      const superseded = i === 0;
      const prId = canonicalResourceId({
        type: "github_pr",
        owner: "starling-org",
        repo: `repo-${seed % 4}`,
        number: idx,
      });
      resources.push({
        id: prId,
        type: "github_pr",
        displayName: `starling-org/repo-${seed % 4}#${idx}`,
        subtitle: `Feature PR #${idx}`,
        state: superseded
          ? "superseded"
          : i % 10 === 0
            ? "checks_pending"
            : "merged",
        resolution: superseded
          ? "unresolved"
          : i % 10 === 0
            ? "in_progress"
            : "resolved",
        role: i < 20 ? "blocking" : "informational",
        source: "webhook",
        url: `https://github.com/starling-org/repo-${seed % 4}/pull/${idx}`,
        availableActions: [{ kind: "open_external", label: "Open PR" }],
        metadata: {
          owner: "starling-org",
          repo: `repo-${seed % 4}`,
          number: idx,
          supersededByResourceId: superseded
            ? canonicalResourceId({
                type: "github_pr",
                owner: "starling-org",
                repo: `repo-${seed % 4}`,
                number: 6,
              })
            : undefined,
        },
        lastSyncedAtMs: nowMs - 10_000,
        staleAfterMs: 30 * 60 * 1_000,
        version: nowMs - 10_000,
      });
    } else if (i % 5 === 1) {
      resources.push({
        id: canonicalResourceId({
          type: "github_check",
          owner: "starling-org",
          repo: `repo-${seed % 4}`,
          ref: `sha${seed.toString(16).padStart(8, "0")}`,
          name: `ci/job-${idx}`,
        }),
        type: "github_check",
        displayName: `ci/job-${idx}`,
        subtitle: `CI check ${idx}`,
        state: i === 1 ? "in_progress" : "success",
        resolution: i === 1 ? "in_progress" : "resolved",
        role: i < 15 ? "blocking" : "informational",
        source: "webhook",
        availableActions: [{ kind: "open_external", label: "Open check" }],
        metadata: { checkName: `ci/job-${idx}`, conclusion: i === 1 ? null : "success" },
        lastSyncedAtMs: nowMs - 5_000,
        staleAfterMs: 15 * 60 * 1_000,
        version: nowMs - 5_000,
      });
    } else if (i % 5 === 2) {
      resources.push({
        id: canonicalResourceId({
          type: "github_issue",
          owner: "starling-org",
          repo: `repo-${seed % 4}`,
          number: idx + 100,
        }),
        type: "github_issue",
        displayName: `starling-org/repo-${seed % 4}#${idx + 100}`,
        subtitle: `Tracked issue #${idx + 100}`,
        state: "closed_completed",
        resolution: "resolved",
        role: "informational",
        source: "user",
        availableActions: [{ kind: "open_external", label: "Open issue" }],
        metadata: { owner: "starling-org", repo: `repo-${seed % 4}`, number: idx + 100 },
        lastSyncedAtMs: nowMs - 60_000,
        staleAfterMs: 60 * 60 * 1_000,
        version: nowMs - 60_000,
      });
    } else if (i % 5 === 3) {
      resources.push({
        id: canonicalResourceId({
          type: "mockingbird_fleet",
          sandboxId: `sbx-${seed}-${idx}`,
        }),
        type: "mockingbird_fleet",
        displayName: `Fleet sbx-${seed}-${idx}`,
        subtitle: "postgres, stripe, resend, aws",
        state: "ready",
        resolution: "resolved",
        role: "informational",
        source: "system",
        availableActions: [{ kind: "open_external", label: "Open fleet" }],
        metadata: {
          sandboxId: `sbx-${seed}-${idx}`,
          services: ["postgres", "stripe", "resend", "aws"],
        },
        lastSyncedAtMs: nowMs - 2_000,
        staleAfterMs: null,
        version: nowMs - 2_000,
      });
    } else {
      resources.push({
        id: canonicalResourceId({
          type: "artifact",
          artifactId: `art-${seed}-${idx}`,
        }),
        type: "artifact",
        displayName: `screenshot-${idx}.png`,
        subtitle: "Verification artifact",
        state: "stored",
        resolution: "resolved",
        role: "informational",
        source: "agent_tool",
        availableActions: [{ kind: "open_external", label: "Open artifact" }],
        metadata: { artifactKey: `artifacts/${seed}/${idx}.png`, mimeType: "image/png" },
        lastSyncedAtMs: nowMs - 1_000,
        staleAfterMs: null,
        version: nowMs - 1_000,
      });
    }
  }

  return {
    nowMs,
    previousSection: "working",
    runs: [
      {
        id: `run-${seed}-1`,
        status: "completed",
        startedAtMs: nowMs - 120_000,
        updatedAtMs: nowMs - 30_000,
      },
    ],
    queuedMessagesCount: 0,
    pendingApprovalsCount: 0,
    pendingClarification: false,
    providerFailure: null,
    executionFailure: null,
    resources,
    deliverables: [
      { id: "del-1", title: "Run vitest integration suite", status: "completed" },
      { id: "del-2", title: "Verify preview & fleet archive", status: "completed" },
    ],
    hasCompletedWork: true,
    awaitingUserFeedback: false,
    snooze: null,
    manualSettlement: null,
  };
}

function createBenchmarkFleet() {
  const fleet = createFleet({
    services: {
      stripe: {
        version: "3.23.1",
        target: "stripe",
        protocol: "http",
        create: () => createStripeRuntime({ seed: 7 }),
      },
      resend: {
        version: "3.21.1",
        target: "resend",
        protocol: "http",
        create: () => createResendRuntime({ seed: 7 }),
      },
      aws: {
        version: "0.21.1",
        target: "aws",
        protocol: "http",
        create: () =>
          createAwsRuntime({
            seed: 7,
            fixtures: { s3: { buckets: [{ name: "bench-bucket" }] } },
          }),
      },
      postgres: {
        version: "3.27.1",
        target: "postgres",
        protocol: "postgres",
        create: () =>
          postgresParticipant({
            create: () => new Database(),
            decode: (bytes) => Snapshot.decode(bytes),
            database: "app",
          }),
      },
    },
  });

  const routedFetch: typeof fetch = (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === "fleet.local") return fleet.control(req);
    const serviceName = url.hostname.split(".")[0]!;
    return fleet.fetch(serviceName, req);
  };

  const client = new MockingbirdFleetClient({
    adminBase: "http://fleet.local/__admin/fleet",
    fetchImpl: routedFetch,
  });

  return { fleet, client };
}

async function runBenchmarks(): Promise<BenchmarkReport> {
  const results: BenchmarkResult[] = [];
  const baseNowMs = 1_750_000_000_000;

  // 1a. Pure deriveThreadLifecycle — COLD (first 25 uncached calls on 50-resource threads)
  {
    const coldInputs = Array.from({ length: 25 }, (_, i) =>
      buildFiftyResourceLifecycleInput(i, baseNowMs + i * 1_000),
    );
    const samples: number[] = [];
    for (const input of coldInputs) {
      const start = performance.now();
      const decision = deriveThreadLifecycle(input);
      const elapsed = performance.now() - start;
      if (decision.section !== "working") {
        throw new Error(`Unexpected cold lifecycle section: ${decision.section}`);
      }
      samples.push(elapsed);
    }
    results.push(
      summarizeSamples({
        name: "deriveThreadLifecycle (cold, 50 resources)",
        category: "domain",
        samples,
        budgetP95Ms: 10,
      }),
    );
  }

  // 1b. Pure deriveThreadLifecycle — WARM (500 steady-state calls on 50-resource threads)
  {
    const warmInputs = Array.from({ length: 50 }, (_, i) =>
      buildFiftyResourceLifecycleInput(100 + i, baseNowMs + i * 1_000),
    );
    for (let i = 0; i < 100; i++) {
      deriveThreadLifecycle(warmInputs[i % warmInputs.length]!);
    }
    const samples: number[] = [];
    for (let i = 0; i < 500; i++) {
      const input = warmInputs[i % warmInputs.length]!;
      const start = performance.now();
      const decision = deriveThreadLifecycle(input);
      const elapsed = performance.now() - start;
      if (decision.section !== "working") {
        throw new Error(`Unexpected warm lifecycle section: ${decision.section}`);
      }
      samples.push(elapsed);
    }
    results.push(
      summarizeSamples({
        name: "deriveThreadLifecycle (warm, 50 resources)",
        category: "domain",
        samples,
        budgetP95Ms: 2,
      }),
    );
  }

  // 2. LocalReplicaEngine local SQLite getThreads (100 threads sidebar — <20ms p95 target)
  {
    const serverDb = new DatabaseSync(":memory:");
    const clientDb = new DatabaseSync(":memory:");
    let clockNow = baseNowMs;
    const clock: Clock = { now: () => clockNow };
    let seq = 0;
    const ids: IdGenerator = { next: (prefix) => `${prefix}_${++seq}` };

    const server = new UserStore(wrapNodeSqlite(serverDb), { clock, ids });
    server.ensureProfile({
      userId: "user-bench",
      login: "bench-dev",
      name: "Benchmark Dev",
    });

    for (let i = 0; i < 100; i++) {
      clockNow = baseNowMs + i * 1_000;
      const threadId = `thr-${String(i).padStart(3, "0")}`;
      const createInput = createThreadMutation.inputSchema.parse({
        threadId,
        title: `Implement feature #${i + 1} with Mockingbird verification`,
        ...(i % 4 === 1
          ? {
              initialMessage: `Run tests for feature #${i + 1}`,
              messageId: `msg-init-${i}`,
              runId: `run-init-${i}`,
            }
          : {}),
      });
      server.executeClientMutation({
        actorUserId: "user-bench",
        mutationId: `mut-create-${i}`,
        name: createThreadMutation.name as SyncMutationName,
        input: createInput,
      });
      server.upsertResource(threadId, {
        id: canonicalResourceId({
          type: "github_pr",
          owner: "starling-org",
          repo: "app",
          number: i + 1,
        }),
        type: "github_pr",
        displayName: `starling-org/app#${i + 1}`,
        subtitle: `PR #${i + 1}`,
        state: i % 4 === 3 ? "merged" : "open_ready_for_review",
        resolution: i % 4 === 3 ? "resolved" : "unresolved",
        role: "blocking",
        source: "webhook",
        url: `https://github.com/starling-org/app/pull/${i + 1}`,
        availableActions: [{ kind: "open_external", label: "Open PR" }],
        metadata: { owner: "starling-org", repo: "app", number: i + 1 },
        lastSyncedAtMs: clockNow,
        staleAfterMs: 30 * 60 * 1_000,
        version: clockNow,
      });
      if (i % 4 === 2) {
        server.executeClientMutation({
          actorUserId: "user-bench",
          mutationId: `mut-snooze-${i}`,
          name: "snoozeThread",
          input: {
            threadId,
            rule: { kind: "until_time", wakeAtMs: clockNow + 3_600_000 },
          },
        });
      }
    }

    const replica = new LocalReplicaEngine(wrapNodeSqlite(clientDb));
    replica.initializeForUser("user-bench");
    replica.applySnapshot(server.getSnapshot());

    // Warm-up
    for (let i = 0; i < 20; i++) {
      replica.runQuery(getThreads, {});
    }

    const samples: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      const listed = replica.runQuery(getThreads, {});
      const elapsed = performance.now() - start;
      if (listed.total !== 100) {
        throw new Error(`Expected 100 listed threads, got ${listed.total}`);
      }
      samples.push(elapsed);
    }
    clientDb.close();
    serverDb.close();

    results.push(
      summarizeSamples({
        name: "LocalReplicaEngine getThreads (100 threads sidebar)",
        category: "sync_sqlite",
        samples,
        budgetP95Ms: 20,
      }),
    );
  }

  // 3. LocalReplicaEngine local SQLite getThreadSnapshot (thread switching — <20ms p95 target)
  {
    const serverDb = new DatabaseSync(":memory:");
    const clientDb = new DatabaseSync(":memory:");
    let clockNow = baseNowMs;
    const clock: Clock = { now: () => clockNow };
    let seq = 0;
    const ids: IdGenerator = { next: (prefix) => `${prefix}_${++seq}` };

    const server = new UserStore(wrapNodeSqlite(serverDb), { clock, ids });
    server.ensureProfile({ userId: "user-bench", login: "bench-dev" });
    server.executeClientMutation({
      actorUserId: "user-bench",
      mutationId: "mut-switch-create",
      name: createThreadMutation.name as SyncMutationName,
      input: createThreadMutation.inputSchema.parse({
        threadId: "thr-switch-bench",
        title: "Refactor checkout flow with Stripe + Resend",
        effort: "high",
      }),
    });

    const seedResources = buildFiftyResourceLifecycleInput(1, baseNowMs).resources.slice(0, 15);
    for (const res of seedResources) {
      server.upsertResource("thr-switch-bench", res);
    }

    for (let i = 0; i < 25; i++) {
      clockNow += 5_000;
      server.executeClientMutation({
        actorUserId: "user-bench",
        mutationId: `seed-msg-${i}`,
        name: sendMessageMutation.name as SyncMutationName,
        input: sendMessageMutation.inputSchema.parse({
          threadId: "thr-switch-bench",
          messageId: `msg-seed-${i}`,
          runId: `run-seed-${i}`,
          queuedId: `qcmd-seed-${i}`,
          text: `Iteration ${i + 1}: update tests and verify Mockingbird archive consistency.`,
        }),
      });
    }

    const replica = new LocalReplicaEngine(wrapNodeSqlite(clientDb));
    replica.initializeForUser("user-bench");
    replica.applySnapshot(server.getSnapshot());

    // Warm-up
    for (let i = 0; i < 20; i++) {
      replica.runQuery(getThreadSnapshot, { threadId: "thr-switch-bench", nowMs: clockNow });
    }

    const samples: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      const snapshot = replica.runQuery(getThreadSnapshot, {
        threadId: "thr-switch-bench",
        nowMs: clockNow,
      });
      const elapsed = performance.now() - start;
      if (!snapshot || snapshot.messages.length !== 25 || snapshot.resources.length !== 15) {
        throw new Error("Unexpected snapshot shape during thread-switch benchmark");
      }
      samples.push(elapsed);
    }
    clientDb.close();
    serverDb.close();

    results.push(
      summarizeSamples({
        name: "LocalReplicaEngine getThreadSnapshot (thread switch)",
        category: "sync_sqlite",
        samples,
        budgetP95Ms: 20,
      }),
    );
  }

  // 4. Optimistic sendMessageMutation local apply + authoritative UserStore commit + SyncPatch apply + idempotent replay
  {
    const serverDb = new DatabaseSync(":memory:");
    const clientDb = new DatabaseSync(":memory:");
    let clockNow = baseNowMs;
    const clock: Clock = { now: () => clockNow };
    let seq = 0;
    const ids: IdGenerator = { next: (prefix) => `${prefix}_${++seq}` };

    const server = new UserStore(wrapNodeSqlite(serverDb), { clock, ids });
    server.ensureProfile({ userId: "user-bench", login: "bench-dev" });
    server.executeClientMutation({
      actorUserId: "user-bench",
      mutationId: "mut-submit-create",
      name: createThreadMutation.name as SyncMutationName,
      input: createThreadMutation.inputSchema.parse({
        threadId: "thr-submit-bench",
        title: "Submit benchmark thread",
      }),
    });

    const replica = new LocalReplicaEngine(wrapNodeSqlite(clientDb));
    replica.initializeForUser("user-bench");
    replica.applySnapshot(server.getSnapshot());

    // Warm-up
    for (let i = 0; i < 10; i++) {
      clockNow += 1_000;
      const input = sendMessageMutation.inputSchema.parse({
        threadId: "thr-submit-bench",
        messageId: `msg-warm-${i}`,
        runId: `run-warm-${i}`,
        queuedId: `qcmd-warm-${i}`,
        text: `Warmup prompt ${i}`,
      });
      replica.enqueueOptimisticMutation({
        mutationId: `warm-${i}`,
        name: sendMessageMutation.name as SyncMutationName,
        input,
        createdAtMs: clockNow,
      });
      const commit = server.executeClientMutation({
        actorUserId: "user-bench",
        mutationId: `warm-${i}`,
        name: sendMessageMutation.name as SyncMutationName,
        input,
      });
      if (commit.patch) replica.applyPatch(commit.patch);
    }

    const roundTripSamples: number[] = [];
    const replaySamples: number[] = [];

    for (let i = 0; i < 100; i++) {
      clockNow += 1_000;
      const mutationId = `bench-mut-${i}`;
      const input = sendMessageMutation.inputSchema.parse({
        threadId: "thr-submit-bench",
        messageId: `msg-bench-${i}`,
        runId: `run-bench-${i}`,
        queuedId: `qcmd-bench-${i}`,
        text: `Submit benchmark message ${i}: inspect PR checks and update snapshot`,
      });

      const rtStart = performance.now();
      replica.enqueueOptimisticMutation({
        mutationId,
        name: sendMessageMutation.name as SyncMutationName,
        input,
        createdAtMs: clockNow,
      });
      const committed = server.executeClientMutation({
        actorUserId: "user-bench",
        mutationId,
        name: sendMessageMutation.name as SyncMutationName,
        input,
      });
      const patchRes = replica.applyPatch(committed.patch!);
      roundTripSamples.push(performance.now() - rtStart);

      if (committed.deduplicated || patchRes.status !== "applied") {
        throw new Error(`Unexpected sync round-trip result for ${mutationId}`);
      }

      const replayStart = performance.now();
      const duplicate = server.executeClientMutation({
        actorUserId: "user-bench",
        mutationId,
        name: sendMessageMutation.name as SyncMutationName,
        input,
      });
      const dupApply = replica.applyPatch(duplicate.patch!);
      replaySamples.push(performance.now() - replayStart);

      if (!duplicate.deduplicated || dupApply.status !== "duplicate") {
        throw new Error(`Idempotency check failed for ${mutationId}`);
      }
    }

    if (replica.getPendingMutations().length !== 0) {
      throw new Error("Expected 0 pending mutations after benchmark round-trips");
    }
    clientDb.close();
    serverDb.close();

    results.push(
      summarizeSamples({
        name: "Sync sendMessage (optimistic + UserStore commit + SyncPatch apply)",
        category: "sync_sqlite",
        samples: roundTripSamples,
        budgetP95Ms: 25,
      }),
    );
    results.push(
      summarizeSamples({
        name: "Sync sendMessage (idempotent replay + duplicate patch)",
        category: "sync_sqlite",
        samples: replaySamples,
        budgetP95Ms: 10,
      }),
    );
  }

  // 5. Workers AI SSE stream parsing + context compaction latency
  {
    const encoder = new TextEncoder();
    const ssePayload = [
      ...Array.from(
        { length: 40 },
        (_, i) => `data: {"choices":[{"delta":{"content":"token_${i} "}}]}\n\n`,
      ),
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"fs_read","arguments":"{\\"sandboxId\\":\\"sbx_1\\",\\"path\\":\\"src/app.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":3200,"completion_tokens":120,"prompt_tokens_details":{"cached_tokens":2400}}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const sseChunks: Uint8Array[] = [];
    for (let i = 0; i < ssePayload.length; i += 64) {
      sseChunks.push(encoder.encode(ssePayload.slice(i, i + 64)));
    }

    const makeStream = () =>
      new ReadableStream<Uint8Array>({
        start(ctrl) {
          for (const c of sseChunks) ctrl.enqueue(c);
          ctrl.close();
        },
      });

    // Warm-up
    for (let i = 0; i < 20; i++) {
      await consumeWorkersAiResponse(makeStream());
    }

    const sseSamples: number[] = [];
    for (let i = 0; i < 150; i++) {
      let deltaCount = 0;
      const start = performance.now();
      const parsed = await consumeWorkersAiResponse(makeStream(), {
        onTextDelta: () => {
          deltaCount += 1;
        },
      });
      sseSamples.push(performance.now() - start);
      if (deltaCount !== 40 || parsed.toolCalls.length !== 1 || parsed.usage.cachedInputTokens !== 2400) {
        throw new Error("Unexpected Workers AI SSE parse result");
      }
    }

    results.push(
      summarizeSamples({
        name: "Workers AI SSE stream parse (40 deltas + tool call + usage)",
        category: "workers_ai",
        samples: sseSamples,
        budgetP95Ms: 15,
      }),
    );

    const longHistory: WorkersAiChatMessage[] = [
      { role: "system", content: STARLING_SYSTEM_PROMPT },
    ];
    for (let i = 0; i < 20; i++) {
      longHistory.push({
        role: "user",
        content: `Turn ${i}: inspect module ${i} and verify checkout flow ${"details ".repeat(40)}`,
      });
      longHistory.push({
        role: "assistant",
        content: `Inspected module ${i} and patched assertions ${"analysis ".repeat(40)}`,
        tool_calls: [
          {
            id: `call_${i}`,
            type: "function",
            function: { name: "fs_read", arguments: `{"sandboxId":"sbx_1","path":"src/m${i}.ts"}` },
          },
        ],
      });
      longHistory.push({
        role: "tool",
        tool_call_id: `call_${i}`,
        name: "fs_read",
        content: `export const m${i} = ${i};\n${"// line\n".repeat(120)}`,
      });
    }

    // Warm-up
    for (let i = 0; i < 20; i++) {
      compactConversationMessages(longHistory, { triggerTokens: 1_000, keepRecentMessages: 8 });
    }

    const compactSamples: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      const compacted = compactConversationMessages(longHistory, {
        triggerTokens: 1_000,
        keepRecentMessages: 8,
      });
      compactSamples.push(performance.now() - start);
      if (!compacted.compacted || compacted.droppedCount !== 52) {
        throw new Error("Unexpected context compaction result");
      }
    }

    results.push(
      summarizeSamples({
        name: "Workers AI context compaction (60 messages)",
        category: "workers_ai",
        samples: compactSamples,
        budgetP95Ms: 15,
      }),
    );
  }

  // 6a. Real Mockingbird in-process 4-service fleet startup & readiness
  {
    const startupSamples: number[] = [];
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      const { fleet, client } = createBenchmarkFleet();
      try {
        const status = await client.status();
        if (!status.ready || status.services.length !== 4) {
          throw new Error("Mockingbird fleet failed readiness check");
        }
        for (const svc of ["stripe", "resend", "aws"] as const) {
          const res = await fleet.fetch(
            svc,
            new Request(`http://${svc}.local/__admin/health`),
          );
          await res.text();
          if (!res.ok) throw new Error(`${svc} health failed`);
        }
        await fleet.run("postgres", (pg) => {
          pg.value("default").query("SELECT 1 AS ok");
        });
        startupSamples.push(performance.now() - start);
      } finally {
        await fleet.dispose();
      }
    }

    results.push(
      summarizeSamples({
        name: "Mockingbird in-process fleet startup (4 services)",
        category: "mockingbird_fleet",
        samples: startupSamples,
        budgetP95Ms: 500,
      }),
    );
  }

  // 6b. Real Mockingbird portable archive export -> reset -> import round-trip
  {
    const { fleet, client } = createBenchmarkFleet();
    try {
      const cusRes = await fleet.fetch(
        "stripe",
        new Request("http://stripe.local/v1/customers", {
          method: "POST",
          headers: {
            authorization: "Bearer sk_test_bench",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "email=bench@starling.test&name=Bench+User",
        }),
      );
      const customer = (await cusRes.json()) as { id: string };

      const mailRes = await fleet.fetch(
        "resend",
        new Request("http://resend.local/emails", {
          method: "POST",
          headers: {
            authorization: "Bearer re_test_bench",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            from: "Bench <bench@starling.test>",
            to: ["bench@starling.test"],
            subject: "Benchmark archive round-trip",
            text: "Portable archive payload",
          }),
        }),
      );
      const email = (await mailRes.json()) as { id: string };

      const s3Res = await fleet.fetch(
        "aws",
        new Request("http://aws.local/bench-bucket/state.json", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ customerId: customer.id, emailId: email.id }),
        }),
      );
      await s3Res.text();

      await fleet.run("postgres", (pg) => {
        const db = pg.value("default");
        db.exec(
          "CREATE TABLE bench_orders (id integer PRIMARY KEY, customer_id text NOT NULL, email_id text NOT NULL)",
        );
        db.query(
          `INSERT INTO bench_orders (id, customer_id, email_id) VALUES (1, '${customer.id}', '${email.id}')`,
        );
      });

      const warmArchive = await client.exportArchive({ namespace: "default" });
      await client.reset("default");
      await client.importArchive(warmArchive, "default");

      const archiveSamples: number[] = [];
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        const archive = await client.exportArchive({ namespace: "default" });
        await client.reset("default");
        await client.importArchive(archive, "default");
        archiveSamples.push(performance.now() - start);

        await fleet.run("postgres", (pg) => {
          const rows = pg.value("default").query("SELECT id FROM bench_orders");
          if (rows.length !== 1) {
            throw new Error("Postgres row lost during archive round-trip");
          }
        });
      }

      results.push(
        summarizeSamples({
          name: "Mockingbird archive export + reset + import (4 services)",
          category: "mockingbird_fleet",
          samples: archiveSamples,
          budgetP95Ms: 500,
        }),
      );
    } finally {
      await fleet.dispose();
    }
  }

  const cpuList = cpus();
  return {
    generatedAt: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: platform(),
      arch: arch(),
      osRelease: release(),
      cpuModel: cpuList[0]?.model ?? "unknown",
      cpuCores: cpuList.length,
    },
    allPassed: results.every((r) => r.passed),
    results,
  };
}

function formatMarkdownReport(report: BenchmarkReport): string {
  const lines: string[] = [
    "# Starling Performance Benchmark Report",
    "",
    "## Environment",
    "",
    "| Property | Value |",
    "| --- | --- |",
    `| Generated | ${report.generatedAt} |`,
    `| Node.js | ${report.environment.nodeVersion} |`,
    `| OS | ${report.environment.platform} ${report.environment.osRelease} (${report.environment.arch}) |`,
    `| CPU | ${report.environment.cpuModel} (${report.environment.cpuCores} cores) |`,
    "",
    "## Results",
    "",
    "| Benchmark | Samples | Min (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Budget p95 (ms) | Status |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ];

  for (const r of report.results) {
    lines.push(
      `| ${r.name} | ${r.samples} | ${r.minMs.toFixed(3)} | ${r.p50Ms.toFixed(3)} | ${r.p95Ms.toFixed(3)} | ${r.p99Ms.toFixed(3)} | ${r.maxMs.toFixed(3)} | <= ${r.budgetP95Ms} | ${r.passed ? "PASS" : "FAIL"} |`,
    );
  }

  lines.push(
    "",
    `Overall CI regression budget check: **${report.allPassed ? "PASS" : "FAIL"}**`,
    "",
    "## JSON Report",
    "",
    "```json",
    JSON.stringify(report, null, 2),
    "```",
  );

  return lines.join("\n");
}

const report = await runBenchmarks();
console.log(formatMarkdownReport(report));
if (!report.allPassed) {
  process.exitCode = 1;
}
