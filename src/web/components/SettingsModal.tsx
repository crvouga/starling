import { useEffect, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Chip,
  Input,
  Modal,
  Separator,
  Tabs,
} from "@heroui/react";
import { ExternalLink, GitBranch, KeyRound, LogOut, Monitor, Moon, Sun } from "lucide-react";
import type { ThemeMode } from "../../domain/types.ts";
import type { SiwcFeatureStatus } from "../../integrations/openai/siwc.ts";
import type { UserProfile, UserUsageReport } from "../../worker/user-core.ts";
import { api } from "../api.ts";

interface SettingsModalProps {
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly profile: UserProfile;
  readonly openaiSiwc: SiwcFeatureStatus;
  readonly githubOAuthConfigured: boolean;
  readonly emulatorMode?: boolean;
  readonly onProfileUpdated: (profile: UserProfile) => void;
  readonly onGitHubConnected?: () => void;
  readonly onThemeChange: (theme: ThemeMode) => void;
  readonly onLogout: () => void;
}

export function SettingsModal(props: SettingsModalProps) {
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [connectingGh, setConnectingGh] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [usage, setUsage] = useState<UserUsageReport | null>(null);
  const [budget, setBudget] = useState(String(props.profile.preferences.monthlyBudgetUsd));
  const [maxSandboxes, setMaxSandboxes] = useState(
    String(props.profile.preferences.maxConcurrentSandboxes),
  );

  useEffect(() => {
    if (!props.isOpen) return;
    void api.getUsage().then(setUsage).catch(() => {});
  }, [props.isOpen]);

  const handleSaveApiKey = async () => {
    if (!apiKeyInput.trim()) return;
    setSavingKey(true);
    setMessage(null);
    try {
      const { profile } = await api.saveOpenAiApiKey(apiKeyInput.trim());
      props.onProfileUpdated(profile);
      setApiKeyInput("");
      setMessage(
        "OpenAI API key saved (brokered strictly in the Worker, never exposed to sandbox code).",
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingKey(false);
    }
  };

  const handleConnectMockGitHub = async () => {
    setConnectingGh(true);
    setMessage(null);
    try {
      const res = await api.connectMockGitHub();
      if (res.profile) {
        props.onProfileUpdated(res.profile);
      } else {
        const refreshed = await api.getMe();
        if (refreshed.profile) props.onProfileUpdated(refreshed.profile);
      }
      props.onGitHubConnected?.();
      setMessage("Connected to Localhost GitHub emulator.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setConnectingGh(false);
    }
  };

  const handleSaveLimits = async () => {
    setMessage(null);
    try {
      const { profile } = await api.updateSettings({
        monthlyBudgetUsd: Number(budget) || 25,
        maxConcurrentSandboxes: Number(maxSandboxes) || 2,
      });
      props.onProfileUpdated(profile);
      setMessage("Limits updated.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Modal isOpen={props.isOpen} onOpenChange={props.onOpenChange}>
      <Modal.Backdrop>
        <Modal.Container>
          <Modal.Dialog className="max-w-xl">
            <Modal.Header className="flex items-center justify-between">
              <Modal.Heading>Settings & Usage</Modal.Heading>
              <Modal.CloseTrigger />
            </Modal.Header>
            <Modal.Body className="space-y-3">
              {message && (
                <div className="rounded-lg border border-border bg-surface-secondary px-3 py-2 text-xs text-foreground">
                  {message}
                </div>
              )}

              <Tabs defaultSelectedKey="connections">
                <Tabs.ListContainer>
                  <Tabs.List aria-label="Settings tabs">
                    <Tabs.Tab id="connections">
                      Connections
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="preferences">
                      Preferences
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="usage">
                      Usage & Cost
                      <Tabs.Indicator />
                    </Tabs.Tab>
                  </Tabs.List>
                </Tabs.ListContainer>

                <Tabs.Panel id="connections" className="pt-3 space-y-3">
                  {/* GitHub Connection */}
                  <Card variant="secondary">
                    <Card.Content className="p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold">GitHub</span>
                        <Chip
                          size="sm"
                          variant="soft"
                          color={props.profile.githubConnected ? "success" : "default"}
                        >
                          {props.profile.githubConnected
                            ? `Connected (${props.profile.githubLogin ?? "user"})`
                            : "Not connected"}
                        </Chip>
                      </div>
                      <p className="text-xs text-muted">
                        Repositories, branches, pull requests, issues, and GitHub Actions checks.
                      </p>
                      {props.githubOAuthConfigured ? (
                        <a
                          href="/auth/github/start"
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-medium text-accent-foreground transition-opacity hover:opacity-90"
                        >
                          <GitBranch className="size-3.5" />
                          <span>
                            {props.profile.githubConnected ? "Reconnect GitHub" : "Connect GitHub"}
                          </span>
                        </a>
                      ) : props.emulatorMode ? (
                        <Button
                          size="sm"
                          variant="primary"
                          isDisabled={connectingGh}
                          onPress={() => void handleConnectMockGitHub()}
                          className="h-8 rounded-lg px-3 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
                        >
                          <GitBranch className="size-3.5 shrink-0" />
                          <span>
                            {props.profile.githubConnected
                              ? "Reconnect Local GitHub"
                              : "Connect Local GitHub"}
                          </span>
                        </Button>
                      ) : (
                        <p className="text-[11px] text-muted">
                          Configure <code>GITHUB_CLIENT_ID</code> and{" "}
                          <code>GITHUB_CLIENT_SECRET</code> to enable live GitHub OAuth sign-in.
                        </p>
                      )}
                    </Card.Content>
                  </Card>

                  {/* OpenAI / Codex Connection */}
                  <Card variant="secondary">
                    <Card.Content className="p-3 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold">Codex / OpenAI</span>
                        <Chip
                          size="sm"
                          variant="soft"
                          color={props.profile.aiProviderMode !== "none" ? "success" : "warning"}
                        >
                          {props.profile.aiProviderLabel}
                        </Chip>
                      </div>

                      {props.openaiSiwc.enabled ? (
                        <a
                          href="/auth/openai/start"
                          data-oai-siwc-button=""
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background"
                        >
                          Continue with ChatGPT
                        </a>
                      ) : (
                        <Alert status="accent" className="rounded-lg">
                          <Alert.Content className="space-y-1">
                            <Alert.Title className="text-xs font-semibold">
                              Sign in with ChatGPT gated on OpenAI partner OAuth approval
                            </Alert.Title>
                            <Alert.Description className="text-[11px]">
                              {props.openaiSiwc.blocker}{" "}
                              <a
                                href={props.openaiSiwc.partnerApplicationUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-0.5 text-accent underline"
                              >
                                Apply <ExternalLink className="size-3" />
                              </a>
                            </Alert.Description>
                          </Alert.Content>
                        </Alert>
                      )}

                      <Separator />

                      <div className="space-y-1.5">
                        <label htmlFor="openai-api-key" className="text-xs font-medium">
                          OpenAI API key fallback
                        </label>
                        <div className="flex gap-2">
                          <Input
                            id="openai-api-key"
                            type="password"
                            placeholder="sk-..."
                            value={apiKeyInput}
                            onChange={(e) => setApiKeyInput(e.target.value)}
                            fullWidth
                          />
                          <Button
                            size="sm"
                            variant="primary"
                            isDisabled={savingKey || apiKeyInput.trim().length < 10}
                            onPress={() => void handleSaveApiKey()}
                            className="inline-flex items-center gap-1.5 whitespace-nowrap"
                          >
                            <KeyRound className="size-3.5 shrink-0" />
                            <span>Save</span>
                          </Button>
                        </div>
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
                            <div className="text-[11px] text-muted">Active sandboxes</div>
                            <div className="text-lg font-semibold tabular-nums">
                              {usage.activeSandboxes.length} / {usage.maxConcurrentSandboxes}
                            </div>
                            <div className="text-[11px] text-muted">
                              {Math.round(usage.counters.sandboxActiveSeconds)}s active this month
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
