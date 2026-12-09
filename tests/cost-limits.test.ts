import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_WORKERS_AI_MODEL,
  WORKERS_AI_DEFAULT_MODEL_SPEC,
  WORKERS_AI_RUN_LIMITS,
} from "../src/domain/ai-config.ts";
import {
  addSandboxUsage,
  checkComputeQuota,
  checkInferenceQuota,
  CLOUDFLARE_PRICING_2026,
  CONTAINER_PROFILES,
  createEmptyUsageCounters,
  estimateMonthlyCost,
  estimateWorkersAiInferenceUsd,
} from "../src/domain/cost.ts";
import {
  createDeterministicIdGenerator,
  DEFAULT_USER_PREFERENCES,
  type Clock,
} from "../src/domain/types.ts";
import type { SqlCursor, SqlStoragePort } from "../src/worker/storage.ts";
import { UserStore } from "../src/worker/user-store.ts";

function wrapNodeSqlite(db: DatabaseSync): SqlStoragePort {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T> {
      const trimmed = query.trim();
      const nonEmpty = trimmed
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      if (bindings.length === 0 && nonEmpty.length > 1) {
        db.exec(trimmed);
        return {
          toArray: () => [],
          one: () => {
            throw new Error("DDL returned no rows");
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
            if (rows.length === 0) throw new Error("Expected row");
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
  constructor(initialIso = "2026-12-08T12:00:00.000Z") {
    this.#now = Date.parse(initialIso);
  }
  now(): number {
    return this.#now;
  }
  advance(ms: number): number {
    this.#now += ms;
    return this.#now;
  }
  setIso(iso: string): void {
    this.#now = Date.parse(iso);
  }
}

describe("2026 Cloudflare & Workers AI pricing estimation & usage metering", () => {
  it("tags all figures as source: 'estimate' with idleHourlyCostUsd: 0 and accurate 2026 container rates", () => {
    expect(CLOUDFLARE_PRICING_2026.effectiveDate).toBe("2026-12");
    expect(CLOUDFLARE_PRICING_2026.r2EgressPerGbUsd).toBe(0);
    expect(DEFAULT_WORKERS_AI_MODEL).toBe(WORKERS_AI_DEFAULT_MODEL_SPEC.id);
    expect(CLOUDFLARE_PRICING_2026.workersAiDefaultInputPerMillionUsd).toBe(
      WORKERS_AI_DEFAULT_MODEL_SPEC.inputUsdPerMillion,
    );
    expect(CLOUDFLARE_PRICING_2026.workersAiDefaultCachedInputPerMillionUsd).toBe(
      WORKERS_AI_DEFAULT_MODEL_SPEC.cachedInputUsdPerMillion,
    );
    expect(CLOUDFLARE_PRICING_2026.workersAiDefaultOutputPerMillionUsd).toBe(
      WORKERS_AI_DEFAULT_MODEL_SPEC.outputUsdPerMillion,
    );

    const empty = createEmptyUsageCounters("2026-12");
    const basicEstimate = estimateMonthlyCost(empty, CONTAINER_PROFILES.basic, false);

    expect(basicEstimate.source).toBe("estimate");
    expect(basicEstimate.idleHourlyCostUsd).toBe(0);
    expect(basicEstimate.disclaimer).toContain("2026 published list prices");
    expect(basicEstimate.workersAiInferenceUsd).toBe(0);
    expect(basicEstimate.totalVariableUsd).toBe(0);
    // basic: 3600 * (0.25 * 0.00002 + 1 * 0.0000025 + 4 * 0.00000007) = 0.028008 -> 0.028
    expect(basicEstimate.marginalHourlyActiveSandboxUsd).toBe(0.028);

    const liteEstimate = estimateMonthlyCost(empty, CONTAINER_PROFILES.lite, false);
    // lite: 3600 * (0.0625 * 0.00002 + 0.25 * 0.0000025 + 2 * 0.00000007) = 0.007254 -> 0.0073
    expect(liteEstimate.marginalHourlyActiveSandboxUsd).toBe(0.0073);
    expect(liteEstimate.idleHourlyCostUsd).toBe(0);

    const std1Estimate = estimateMonthlyCost(empty, CONTAINER_PROFILES["standard-1"], false);
    // standard-1: 3600 * (0.5 * 0.00002 + 4 * 0.0000025 + 8 * 0.00000007) = 0.074016 -> 0.074
    expect(std1Estimate.marginalHourlyActiveSandboxUsd).toBe(0.074);
    expect(std1Estimate.idleHourlyCostUsd).toBe(0);
  });

  it("computes Workers AI inference cost with accurate prefix-cache discount and defensive clamping", () => {
    // 1M uncached input ($0.30) + 1M output ($1.20) = $1.50
    const uncachedUsd = estimateWorkersAiInferenceUsd({
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 1_000_000,
    });
    expect(uncachedUsd).toBeCloseTo(1.5, 6);

    // 1M input with 800k cached (200k * $0.30/M + 800k * $0.006/M) + 1M output ($1.20)
    // = 0.06 + 0.0048 + 1.2 = $1.2648
    const cachedUsd = estimateWorkersAiInferenceUsd({
      inputTokens: 1_000_000,
      cachedInputTokens: 800_000,
      outputTokens: 1_000_000,
    });
    expect(cachedUsd).toBeCloseTo(1.2648, 6);
    expect(cachedUsd).toBeLessThan(uncachedUsd);

    // 100% cached input is 50x cheaper than uncached input on DeepSeek V4 Flash
    const fullCacheInputOnly = estimateWorkersAiInferenceUsd({
      inputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      outputTokens: 0,
    });
    const noCacheInputOnly = estimateWorkersAiInferenceUsd({
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 0,
    });
    expect(fullCacheInputOnly).toBeCloseTo(0.006, 6);
    expect(noCacheInputOnly / fullCacheInputOnly).toBeCloseTo(50, 4);

    // Clamping: cachedInputTokens > inputTokens never produces negative uncached input
    const overCached = estimateWorkersAiInferenceUsd({
      inputTokens: 500_000,
      cachedInputTokens: 900_000,
      outputTokens: 0,
    });
    expect(overCached).toBeCloseTo(0.003, 6);

    // Negative values clamp to 0
    expect(
      estimateWorkersAiInferenceUsd({
        inputTokens: -100,
        cachedInputTokens: -50,
        outputTokens: -200,
      }),
    ).toBe(0);
  });

  it("accumulates Workers AI, sandbox, DO, R2, and Worker usage and computes costs with and without platform free allowances", () => {
    let counters = createEmptyUsageCounters("2026-12");
    // Negative durations are safely clamped to 0
    counters = addSandboxUsage(counters, -500, CONTAINER_PROFILES.basic);
    expect(counters.sandboxActiveSeconds).toBe(0);

    // Add 100 active sandbox hours on basic profile (360,000s -> 90,000 vCPU-s, 360,000 GiB-s, 1,440,000 GB-s)
    counters = addSandboxUsage(counters, 100 * 3600, CONTAINER_PROFILES.basic);
    expect(counters.sandboxActiveSeconds).toBe(360_000);
    expect(counters.sandboxActiveVCpuSeconds).toBe(90_000);
    expect(counters.sandboxMemoryGiBSeconds).toBe(360_000);
    expect(counters.sandboxDiskGbSeconds).toBe(1_440_000);

    counters = {
      ...counters,
      workerRequests: 12_000_000, // 2M over 10M free allowance
      doRequests: 2_000_000, // 1M over 1M free allowance
      doDurationGbSec: 500_000, // 100k over 400k free allowance
      doSqliteRowsWritten: 51_000_000, // 1M over 50M free allowance
      doSqliteRowsRead: 1_000_000, // well under 25B free allowance
      r2StorageBytes: 10 * 1024 * 1024 * 1024, // 10 GiB
      r2ClassAOps: 1_000_000, // $4.50
      r2ClassBOps: 1_000_000, // $0.36
      agentInputTokens: 2_000_000, // 1.5M cached + 0.5M uncached -> 0.15 + 0.009 = $0.159
      agentCachedInputTokens: 1_500_000,
      agentOutputTokens: 1_000_000, // $1.20 -> Workers AI total $1.359
    };

    const gross = estimateMonthlyCost(counters, CONTAINER_PROFILES.basic, false);
    expect(gross.source).toBe("estimate");
    expect(gross.idleHourlyCostUsd).toBe(0);
    expect(gross.workersAiInferenceUsd).toBe(1.359);
    // 100h * $0.028008 = $2.8008
    expect(gross.sandboxComputeUsd).toBe(2.8008);
    // R2: 10 * 0.015 + 4.5 + 0.36 = $5.01
    expect(gross.r2StorageAndOpsUsd).toBe(5.01);
    // Workers: 12M * 0.3 = $3.60
    expect(gross.workersComputeUsd).toBe(3.6);
    expect(gross.totalVariableUsd).toBeGreaterThan(
      gross.workersAiInferenceUsd + gross.sandboxComputeUsd,
    );

    // With included free allowances subtracted, variable cost drops strictly below gross
    const net = estimateMonthlyCost(counters, CONTAINER_PROFILES.basic, true);
    expect(net.workersAiInferenceUsd).toBe(gross.workersAiInferenceUsd);
    expect(net.sandboxComputeUsd).toBeLessThan(gross.sandboxComputeUsd);
    expect(net.workersComputeUsd).toBe(0.6); // 2M * $0.30/M
    expect(net.durableObjectsUsd).toBeLessThan(gross.durableObjectsUsd);
    expect(net.totalVariableUsd).toBeLessThan(gross.totalVariableUsd);
  });
});

describe("Concurrency cap, monthly spending cap & Workers AI inference quota enforcement", () => {
  it("enforces pure checkComputeQuota and checkInferenceQuota bounds", () => {
    expect(
      checkComputeQuota({
        activeSandboxes: 1,
        maxConcurrentSandboxes: 2,
        estimatedMonthlyUsd: 10,
        monthlyBudgetUsd: 25,
      }),
    ).toEqual({ allowed: true });

    expect(
      checkComputeQuota({
        activeSandboxes: 2,
        maxConcurrentSandboxes: 2,
        estimatedMonthlyUsd: 0,
        monthlyBudgetUsd: 25,
      }),
    ).toMatchObject({
      allowed: false,
      code: "CONCURRENCY_LIMIT_REACHED",
    });

    expect(
      checkComputeQuota({
        activeSandboxes: 0,
        maxConcurrentSandboxes: 2,
        estimatedMonthlyUsd: 25,
        monthlyBudgetUsd: 25,
      }),
    ).toMatchObject({
      allowed: false,
      code: "MONTHLY_BUDGET_EXCEEDED",
    });

    // Workers AI inference quotas
    expect(
      checkInferenceQuota({
        estimatedMonthlyUsd: 5,
        monthlyBudgetUsd: 25,
        runTokensUsed: 12_000,
        maxTotalTokensPerRun: WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun,
        stepIndex: 3,
        maxStepsPerRun: WORKERS_AI_RUN_LIMITS.maxStepsPerRun,
      }),
    ).toEqual({ allowed: true });

    expect(
      checkInferenceQuota({
        estimatedMonthlyUsd: 25,
        monthlyBudgetUsd: 25,
        runTokensUsed: 0,
        maxTotalTokensPerRun: WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun,
        stepIndex: 0,
        maxStepsPerRun: WORKERS_AI_RUN_LIMITS.maxStepsPerRun,
      }),
    ).toMatchObject({ allowed: false, code: "MONTHLY_BUDGET_EXCEEDED" });

    expect(
      checkInferenceQuota({
        estimatedMonthlyUsd: 1,
        monthlyBudgetUsd: 25,
        runTokensUsed: 5_000,
        maxTotalTokensPerRun: WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun,
        stepIndex: WORKERS_AI_RUN_LIMITS.maxStepsPerRun,
        maxStepsPerRun: WORKERS_AI_RUN_LIMITS.maxStepsPerRun,
      }),
    ).toMatchObject({ allowed: false, code: "MAX_STEPS_EXCEEDED" });

    expect(
      checkInferenceQuota({
        estimatedMonthlyUsd: 1,
        monthlyBudgetUsd: 25,
        runTokensUsed: WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun,
        maxTotalTokensPerRun: WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun,
        stepIndex: 2,
        maxStepsPerRun: WORKERS_AI_RUN_LIMITS.maxStepsPerRun,
      }),
    ).toMatchObject({ allowed: false, code: "RUN_TOKEN_BUDGET_EXCEEDED" });
  });

  it("enforces maxConcurrentSandboxes in UserStore and meters elapsed active seconds on stop", () => {
    const clock = new FakeClock("2026-12-08T12:00:00.000Z");
    const store = new UserStore(wrapNodeSqlite(new DatabaseSync(":memory:")), {
      clock,
      ids: createDeterministicIdGenerator(1),
    });
    store.ensureProfile({ userId: "user_quota", login: "alice" });
    expect(DEFAULT_USER_PREFERENCES.maxConcurrentSandboxes).toBe(2);
    expect(DEFAULT_USER_PREFERENCES.monthlyBudgetUsd).toBe(25);
    store.updatePreferences({ maxConcurrentSandboxes: 2, monthlyBudgetUsd: 25 });

    // Start 2 concurrent sandboxes -> allowed
    expect(store.checkAndRegisterSandboxStart("sbx_1", "thr_1")).toEqual({ allowed: true });
    expect(store.checkAndRegisterSandboxStart("sbx_2", "thr_2")).toEqual({ allowed: true });

    // Re-registering already-running sandbox is idempotent
    expect(store.checkAndRegisterSandboxStart("sbx_1", "thr_1")).toEqual({ allowed: true });

    // 3rd concurrent sandbox is blocked by CONCURRENCY_LIMIT_REACHED
    const denied = store.checkAndRegisterSandboxStart("sbx_3", "thr_3");
    expect(denied).toMatchObject({
      allowed: false,
      code: "CONCURRENCY_LIMIT_REACHED",
    });

    // Run for 1 full hour, then stop sbx_1 -> meters 3600s and frees slot
    clock.advance(3600 * 1_000);
    const activeSec = store.recordSandboxStopped("sbx_1");
    expect(activeSec).toBe(3600);

    // Slot freed -> sbx_3 is now allowed
    expect(store.checkAndRegisterSandboxStart("sbx_3", "thr_3")).toEqual({ allowed: true });

    const report = store.getUsageReport();
    expect(report.counters.periodKey).toBe("2026-12");
    expect(report.counters.sandboxActiveSeconds).toBe(3600);
    expect(report.cost.source).toBe("estimate");
    expect(report.cost.idleHourlyCostUsd).toBe(0);
    expect(report.cost.sandboxComputeUsd).toBe(0.028);
    expect(new Set(report.activeSandboxes)).toEqual(new Set(["sbx_2", "sbx_3"]));
  });

  it("enforces monthlyBudgetUsd for both sandbox compute and Workers AI inference in UserStore and resets cleanly on new month", () => {
    const clock = new FakeClock("2026-12-15T00:00:00.000Z");
    const store = new UserStore(wrapNodeSqlite(new DatabaseSync(":memory:")), {
      clock,
      ids: createDeterministicIdGenerator(1),
    });
    store.ensureProfile({ userId: "user_budget", login: "bob" });
    store.updatePreferences({ maxConcurrentSandboxes: 4, monthlyBudgetUsd: 5.0 });

    // Record Workers AI + sandbox usage pushing estimated variable spend above $5.00
    // 5M output tokens ($6.00) + 1M input (500k cached -> $0.153) = $6.153
    store.recordUsage({
      agentInputTokens: 1_000_000,
      agentCachedInputTokens: 500_000,
      agentOutputTokens: 5_000_000,
    });

    const report = store.getUsageReport();
    expect(report.cost.workersAiInferenceUsd).toBe(6.153);
    expect(report.cost.totalVariableUsd).toBeGreaterThanOrEqual(5.0);

    // Both new sandbox starts AND new Workers AI inference steps are blocked!
    expect(store.checkAndRegisterSandboxStart("sbx_new", "thr_new")).toMatchObject({
      allowed: false,
      code: "MONTHLY_BUDGET_EXCEEDED",
    });
    expect(
      store.checkInferenceQuota({ stepIndex: 0, runTokensUsed: 0 }),
    ).toMatchObject({
      allowed: false,
      code: "MONTHLY_BUDGET_EXCEEDED",
    });

    // Raising the budget cap unblocks both compute and inference
    store.updatePreferences({ monthlyBudgetUsd: 20.0 });
    expect(store.checkAndRegisterSandboxStart("sbx_new", "thr_new")).toEqual({ allowed: true });
    expect(store.checkInferenceQuota({ stepIndex: 0, runTokensUsed: 0 })).toEqual({ allowed: true });
    // Step and per-run token budgets still apply even when monthly budget has headroom
    expect(
      store.checkInferenceQuota({ stepIndex: WORKERS_AI_RUN_LIMITS.maxStepsPerRun, runTokensUsed: 100 }),
    ).toMatchObject({ allowed: false, code: "MAX_STEPS_EXCEEDED" });
    expect(
      store.checkInferenceQuota({
        stepIndex: 1,
        runTokensUsed: WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun,
      }),
    ).toMatchObject({ allowed: false, code: "RUN_TOKEN_BUDGET_EXCEEDED" });
    store.recordSandboxStopped("sbx_new");

    // Lower cap back to $5.00 and advance to next billing month -> fresh 2027-01 period has $0 usage
    store.updatePreferences({ monthlyBudgetUsd: 5.0 });
    clock.setIso("2027-01-01T00:00:00.000Z");
    const janReport = store.getUsageReport();
    expect(janReport.counters.periodKey).toBe("2027-01");
    expect(janReport.cost.workersAiInferenceUsd).toBe(0);
    expect(janReport.cost.totalVariableUsd).toBe(0);
    expect(store.checkAndRegisterSandboxStart("sbx_jan", "thr_jan")).toEqual({ allowed: true });
    expect(store.checkInferenceQuota({ stepIndex: 0, runTokensUsed: 0 })).toEqual({ allowed: true });
  });

  it("meters Workers AI token usage through UserStore.applyAgentEvent and enforces cap automatically", () => {
    const clock = new FakeClock("2026-12-16T00:00:00.000Z");
    const store = new UserStore(wrapNodeSqlite(new DatabaseSync(":memory:")), {
      clock,
      ids: createDeterministicIdGenerator(1),
    });
    store.ensureProfile({ userId: "user_ai_meter", login: "carol" });
    store.updatePreferences({ monthlyBudgetUsd: 2.0 });

    store.executeClientMutation({
      actorUserId: "user_ai_meter",
      mutationId: "mut_thr_1",
      name: "createThread",
      input: { threadId: "thr_quota", title: "Build dashboard" },
    });
    const sent = store.executeClientMutation({
      actorUserId: "user_ai_meter",
      mutationId: "mut_msg_1",
      name: "sendMessage",
      input: {
        threadId: "thr_quota",
        messageId: "msg_1",
        runId: "run_1",
        text: "Implement analytics chart",
      },
    });
    expect(sent.result.runId).toBe("run_1");

    // 2M output tokens ($2.40) + 1M input (800k cached -> $0.0648) = $2.4648 > $2.00 cap
    store.applyAgentEvent("thr_quota", "run_1", {
      type: "token_usage_updated",
      inputTokens: 1_000_000,
      cachedInputTokens: 800_000,
      outputTokens: 2_000_000,
    });

    const thread = store.getThread("thr_quota");
    expect(thread?.tokenUsage).toEqual({
      inputTokens: 1_000_000,
      cachedInputTokens: 800_000,
      outputTokens: 2_000_000,
    });

    const quotaDecision = store.checkInferenceQuota({ stepIndex: 1, runTokensUsed: 3_000_000 });
    expect(quotaDecision).toMatchObject({
      allowed: false,
      code: "MONTHLY_BUDGET_EXCEEDED",
    });

    // Recording provider_error moves thread cleanly to Attention (provider_failure)
    store.applyAgentEvent("thr_quota", "run_1", {
      type: "provider_error",
      code: "MONTHLY_BUDGET_EXCEEDED",
      message: quotaDecision.allowed ? "" : quotaDecision.message,
      kind: "quota",
      recoverable: true,
    });

    const afterCap = store.getThread("thr_quota");
    expect(afterCap?.lifecycle.section).toBe("attention");
    expect(afterCap?.lifecycle.reasonCode).toBe("provider_failure");
    expect(afterCap?.providerFailure?.kind).toBe("quota");
  });
});
