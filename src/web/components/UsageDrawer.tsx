import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, Chip, Drawer, Input, Separator } from "@heroui/react";
import {
  Activity,
  ChevronRight,
  Cpu,
  Database,
  Gauge,
  Globe,
  HardDrive,
  Laptop,
  MessageSquare,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  DEFAULT_MONTHLY_BUDGET_USD,
  estimateSandboxSecondsUsd,
  formatBytes,
  formatCompactTokens,
  formatDurationSeconds,
  formatUsd,
  MAX_MONTHLY_BUDGET_USD,
  MIN_MONTHLY_BUDGET_USD,
  roundUsd,
} from "../../domain/cost.ts";
import type { UserPreferences, UserProfile } from "../../domain/types.ts";
import {
  getAllSandboxes,
  getThreads,
  getUsageSummary,
  type SandboxUsageView,
  type ThreadsBySectionResult,
} from "../../sync/queries.ts";
import { useQuery } from "../../sync/react.tsx";
import type { UserUsageReport } from "../../worker/user-store.ts";
import { api } from "../api.ts";
import { IconButton } from "../ui/icons.tsx";

const NO_PARAMS: Record<string, never> = {};
const NO_SANDBOXES: SandboxUsageView[] = [];
const EMPTY_THREADS: ThreadsBySectionResult = {
  attention: [],
  working: [],
  snoozed: [],
  settled: [],
  total: 0,
};

interface UsageOverviewProps {
  readonly isActive: boolean;
  readonly profile: UserProfile;
  readonly onUpdatePreferences?: (patch: Partial<UserPreferences>) => Promise<void>;
  readonly onSelectThread?: (threadId: string) => void;
}

export function UsageOverview(props: UsageOverviewProps) {
  const syncedSummary = useQuery(getUsageSummary, NO_PARAMS, null);
  const syncedSandboxes = useQuery(getAllSandboxes, NO_PARAMS, NO_SANDBOXES);
  const syncedThreads = useQuery(getThreads, NO_PARAMS, EMPTY_THREADS);

  const [report, setReport] = useState<UserUsageReport | null>(null);
  const [budgetInput, setBudgetInput] = useState(String(props.profile.preferences.monthlyBudgetUsd));
  const [maxSandboxesInput, setMaxSandboxesInput] = useState(
    String(props.profile.preferences.maxConcurrentSandboxes),
  );
  const [saving, setSaving] = useState(false);
  const [limitMessage, setLimitMessage] = useState<{ tone: "error" | "ok"; text: string } | null>(
    null,
  );

  useEffect(() => {
    setBudgetInput(String(props.profile.preferences.monthlyBudgetUsd));
    setMaxSandboxesInput(String(props.profile.preferences.maxConcurrentSandboxes));
  }, [
    props.profile.preferences.monthlyBudgetUsd,
    props.profile.preferences.maxConcurrentSandboxes,
  ]);

  useEffect(() => {
    if (!props.isActive) return;
    let cancelled = false;
    void api
      .getUsage()
      .then((next) => {
        if (!cancelled) setReport(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [props.isActive, syncedSummary?.updatedAtMs]);

  const effective = useMemo(() => {
    if (syncedSummary && syncedSummary.updatedAtMs > 0) {
      return {
        periodKey: syncedSummary.periodKey,
        counters: syncedSummary.counters,
        cost: syncedSummary.cost,
        models: syncedSummary.models,
        reservedUsd: syncedSummary.reservedUsd,
        committedUsd: syncedSummary.committedUsd,
        remainingBudgetUsd: syncedSummary.remainingBudgetUsd,
        budgetUtilizationPct: syncedSummary.budgetUtilizationPct,
        budgetStatus: syncedSummary.budgetStatus,
        monthlyBudgetUsd: syncedSummary.monthlyBudgetUsd,
        maxMonthlyBudgetUsd: syncedSummary.maxMonthlyBudgetUsd,
        activeCloudSandboxes: syncedSummary.activeCloudSandboxes,
        activeOwnMachineSandboxes: syncedSummary.activeOwnMachineSandboxes,
        maxConcurrentSandboxes: syncedSummary.maxConcurrentSandboxes,
        inactivityTimeoutMs: syncedSummary.inactivityTimeoutMs,
        limits: syncedSummary.limits,
      };
    }
    if (report) {
      return {
        periodKey: report.counters.periodKey,
        counters: report.counters,
        cost: report.cost,
        models: report.models,
        reservedUsd: report.reservedUsd,
        committedUsd: report.committedUsd,
        remainingBudgetUsd: report.remainingBudgetUsd,
        budgetUtilizationPct: report.budgetUtilizationPct,
        budgetStatus: report.budgetStatus,
        monthlyBudgetUsd: report.monthlyBudgetUsd,
        maxMonthlyBudgetUsd: report.maxMonthlyBudgetUsd,
        activeCloudSandboxes: report.activeCloudSandboxes,
        activeOwnMachineSandboxes: report.activeOwnMachineSandboxes,
        maxConcurrentSandboxes: report.maxConcurrentSandboxes,
        inactivityTimeoutMs: report.limits.inactivityTimeoutMs,
        limits: report.limits,
      };
    }
    return syncedSummary;
  }, [report, syncedSummary]);

  const liveSecondsBySandbox = useMemo(() => {
    const map = new Map<string, number>();
    for (const sbx of report?.sandboxes ?? []) {
      if (sbx.liveCloudSeconds > 0) map.set(sbx.sandboxId, sbx.liveCloudSeconds);
    }
    return map;
  }, [report?.sandboxes]);

  const sandboxesList = useMemo(() => {
    if (syncedSandboxes.length > 0) {
      return syncedSandboxes.map((s) => {
        const liveCloudSeconds = liveSecondsBySandbox.get(s.id) ?? 0;
        return {
          sandboxId: s.id,
          threadId: s.threadId,
          threadTitle: s.threadTitle,
          status: s.status,
          computeKind: s.computeKind,
          cloudActiveSeconds: s.cloudActiveSeconds,
          liveCloudSeconds,
          machineActiveSeconds: s.machineActiveSeconds,
          checkpointBytes: s.checkpointBytes,
          r2Ops: s.r2Ops,
          estimatedUsd: roundUsd(s.estimatedUsd + estimateSandboxSecondsUsd(liveCloudSeconds)),
        };
      });
    }
    return (report?.sandboxes ?? []).map((s) => ({ ...s }));
  }, [liveSecondsBySandbox, report?.sandboxes, syncedSandboxes]);

  const totalLiveCloudSeconds = useMemo(
    () => sandboxesList.reduce((acc, s) => acc + s.liveCloudSeconds, 0),
    [sandboxesList],
  );

  const threadsList = useMemo(() => {
    const allSynced = [
      ...syncedThreads.attention,
      ...syncedThreads.working,
      ...syncedThreads.snoozed,
      ...syncedThreads.settled,
    ];
    if (allSynced.length > 0) {
      return [...allSynced]
        .sort((a, b) => b.usage.totalUsd - a.usage.totalUsd || b.updatedAtMs - a.updatedAtMs)
        .map((t) => ({
          threadId: t.id,
          title: t.title,
          model: t.model ?? "Default model",
          section: t.section,
          usage: t.usage,
        }));
    }
    return (report?.threads ?? []).map((t) => ({ ...t }));
  }, [report?.threads, syncedThreads]);

  if (!effective) {
    return <p className="py-4 text-sm text-muted">Loading usage and limits…</p>;
  }

  const maxCapUsd = effective.maxMonthlyBudgetUsd || MAX_MONTHLY_BUDGET_USD;
  const barRatio =
    effective.monthlyBudgetUsd > 0
      ? Math.min(effective.committedUsd / effective.monthlyBudgetUsd, 1)
      : 0;
  const barTone =
    effective.budgetStatus === "exceeded"
      ? "bg-danger"
      : effective.budgetStatus === "warning"
        ? "bg-warning"
        : "bg-foreground/80";

  const handleSaveLimits = async () => {
    if (!props.onUpdatePreferences) return;
    setLimitMessage(null);
    const parsedBudget = Number(budgetInput);
    if (!Number.isFinite(parsedBudget) || parsedBudget < MIN_MONTHLY_BUDGET_USD || parsedBudget > maxCapUsd) {
      setLimitMessage({
        tone: "error",
        text: `Monthly budget must be between $${MIN_MONTHLY_BUDGET_USD.toFixed(2)} and $${maxCapUsd.toFixed(2)}.`,
      });
      return;
    }
    const parsedSandboxes = Number(maxSandboxesInput);
    if (!Number.isInteger(parsedSandboxes) || parsedSandboxes < 1 || parsedSandboxes > 10) {
      setLimitMessage({
        tone: "error",
        text: "Max concurrent cloud sandboxes must be a whole number from 1 to 10.",
      });
      return;
    }
    setSaving(true);
    try {
      await props.onUpdatePreferences({
        monthlyBudgetUsd: parsedBudget || DEFAULT_MONTHLY_BUDGET_USD,
        maxConcurrentSandboxes: parsedSandboxes,
      });
      setLimitMessage({ tone: "ok", text: "Budget and concurrency limits saved." });
      void api
        .getUsage()
        .then(setReport)
        .catch(() => {});
    } catch (err) {
      setLimitMessage({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSaving(false);
    }
  };

  const idleMinutes = Math.max(1, Math.round(effective.inactivityTimeoutMs / 60_000));

  return (
    <div className="space-y-4">
      {/* 1. Monthly Budget & Hard Platform Cap */}
      <section
        data-testid="usage-budget-card"
        className="space-y-3 rounded-2xl border border-border bg-surface-secondary/50 p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Gauge className="size-4 text-muted" aria-hidden="true" />
            <span className="text-sm font-semibold text-foreground">
              Monthly budget ({effective.periodKey})
            </span>
          </div>
          <Chip size="sm" variant="soft" color="default" className="font-medium tabular-nums">
            Platform max: {formatUsd(maxCapUsd, { decimals: 2 })} / mo
          </Chip>
        </div>

        <div className="flex items-baseline justify-between gap-2">
          <span className="text-2xl font-semibold tracking-tight tabular-nums text-foreground">
            {formatUsd(effective.committedUsd, { compact: true })}
          </span>
          <span className="text-xs font-medium tabular-nums text-muted">
            of {formatUsd(effective.monthlyBudgetUsd, { decimals: 2 })} cap ·{" "}
            {formatUsd(effective.remainingBudgetUsd, { compact: true })} left
          </span>
        </div>

        <div
          aria-label={`Monthly budget used: ${effective.budgetUtilizationPct}%`}
          className="h-2 w-full overflow-hidden rounded-full bg-default"
        >
          <div
            className={`h-full rounded-full transition-all duration-300 ${barTone}`}
            style={{ width: `${Math.round(barRatio * 100)}%` }}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
          <span>
            {effective.budgetUtilizationPct}% used · Metered:{" "}
            {formatUsd(effective.cost.totalVariableUsd)}
          </span>
          {effective.reservedUsd > 0 && (
            <span className="tabular-nums">
              {formatUsd(effective.reservedUsd)} reserved by active work
            </span>
          )}
        </div>

        {effective.budgetStatus === "exceeded" && (
          <div className="rounded-xl border border-danger/30 bg-danger-soft/30 px-3 py-2 text-xs text-danger">
            Monthly spend cap reached. New agent inference runs and cloud sandboxes are paused until
            next month or until the cap is raised (up to {formatUsd(maxCapUsd, { decimals: 2 })}).
          </div>
        )}
        {effective.budgetStatus === "warning" && (
          <div className="rounded-xl border border-warning/30 bg-warning-soft/30 px-3 py-2 text-xs text-warning">
            Approaching your monthly spend cap ({effective.budgetUtilizationPct}% committed).
          </div>
        )}

        {props.onUpdatePreferences && (
          <>
            <Separator />
            <div className="space-y-3 pt-1">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="usage-budget-cap" className="text-xs font-medium text-muted">
                    Monthly cap (USD, max {formatUsd(maxCapUsd, { decimals: 2 })})
                  </label>
                  <Input
                    id="usage-budget-cap"
                    data-testid="usage-budget-cap-input"
                    type="number"
                    inputMode="decimal"
                    min={MIN_MONTHLY_BUDGET_USD}
                    max={maxCapUsd}
                    step="0.5"
                    value={budgetInput}
                    onChange={(e) => setBudgetInput(e.target.value)}
                    fullWidth
                    className="h-10 text-sm"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="usage-max-sandboxes" className="text-xs font-medium text-muted">
                    Max cloud sandboxes
                  </label>
                  <Input
                    id="usage-max-sandboxes"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={10}
                    value={maxSandboxesInput}
                    onChange={(e) => setMaxSandboxesInput(e.target.value)}
                    fullWidth
                    className="h-10 text-sm"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted">
                  Hard limit: ${MIN_MONTHLY_BUDGET_USD.toFixed(2)}–${maxCapUsd.toFixed(2)}/month
                </span>
                <Button
                  size="sm"
                  variant="primary"
                  isDisabled={saving}
                  onPress={() => void handleSaveLimits()}
                  className="btn-solid"
                >
                  Save limits
                </Button>
              </div>
              {limitMessage && (
                <p
                  role="status"
                  className={`text-xs ${
                    limitMessage.tone === "error" ? "text-danger" : "text-foreground"
                  }`}
                >
                  {limitMessage.text}
                </p>
              )}
            </div>
          </>
        )}
      </section>

      {/* 2. Runtime & Guardrail Limits Strip */}
      <section className="grid grid-cols-2 gap-2 rounded-2xl border border-border bg-surface-secondary/50 p-3 text-xs">
        <div className="space-y-0.5">
          <div className="flex items-center gap-1.5 text-muted">
            <ShieldCheck className="size-3.5" aria-hidden="true" />
            <span>Hard budget max</span>
          </div>
          <div className="font-semibold tabular-nums text-foreground">
            {formatUsd(maxCapUsd, { decimals: 2 })}/mo
          </div>
        </div>
        <div className="space-y-0.5">
          <div className="flex items-center gap-1.5 text-muted">
            <Cpu className="size-3.5" aria-hidden="true" />
            <span>Cloud sandboxes</span>
          </div>
          <div className="font-semibold tabular-nums text-foreground">
            {effective.activeCloudSandboxes} / {effective.maxConcurrentSandboxes} active
          </div>
        </div>
        <div className="space-y-0.5">
          <div className="flex items-center gap-1.5 text-muted">
            <Sparkles className="size-3.5" aria-hidden="true" />
            <span>Agent run limits</span>
          </div>
          <div className="font-semibold tabular-nums text-foreground">
            {effective.limits.maxStepsPerRun} steps ·{" "}
            {formatCompactTokens(effective.limits.maxTotalTokensPerRun)} tok ·{" "}
            {formatCompactTokens(effective.limits.maxOutputTokensPerStep)} out
          </div>
        </div>
        <div className="space-y-0.5">
          <div className="flex items-center gap-1.5 text-muted">
            <Activity className="size-3.5" aria-hidden="true" />
            <span>Idle sleep</span>
          </div>
          <div className="font-semibold tabular-nums text-foreground">{idleMinutes}m timeout</div>
        </div>
      </section>

      {/* 3. Cloudflare & Agents Cost Breakdown */}
      <section
        data-testid="usage-cloudflare-breakdown"
        className="space-y-2 rounded-2xl border border-border bg-surface-secondary/50 p-4"
      >
        <h3 className="text-xs font-semibold tracking-wider text-muted uppercase">
          Cloudflare &amp; Agents Usage
        </h3>
        <div className="divide-y divide-border/60">
          <UsageRow
            icon={<Sparkles className="size-4 text-muted" aria-hidden="true" />}
            label="Workers AI (Agents & Models)"
            detail={`${effective.counters.agentRuns} runs · ${effective.counters.agentSteps} steps · ${formatCompactTokens(effective.counters.agentInputTokens)} in (${formatCompactTokens(effective.counters.agentCachedInputTokens)} cached) · ${formatCompactTokens(effective.counters.agentOutputTokens)} out`}
            value={formatUsd(effective.cost.workersAiInferenceUsd)}
          />
          <UsageRow
            icon={<Cpu className="size-4 text-muted" aria-hidden="true" />}
            label="Cloudflare Sandboxes"
            detail={`${formatDurationSeconds(effective.counters.sandboxActiveSeconds + totalLiveCloudSeconds)} active (${formatUsd(effective.cost.marginalHourlyActiveSandboxUsd)}/hr active · $0/hr idle)`}
            value={formatUsd(effective.cost.sandboxComputeUsd)}
          />
          <UsageRow
            icon={<HardDrive className="size-4 text-muted" aria-hidden="true" />}
            label="R2 Checkpoints & Storage"
            detail={`${formatBytes(effective.counters.r2StorageBytes)} stored · ${effective.counters.r2ClassAOps.toLocaleString()} writes · ${effective.counters.r2ClassBOps.toLocaleString()} reads`}
            value={formatUsd(effective.cost.r2StorageAndOpsUsd)}
          />
          <UsageRow
            icon={<Database className="size-4 text-muted" aria-hidden="true" />}
            label="Durable Objects & SQLite"
            detail={`${effective.counters.doRequests.toLocaleString()} reqs · ${effective.counters.doSqliteRowsWritten.toLocaleString()} written · ${effective.counters.doSqliteRowsRead.toLocaleString()} read`}
            value={formatUsd(effective.cost.durableObjectsUsd)}
          />
          <UsageRow
            icon={<Globe className="size-4 text-muted" aria-hidden="true" />}
            label="Cloudflare Workers"
            detail={`${effective.counters.workerRequests.toLocaleString()} requests`}
            value={formatUsd(effective.cost.workersComputeUsd)}
          />
          <UsageRow
            icon={<Laptop className="size-4 text-muted" aria-hidden="true" />}
            label="Own Machines ($0.00)"
            detail={`${effective.activeOwnMachineSandboxes} active · ${formatDurationSeconds(effective.counters.ownMachineSandboxSeconds)} run time`}
            value="$0.00"
          />
        </div>
      </section>

      {/* 4. Models Metered */}
      <section
        data-testid="usage-models-list"
        className="space-y-2 rounded-2xl border border-border bg-surface-secondary/50 p-4"
      >
        <h3 className="text-xs font-semibold tracking-wider text-muted uppercase">
          Models Metered
        </h3>
        {effective.models.length === 0 ? (
          <p className="text-xs text-muted">No model inference recorded yet this month.</p>
        ) : (
          <div className="divide-y divide-border/60">
            {effective.models.map((m) => (
              <div key={m.model} className="flex items-start justify-between gap-3 py-2 first:pt-0 last:pb-0">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-foreground">{m.displayName}</div>
                  {m.displayName !== m.model && (
                    <div className="truncate font-mono text-[11px] text-muted">{m.model}</div>
                  )}
                  <div className="text-xs text-muted">
                    {m.runs} runs · {m.steps} steps · {formatCompactTokens(m.inputTokens)} in (
                    {formatCompactTokens(m.cachedInputTokens)} cached) ·{" "}
                    {formatCompactTokens(m.outputTokens)} out
                  </div>
                </div>
                <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                  {formatUsd(m.estimatedUsd)}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 5. Sandboxes Metered */}
      <section
        data-testid="usage-sandboxes-list"
        className="space-y-2 rounded-2xl border border-border bg-surface-secondary/50 p-4"
      >
        <h3 className="text-xs font-semibold tracking-wider text-muted uppercase">
          Sandboxes Metered
        </h3>
        {sandboxesList.length === 0 ? (
          <p className="text-xs text-muted">No sandboxes provisioned yet.</p>
        ) : (
          <div className="divide-y divide-border/60">
            {sandboxesList.map((s) => {
              const duration =
                s.computeKind === "own_machine"
                  ? s.machineActiveSeconds
                  : s.cloudActiveSeconds + s.liveCloudSeconds;
              const rowBody = (
                <>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {s.threadTitle}
                      </span>
                      <span className="shrink-0 text-[11px] text-muted capitalize">{s.status}</span>
                    </div>
                    <div className="text-xs text-muted">
                      {s.computeKind === "own_machine" ? "Own Machine ($0)" : "Cloudflare"} ·{" "}
                      {formatDurationSeconds(duration)} · {formatBytes(s.checkpointBytes)} ·{" "}
                      {s.r2Ops} R2 ops
                    </div>
                  </div>
                  <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                    {s.computeKind === "own_machine" ? "$0.00" : formatUsd(s.estimatedUsd)}
                  </span>
                </>
              );
              return props.onSelectThread ? (
                <button
                  key={s.sandboxId}
                  type="button"
                  onClick={() => props.onSelectThread?.(s.threadId)}
                  className="flex w-full items-start justify-between gap-3 rounded-lg px-1.5 py-2 text-left transition-colors first:pt-1 last:pb-1 hover:bg-default/60"
                >
                  {rowBody}
                </button>
              ) : (
                <div
                  key={s.sandboxId}
                  className="flex items-start justify-between gap-3 py-2 first:pt-0 last:pb-0"
                >
                  {rowBody}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 6. Threads Metered */}
      <section
        data-testid="usage-threads-list"
        className="space-y-2 rounded-2xl border border-border bg-surface-secondary/50 p-4"
      >
        <h3 className="text-xs font-semibold tracking-wider text-muted uppercase">
          Threads Metered
        </h3>
        {threadsList.length === 0 ? (
          <p className="text-xs text-muted">No thread usage recorded yet.</p>
        ) : (
          <div className="divide-y divide-border/60">
            {threadsList.slice(0, 12).map((t) => {
              const totalTok = t.usage.inputTokens + t.usage.outputTokens;
              const rowBody = (
                <>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <MessageSquare className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
                      <span className="truncate text-sm font-medium text-foreground">{t.title}</span>
                    </div>
                    <div className="text-xs text-muted">
                      {t.usage.agentRuns} runs · {formatCompactTokens(totalTok)} tok
                      {t.usage.sandboxActiveSeconds > 0
                        ? ` · ${formatDurationSeconds(t.usage.sandboxActiveSeconds)} sandbox`
                        : ""}
                    </div>
                  </div>
                  <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                    {formatUsd(t.usage.totalUsd)}
                  </span>
                </>
              );
              return props.onSelectThread ? (
                <button
                  key={t.threadId}
                  type="button"
                  onClick={() => props.onSelectThread?.(t.threadId)}
                  className="flex w-full items-start justify-between gap-3 rounded-lg px-1.5 py-2 text-left transition-colors first:pt-1 last:pb-1 hover:bg-default/60"
                >
                  {rowBody}
                </button>
              ) : (
                <div
                  key={t.threadId}
                  className="flex items-start justify-between gap-3 py-2 first:pt-0 last:pb-0"
                >
                  {rowBody}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 7. Estimate disclaimer */}
      <p className="px-1 text-xs leading-relaxed text-muted">{effective.cost.disclaimer}</p>
    </div>
  );
}

function UsageRow(props: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly detail: string;
  readonly value: string;
}) {
  return (
    <div className="flex items-start justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span className="mt-0.5 shrink-0">{props.icon}</span>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-foreground">{props.label}</div>
          <div className="text-xs text-muted">{props.detail}</div>
        </div>
      </div>
      <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
        {props.value}
      </span>
    </div>
  );
}

interface UsageDrawerProps {
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly profile: UserProfile;
  readonly onUpdatePreferences: (patch: Partial<UserPreferences>) => Promise<void>;
  readonly onSelectThread: (threadId: string) => void;
}

export function UsageDrawer(props: UsageDrawerProps) {
  return (
    <Drawer isOpen={props.isOpen} onOpenChange={props.onOpenChange}>
      <Drawer.Backdrop>
        <Drawer.Content placement="right">
          <Drawer.Dialog
            aria-label="Usage and limits"
            className="safe-top flex h-full w-full max-w-md flex-col rounded-none p-0"
          >
            <div className="flex h-14 shrink-0 items-center justify-between border-b border-border/60 pr-2 pl-4 md:h-12">
              <Drawer.Heading className="text-lg font-semibold tracking-tight md:text-[0.9375rem]">
                Usage &amp; Limits
              </Drawer.Heading>
              <IconButton
                label="Close usage and limits"
                icon={ChevronRight}
                onPress={() => props.onOpenChange(false)}
              />
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
              <UsageOverview
                isActive={props.isOpen}
                profile={props.profile}
                onUpdatePreferences={props.onUpdatePreferences}
                onSelectThread={props.onSelectThread}
              />
            </div>
          </Drawer.Dialog>
        </Drawer.Content>
      </Drawer.Backdrop>
    </Drawer>
  );
}
