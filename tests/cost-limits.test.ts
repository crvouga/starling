import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WORKERS_AI_MODEL,
  WORKERS_AI_DEFAULT_MODEL_SPEC,
  WORKERS_AI_RUN_LIMITS,
} from "../src/domain/ai-config.ts";
import { LEASE_TTL_MS } from "../src/domain/compute.ts";
import {
  addSandboxUsage,
  checkComputeQuota,
  checkInferenceQuota,
  CLOUDFLARE_PRICING_2026,
  CONTAINER_PROFILES,
  createEmptyUsageCounters,
  DEFAULT_MONTHLY_BUDGET_USD,
  estimateMonthlyCost,
  estimateWorkersAiInferenceUsd,
  MAX_MONTHLY_BUDGET_USD,
} from "../src/domain/cost.ts";
import type { ThreadToUserOp } from "../src/domain/ops.ts";
import { DEFAULT_USER_PREFERENCES } from "../src/domain/types.ts";
import type { ExecutionPort } from "../src/compute/port.ts";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { wrapNodeSqlite } from "../src/local/sqlite.ts";
import { World } from "../src/local/world.ts";
import { LocalReplicaEngine } from "../src/sync/client-engine.ts";
import {
  getAllSandboxes,
  getThreadSandbox,
  getThreadSnapshot,
  getThreads,
  getUsageSummary,
} from "../src/sync/queries.ts";
import { SYNC_SCHEMA_VERSION } from "../src/sync/schema.ts";
import { ComputeDeniedError, SandboxSession } from "../src/worker/sandbox-session.ts";
import { UserStore } from "../src/worker/user-store.ts";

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


let world: World;
afterEach(async () => {
  await world?.dispose();
});

const USER = "user_quota";
type Row = Record<string, unknown>;
const rows = (snap: { tables: Record<string, Row[] | undefined> }, table: string): Row[] => snap.tables[table] ?? [];
const threadRow = (w: World, id: string) => rows(w.userSnapshot(USER) as never, "threads").find((r) => r.id === id)!;

let opSeq = 0;
type WithoutOpId<T> = T extends unknown ? Omit<T, "opId"> : never;
const op = <K extends ThreadToUserOp["kind"]>(o: WithoutOpId<Extract<ThreadToUserOp, { kind: K }>>): ThreadToUserOp =>
  ({ ...o, opId: `op_${opSeq++}` }) as unknown as ThreadToUserOp;
const acquire = (threadId: string) => world.user(USER).applyThreadOp(op<"acquire_lease">({ kind: "acquire_lease", threadId }));

async function threads(ids: string[]) {
  for (const id of ids) await world.mutate(USER, "createThread", { threadId: id });
}

describe("Concurrency cap, monthly spending cap & Workers AI inference quota enforcement", () => {
  it("enforces pure checkComputeQuota and checkInferenceQuota bounds", () => {
    expect(
      checkComputeQuota({ activeSandboxes: 1, maxConcurrentSandboxes: 2, estimatedMonthlyUsd: 10, monthlyBudgetUsd: 25 }),
    ).toEqual({ allowed: true });
    expect(
      checkComputeQuota({ activeSandboxes: 2, maxConcurrentSandboxes: 2, estimatedMonthlyUsd: 0, monthlyBudgetUsd: 25 }),
    ).toMatchObject({ allowed: false, code: "CONCURRENCY_LIMIT_REACHED" });
    expect(
      checkComputeQuota({ activeSandboxes: 0, maxConcurrentSandboxes: 2, estimatedMonthlyUsd: 25, monthlyBudgetUsd: 25 }),
    ).toMatchObject({ allowed: false, code: "MONTHLY_BUDGET_EXCEEDED" });

    const base = {
      monthlyBudgetUsd: 25,
      maxTotalTokensPerRun: WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun,
      maxStepsPerRun: WORKERS_AI_RUN_LIMITS.maxStepsPerRun,
    };
    expect(checkInferenceQuota({ ...base, estimatedMonthlyUsd: 5, runTokensUsed: 12_000, stepIndex: 3 })).toEqual({ allowed: true });
    expect(checkInferenceQuota({ ...base, estimatedMonthlyUsd: 25, runTokensUsed: 0, stepIndex: 0 })).toMatchObject({
      allowed: false,
      code: "MONTHLY_BUDGET_EXCEEDED",
    });
    expect(
      checkInferenceQuota({ ...base, estimatedMonthlyUsd: 1, runTokensUsed: 5_000, stepIndex: WORKERS_AI_RUN_LIMITS.maxStepsPerRun }),
    ).toMatchObject({ allowed: false, code: "MAX_STEPS_EXCEEDED" });
    expect(
      checkInferenceQuota({ ...base, estimatedMonthlyUsd: 1, runTokensUsed: WORKERS_AI_RUN_LIMITS.maxTotalTokensPerRun, stepIndex: 2 }),
    ).toMatchObject({ allowed: false, code: "RUN_TOKEN_BUDGET_EXCEEDED" });
  });

  it("enforces maxConcurrentSandboxes at lease acquisition and meters cloud lease seconds on release", async () => {
    world = new World();
    await world.mutate(USER, "updatePreferences", { maxConcurrentSandboxes: 2, monthlyBudgetUsd: 10 });
    expect(DEFAULT_USER_PREFERENCES.maxConcurrentSandboxes).toBe(2);
    expect(DEFAULT_USER_PREFERENCES.monthlyBudgetUsd).toBe(10);
    await threads(["thr_1", "thr_2", "thr_3"]);

    const g1 = acquire("thr_1");
    const g2 = acquire("thr_2");
    expect(g1).toMatchObject({ status: "granted", target: { backend: "cloudflare" } });
    expect(g2).toMatchObject({ status: "granted" });

    // Re-acquiring a sandbox you already hold is idempotent: same generation, no extra slot taken.
    expect(acquire("thr_1")).toMatchObject({ status: "granted", generation: (g1 as { generation: number }).generation });

    // A 3rd concurrent cloud sandbox is refused outside the agent's control.
    expect(acquire("thr_3")).toMatchObject({ status: "denied", code: "CONCURRENCY_LIMIT_REACHED" });
    expect(world.user(USER).getUsageReport().activeCloudSandboxes).toBe(2);

    // One hour later the first sandbox is released: its elapsed time is metered and its slot freed.
    await world.advance(3600 * 1000);
    const grant1 = g1 as { sandboxId: string; generation: number };
    world.user(USER).applyThreadOp(op<"release_lease">({ kind: "release_lease", sandboxId: grant1.sandboxId, generation: grant1.generation, reason: "idle" }));
    // thr_1 is billed until it is explicitly released (an expired lease is not proof of stop): 3600s.
    // thr_2 was never renewed and is billed only to the end of its 10-minute lease: 600s.
    expect(world.user(USER).getUsageReport().counters.sandboxActiveSeconds).toBe(3600 + 600);
    expect(acquire("thr_3")).toMatchObject({ status: "granted" });

    const report = world.user(USER).getUsageReport();
    expect(report.counters.periodKey).toBe("2026-01");
    expect(report.cost.source).toBe("estimate");
    expect(report.cost.idleHourlyCostUsd).toBe(0);
    expect(report.cost.sandboxComputeUsd).toBeGreaterThan(0);
    // thr_2's un-renewed lease has run out its TTL by now, so only thr_3 counts against the cap.
    expect(report.activeCloudSandboxes).toBe(1);
  });

  it("enforces monthlyBudgetUsd for cloud compute and inference reservations, and resets on a new month", async () => {
    world = new World();
    await world.mutate(USER, "updatePreferences", { maxConcurrentSandboxes: 4, monthlyBudgetUsd: 5 });
    await threads(["thr_new", "thr_jan"]);
    // 5M output tokens ($6.00) + 1M input (500k cached) pushes recorded spend above $5.00.
    world.userStore(USER).recordUsage({ agentInputTokens: 1_000_000, agentCachedInputTokens: 500_000, agentOutputTokens: 5_000_000 });

    const report = world.user(USER).getUsageReport();
    expect(report.cost.workersAiInferenceUsd).toBe(6.153);
    expect(report.cost.totalVariableUsd).toBeGreaterThanOrEqual(5);

    const reserve = (threadId: string, runId: string) =>
      world.user(USER).applyThreadOp(op<"reserve_run">({ kind: "reserve_run", threadId, runId, model: DEFAULT_WORKERS_AI_MODEL, maxTokens: 1000 }));
    expect(acquire("thr_new")).toMatchObject({ status: "denied", code: "MONTHLY_BUDGET_EXCEEDED" });
    expect(reserve("thr_new", "run_a")).toMatchObject({ status: "denied", code: "MONTHLY_BUDGET_EXCEEDED" });

    // Raising the cap to the $10 max unblocks both compute and inference.
    await world.mutate(USER, "updatePreferences", { monthlyBudgetUsd: 10 });
    expect(reserve("thr_new", "run_a")).toMatchObject({ status: "ok" });
    expect(acquire("thr_new")).toMatchObject({ status: "granted" });

    // The run finishes; back to a $5 cap and into the next billing month: a fresh period with zero usage.
    world.user(USER).applyThreadOp(op<"settle_run">({ kind: "settle_run", threadId: "thr_new", runId: "run_a", inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }));
    await world.mutate(USER, "updatePreferences", { monthlyBudgetUsd: 5 });
    await world.advance(Date.parse("2026-02-01T00:00:00.000Z") - world.clock.now());
    const feb = world.user(USER).getUsageReport();
    expect(feb.counters.periodKey).toBe("2026-02");
    expect(feb.cost.workersAiInferenceUsd).toBe(0);
    expect(reserve("thr_jan", "run_b")).toMatchObject({ status: "ok" });
  });

  it("holds run reservations so concurrent runs cannot jointly overshoot, and settles them to metered usage", async () => {
    world = new World();
    await threads(["thr_a", "thr_b"]);
    // Measure one maximum-size run's reservation, then size the cap so exactly one fits at a time.
    const first = world.user(USER).applyThreadOp(op<"reserve_run">({ kind: "reserve_run", threadId: "thr_a", runId: "run_a", model: DEFAULT_WORKERS_AI_MODEL, maxTokens: 100_000 })) as { value?: { reservedUsd: number } };
    const one = first.value!.reservedUsd;
    expect(one).toBeGreaterThan(0);
    expect(world.user(USER).getUsageReport().reservedUsd).toBeCloseTo(one, 6);
    world.userStore(USER).recordUsage({ agentOutputTokens: 4_000_000 }); // ≈ $4.80 already spent
    await world.mutate(USER, "updatePreferences", { monthlyBudgetUsd: 5 });
    const spent = world.user(USER).getUsageReport().cost.totalVariableUsd;
    expect(spent + one).toBeLessThanOrEqual(5);
    expect(spent + 2 * one).toBeGreaterThan(5);

    const second = world.user(USER).applyThreadOp(op<"reserve_run">({ kind: "reserve_run", threadId: "thr_b", runId: "run_b", model: DEFAULT_WORKERS_AI_MODEL, maxTokens: 100_000 }));
    expect(second).toMatchObject({ status: "denied", code: "MONTHLY_BUDGET_EXCEEDED" });

    // Settling replaces the reservation by actual tokens: counters and the thread row reflect it.
    const settle = op<"settle_run">({ kind: "settle_run", threadId: "thr_a", runId: "run_a", inputTokens: 1000, cachedInputTokens: 400, outputTokens: 200 });
    world.user(USER).applyThreadOp(settle);
    const after = world.user(USER).getUsageReport();
    expect(after.reservedUsd).toBe(0);
    expect(after.counters.agentInputTokens).toBe(1000);
    expect(after.counters.agentOutputTokens).toBe(4_000_200);
    expect(after.counters.agentCachedInputTokens).toBe(400);
    expect(Number(threadRow(world, "thr_a").input_tokens)).toBe(1000);

    // Redelivery of the same op (outbox retry) never double-counts.
    world.user(USER).applyThreadOp(settle);
    world.user(USER).applyThreadOp(settle);
    expect(world.user(USER).getUsageReport().counters.agentInputTokens).toBe(1000);
  });

  it("prices a run that fell back to another model per serving model, keeping the thread's model", async () => {
    world = new World();
    await threads(["thr_fb"]);
    const fallback = "@cf/moonshotai/kimi-k2.7-code";
    world.user(USER).applyThreadOp(
      op<"settle_run">({
        kind: "settle_run",
        threadId: "thr_fb",
        runId: "run_fb",
        model: DEFAULT_WORKERS_AI_MODEL,
        inputTokens: 3000,
        cachedInputTokens: 0,
        outputTokens: 300,
        stepsExecuted: 2,
        usageByModel: [
          { model: DEFAULT_WORKERS_AI_MODEL, inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100 },
          { model: fallback, inputTokens: 2000, cachedInputTokens: 0, outputTokens: 200 },
        ],
      }),
    );
    const report = world.user(USER).getUsageReport();
    expect(report.counters.agentInputTokens).toBe(3000);
    expect(report.counters.agentOutputTokens).toBe(300);
    expect(report.counters.agentRuns).toBe(1);
    expect(report.counters.agentSteps).toBe(2);
    const byModel = Object.fromEntries(report.models.map((m) => [m.model, m]));
    expect(byModel[fallback]!.estimatedUsd).toBeGreaterThan(byModel[DEFAULT_WORKERS_AI_MODEL]!.estimatedUsd);
    const row = threadRow(world, "thr_fb");
    expect(row.model).toBe(DEFAULT_WORKERS_AI_MODEL);
    // DeepSeek: 1000 in × $0.30/M + 100 out × $1.20/M; Kimi: 2000 in × $1.50/M + 200 out × $4.50/M.
    expect(Number(row.estimated_ai_usd)).toBeCloseTo(0.00042 + 0.0039, 9);
  });

  it("a Thread DO crash mid-run does not leak its budget reservation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = 0;
    const ai = createScriptedAi(async () => {
      started++;
      await gate;
      return { text: "late" };
    });
    world = new World({ ai });
    await world.mutate(USER, "createThread", { threadId: "thr_leak" });
    await world.send(USER, "thr_leak", "work");
    for (let i = 0; i < 100 && started === 0; i++) await new Promise((r) => setImmediate(r));
    expect(world.user(USER).getUsageReport().reservedUsd).toBeGreaterThan(0);

    await world.restartThread(USER, "thr_leak");
    release();
    await world.settle();
    expect(world.user(USER).getUsageReport().reservedUsd).toBe(0);
  });

  it("a run that hits its step limit replies with a progress report instead of failing silently", async () => {
    const ai = createScriptedAi((input, i) =>
      input.tool_choice === "none"
        ? { text: "Cloned the repo and found the bug in ThreadsPane.tsx. Not done: the fix. Reply continue." }
        : { text: i === 0 ? "Looking around." : "", toolCalls: [{ name: "thread_status", args: { threadId: `thr_${i}` } }] },
    );
    world = new World({ ai, config: { maxAgentSteps: 3 } });
    await world.mutate(USER, "createThread", { threadId: "thr_steps" });
    await world.send(USER, "thr_steps", "fix the sidebar");
    await world.settle();

    expect(ai.calls.at(-1)?.tool_choice).toBe("none");
    const snap = (await world.threadSnapshot(USER, "thr_steps")) as never;
    const reply = rows(snap, "messages").find((m) => m.role === "assistant");
    expect(String(reply?.text ?? reply?.content)).toContain("Reply continue");
    expect(rows(snap, "runs").at(-1)?.status).toBe("completed");
  });

  it("a thread whose run is refused for budget moves to Attention without any inference", async () => {
    const ai = createScriptedAi(() => ({ text: "must not run" }));
    world = new World({ ai });
    await world.mutate(USER, "updatePreferences", { monthlyBudgetUsd: 2 });
    // 2M output tokens ($2.40) + 1M input (800k cached) exceeds the $2.00 cap.
    world.userStore(USER).recordUsage({ agentInputTokens: 1_000_000, agentCachedInputTokens: 800_000, agentOutputTokens: 2_000_000 });

    const { threadId } = await world.startThread(USER, "Implement analytics chart");
    await world.settle();

    expect(ai.calls).toHaveLength(0);
    const t = threadRow(world, threadId);
    expect(t.agent_run_status).toBe("failed");
    expect(t.agent_error_code).toBe("MONTHLY_BUDGET_EXCEEDED");
    expect(t.section).toBe("attention");
  });

  it("enforces the $10.00/month platform hard budget ceiling across preferences and legacy storage", async () => {
    expect(DEFAULT_MONTHLY_BUDGET_USD).toBe(10);
    expect(MAX_MONTHLY_BUDGET_USD).toBe(10);

    world = new World();
    expect(world.user(USER).getUsageReport().monthlyBudgetUsd).toBe(10);
    expect(world.user(USER).getUsageReport().maxMonthlyBudgetUsd).toBe(10);

    await expect(
      world.mutate(USER, "updatePreferences", { monthlyBudgetUsd: 11 }),
    ).rejects.toThrow(/10/);
    await expect(
      world.mutate(USER, "updatePreferences", { monthlyBudgetUsd: 25 }),
    ).rejects.toThrow();

    // Lowering below $10 works, and raising back up to $10 works.
    await world.mutate(USER, "updatePreferences", { monthlyBudgetUsd: 4 });
    expect(world.user(USER).getUsageReport().monthlyBudgetUsd).toBe(4);
    await world.mutate(USER, "updatePreferences", { monthlyBudgetUsd: 10 });
    expect(world.user(USER).getUsageReport().monthlyBudgetUsd).toBe(10);

    // Simulate a legacy DB containing monthly_budget_usd = 25 and confirm startup/read clamps it to $10.
    const db = new DatabaseSync(":memory:");
    const sql = wrapNodeSqlite(db);
    const seedStore = new UserStore(sql);
    seedStore.ensureProfile({ userId: "legacy_user", login: "legacy", name: "Legacy User" });
    sql.exec("UPDATE user_profile SET monthly_budget_usd = 25 WHERE user_id = 'legacy_user'");

    const migrated = new UserStore(sql);
    const profile = migrated.getProfile("legacy_user");
    const report = migrated.getUsageReport();
    expect(profile.preferences.monthlyBudgetUsd).toBe(10);
    expect(report.monthlyBudgetUsd).toBe(10);
    expect(report.maxMonthlyBudgetUsd).toBe(10);
    const rawCap = sql
      .exec<{ monthly_budget_usd: number }>(
        "SELECT monthly_budget_usd FROM user_profile WHERE user_id = 'legacy_user'",
      )
      .toArray()[0]!.monthly_budget_usd;
    expect(rawCap).toBe(10);
  });

  it("meters per-model pricing, Workers/DO/R2/sandbox costs, own-machine ($0) runs, and client SQLite replica queries", async () => {
    world = new World();
    await threads(["thr_ds", "thr_glm", "thr_own"]);

    const glmModel = "@cf/moonshotai/kimi-k2.7-code";
    world.user(USER).applyThreadOp(
      op<"settle_run">({
        kind: "settle_run",
        threadId: "thr_ds",
        runId: "run_ds",
        model: DEFAULT_WORKERS_AI_MODEL,
        inputTokens: 100_000,
        cachedInputTokens: 20_000,
        outputTokens: 50_000,
        stepsExecuted: 3,
      }),
    );
    world.user(USER).applyThreadOp(
      op<"settle_run">({
        kind: "settle_run",
        threadId: "thr_glm",
        runId: "run_glm",
        model: glmModel,
        inputTokens: 100_000,
        cachedInputTokens: 20_000,
        outputTokens: 50_000,
        stepsExecuted: 2,
      }),
    );

    // Cloud sandbox lease + checkpoint + restore R2 usage on thr_ds.
    const cloudGrant = acquire("thr_ds");
    expect(cloudGrant).toMatchObject({ status: "granted", target: { backend: "cloudflare" } });
    const gCloud = cloudGrant as { sandboxId: string; generation: number };
    await world.advance(120 * 1000);
    world.user(USER).applyThreadOp(
      op<"commit_checkpoint">({
        kind: "commit_checkpoint",
        sandboxId: gCloud.sandboxId,
        generation: gCloud.generation,
        seq: 1,
        manifestKey: "u/sbx/1/manifest.json",
        sizeBytes: 2_097_152,
        arch: "amd64",
        uploadedBytes: 1_048_576,
        uploadedObjects: 4,
      }),
    );
    world.user(USER).applyThreadOp(
      op<"report_infra_usage">({
        kind: "report_infra_usage",
        threadId: "thr_ds",
        sandboxId: gCloud.sandboxId,
        workerRequests: 5,
        r2ClassBOps: 3,
      }),
    );
    world.user(USER).applyThreadOp(
      op<"release_lease">({
        kind: "release_lease",
        sandboxId: gCloud.sandboxId,
        generation: gCloud.generation,
        reason: "idle",
      }),
    );

    // Own-machine lease: metered duration/ops, $0 cloud compute charge.
    world.addMachine(USER, { machineId: "mac-local", name: "MacBook Pro" });
    await world.mutate(USER, "updatePreferences", { computePreference: "own_machines_only" });
    const beforeOwnComputeUsd = world.user(USER).getUsageReport().cost.sandboxComputeUsd;
    const ownGrant = acquire("thr_own");
    expect(ownGrant).toMatchObject({ status: "granted", target: { backend: "opensandbox" } });
    const gOwn = ownGrant as { sandboxId: string; generation: number };
    await world.advance(90 * 1000);
    world.user(USER).applyThreadOp(
      op<"release_lease">({
        kind: "release_lease",
        sandboxId: gOwn.sandboxId,
        generation: gOwn.generation,
        reason: "completed",
      }),
    );

    const report = world.user(USER).getUsageReport();
    expect(report.models).toHaveLength(2);
    const dsEntry = report.models.find((m) => m.model === DEFAULT_WORKERS_AI_MODEL)!;
    const glmEntry = report.models.find((m) => m.model === glmModel)!;
    expect(dsEntry.runs).toBe(1);
    expect(dsEntry.steps).toBe(3);
    expect(glmEntry.runs).toBe(1);
    expect(glmEntry.steps).toBe(2);
    // Same token volume costs significantly more on GLM-5.3 Flash than DeepSeek V4.1 Flash.
    expect(glmEntry.estimatedUsd).toBeGreaterThan(dsEntry.estimatedUsd * 3);

    expect(report.counters.workerRequests).toBeGreaterThanOrEqual(5);
    expect(report.counters.doRequests).toBeGreaterThan(0);
    expect(report.counters.doSqliteRowsWritten).toBeGreaterThan(0);
    expect(report.counters.doSqliteRowsRead).toBeGreaterThan(0);
    expect(report.counters.r2StorageBytes).toBe(1_048_576);
    expect(report.counters.r2ClassAOps).toBe(5); // 4 objects + 1 manifest
    expect(report.counters.r2ClassBOps).toBe(3);
    expect(report.counters.sandboxActiveSeconds).toBe(120);
    expect(report.counters.ownMachineSandboxSeconds).toBe(90);
    expect(report.cost.sandboxComputeUsd).toBe(beforeOwnComputeUsd);
    expect(report.cost.cloudflareInfraUsd).toBeGreaterThan(0);

    // Sync into a browser LocalReplicaEngine and verify client SQLite queries match.
    const replicaDb = new DatabaseSync(":memory:");
    const replicaSql = wrapNodeSqlite(replicaDb);
    const engine = new LocalReplicaEngine(replicaSql);
    expect(SYNC_SCHEMA_VERSION).toBe(6);
    engine.initializeForUser(USER);
    engine.applySnapshot(world.userSnapshot(USER));
    engine.applySnapshot(await world.threadSnapshot(USER, "thr_ds"));

    const clientSummary = getUsageSummary.run(replicaSql, { periodKey: report.counters.periodKey });
    expect(clientSummary.monthlyBudgetUsd).toBe(10);
    expect(clientSummary.maxMonthlyBudgetUsd).toBe(10);
    expect(clientSummary.counters.agentRuns).toBe(2);
    expect(clientSummary.counters.agentSteps).toBe(5);
    expect(clientSummary.counters.sandboxActiveSeconds).toBe(120);
    expect(clientSummary.counters.ownMachineSandboxSeconds).toBe(90);
    expect(clientSummary.counters.r2StorageBytes).toBe(1_048_576);
    expect(clientSummary.models).toHaveLength(2);
    expect(clientSummary.cost.totalVariableUsd).toBe(report.cost.totalVariableUsd);

    const allSandboxes = getAllSandboxes.run(replicaSql, {});
    expect(allSandboxes).toHaveLength(2);
    const cloudSbx = allSandboxes.find((s) => s.threadId === "thr_ds")!;
    const ownSbx = allSandboxes.find((s) => s.threadId === "thr_own")!;
    expect(cloudSbx.computeKind).toBe("cloud");
    expect(cloudSbx.cloudActiveSeconds).toBe(120);
    expect(cloudSbx.checkpointBytes).toBe(1_048_576);
    expect(cloudSbx.r2Ops).toBe(8);
    expect(ownSbx.computeKind).toBe("own_machine");
    expect(ownSbx.machineActiveSeconds).toBe(90);

    expect(getThreadSandbox.run(replicaSql, { threadId: "thr_ds" })?.cloudActiveSeconds).toBe(120);
    const clientThreads = getThreads.run(replicaSql, {});
    const dsThread = [...clientThreads.attention, ...clientThreads.working, ...clientThreads.settled].find(
      (t) => t.id === "thr_ds",
    )!;
    expect(dsThread.usage.agentRuns).toBe(1);
    expect(dsThread.usage.sandboxActiveSeconds).toBe(120);
    expect(getThreadSnapshot.run(replicaSql, { threadId: "thr_ds" })?.usage.totalUsd).toBe(
      dsThread.usage.totalUsd,
    );
  });

  it("denies renew_lease on MONTHLY_BUDGET_EXCEEDED and checkpoints + destroys the active container", async () => {
    world = new World();
    await threads(["thr_renew"]);

    let checkpointCalls = 0;
    let destroyCalls = 0;
    const fakePort: ExecutionPort = {
      backend: "cloudflare",
      create: vi.fn(async () => {}),
      destroy: vi.fn(async () => {
        destroyCalls++;
      }),
      isRunning: vi.fn(async () => true),
      exec: vi.fn(async () => ({ exitCode: 0, stdout: "ok", stderr: "", truncated: false })),
      readFile: vi.fn(async () => new Uint8Array()),
      writeFile: vi.fn(async () => {}),
      fetchPort: vi.fn(async () => new Response("ok")),
      startProcess: vi.fn(async () => ({ name: "app", pid: 1, running: true, command: "run", cwd: "/", port: null, startedAtMs: 0 })),
      stopProcess: vi.fn(async () => {}),
      listProcesses: vi.fn(async () => []),
      processLogs: vi.fn(async () => ""),
      exportState: vi.fn(async () => {
        checkpointCalls++;
        return {
          kind: "written" as const,
          manifestKey: "u/sbx/cp-renew/manifest.json",
          manifest: {
            version: 1 as const,
            sandboxId: "sbx_renew",
            generation: 1,
            seq: 1,
            createdAtMs: world.clock.now(),
            parentKey: null,
            runtime: { contractVersion: "1.0.0", arch: "amd64" as const },
            files: [],
            layers: [],
            processes: [],
            mockingbird: null,
            totals: { fileCount: 0, bytes: 128 },
          },
          uploadedBytes: 128,
          uploadedObjects: 1,
        };
      }),
      restoreState: vi.fn(async () => ({
        filesRestored: 0,
        bytesRestored: 0,
        processesRestarted: 0,
        mockingbirdRestored: false,
        needsDependencyInstall: false,
        r2Reads: 0,
      })),
    };

    const objects = {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
      list: async () => [],
    };

    const session = new SandboxSession({
      userId: USER,
      threadId: "thr_renew",
      store: world.threadStore(USER, "thr_renew"),
      objects: objects as never,
      callUser: async (callOp) => world.user(USER).applyThreadOp(callOp),
      connect: () => fakePort,
      resolveTarget: async () => null,
      newId: (p) => `${p}_${opSeq++}`,
      clock: world.clock,
    });

    // Step 1: initial execution acquires cloud lease cleanly.
    await session.use(async (p) => p.exec(["echo", "first"]));
    const sbxId = session.sandboxId!;
    expect(world.userStore(USER).getLeaseState(sbxId)).toMatchObject({ status: "active", backend: "cloudflare" });

    // Advance past LEASE_TTL_MS / 2 so next use() triggers #renew(), then exhaust the budget.
    world.clock.set?.(world.clock.now() + LEASE_TTL_MS / 2 + 5_000);
    world.userStore(USER).recordUsage({ agentOutputTokens: 9_000_000 }); // $10.80 > $10 cap

    await expect(session.use(async (p) => p.exec(["echo", "blocked"]))).rejects.toBeInstanceOf(
      ComputeDeniedError,
    );
    expect(checkpointCalls).toBe(1);
    expect(destroyCalls).toBe(1);
    expect(world.userStore(USER).getLeaseState(sbxId)).toMatchObject({ status: "released" });
    expect(world.threadStore(USER, "thr_renew").getSandboxSession()).toBeNull();
  });
});
