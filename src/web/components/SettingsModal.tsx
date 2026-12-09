import { useEffect, useState } from "react";
import { Button, Card, Chip, Drawer, Input, Separator, Tabs } from "@heroui/react";
import {
  Check,
  ChevronRight,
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
import { IconButton } from "../ui/icons.tsx";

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
                    <Tabs.Tab id="account" className="min-h-11 flex-1 px-2 text-sm md:min-h-9">
                      Account
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="preferences" className="min-h-11 flex-1 px-2 text-sm md:min-h-9">
                      Preferences
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="compute" className="min-h-11 flex-1 px-2 text-sm md:min-h-9">
                      Compute
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="automation" className="min-h-11 flex-1 px-2 text-sm md:min-h-9">
                      Automation
                      <Tabs.Indicator />
                    </Tabs.Tab>
                    <Tabs.Tab id="usage" className="min-h-11 flex-1 px-2 text-sm md:min-h-9">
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

                <Tabs.Panel id="compute" className="pt-4">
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

                <Tabs.Panel id="automation" className="pt-4">
                  <AutomationPanel />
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
                          label="Cloud sandboxes"
                          value={`${usage.activeCloudSandboxes} / ${usage.maxConcurrentSandboxes}`}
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
