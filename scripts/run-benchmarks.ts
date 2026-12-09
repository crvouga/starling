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
  type ThreadSection,
} from "../src/domain/lifecycle.ts";
import {
  canonicalResourceId,
  defaultInspectionForType,
  type ResourceAssociation,
} from "../src/domain/resources.ts";
import type { ThreadSummary } from "../src/domain/thread.ts";
import type { Clock, IdGenerator } from "../src/domain/types.ts";
import { MockingbirdFleetClient } from "../src/integrations/mockingbird/client.ts";
import type { SqlStoragePort } from "../src/worker/storage.ts";
import { ThreadCore } from "../src/worker/thread-core.ts";
import { UserCore } from "../src/worker/user-core.ts";

interface BenchmarkResult {
  readonly name: string;
  readonly category: "domain" | "sqlite_core" | "mockingbird_fleet";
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
      if (
        bindings.length === 0 &&
        trimmed.includes(";") &&
        /^CREATE\s+TABLE/i.test(trimmed)
      ) {
        db.exec(query);
        return {
          toArray: () => [] as T[],
          one: () => ({}) as T,
        };
      }
      const stmt = db.prepare(query);
      const sqlBindings = bindings as SQLInputValue[];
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
        availableActions: [{ kind: "inspect", label: "Inspect PR" }],
        inspection: defaultInspectionForType("github_pr"),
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
        availableActions: [{ kind: "inspect", label: "Inspect check" }],
        inspection: defaultInspectionForType("github_check"),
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
        availableActions: [{ kind: "inspect", label: "Inspect issue" }],
        inspection: defaultInspectionForType("github_issue"),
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
        availableActions: [{ kind: "inspect", label: "Inspect services" }],
        inspection: defaultInspectionForType("mockingbird_fleet"),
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
        availableActions: [{ kind: "inspect", label: "Inspect artifact" }],
        inspection: defaultInspectionForType("artifact"),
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

  // 2. Real node:sqlite UserCore.listThreads (100 threads sidebar load — <100ms warm IDE target)
  {
    const db = new DatabaseSync(":memory:");
    let clockNow = baseNowMs;
    const clock: Clock = { now: () => clockNow };
    const userCore = new UserCore(wrapNodeSqlite(db), clock);
    userCore.ensureProfile({
      userId: "user-bench",
      login: "bench-dev",
      name: "Benchmark Dev",
    });

    const sections: readonly ThreadSection[] = [
      "attention",
      "working",
      "snoozed",
      "settled",
    ];
    for (let i = 0; i < 100; i++) {
      clockNow = baseNowMs + i * 1_000;
      const section = sections[i % sections.length]!;
      const summary: ThreadSummary = {
        id: `thr-${String(i).padStart(3, "0")}`,
        title: `Implement feature #${i + 1} with Mockingbird verification`,
        section,
        reasonCode:
          section === "working"
            ? "autonomous_operation_in_progress"
            : section === "attention"
              ? "awaiting_user_feedback"
              : section === "snoozed"
                ? "snoozed_until_time"
                : "auto_settled",
        statusLabel:
          section === "working"
            ? "Waiting on CI"
            : section === "attention"
              ? "Needs attention"
              : section === "snoozed"
                ? "Snoozed"
                : "Merged",
        updatedAtMs: clockNow,
        createdAtMs: clockNow - 60_000,
        blockingCount: section === "settled" ? 0 : 2,
        resourceBadges: [`PR #${i + 1}`, "CI", "Fleet"],
        hasPendingApproval: section === "attention" && i % 8 === 0,
        hasActiveAgent: section === "working" && i % 4 === 0,
        snoozedUntilMs: section === "snoozed" ? clockNow + 3_600_000 : null,
      };
      userCore.upsertThreadSummary(summary, [
        `github:pr:starling-org/app#${i + 1}`,
        `sandbox:sbx-${i + 1}`,
      ]);
    }

    // Warm-up
    for (let i = 0; i < 20; i++) {
      userCore.listThreads();
    }

    const samples: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      const listed = userCore.listThreads();
      const elapsed = performance.now() - start;
      if (listed.total !== 100) {
        throw new Error(`Expected 100 listed threads, got ${listed.total}`);
      }
      samples.push(elapsed);
    }
    db.close();

    results.push(
      summarizeSamples({
        name: "UserCore.listThreads (node:sqlite, 100 threads sidebar)",
        category: "sqlite_core",
        samples,
        budgetP95Ms: 100,
      }),
    );
  }

  // 3. Real node:sqlite ThreadCore.getSnapshot (thread switching latency)
  {
    const db = new DatabaseSync(":memory:");
    let clockNow = baseNowMs;
    const clock: Clock = { now: () => clockNow };
    let seq = 0;
    const ids: IdGenerator = { next: (prefix) => `${prefix}_${++seq}` };

    const initialResources = buildFiftyResourceLifecycleInput(
      1,
      baseNowMs,
    ).resources.slice(0, 15);
    const threadCore = new ThreadCore(wrapNodeSqlite(db), { clock, ids });
    threadCore.create({
      threadId: "thr-switch-bench",
      userId: "user-bench",
      title: "Refactor checkout flow with Stripe + Resend",
      model: "gpt-5.4",
      effort: "high",
      initialResources,
    });

    // Populate realistic conversation history (25 messages + runs)
    for (let i = 0; i < 25; i++) {
      clockNow += 5_000;
      threadCore.submitMessage({
        actorUserId: "user-bench",
        commandId: `seed-cmd-${i}`,
        text: `Iteration ${i + 1}: update tests and verify Mockingbird archive consistency.`,
      });
    }

    // Warm-up
    for (let i = 0; i < 20; i++) {
      threadCore.getSnapshot("user-bench");
    }

    const samples: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      const snapshot = threadCore.getSnapshot("user-bench");
      const elapsed = performance.now() - start;
      if (snapshot.messages.length !== 25 || snapshot.resources.length !== 15) {
        throw new Error("Unexpected snapshot shape during benchmark");
      }
      samples.push(elapsed);
    }
    db.close();

    results.push(
      summarizeSamples({
        name: "ThreadCore.getSnapshot (node:sqlite, thread switch)",
        category: "sqlite_core",
        samples,
        budgetP95Ms: 100,
      }),
    );
  }

  // 4. Real ThreadCore.submitMessage + idempotent persistence
  {
    const db = new DatabaseSync(":memory:");
    let clockNow = baseNowMs;
    const clock: Clock = { now: () => clockNow };
    let seq = 0;
    const ids: IdGenerator = { next: (prefix) => `${prefix}_${++seq}` };

    const threadCore = new ThreadCore(wrapNodeSqlite(db), { clock, ids });
    threadCore.create({
      threadId: "thr-submit-bench",
      userId: "user-bench",
      title: "Submit benchmark thread",
      model: "gpt-5.4",
      effort: "medium",
    });

    // Warm-up
    for (let i = 0; i < 10; i++) {
      clockNow += 1_000;
      threadCore.submitMessage({
        actorUserId: "user-bench",
        commandId: `warmup-${i}`,
        text: `Warmup prompt ${i}`,
      });
    }

    const writeSamples: number[] = [];
    const replaySamples: number[] = [];

    for (let i = 0; i < 100; i++) {
      clockNow += 1_000;
      const commandId = `bench-cmd-${i}`;

      const writeStart = performance.now();
      const first = threadCore.submitMessage({
        actorUserId: "user-bench",
        commandId,
        text: `Submit benchmark message ${i}: inspect PR checks and update snapshot`,
      });
      writeSamples.push(performance.now() - writeStart);

      if (first.action === "deduplicated") {
        throw new Error(`Expected fresh submitMessage, got deduplicated for ${commandId}`);
      }

      const replayStart = performance.now();
      const duplicate = threadCore.submitMessage({
        actorUserId: "user-bench",
        commandId,
        text: `Submit benchmark message ${i}: inspect PR checks and update snapshot`,
      });
      replaySamples.push(performance.now() - replayStart);

      if (
        duplicate.action !== "deduplicated" ||
        duplicate.messageId !== first.messageId
      ) {
        throw new Error(`Idempotency check failed for ${commandId}`);
      }
    }
    db.close();

    results.push(
      summarizeSamples({
        name: "ThreadCore.submitMessage (node:sqlite, new write)",
        category: "sqlite_core",
        samples: writeSamples,
        budgetP95Ms: 50,
      }),
    );
    results.push(
      summarizeSamples({
        name: "ThreadCore.submitMessage (node:sqlite, idempotent replay)",
        category: "sqlite_core",
        samples: replaySamples,
        budgetP95Ms: 50,
      }),
    );
  }

  // 5a. Real Mockingbird in-process 4-service fleet startup & readiness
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
        // Boot all 4 lazy services so startup measures real initialization cost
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

  // 5b. Real Mockingbird portable archive export -> reset -> import round-trip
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

      // Warm-up single round-trip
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

        // Verify state integrity after every import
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
