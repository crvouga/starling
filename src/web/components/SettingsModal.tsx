import { useEffect, useState } from "react";
import { Button, Drawer, Input, Separator, Tabs } from "@heroui/react";
import {
  ChevronRight,
  Cpu,
  Database,
  GitBranch,
  LogOut,
  Monitor,
  Moon,
  ShieldAlert,
  Sun,
} from "lucide-react";
import { DEFAULT_WORKERS_AI_MODEL } from "../../domain/ai-config.ts";
import type { ThemeMode, UserPreferences } from "../../domain/types.ts";
import { REQUIRED_GITHUB_OAUTH_SCOPES } from "../../integrations/clerk/auth.ts";
import { useSyncStatus } from "../../sync/react.tsx";
import type { UserProfile, UserUsageReport } from "../../worker/user-store.ts";
import { api } from "../api.ts";
import { IconButton } from "../ui/icons.tsx";

interface SettingsModalProps {
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly profile: UserProfile;
  readonly authMode: "clerk" | "local_dev" | "unconfigured";
  readonly workersAiModel?: string;
  readonly missingGitHubScopes?: readonly string[];
  readonly githubAuthError?: string | null;
  readonly onUpdatePreferences: (patch: Partial<UserPreferences>) => Promise<void>;
  readonly onThemeChange: (theme: ThemeMode) => void;
  readonly onLogout: () => void;
}

export function SettingsModal(props: SettingsModalProps) {
  const syncStatus = useSyncStatus();
  const [message, setMessage] = useState<string | null>(null);
  const [usage, setUsage] = useState<UserUsageReport | null>(null);
  const [budget, setBudget] = useState(String(props.profile.preferences.monthlyBudgetUsd));
  const [maxSandboxes, setMaxSandboxes] = useState(
    String(props.profile.preferences.maxConcurrentSandboxes),
  );

  useEffect(() => {
    setBudget(String(props.profile.preferences.monthlyBudgetUsd));
    setMaxSandboxes(String(props.profile.preferences.maxConcurrentSandboxes));
  }, [
    props.profile.preferences.monthlyBudgetUsd,
    props.profile.preferences.maxConcurrentSandboxes,
  ]);

  useEffect(() => {
    if (!props.isOpen) return;
    void api.getUsage().then(setUsage).catch(() => {});
  }, [props.isOpen]);

  const handleSaveLimits = async () => {
    setMessage(null);
    try {
      await props.onUpdatePreferences({
        monthlyBudgetUsd: Number(budget) || 25,
        maxConcurrentSandboxes: Number(maxSandboxes) || 2,
      });
      setMessage("Limits updated.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const activeModel = props.workersAiModel || DEFAULT_WORKERS_AI_MODEL;

  const hasGitHubProblem =
    Boolean(props.githubAuthError) || (props.missingGitHubScopes?.length ?? 0) > 0;

  return (
    <Drawer isOpen={props.isOpen} onOpenChange={props.onOpenChange}>
      <Drawer.Backdrop>
        <Drawer.Content placement="right">
          <Drawer.Dialog
            aria-label="Settings"
            className="safe-top flex h-full w-full max-w-md flex-col rounded-none p-0"
          >
            <div className="flex h-14 shrink-0 items-center justify-between border-b border-border/60 pr-2 pl-4 md:h-12">
              <Drawer.Heading className="text-lg font-semibold tracking-tight md:text-[0.9375rem]">
                Settings
              </Drawer.Heading>
              <IconButton
                label="Close settings"
                icon={ChevronRight}
                onPress={() => props.onOpenChange(false)}
              />
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
              {message && (
                <div
                  role="status"
                  className="rounded-xl border border-border bg-surface-secondary px-3 py-2.5 text-sm text-foreground"
                >
                  {message}
                </div>
              )}

              <Tabs defaultSelectedKey="account">
                <Tabs.ListContainer>
                  <Tabs.List aria-label="Settings tabs" className="w-full">
                    <Tabs.Tab id="account" className="min-h-11 flex-1 text-base md:min-h-9 md:text-sm">
                      Account
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="preferences" className="min-h-11 flex-1 text-base md:min-h-9 md:text-sm">
                      Preferences
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="usage" className="min-h-11 flex-1 text-base md:min-h-9 md:text-sm">
                      Usage
                      <Tabs.Indicator />
                    </Tabs.Tab>
                  </Tabs.List>
                </Tabs.ListContainer>

                <Tabs.Panel id="account" className="space-y-3 pt-4">
                  <SettingsCard
                    icon={<GitBranch className="size-5 text-muted" />}
                    title="GitHub"
                    trailing={
                      <span
                        className={`truncate text-sm md:text-xs ${
                          hasGitHubProblem ? "font-medium text-warning" : "text-muted"
                        }`}
                      >
                        {hasGitHubProblem
                          ? "Needs attention"
                          : props.profile.githubConnected
                            ? `@${props.profile.githubLogin ?? props.profile.login}`
                            : "Not authorized"}
                      </span>
                    }
                  >
                    <div className="flex flex-wrap gap-1.5">
                      {REQUIRED_GITHUB_OAUTH_SCOPES.map((scope) => {
                        const missing = props.missingGitHubScopes?.includes(scope);
                        return (
                          <code
                            key={scope}
                            className={`rounded-md px-2 py-1 font-mono text-xs ${
                              missing
                                ? "bg-warning-soft text-warning-soft-foreground"
                                : "bg-default text-muted"
                            }`}
                          >
                            {scope}
                          </code>
                        );
                      })}
                    </div>
                    {hasGitHubProblem && (
                      <div className="flex items-start gap-2.5 rounded-xl border border-warning/40 bg-warning-soft/40 p-3 text-sm text-foreground">
                        <ShieldAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
                        <p>
                          {props.githubAuthError ??
                            `Missing scope(s): ${props.missingGitHubScopes?.join(", ")}.`}{" "}
                          <span className="text-muted">Sign out and back in to re-authorize.</span>
                        </p>
                      </div>
                    )}
                  </SettingsCard>

                  <SettingsCard
                    icon={<Cpu className="size-5 text-muted" />}
                    title="Workers AI"
                    trailing={<span className="text-sm text-muted md:text-xs">Ready</span>}
                  >
                    <code className="block truncate rounded-md bg-default px-2 py-1 font-mono text-xs text-foreground">
                      {activeModel}
                    </code>
                    <span className="inline-flex items-center gap-1.5 text-sm text-muted md:text-xs">
                      <Database aria-hidden="true" className="size-4" />
                      <span>
                        {syncStatus.storageBackend} · rev {syncStatus.lastRev}
                      </span>
                    </span>
                  </SettingsCard>
                </Tabs.Panel>

                <Tabs.Panel id="preferences" className="space-y-4 pt-4">
                  <div className="space-y-2">
                    <span className="text-sm font-medium text-muted">Appearance</span>
                    <div role="group" aria-label="Appearance" className="grid grid-cols-3 gap-2">
                      {(
                        [
                          { id: "system", label: "System", icon: Monitor },
                          { id: "light", label: "Light", icon: Sun },
                          { id: "dark", label: "Dark", icon: Moon },
                        ] as const
                      ).map(({ id, label, icon: Icon }) => {
                        const selected = props.profile.preferences.theme === id;
                        return (
                          <Button
                            key={id}
                            size="lg"
                            variant="secondary"
                            fullWidth
                            aria-pressed={selected}
                            onPress={() => props.onThemeChange(id)}
                            className={`whitespace-nowrap ${
                              selected ? "ring-2 ring-foreground" : "text-muted"
                            }`}
                          >
                            <Icon />
                            <span>{label}</span>
                          </Button>
                        );
                      })}
                    </div>
                  </div>

                  <Separator />

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label htmlFor="monthly-budget" className="text-sm font-medium text-muted">
                        Spend cap (USD)
                      </label>
                      <Input
                        id="monthly-budget"
                        type="number"
                        inputMode="decimal"
                        value={budget}
                        onChange={(e) => setBudget(e.target.value)}
                        fullWidth
                        className="h-12 text-base md:h-10 md:text-sm"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="max-sandboxes" className="text-sm font-medium text-muted">
                        Max sandboxes
                      </label>
                      <Input
                        id="max-sandboxes"
                        type="number"
                        inputMode="numeric"
                        value={maxSandboxes}
                        onChange={(e) => setMaxSandboxes(e.target.value)}
                        fullWidth
                        className="h-12 text-base md:h-10 md:text-sm"
                      />
                    </div>
                  </div>
                  <Button
                    size="lg"
                    variant="primary"
                    onPress={() => void handleSaveLimits()}
                    className="btn-solid"
                  >
                    Save
                  </Button>
                </Tabs.Panel>

                <Tabs.Panel id="usage" className="space-y-3 pt-4">
                  {usage ? (
                    <>
                      <SpendMeter spent={usage.cost.totalVariableUsd} cap={usage.monthlyBudgetUsd} />
                      <div className="grid grid-cols-2 gap-2">
                        <Stat
                          label="Inference"
                          value={`$${usage.cost.workersAiInferenceUsd.toFixed(4)}`}
                          detail={`${usage.counters.agentInputTokens.toLocaleString()} in · ${usage.counters.agentOutputTokens.toLocaleString()} out`}
                        />
                        <Stat
                          label="Compute"
                          value={`$${usage.cost.sandboxComputeUsd.toFixed(4)}`}
                          detail={`$${usage.cost.marginalHourlyActiveSandboxUsd.toFixed(4)}/hr active`}
                        />
                        <Stat
                          label="Sandboxes"
                          value={`${usage.activeSandboxes.length} / ${usage.maxConcurrentSandboxes}`}
                          detail={`${Math.round(usage.counters.sandboxActiveSeconds)}s this month`}
                        />
                      </div>
                      <p className="text-xs leading-relaxed text-muted">{usage.cost.disclaimer}</p>
                    </>
                  ) : (
                    <p className="text-sm text-muted">Loading…</p>
                  )}
                </Tabs.Panel>
              </Tabs>
            </div>

            <div className="safe-bottom flex shrink-0 items-center justify-between border-t border-border/60 px-4 py-3">
              <Button
                size="lg"
                variant="ghost"
                onPress={props.onLogout}
                className="whitespace-nowrap text-muted"
              >
                <LogOut />
                <span>Sign out</span>
              </Button>
            </div>
          </Drawer.Dialog>
        </Drawer.Content>
      </Drawer.Backdrop>
    </Drawer>
  );
}

function SettingsCard(props: {
  icon: React.ReactNode;
  title: string;
  trailing?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-3 rounded-2xl border border-border bg-surface-secondary/50 p-4">
      <div className="flex items-center justify-between gap-3">
        <span className="inline-flex items-center gap-2.5 text-base font-semibold md:text-sm">
          {props.icon}
          <span>{props.title}</span>
        </span>
        {props.trailing}
      </div>
      {props.children}
    </section>
  );
}

function Stat(props: { label: string; value: string; detail: string }) {
  return (
    <div className="space-y-0.5 rounded-2xl border border-border bg-surface-secondary/50 p-4">
      <div className="text-sm text-muted md:text-xs">{props.label}</div>
      <div className="text-xl font-semibold tabular-nums">{props.value}</div>
      <div className="text-xs text-muted">{props.detail}</div>
    </div>
  );
}

/** Spend against the monthly cap. Neutral until the cap is close — then it asks for attention. */
function SpendMeter(props: { spent: number; cap: number }) {
  const ratio = props.cap > 0 ? Math.min(props.spent / props.cap, 1) : 0;
  const near = ratio >= 0.8;
  return (
    <div className="space-y-3 rounded-2xl border border-border bg-surface-secondary/50 p-4">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-sm text-muted md:text-xs">Spend</span>
        <span className="text-sm text-muted tabular-nums md:text-xs">of ${props.cap.toFixed(2)}</span>
      </div>
      <div className="text-2xl font-semibold tabular-nums">${props.spent.toFixed(4)}</div>
      <div
        role="meter"
        aria-label="Spend against monthly cap"
        aria-valuemin={0}
        aria-valuemax={props.cap}
        aria-valuenow={Math.min(props.spent, props.cap)}
        className="h-1.5 overflow-hidden rounded-full bg-default"
      >
        <div
          className={`h-full rounded-full ${near ? "bg-warning" : "bg-foreground/70"}`}
          style={{ width: `${Math.round(ratio * 100)}%` }}
        />
      </div>
    </div>
  );
}
