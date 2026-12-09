import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  addSandboxUsage,
  checkComputeQuota,
  CLOUDFLARE_PRICING_2026,
  CONTAINER_PROFILES,
  createEmptyUsageCounters,
  estimateMonthlyCost,
  evaluateSubscriptionAllowance,
} from "../src/domain/cost.ts";
import {
  createDeterministicIdGenerator,
  DEFAULT_USER_PREFERENCES,
  type Clock,
} from "../src/domain/types.ts";
import type { SqlCursor, SqlStoragePort } from "../src/worker/storage.ts";
import { ThreadCore } from "../src/worker/thread-core.ts";
import { UserCore } from "../src/worker/user-core.ts";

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
      const stmt = db.prepare(trimmed);
      const normalized = bindings.map((b) => (b === undefined ? null : b) as SQLInputValue);
      const rows = stmt.all(...normalized) as T[];
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length === 0) throw new Error("Expected row");
          return rows[0]!;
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

describe("2026 Cloudflare pricing estimation & usage metering", () => {
  it("tags all figures as source: 'estimate' with idleHourlyCostUsd: 0 and accurate 2026 container rates", () => {
    expect(CLOUDFLARE_PRICING_2026.effectiveDate).toBe("2026-12");
    expect(CLOUDFLARE_PRICING_2026.r2EgressPerGbUsd).toBe(0);

    const empty = createEmptyUsageCounters("2026-12");
    const basicEstimate = estimateMonthlyCost(empty, CONTAINER_PROFILES.basic, false);

    expect(basicEstimate.source).toBe("estimate");
    expect(basicEstimate.idleHourlyCostUsd).toBe(0);
    expect(basicEstimate.disclaimer).toContain("2026 Cloudflare published list prices");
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

  it("accumulates sandbox, DO, R2, and Worker usage and computes costs with and without platform free allowances", () => {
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
    };

    const gross = estimateMonthlyCost(counters, CONTAINER_PROFILES.basic, false);
    expect(gross.source).toBe("estimate");
    expect(gross.idleHourlyCostUsd).toBe(0);
    // 100h * $0.028008 = $2.8008
    expect(gross.sandboxComputeUsd).toBe(2.8008);
    // R2: 10 * 0.015 + 4.5 + 0.36 = $5.01
    expect(gross.r2StorageAndOpsUsd).toBe(5.01);
    // Workers: 12M * 0.3 = $3.60
    expect(gross.workersComputeUsd).toBe(3.6);
    expect(gross.totalVariableUsd).toBeGreaterThan(gross.sandboxComputeUsd);

    // With included free allowances subtracted, variable cost drops strictly below gross
    const net = estimateMonthlyCost(counters, CONTAINER_PROFILES.basic, true);
    expect(net.sandboxComputeUsd).toBeLessThan(gross.sandboxComputeUsd);
    expect(net.workersComputeUsd).toBe(0.6); // 2M * $0.30/M
    expect(net.durableObjectsUsd).toBeLessThan(gross.durableObjectsUsd);
    expect(net.totalVariableUsd).toBeLessThan(gross.totalVariableUsd);
  });
});

describe("Concurrency cap & monthly spending cap enforcement", () => {
  it("enforces pure checkComputeQuota rules for concurrency and budget limits", () => {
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
  });

  it("enforces maxConcurrentSandboxes in UserCore and meters elapsed active seconds on stop", () => {
    const clock = new FakeClock("2026-12-08T12:00:00.000Z");
    const userCore = new UserCore(wrapNodeSqlite(new DatabaseSync(":memory:")), clock);
    userCore.ensureProfile({ userId: "user_quota", login: "alice" });
    userCore.updatePreferences({ maxConcurrentSandboxes: 2, monthlyBudgetUsd: 25 });

    // Start 2 concurrent sandboxes -> allowed
    expect(userCore.checkAndRegisterSandboxStart("sbx_1", "thr_1")).toEqual({ allowed: true });
    expect(userCore.checkAndRegisterSandboxStart("sbx_2", "thr_2")).toEqual({ allowed: true });

    // Re-registering already-running sandbox is idempotent
    expect(userCore.checkAndRegisterSandboxStart("sbx_1", "thr_1")).toEqual({ allowed: true });

    // 3rd concurrent sandbox is blocked by CONCURRENCY_LIMIT_REACHED
    const denied = userCore.checkAndRegisterSandboxStart("sbx_3", "thr_3");
    expect(denied).toMatchObject({
      allowed: false,
      code: "CONCURRENCY_LIMIT_REACHED",
    });

    // Run for 1 full hour, then stop sbx_1 -> meters 3600s and frees slot
    clock.advance(3600 * 1_000);
    const activeSec = userCore.recordSandboxStopped("sbx_1");
    expect(activeSec).toBe(3600);

    // Slot freed -> sbx_3 is now allowed
    expect(userCore.checkAndRegisterSandboxStart("sbx_3", "thr_3")).toEqual({ allowed: true });

    const report = userCore.getUsageReport();
    expect(report.counters.periodKey).toBe("2026-12");
    expect(report.counters.sandboxActiveSeconds).toBe(3600);
    expect(report.cost.source).toBe("estimate");
    expect(report.cost.idleHourlyCostUsd).toBe(0);
    expect(report.cost.sandboxComputeUsd).toBe(0.028);
    expect(new Set(report.activeSandboxes)).toEqual(new Set(["sbx_2", "sbx_3"]));
  });

  it("enforces monthlyBudgetUsd cap in UserCore and resets cleanly on new billing month", () => {
    const clock = new FakeClock("2026-12-15T00:00:00.000Z");
    const userCore = new UserCore(wrapNodeSqlite(new DatabaseSync(":memory:")), clock);
    userCore.ensureProfile({ userId: "user_budget", login: "bob" });
    userCore.updatePreferences({ maxConcurrentSandboxes: 4, monthlyBudgetUsd: 5.0 });

    // Record usage pushing estimated variable spend above $5.00
    userCore.recordUsage({
      sandboxActiveSeconds: 100 * 3600, // ~$2.8008
      r2ClassAOps: 1_000_000, // $4.50 -> total ~$7.3008 >= $5.00
    });

    const report = userCore.getUsageReport();
    expect(report.cost.totalVariableUsd).toBeGreaterThanOrEqual(5.0);

    // Starting any new sandbox is blocked by MONTHLY_BUDGET_EXCEEDED
    const blocked = userCore.checkAndRegisterSandboxStart("sbx_new", "thr_new");
    expect(blocked).toMatchObject({
      allowed: false,
      code: "MONTHLY_BUDGET_EXCEEDED",
    });

    // Raising the budget cap unblocks sandbox start
    userCore.updatePreferences({ monthlyBudgetUsd: 20.0 });
    expect(userCore.checkAndRegisterSandboxStart("sbx_new", "thr_new")).toEqual({ allowed: true });
    userCore.recordSandboxStopped("sbx_new");

    // Lower cap back to $5.00 and advance to next month -> fresh 2027-01 period has $0 usage
    userCore.updatePreferences({ monthlyBudgetUsd: 5.0 });
    clock.setIso("2027-01-01T00:00:00.000Z");
    const janReport = userCore.getUsageReport();
    expect(janReport.counters.periodKey).toBe("2027-01");
    expect(janReport.cost.totalVariableUsd).toBe(0);
    expect(userCore.checkAndRegisterSandboxStart("sbx_jan", "thr_jan")).toEqual({ allowed: true });
  });
});

describe("ChatGPT subscription exhaustion hard invariant (no silent paid API fallback)", () => {
  it("pauses and notifies when ChatGPT subscription allowance reaches 0% even if an OpenAI API key is configured", () => {
    const exhaustedWithApiKey = evaluateSubscriptionAllowance({
      authMode: "openai_siwc",
      subscriptionRemainingPct: 0,
      hasApiKeyConfigured: true,
    });
    expect(exhaustedWithApiKey.action).toBe("pause_and_notify");
    if (exhaustedWithApiKey.action === "pause_and_notify") {
      expect(exhaustedWithApiKey.reason).toMatch(/paused/i);
      expect(exhaustedWithApiKey.reason).toMatch(/paid OpenAI API billing/i);
    }

    // Negative remaining percentage also pauses
    expect(
      evaluateSubscriptionAllowance({
        authMode: "openai_siwc",
        subscriptionRemainingPct: -1,
        hasApiKeyConfigured: true,
      }).action,
    ).toBe("pause_and_notify");

    // Remaining allowance > 0 allows inference
    expect(
      evaluateSubscriptionAllowance({
        authMode: "openai_siwc",
        subscriptionRemainingPct: 12,
        hasApiKeyConfigured: true,
      }),
    ).toEqual({ action: "allow_inference" });

    // Unknown remaining percentage (null) allows inference until server reports exhaustion
    expect(
      evaluateSubscriptionAllowance({
        authMode: "openai_siwc",
        subscriptionRemainingPct: null,
        hasApiKeyConfigured: false,
      }),
    ).toEqual({ action: "allow_inference" });

    // Explicit API key mode allows inference normally
    expect(
      evaluateSubscriptionAllowance({
        authMode: "openai_api_key",
        subscriptionRemainingPct: 0,
        hasApiKeyConfigured: true,
      }),
    ).toEqual({ action: "allow_inference" });
  });

  it("forces allowApiKeyFallbackOnSubscriptionExhausted to false in UserCore preferences", () => {
    expect(DEFAULT_USER_PREFERENCES.allowApiKeyFallbackOnSubscriptionExhausted).toBe(false);

    const userCore = new UserCore(wrapNodeSqlite(new DatabaseSync(":memory:")));
    userCore.ensureProfile({ userId: "user_siwc", login: "carol" });
    // Even if a caller attempts to force true via unsafe cast, UserCore enforces false!
    const updated = userCore.updatePreferences({
      allowApiKeyFallbackOnSubscriptionExhausted: true as unknown as false,
    });
    expect(updated.preferences.allowApiKeyFallbackOnSubscriptionExhausted).toBe(false);
  });

  it("moves an active thread to Ready (provider_failure) when ChatGPT subscription allowance is exhausted", () => {
    const clock = new FakeClock();
    const thread = new ThreadCore(wrapNodeSqlite(new DatabaseSync(":memory:")), {
      clock,
      ids: createDeterministicIdGenerator(1),
    });

    thread.create({
      threadId: "thr_quota",
      userId: "user_siwc",
      title: "Build dashboard",
      model: "gpt-5.3-codex",
      effort: "medium",
    });
    const run = thread.submitMessage({
      actorUserId: "user_siwc",
      commandId: "cmd_q1",
      text: "Implement analytics chart",
    });
    expect(run.snapshot.lifecycle.section).toBe("working");

    // Provider reports 100% subscription usage + quota exhaustion pause
    thread.applyAgentEvent("user_siwc", run.runId!, {
      type: "rate_limits_updated",
      primaryUsedPercent: 100,
      resetAtMs: clock.now() + 3_600_000,
      planType: "plus",
    });
    const decision = evaluateSubscriptionAllowance({
      authMode: "openai_siwc",
      subscriptionRemainingPct: 100 - 100,
      hasApiKeyConfigured: true,
    });
    expect(decision.action).toBe("pause_and_notify");

    const pausedSnap = thread.applyAgentEvent("user_siwc", run.runId!, {
      type: "provider_error",
      code: "SUBSCRIPTION_EXHAUSTED",
      message:
        decision.action === "pause_and_notify" ? decision.reason : "Subscription exhausted",
      kind: "quota",
      recoverable: true,
    });

    expect(pausedSnap.lifecycle.section).toBe("attention");
    expect(pausedSnap.lifecycle.reasonCode).toBe("provider_failure");
    expect(pausedSnap.providerFailure?.kind).toBe("quota");
    expect(pausedSnap.providerFailure?.message).toMatch(/paid OpenAI API billing/i);
  });
});
