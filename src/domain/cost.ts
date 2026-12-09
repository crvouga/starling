/**
 * Current 2026 Cloudflare published list pricing constants.
 * All computed figures are explicitly tagged as estimates (`source: "estimate"`)
 * and must be distinguished from authoritative Cloudflare billing API invoices.
 */
export const CLOUDFLARE_PRICING_2026 = {
  effectiveDate: "2026-12",
  workersPaidBaseMonthlyUsd: 5.0,
  workersRequestsIncludedMonthly: 10_000_000,
  workersRequestsPerMillionUsd: 0.3,
  workersCpuMsIncludedMonthly: 30_000_000,
  workersCpuMsPerMillionUsd: 0.02,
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
  r2StoragePerGbMonthUsd: 0.015, // Note: Cloudflare announced 2027 adjustment to $0.0185/GB-mo.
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
  readonly r2StorageBytes: number;
  readonly r2ClassAOps: number;
  readonly r2ClassBOps: number;
  readonly agentInputTokens: number;
  readonly agentOutputTokens: number;
}

export interface CostBreakdown {
  readonly source: "estimate";
  readonly disclaimer: string;
  readonly periodKey: string;
  readonly sandboxComputeUsd: number;
  readonly durableObjectsUsd: number;
  readonly r2StorageAndOpsUsd: number;
  readonly workersComputeUsd: number;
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
    r2StorageBytes: 0,
    r2ClassAOps: 0,
    r2ClassBOps: 0,
    agentInputTokens: 0,
    agentOutputTokens: 0,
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

export function estimateMonthlyCost(
  counters: UsageCounters,
  profile: ContainerProfile = CONTAINER_PROFILES.basic,
  includePlatformFreeAllowances = false,
): CostBreakdown {
  const p = CLOUDFLARE_PRICING_2026;
  const billable = (used: number, included: number) =>
    includePlatformFreeAllowances ? Math.max(0, used - included) : used;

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

  const totalVariableUsd =
    sandboxComputeUsd + durableObjectsUsd + r2StorageAndOpsUsd + workersComputeUsd;

  return {
    source: "estimate",
    disclaimer:
      "Estimated from tracked usage counters and 2026 Cloudflare published list prices; excludes base $5/mo Workers Paid subscription and does not replace authoritative Cloudflare billing invoices.",
    periodKey: counters.periodKey,
    sandboxComputeUsd: roundUsd(sandboxComputeUsd),
    durableObjectsUsd: roundUsd(durableObjectsUsd),
    r2StorageAndOpsUsd: roundUsd(r2StorageAndOpsUsd),
    workersComputeUsd: roundUsd(workersComputeUsd),
    totalVariableUsd: roundUsd(totalVariableUsd),
    marginalHourlyActiveSandboxUsd: roundUsd(marginalHourlyActiveSandboxUsd),
    idleHourlyCostUsd: 0,
  };
}

export type QuotaDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: "CONCURRENCY_LIMIT_REACHED" | "MONTHLY_BUDGET_EXCEEDED";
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

export type SubscriptionExhaustionDecision =
  | { readonly action: "pause_and_notify"; readonly reason: string }
  | { readonly action: "allow_inference" };

/**
 * Hard product invariant (Section 15):
 * Never silently incur paid API inference charges when a ChatGPT subscription allowance is exhausted.
 */
export function evaluateSubscriptionAllowance(params: {
  authMode: "openai_siwc" | "openai_api_key";
  subscriptionRemainingPct: number | null;
  hasApiKeyConfigured: boolean;
}): SubscriptionExhaustionDecision {
  if (
    params.authMode === "openai_siwc" &&
    params.subscriptionRemainingPct !== null &&
    params.subscriptionRemainingPct <= 0
  ) {
    return {
      action: "pause_and_notify",
      reason:
        "Your ChatGPT subscription allowance is exhausted. Execution paused rather than silently switching to paid OpenAI API billing.",
    };
  }
  return { action: "allow_inference" };
}

function roundUsd(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
