import { useEffect, useState } from "react";
import { Button, Card, Chip, Input, Modal, Separator, Tabs } from "@heroui/react";
import { Cpu, Database, GitBranch, LogOut, Monitor, Moon, ShieldAlert, Sun } from "lucide-react";
import { DEFAULT_WORKERS_AI_MODEL } from "../../domain/ai-config.ts";
import type { ThemeMode, UserPreferences } from "../../domain/types.ts";
import { REQUIRED_GITHUB_OAUTH_SCOPES } from "../../integrations/clerk/auth.ts";
import { useSyncStatus } from "../../sync/react.tsx";
import type { UserProfile, UserUsageReport } from "../../worker/user-store.ts";
import { api } from "../api.ts";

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

  return (
    <Modal isOpen={props.isOpen} onOpenChange={props.onOpenChange}>
      <Modal.Backdrop>
        <Modal.Container>
          <Modal.Dialog className="max-w-xl">
            <Modal.Header className="flex items-center justify-between">
              <Modal.Heading>Settings &amp; Usage</Modal.Heading>
              <Modal.CloseTrigger />
            </Modal.Header>
            <Modal.Body className="space-y-3">
              {message && (
                <div className="rounded-lg border border-border bg-surface-secondary px-3 py-2 text-xs text-foreground">
                  {message}
                </div>
              )}

              <Tabs defaultSelectedKey="account">
                <Tabs.ListContainer>
                  <Tabs.List aria-label="Settings tabs">
                    <Tabs.Tab id="account">
                      Account
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="preferences">
                      Preferences
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="usage">
                      Usage &amp; Cost
                      <Tabs.Indicator />
                    </Tabs.Tab>
                  </Tabs.List>
                </Tabs.ListContainer>

                <Tabs.Panel id="account" className="pt-3 space-y-3">
                  {/* Unified Clerk + GitHub OAuth Identity */}
                  <Card variant="secondary">
                    <Card.Content className="p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                          <GitBranch className="size-3.5 text-accent" />
                          <span>
                            {props.authMode === "clerk"
                              ? "GitHub (via Clerk)"
                              : "GitHub (Localhost Emulator)"}
                          </span>
                        </span>
                        <Chip
                          size="sm"
                          variant="soft"
                          color={
                            props.githubAuthError || (props.missingGitHubScopes?.length ?? 0) > 0
                              ? "warning"
                              : props.profile.githubConnected
                                ? "success"
                                : "default"
                          }
                        >
                          {props.profile.githubConnected
                            ? `@${props.profile.githubLogin ?? props.profile.login}`
                            : "Not authorized"}
                        </Chip>
                      </div>
                      <p className="text-xs text-muted">
                        Signing in with GitHub authorizes repository discovery, branches, pull
                        requests, issues, and GitHub Actions workflows. OAuth tokens remain
                        server-side in Clerk and are never exposed to the browser or sandboxes.
                      </p>
                      <div className="flex flex-wrap gap-1">
                        {REQUIRED_GITHUB_OAUTH_SCOPES.map((scope) => {
                          const missing = props.missingGitHubScopes?.includes(scope);
                          return (
                            <code
                              key={scope}
                              className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                                missing
                                  ? "bg-warning-soft text-warning-soft-foreground"
                                  : "bg-default/70 text-muted"
                              }`}
                            >
                              {scope}
                            </code>
                          );
                        })}
                      </div>
                      {(props.githubAuthError || (props.missingGitHubScopes?.length ?? 0) > 0) && (
                        <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning-soft/40 p-2 text-[11px] text-foreground">
                          <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />
                          <div className="space-y-1">
                            <p>
                              {props.githubAuthError ??
                                `Missing GitHub scope(s): ${props.missingGitHubScopes?.join(", ")}.`}
                            </p>
                            <p className="text-muted">
                              Sign out and sign in with GitHub again to grant full permissions.
                            </p>
                          </div>
                        </div>
                      )}
                    </Card.Content>
                  </Card>

                  {/* Built-in Cloudflare Workers AI & Local SQLite Replica Status */}
                  <Card variant="secondary">
                    <Card.Content className="p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                          <Cpu className="size-3.5 text-accent" />
                          <span>Cloudflare Workers AI</span>
                        </span>
                        <Chip size="sm" variant="soft" color="success">
                          Built-in · Ready
                        </Chip>
                      </div>
                      <p className="text-xs text-muted">
                        Native inference through Cloudflare Workers AI bindings — no API keys or
                        external AI subscriptions required.
                      </p>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
                        <code className="rounded bg-default/70 px-1.5 py-0.5 font-mono text-foreground">
                          {activeModel}
                        </code>
                        <span className="inline-flex items-center gap-1">
                          <Database className="size-3" />
                          <span>
                            Replica: {syncStatus.storageBackend} · rev {syncStatus.lastRev}
                          </span>
                        </span>
                      </div>
                    </Card.Content>
                  </Card>
                </Tabs.Panel>

                <Tabs.Panel id="preferences" className="pt-3 space-y-3">
                  <div className="space-y-1.5">
                    <span className="text-xs font-semibold">Appearance</span>
                    <div className="flex gap-2">
                      {(
                        [
                          { id: "system", label: "System", icon: Monitor },
                          { id: "light", label: "Light", icon: Sun },
                          { id: "dark", label: "Dark", icon: Moon },
                        ] as const
                      ).map(({ id, label, icon: Icon }) => (
                        <Button
                          key={id}
                          size="sm"
                          variant={props.profile.preferences.theme === id ? "primary" : "secondary"}
                          onPress={() => props.onThemeChange(id)}
                          className="inline-flex items-center gap-1.5 whitespace-nowrap"
                        >
                          <Icon className="size-3.5 shrink-0" />
                          <span>{label}</span>
                        </Button>
                      ))}
                    </div>
                  </div>

                  <Separator />

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label htmlFor="monthly-budget" className="text-xs font-medium">
                        Monthly spend cap (USD)
                      </label>
                      <Input
                        id="monthly-budget"
                        type="number"
                        value={budget}
                        onChange={(e) => setBudget(e.target.value)}
                        fullWidth
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="max-sandboxes" className="text-xs font-medium">
                        Max concurrent sandboxes
                      </label>
                      <Input
                        id="max-sandboxes"
                        type="number"
                        value={maxSandboxes}
                        onChange={(e) => setMaxSandboxes(e.target.value)}
                        fullWidth
                      />
                    </div>
                  </div>
                  <Button size="sm" variant="primary" onPress={() => void handleSaveLimits()}>
                    Save limits
                  </Button>
                </Tabs.Panel>

                <Tabs.Panel id="usage" className="pt-3 space-y-3">
                  {usage ? (
                    <>
                      <div className="grid grid-cols-2 gap-2">
                        <Card variant="secondary">
                          <Card.Content className="p-3">
                            <div className="text-[11px] text-muted">
                              Estimated monthly variable
                            </div>
                            <div className="text-lg font-semibold tabular-nums">
                              ${usage.cost.totalVariableUsd.toFixed(4)}
                            </div>
                            <div className="text-[11px] text-muted">
                              Cap ${usage.monthlyBudgetUsd.toFixed(2)} · Idle $0.00/hr
                            </div>
                          </Card.Content>
                        </Card>
                        <Card variant="secondary">
                          <Card.Content className="p-3">
                            <div className="text-[11px] text-muted">Workers AI inference</div>
                            <div className="text-lg font-semibold tabular-nums">
                              ${usage.cost.workersAiInferenceUsd.toFixed(4)}
                            </div>
                            <div className="text-[11px] text-muted">
                              {usage.counters.agentInputTokens.toLocaleString()} in ·{" "}
                              {usage.counters.agentOutputTokens.toLocaleString()} out
                            </div>
                          </Card.Content>
                        </Card>
                        <Card variant="secondary">
                          <Card.Content className="p-3">
                            <div className="text-[11px] text-muted">Active sandboxes</div>
                            <div className="text-lg font-semibold tabular-nums">
                              {usage.activeSandboxes.length} / {usage.maxConcurrentSandboxes}
                            </div>
                            <div className="text-[11px] text-muted">
                              {Math.round(usage.counters.sandboxActiveSeconds)}s active this month
                            </div>
                          </Card.Content>
                        </Card>
                        <Card variant="secondary">
                          <Card.Content className="p-3">
                            <div className="text-[11px] text-muted">Sandbox compute</div>
                            <div className="text-lg font-semibold tabular-nums">
                              ${usage.cost.sandboxComputeUsd.toFixed(4)}
                            </div>
                            <div className="text-[11px] text-muted">
                              ${usage.cost.marginalHourlyActiveSandboxUsd.toFixed(4)}/hr active
                            </div>
                          </Card.Content>
                        </Card>
                      </div>
                      <p className="text-[11px] text-muted">{usage.cost.disclaimer}</p>
                    </>
                  ) : (
                    <p className="text-xs text-muted">Loading usage estimates…</p>
                  )}
                </Tabs.Panel>
              </Tabs>
            </Modal.Body>
            <Modal.Footer className="flex items-center justify-between">
              <Button
                size="sm"
                variant="danger-soft"
                onPress={props.onLogout}
                className="inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <LogOut className="size-3.5 shrink-0" />
                <span>Sign out</span>
              </Button>
              <Button size="sm" variant="secondary" onPress={() => props.onOpenChange(false)}>
                Done
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
