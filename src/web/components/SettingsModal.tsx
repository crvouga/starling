import { useEffect, useState } from "react";
import { Button, Card, Chip, Input, Modal, Separator, Tabs } from "@heroui/react";
import {
  Check,
  Copy,
  Cpu,
  Database,
  GitBranch,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  Plus,
  ShieldAlert,
  Sun,
} from "lucide-react";
import { DEFAULT_WORKERS_AI_MODEL } from "../../domain/ai-config.ts";
import type { ComputePreference } from "../../domain/compute.ts";
import type { ThemeMode, UserPreferences } from "../../domain/types.ts";
import { REQUIRED_GITHUB_OAUTH_SCOPES } from "../../integrations/clerk/auth.ts";
import { getMachines, type MachineView } from "../../sync/queries.ts";
import { useQuery, useSyncStatus } from "../../sync/react.tsx";
import type { UserProfile, UserUsageReport } from "../../worker/user-store.ts";
import { api, type AutomationCredentialSummary, type MachineEnrollment } from "../api.ts";

const NO_PARAMS: Record<string, never> = {};
const NO_MACHINES: MachineView[] = [];

const COMPUTE_PREFERENCE_OPTIONS: readonly {
  readonly id: ComputePreference;
  readonly label: string;
  readonly hint: string;
}[] = [
  { id: "automatic", label: "Automatic", hint: "Use your machines first, fall back to cloud." },
  { id: "cloud_only", label: "Cloud only", hint: "Never run on your machines." },
  { id: "own_machines_only", label: "My machines only", hint: "Never use cloud compute." },
];

function formatWhen(ms: number | null): string {
  if (!ms) return "never";
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function CopyButton(props: { readonly value: string; readonly label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="sm"
      variant="secondary"
      onPress={() => {
        void navigator.clipboard
          ?.writeText(props.value)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1_800);
          })
          .catch(() => {});
      }}
      className="inline-flex items-center gap-1.5 whitespace-nowrap"
    >
      {copied ? <Check className="size-3.5 shrink-0" /> : <Copy className="size-3.5 shrink-0" />}
      <span>{copied ? "Copied" : props.label}</span>
    </Button>
  );
}

/** Settings → Compute: where agents run. Infrastructure stays out of the primary UI. */
function ComputePanel(props: {
  readonly preference: ComputePreference;
  readonly onChangePreference: (pref: ComputePreference) => Promise<void>;
}) {
  const machines = useQuery(getMachines, NO_PARAMS, NO_MACHINES);
  const visible = machines.filter((m) => m.status !== "revoked");
  const [name, setName] = useState("");
  const [enrollment, setEnrollment] = useState<MachineEnrollment | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const connect = async () => {
    setCreating(true);
    setNotice(null);
    try {
      setEnrollment(await api.beginMachineEnrollment(name.trim() || "My machine"));
      setName("");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const verify = async (machineId: string) => {
    setBusyId(machineId);
    setNotice(null);
    try {
      const res = await api.verifyMachine(machineId);
      setNotice(res.ok ? "Machine verified and ready." : (res.reason ?? "Verification failed."));
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const revoke = async (machineId: string) => {
    setBusyId(machineId);
    setNotice(null);
    try {
      const res = await api.revokeMachine(machineId);
      setNotice(
        res.infraCleanup === "complete"
          ? "Machine revoked."
          : "Machine revoked. Tunnel cleanup will be retried.",
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <span className="text-xs font-semibold">Where agents run</span>
        <div className="flex flex-wrap gap-2">
          {COMPUTE_PREFERENCE_OPTIONS.map((opt) => (
            <Button
              key={opt.id}
              size="sm"
              variant={props.preference === opt.id ? "primary" : "secondary"}
              onPress={() => void props.onChangePreference(opt.id)}
              className="whitespace-nowrap"
            >
              {opt.label}
            </Button>
          ))}
        </div>
        <p className="text-[11px] text-muted">
          {COMPUTE_PREFERENCE_OPTIONS.find((o) => o.id === props.preference)?.hint}
        </p>
      </div>

      <Separator />

      <div className="space-y-2">
        <span className="text-xs font-semibold">Your machines</span>
        {notice && (
          <div className="rounded-lg border border-border bg-surface-secondary px-3 py-2 text-xs">
            {notice}
          </div>
        )}
        {visible.length === 0 ? (
          <p className="text-xs text-muted">
            No machines connected. Connect one to run threads on your own hardware.
          </p>
        ) : (
          <ul aria-label="Connected machines" className="space-y-1.5">
            {visible.map((m) => (
              <li key={m.id}>
                <Card variant="secondary">
                  <Card.Content className="space-y-1.5 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold">{m.name}</span>
                      <Chip
                        size="sm"
                        variant="soft"
                        color={
                          m.status === "online"
                            ? "success"
                            : m.status === "offline"
                              ? "warning"
                              : "default"
                        }
                      >
                        {m.status}
                      </Chip>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted">
                      <span>{m.arch}</span>
                      <span>
                        {m.activeLeases} / {m.maxConcurrent} running
                      </span>
                      <span>Verified {formatWhen(m.lastVerifiedAtMs)}</span>
                    </div>
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="secondary"
                        isDisabled={busyId === m.id}
                        onPress={() => void verify(m.id)}
                      >
                        {m.status === "online" ? "Re-verify" : "Verify"}
                      </Button>
                      <Button
                        size="sm"
                        variant="danger-soft"
                        isDisabled={busyId === m.id}
                        onPress={() => void revoke(m.id)}
                      >
                        Revoke
                      </Button>
                    </div>
                  </Card.Content>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </div>

      <Separator />

      <div className="space-y-2">
        <span className="text-xs font-semibold">Connect Machine</span>
        {enrollment ? (
          <Card variant="secondary">
            <Card.Content className="space-y-2 p-3">
              <p className="text-xs">
                Run this on the machine you want to connect. It shows once and expires{" "}
                {formatWhen(enrollment.expiresAtMs)}.
              </p>
              <pre
                aria-label="Connect machine command"
                className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-default/70 p-2 font-mono text-[11px] text-foreground"
              >
                {enrollment.command}
              </pre>
              <div className="flex flex-wrap items-center gap-2">
                <CopyButton value={enrollment.command} label="Copy command" />
                <Button
                  size="sm"
                  variant="secondary"
                  onPress={() => {
                    const id = enrollment.machineId;
                    setEnrollment(null);
                    void verify(id);
                  }}
                >
                  I ran it — verify
                </Button>
                <Button size="sm" variant="ghost" onPress={() => setEnrollment(null)}>
                  Hide
                </Button>
              </div>
              <p className="text-[11px] text-muted">
                The credential in this command is single-use. The machine only opens outbound
                connections — no inbound ports or firewall changes needed.
              </p>
            </Card.Content>
          </Card>
        ) : (
          <div className="flex items-center gap-2">
            <Input
              aria-label="Machine name"
              placeholder="Machine name (e.g. Studio Mac)"
              value={name}
              onChange={(e) => setName(e.target.value)}
              fullWidth
            />
            <Button
              size="sm"
              variant="primary"
              isDisabled={creating}
              onPress={() => void connect()}
              className="inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Plus className="size-3.5 shrink-0" />
              <span>Connect Machine</span>
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Settings → Automation: credentials that let external systems start threads. Secrets show once. */
function AutomationPanel() {
  const [credentials, setCredentials] = useState<AutomationCredentialSummary[]>([]);
  const [label, setLabel] = useState("");
  const [fresh, setFresh] = useState<{ id: string; label: string; secret: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    try {
      setCredentials((await api.listAutomationCredentials()).credentials);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const create = async () => {
    const trimmed = label.trim();
    if (!trimmed) return;
    setBusy(true);
    setNotice(null);
    try {
      const created = await api.createAutomationCredential(trimmed);
      setFresh({ id: created.id, label: trimmed, secret: created.secret });
      setLabel("");
      await refresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await api.revokeAutomationCredential(id);
      if (fresh?.id === id) setFresh(null);
      await refresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const active = credentials.filter((c) => !c.revoked);

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">
        Automation credentials let external systems (CI, scripts, schedulers) start threads
        with a bearer token. Revoke one any time.
      </p>
      {notice && (
        <div className="rounded-lg border border-border bg-surface-secondary px-3 py-2 text-xs">
          {notice}
        </div>
      )}
      {fresh && (
        <Card variant="secondary">
          <Card.Content className="space-y-2 p-3">
            <p className="text-xs">
              Credential <strong>{fresh.label}</strong> created. Copy the secret now — it is
              shown only once.
            </p>
            <code
              aria-label="Automation secret"
              className="block break-all rounded-lg bg-default/70 p-2 font-mono text-[11px] text-foreground"
            >
              {fresh.secret}
            </code>
            <div className="flex gap-2">
              <CopyButton value={fresh.secret} label="Copy secret" />
              <Button size="sm" variant="ghost" onPress={() => setFresh(null)}>
                Done
              </Button>
            </div>
          </Card.Content>
        </Card>
      )}
      {active.length === 0 ? (
        <p className="text-xs text-muted">No active credentials.</p>
      ) : (
        <ul aria-label="Automation credentials" className="space-y-1.5">
          {active.map((c) => (
            <li
              key={c.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2"
            >
              <span className="min-w-0">
                <span className="flex items-center gap-1.5 text-xs font-medium">
                  <KeyRound className="size-3.5 shrink-0 text-muted" />
                  <span className="truncate">{c.label}</span>
                </span>
                <span className="text-[11px] text-muted">Created {formatWhen(c.createdAtMs)}</span>
              </span>
              <Button
                size="sm"
                variant="danger-soft"
                isDisabled={busy}
                onPress={() => void revoke(c.id)}
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-2">
        <Input
          aria-label="Credential label"
          placeholder="Label (e.g. Nightly CI)"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          fullWidth
        />
        <Button
          size="sm"
          variant="primary"
          isDisabled={busy || label.trim().length === 0}
          onPress={() => void create()}
          className="whitespace-nowrap"
        >
          Create credential
        </Button>
      </div>
    </div>
  );
}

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
                    <Tabs.Tab id="compute">
                      Compute
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="automation">
                      Automation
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

                <Tabs.Panel id="compute" className="pt-3">
                  <ComputePanel
                    preference={props.profile.preferences.computePreference}
                    onChangePreference={async (computePreference) => {
                      setMessage(null);
                      try {
                        await props.onUpdatePreferences({ computePreference });
                      } catch (err) {
                        setMessage(err instanceof Error ? err.message : String(err));
                      }
                    }}
                  />
                </Tabs.Panel>

                <Tabs.Panel id="automation" className="pt-3">
                  <AutomationPanel />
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
                            <div className="text-[11px] text-muted">Active cloud sandboxes</div>
                            <div className="text-lg font-semibold tabular-nums">
                              {usage.activeCloudSandboxes} / {usage.maxConcurrentSandboxes}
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
