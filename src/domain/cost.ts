import {
  resolveWorkersAiModelSpec,
  WORKERS_AI_DEFAULT_MODEL_SPEC,
  workersAiModelChain,
} from "./ai-config.ts";
import { parseEndpointModelRef } from "./model-endpoints.ts";

export const MIN_MONTHLY_BUDGET_USD = 1;
export const DEFAULT_MONTHLY_BUDGET_USD = 10;
export const MAX_MONTHLY_BUDGET_USD = 10;
export const BUDGET_WARNING_RATIO = 0.8;

export type BudgetStatus = "ok" | "warning" | "exceeded";

/** Clamps a requested monthly spending cap into the platform-enforced `[1, maxBudgetUsd]` range. */
export function clampMonthlyBudgetUsd(
  requestedUsd: number,
  maxBudgetUsd: number = MAX_MONTHLY_BUDGET_USD,
): number {
  const upper = Number.isFinite(maxBudgetUsd)
    ? Math.max(MIN_MONTHLY_BUDGET_USD, maxBudgetUsd)
    : MAX_MONTHLY_BUDGET_USD;
  if (!Number.isFinite(requestedUsd)) return Math.min(DEFAULT_MONTHLY_BUDGET_USD, upper);
  return Math.round(Math.min(Math.max(requestedUsd, MIN_MONTHLY_BUDGET_USD), upper) * 100) / 100;
}

/** Derives user-visible budget status, utilization percentage, and remaining spend headroom. */
export function deriveBudgetStatus(
  committedUsd: number,
  capUsd: number,
): {
  readonly status: BudgetStatus;
  readonly utilizationPct: number;
  readonly remainingUsd: number;
} {
  const safeCommitted = Math.max(0, Number.isFinite(committedUsd) ? committedUsd : 0);
  const safeCap = Math.max(0, Number.isFinite(capUsd) ? capUsd : 0);
  if (safeCap <= 0) {
    return { status: "exceeded", utilizationPct: 100, remainingUsd: 0 };
  }
  const ratio = safeCommitted / safeCap;
  const utilizationPct = Math.min(999, Math.round(ratio * 1000) / 10);
  const remainingUsd = roundUsd(Math.max(0, safeCap - safeCommitted));
  const status: BudgetStatus =
    safeCommitted >= safeCap ? "exceeded" : ratio >= BUDGET_WARNING_RATIO ? "warning" : "ok";
  return { status, utilizationPct, remainingUsd };
}

/**
 * Current 2026 Cloudflare published list pricing constants (Workers, Durable Objects,
 * Containers/Sandboxes, R2, and Workers AI).
 * All computed figures are explicitly tagged as estimates (`source: "estimate"`)
 * and must be distinguished from authoritative Cloudflare billing invoices.
 */
export const CLOUDFLARE_PRICING_2026 = {
  effectiveDate: "2026-12",
  workersPaidBaseMonthlyUsd: 5.0,
  workersRequestsIncludedMonthly: 10_000_000,
  workersRequestsPerMillionUsd: 0.3,
  workersCpuMsIncludedMonthly: 30_000_000,
  workersCpuMsPerMillionUsd: 0.02,
  workersAiFreeNeuronsPerDay: 10_000,
  workersAiPerThousandNeuronsUsd: 0.011,
  workersAiDefaultInputPerMillionUsd: WORKERS_AI_DEFAULT_MODEL_SPEC.inputUsdPerMillion,
  workersAiDefaultCachedInputPerMillionUsd: WORKERS_AI_DEFAULT_MODEL_SPEC.cachedInputUsdPerMillion,
  workersAiDefaultOutputPerMillionUsd: WORKERS_AI_DEFAULT_MODEL_SPEC.outputUsdPerMillion,
  doRequestsIncludedMonthly: 1_000_000,
  doRequestsPerMillionUsd: 0.15,
  doDurationGbSecIncludedMonthly: 400_000,
  doDurationPerMillionGbSecUsd: 12.5,
  doSqliteStorageGbIncludedMonthly: 5,
  doSqliteStoragePerGbMonthUsd: 0.2,
  doSqliteRowsWrittenIncludedMonthly: 50_000_000,
  doSqliteRowsWrittenPerMillionUsd: 1.0,
  doSqliteRowsReadIncludedMonthly: 25_000_000_000,
  doSqliteRowsReadPerMillionUsd: 0.001,
  containerActiveVCpuSecIncludedMonthly: 375 * 60,
  containerActiveVCpuPerSecUsd: 0.00002,
  containerMemoryGiBSecIncludedMonthly: 25 * 3600,
  containerMemoryPerGiBSecUsd: 0.0000025,
  containerDiskGbSecIncludedMonthly: 200 * 3600,
  containerDiskPerGbSecUsd: 0.00000007,
  r2StoragePerGbMonthUsd: 0.015, // Cloudflare announced 2027 adjustment to $0.0185/GB-mo.
  r2ClassAPerMillionUsd: 4.5,
  r2ClassBPerMillionUsd: 0.36,
  r2EgressPerGbUsd: 0,
} as const;

export interface ContainerProfile {
  readonly name: "lite" | "basic" | "standard-1";
  readonly vCpu: number;
  readonly memoryGiB: number;
  readonly diskGb: number;
}

export const CONTAINER_PROFILES: Record<ContainerProfile["name"], ContainerProfile> = {
  lite: { name: "lite", vCpu: 0.0625, memoryGiB: 0.25, diskGb: 2 },
  basic: { name: "basic", vCpu: 0.25, memoryGiB: 1, diskGb: 4 },
  "standard-1": { name: "standard-1", vCpu: 0.5, memoryGiB: 4, diskGb: 8 },
};

export interface ModelUsageCounters {
  readonly model: string;
  readonly displayName: string;
  readonly runs: number;
  readonly steps: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly estimatedUsd: number;
}

export interface UsageCounters {
  readonly periodKey: string; // YYYY-MM
  readonly workerRequests: number;
  readonly doRequests: number;
  readonly doDurationGbSec: number;
  readonly doSqliteRowsWritten: number;
  readonly doSqliteRowsRead: number;
  readonly sandboxActiveSeconds: number;
  readonly sandboxActiveVCpuSeconds: number;
  readonly sandboxMemoryGiBSeconds: number;
  readonly sandboxDiskGbSeconds: number;
  readonly ownMachineSandboxSeconds: number;
  readonly r2StorageBytes: number;
  readonly r2ClassAOps: number;
  readonly r2ClassBOps: number;
  readonly agentRuns: number;
  readonly agentSteps: number;
  readonly agentInputTokens: number;
  readonly agentCachedInputTokens: number;
  readonly agentOutputTokens: number;
  readonly byModel: Readonly<Record<string, ModelUsageCounters>>;
}

export interface CostBreakdown {
  readonly source: "estimate";
  readonly disclaimer: string;
  readonly periodKey: string;
  readonly workersAiInferenceUsd: number;
  readonly sandboxComputeUsd: number;
  readonly durableObjectsUsd: number;
  readonly r2StorageAndOpsUsd: number;
  readonly workersComputeUsd: number;
  readonly cloudflareInfraUsd: number;
  readonly totalVariableUsd: number;
  readonly marginalHourlyActiveSandboxUsd: number;
  readonly idleHourlyCostUsd: 0;
}

export function createEmptyUsageCounters(periodKey: string): UsageCounters {
  return {
    periodKey,
    workerRequests: 0,
    doRequests: 0,
    doDurationGbSec: 0,
    doSqliteRowsWritten: 0,
    doSqliteRowsRead: 0,
    sandboxActiveSeconds: 0,
    sandboxActiveVCpuSeconds: 0,
    sandboxMemoryGiBSeconds: 0,
    sandboxDiskGbSeconds: 0,
    ownMachineSandboxSeconds: 0,
    r2StorageBytes: 0,
    r2ClassAOps: 0,
    r2ClassBOps: 0,
    agentRuns: 0,
    agentSteps: 0,
    agentInputTokens: 0,
    agentCachedInputTokens: 0,
    agentOutputTokens: 0,
    byModel: {},
  };
}

export function addSandboxUsage(
  counters: UsageCounters,
  activeSeconds: number,
  profile: ContainerProfile = CONTAINER_PROFILES.basic,
): UsageCounters {
  const clamped = Math.max(0, activeSeconds);
  return {
    ...counters,
    sandboxActiveSeconds: counters.sandboxActiveSeconds + clamped,
    sandboxActiveVCpuSeconds: counters.sandboxActiveVCpuSeconds + clamped * profile.vCpu,
    sandboxMemoryGiBSeconds: counters.sandboxMemoryGiBSeconds + clamped * profile.memoryGiB,
    sandboxDiskGbSeconds: counters.sandboxDiskGbSeconds + clamped * profile.diskGb,
  };
}

/** Accumulates Workers AI run, step, and token usage under both aggregate totals and per-model breakdown. */
export function addModelUsage(
  counters: UsageCounters,
  delta: {
    model: string;
    runs?: number;
    steps?: number;
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
  },
): UsageCounters {
  const spec = resolveWorkersAiModelSpec(delta.model);
  const endpoint = parseEndpointModelRef(delta.model);
  const runs = Math.max(0, delta.runs ?? 0);
  const steps = Math.max(0, delta.steps ?? 0);
  const inputTokens = Math.max(0, delta.inputTokens ?? 0);
  const cachedInputTokens = Math.max(0, delta.cachedInputTokens ?? 0);
  const outputTokens = Math.max(0, delta.outputTokens ?? 0);
  const prev = counters.byModel[delta.model];
  const nextInput = (prev?.inputTokens ?? 0) + inputTokens;
  const nextCached = (prev?.cachedInputTokens ?? 0) + cachedInputTokens;
  const nextOutput = (prev?.outputTokens ?? 0) + outputTokens;
  const entry: ModelUsageCounters = {
    model: delta.model,
    displayName:
      prev?.displayName ??
      (endpoint ? `${endpoint.model} (your endpoint)` : delta.model === spec.id ? spec.displayName : delta.model),
    runs: (prev?.runs ?? 0) + runs,
    steps: (prev?.steps ?? 0) + steps,
    inputTokens: nextInput,
    cachedInputTokens: nextCached,
    outputTokens: nextOutput,
    estimatedUsd: roundUsd(
      estimateWorkersAiInferenceUsd({
        model: delta.model,
        inputTokens: nextInput,
        cachedInputTokens: nextCached,
        outputTokens: nextOutput,
      }),
    ),
  };
  return {
    ...counters,
    agentRuns: counters.agentRuns + runs,
    agentSteps: counters.agentSteps + steps,
    agentInputTokens: counters.agentInputTokens + inputTokens,
    agentCachedInputTokens: counters.agentCachedInputTokens + cachedInputTokens,
    agentOutputTokens: counters.agentOutputTokens + outputTokens,
    byModel: {
      ...counters.byModel,
      [delta.model]: entry,
    },
  };
}

export function estimateWorkersAiInferenceUsd(params: {
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  model?: string;
}): number {
  // A user's own endpoint bills the user's provider account, not this deployment.
  if (parseEndpointModelRef(params.model)) return 0;
  const spec = resolveWorkersAiModelSpec(params.model);
  const cached = Math.min(Math.max(0, params.cachedInputTokens ?? 0), Math.max(0, params.inputTokens));
  const uncachedInput = Math.max(0, params.inputTokens - cached);
  const output = Math.max(0, params.outputTokens);
  return (
    (uncachedInput / 1_000_000) * spec.inputUsdPerMillion +
    (cached / 1_000_000) * spec.cachedInputUsdPerMillion +
    (output / 1_000_000) * spec.outputUsdPerMillion
  );
}

export function estimateMonthlyCost(
  counters: UsageCounters,
  profile: ContainerProfile = CONTAINER_PROFILES.basic,
  includePlatformFreeAllowances = false,
): CostBreakdown {
  const p = CLOUDFLARE_PRICING_2026;
  const billable = (used: number, included: number) =>
    includePlatformFreeAllowances ? Math.max(0, used - included) : used;

  let workersAiInferenceUsd = 0;
  let attributedInput = 0;
  let attributedCached = 0;
  let attributedOutput = 0;
  for (const m of Object.values(counters.byModel ?? {})) {
    attributedInput += m.inputTokens;
    attributedCached += m.cachedInputTokens;
    attributedOutput += m.outputTokens;
    workersAiInferenceUsd += estimateWorkersAiInferenceUsd({
      model: m.model,
      inputTokens: m.inputTokens,
      cachedInputTokens: m.cachedInputTokens,
      outputTokens: m.outputTokens,
    });
  }
  const unattributedInput = Math.max(0, counters.agentInputTokens - attributedInput);
  const unattributedCached = Math.max(0, counters.agentCachedInputTokens - attributedCached);
  const unattributedOutput = Math.max(0, counters.agentOutputTokens - attributedOutput);
  if (unattributedInput > 0 || unattributedOutput > 0) {
    workersAiInferenceUsd += estimateWorkersAiInferenceUsd({
      inputTokens: unattributedInput,
      cachedInputTokens: unattributedCached,
      outputTokens: unattributedOutput,
    });
  }

  const sandboxComputeUsd =
    billable(counters.sandboxActiveVCpuSeconds, p.containerActiveVCpuSecIncludedMonthly) *
      p.containerActiveVCpuPerSecUsd +
    billable(counters.sandboxMemoryGiBSeconds, p.containerMemoryGiBSecIncludedMonthly) *
      p.containerMemoryPerGiBSecUsd +
    billable(counters.sandboxDiskGbSeconds, p.containerDiskGbSecIncludedMonthly) *
      p.containerDiskPerGbSecUsd;

  const durableObjectsUsd =
    (billable(counters.doRequests, p.doRequestsIncludedMonthly) / 1_000_000) *
      p.doRequestsPerMillionUsd +
    (billable(counters.doDurationGbSec, p.doDurationGbSecIncludedMonthly) / 1_000_000) *
      p.doDurationPerMillionGbSecUsd +
    (billable(counters.doSqliteRowsWritten, p.doSqliteRowsWrittenIncludedMonthly) / 1_000_000) *
      p.doSqliteRowsWrittenPerMillionUsd +
    (billable(counters.doSqliteRowsRead, p.doSqliteRowsReadIncludedMonthly) / 1_000_000) *
      p.doSqliteRowsReadPerMillionUsd;

  const r2Gb = counters.r2StorageBytes / (1024 * 1024 * 1024);
  const r2StorageAndOpsUsd =
    r2Gb * p.r2StoragePerGbMonthUsd +
    (counters.r2ClassAOps / 1_000_000) * p.r2ClassAPerMillionUsd +
    (counters.r2ClassBOps / 1_000_000) * p.r2ClassBPerMillionUsd;

  const workersComputeUsd =
    (billable(counters.workerRequests, p.workersRequestsIncludedMonthly) / 1_000_000) *
    p.workersRequestsPerMillionUsd;

  const marginalHourlyActiveSandboxUsd =
    3600 *
    (profile.vCpu * p.containerActiveVCpuPerSecUsd +
      profile.memoryGiB * p.containerMemoryPerGiBSecUsd +
      profile.diskGb * p.containerDiskPerGbSecUsd);

  const cloudflareInfraUsd =
    sandboxComputeUsd +
    durableObjectsUsd +
    r2StorageAndOpsUsd +
    workersComputeUsd;

  const totalVariableUsd = workersAiInferenceUsd + cloudflareInfraUsd;

  return {
    source: "estimate",
    disclaimer:
      "Estimated from tracked Workers AI token/prefix-cache counters and Cloudflare sandbox/DO/R2 counters at 2026 published list prices; excludes base $5/mo Workers Paid subscription and does not replace authoritative Cloudflare billing invoices.",
    periodKey: counters.periodKey,
    workersAiInferenceUsd: roundUsd(workersAiInferenceUsd),
    sandboxComputeUsd: roundUsd(sandboxComputeUsd),
    durableObjectsUsd: roundUsd(durableObjectsUsd),
    r2StorageAndOpsUsd: roundUsd(r2StorageAndOpsUsd),
    workersComputeUsd: roundUsd(workersComputeUsd),
    cloudflareInfraUsd: roundUsd(cloudflareInfraUsd),
    totalVariableUsd: roundUsd(totalVariableUsd),
    marginalHourlyActiveSandboxUsd: roundUsd(marginalHourlyActiveSandboxUsd),
    idleHourlyCostUsd: 0,
  };
}

export type QuotaDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code:
        | "CONCURRENCY_LIMIT_REACHED"
        | "MONTHLY_BUDGET_EXCEEDED"
        | "RUN_TOKEN_BUDGET_EXCEEDED"
        | "MAX_STEPS_EXCEEDED";
      readonly message: string;
    };

export function checkComputeQuota(params: {
  activeSandboxes: number;
  maxConcurrentSandboxes: number;
  estimatedMonthlyUsd: number;
  monthlyBudgetUsd: number;
}): QuotaDecision {
  if (params.activeSandboxes >= params.maxConcurrentSandboxes) {
    return {
      allowed: false,
      code: "CONCURRENCY_LIMIT_REACHED",
      message: `Active sandbox limit reached (${params.activeSandboxes}/${params.maxConcurrentSandboxes}). Sleep an idle sandbox or raise your concurrency limit in Settings.`,
    };
  }
  if (params.estimatedMonthlyUsd >= params.monthlyBudgetUsd) {
    return {
      allowed: false,
      code: "MONTHLY_BUDGET_EXCEEDED",
      message: `Estimated monthly spend ($${params.estimatedMonthlyUsd.toFixed(2)}) has reached your $${params.monthlyBudgetUsd.toFixed(2)} budget cap.`,
    };
  }
  return { allowed: true };
}

/**
 * Enforced strictly outside the Workers AI agent loop before EVERY inference step
 * so agents can never bypass monthly spend caps, per-run token budgets, or step bounds.
 */
export function checkInferenceQuota(params: {
  estimatedMonthlyUsd: number;
  monthlyBudgetUsd: number;
  runTokensUsed: number;
  maxTotalTokensPerRun: number;
  stepIndex: number;
  maxStepsPerRun: number;
}): QuotaDecision {
  if (params.estimatedMonthlyUsd >= params.monthlyBudgetUsd) {
    return {
      allowed: false,
      code: "MONTHLY_BUDGET_EXCEEDED",
      message: `Estimated monthly spend ($${params.estimatedMonthlyUsd.toFixed(2)}) has reached your $${params.monthlyBudgetUsd.toFixed(2)} budget cap.`,
    };
  }
  if (params.stepIndex >= params.maxStepsPerRun) {
    return {
      allowed: false,
      code: "MAX_STEPS_EXCEEDED",
      message: `Agent run reached the maximum ${params.maxStepsPerRun} bounded steps. Send a follow-up message to continue.`,
    };
  }
  if (params.runTokensUsed >= params.maxTotalTokensPerRun) {
    return {
      allowed: false,
      code: "RUN_TOKEN_BUDGET_EXCEEDED",
      message: `Agent run reached the ${params.maxTotalTokensPerRun.toLocaleString()} token budget. Send a follow-up message to continue.`,
    };
  }
  return { allowed: true };
}

export function roundUsd(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** Upper bound on one agent run's inference cost, reserved before the run starts. */
export function estimateRunReservationUsd(maxTokens: number, model?: string): number {
  if (parseEndpointModelRef(model)) return 0;
  // A run may fall back to another model when its own is out of capacity: reserve for the priciest.
  const perToken = Math.max(
    ...workersAiModelChain(resolveWorkersAiModelSpec(model).id).map((id) => {
      const spec = resolveWorkersAiModelSpec(id);
      return Math.max(spec.inputUsdPerMillion, spec.outputUsdPerMillion);
    }),
  );
  return roundUsd((Math.max(0, maxTokens) / 1_000_000) * perToken);
}

/** Managed-cloud container cost for `seconds` of active execution (list price, no free allowance). */
export function estimateSandboxSecondsUsd(
  seconds: number,
  profile: ContainerProfile = CONTAINER_PROFILES.basic,
): number {
  const p = CLOUDFLARE_PRICING_2026;
  const s = Math.max(0, seconds);
  return (
    s *
    (profile.vCpu * p.containerActiveVCpuPerSecUsd +
      profile.memoryGiB * p.containerMemoryPerGiBSecUsd +
      profile.diskGb * p.containerDiskPerGbSecUsd)
  );
}

/** Estimated Cloudflare R2 storage & operations cost (no free allowance). */
export function estimateR2UsageUsd(storageBytes: number, classAOps: number, classBOps = 0): number {
  const p = CLOUDFLARE_PRICING_2026;
  const gb = Math.max(0, storageBytes) / (1024 * 1024 * 1024);
  return (
    gb * p.r2StoragePerGbMonthUsd +
    (Math.max(0, classAOps) / 1_000_000) * p.r2ClassAPerMillionUsd +
    (Math.max(0, classBOps) / 1_000_000) * p.r2ClassBPerMillionUsd
  );
}

/** Per-thread cost breakdown combining Workers AI inference, cloud sandbox time, and R2 checkpoints. */
export function estimateThreadCostBreakdown(params: {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  model?: string;
  estimatedAiUsd?: number;
  sandboxActiveSeconds?: number;
  r2StorageBytes?: number;
  r2Ops?: number;
}): {
  readonly aiUsd: number;
  readonly sandboxUsd: number;
  readonly r2Usd: number;
  readonly totalUsd: number;
} {
  const rawAiUsd =
    params.estimatedAiUsd !== undefined && params.estimatedAiUsd > 0
      ? params.estimatedAiUsd
      : estimateWorkersAiInferenceUsd({
          model: params.model,
          inputTokens: params.inputTokens,
          cachedInputTokens: params.cachedInputTokens,
          outputTokens: params.outputTokens,
        });
  const rawSandboxUsd = estimateSandboxSecondsUsd(params.sandboxActiveSeconds ?? 0);
  const rawR2Usd = estimateR2UsageUsd(params.r2StorageBytes ?? 0, params.r2Ops ?? 0, 0);
  const aiUsd = roundUsd(rawAiUsd);
  const sandboxUsd = roundUsd(rawSandboxUsd);
  const r2Usd = roundUsd(rawR2Usd);
  return {
    aiUsd,
    sandboxUsd,
    r2Usd,
    totalUsd: roundUsd(rawAiUsd + rawSandboxUsd + rawR2Usd),
  };
}

/** Formats USD consistently across the usage button, thread pill, and breakdown drawers. */
export function formatUsd(usd: number, opts?: { compact?: boolean; decimals?: number }): string {
  const safe = Math.max(0, Number.isFinite(usd) ? usd : 0);
  if (opts?.decimals !== undefined) {
    return `$${safe.toFixed(opts.decimals)}`;
  }
  if (opts?.compact) {
    if (safe === 0 || safe >= 0.01) return `$${safe.toFixed(2)}`;
    return `$${safe.toFixed(4)}`;
  }
  return `$${safe.toFixed(4)}`;
}

export function formatCompactTokens(tokens: number): string {
  const n = Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0));
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

export function formatDurationSeconds(seconds: number): string {
  const s = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS > 0 && m < 10 ? `${m}m ${remS}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

export function formatBytes(bytes: number): string {
  const b = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (b < 1024) return `${Math.round(b)} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(b >= 100 * 1024 ? 0 : 1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(b >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
