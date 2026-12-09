import { useEffect, useState } from "react";
import { Button, Chip, Dropdown, EmptyState, Separator, Spinner, Tabs } from "@heroui/react";
import {
  ArrowLeft,
  Bot,
  CheckCircle2,
  CircleDot,
  Clock,
  ExternalLink,
  FileText,
  FlaskConical,
  FolderGit2,
  GitMerge,
  GitPullRequest,
  Globe,
  Laptop,
  Mail,
  Moon,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Smartphone,
  Tablet,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { composeIntentInstruction, type IntentShortcutId } from "../../domain/intents.ts";
import type { ResourceAssociation, ResourceRole } from "../../domain/resources.ts";
import type { ThreadSnapshot } from "../../domain/thread.ts";
import type { InspectionPayload } from "../../worker/control-plane.ts";
import { api, type SimulateWebhookParams } from "../api.ts";
import { ResourceTypeIcon } from "./ThreadPane.tsx";

interface ResourcesPaneProps {
  readonly thread: ThreadSnapshot | null;
  readonly selectedResourceId: string | null;
  readonly onSelectResource: (resourceId: string | null) => void;
  readonly onClose: () => void;
  readonly onToggleRole: (resourceId: string, role: ResourceRole) => void;
  readonly onSendIntent: (text: string) => void;
  readonly onAddMentionPrefix: (prefix: string) => void;
  readonly onRefreshThread: () => void;
  readonly emulatorMode?: boolean;
  readonly isResizing?: boolean;
}

const INTENT_SHORTCUTS: readonly { id: IntentShortcutId; label: string }[] = [
  { id: "add_service", label: "Add Service" },
  { id: "add_script", label: "Add Script" },
  { id: "start_preview", label: "Start Preview" },
  { id: "configure_ci", label: "Configure CI" },
  { id: "run_tests", label: "Run Tests" },
  { id: "configure_deployment", label: "Configure Deployment" },
];

export function ResourcesPane(props: ResourcesPaneProps) {
  const { thread, selectedResourceId } = props;
  const resources = thread?.resources ?? [];
  const selectedResource =
    resources.find((r) => r.id === selectedResourceId) ?? null;

  const [viewerData, setViewerData] = useState<InspectionPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [viewport, setViewport] = useState<"desktop" | "tablet" | "mobile">("desktop");
  const [actionBusy, setActionBusy] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const surface = selectedResource?.inspection.surface ?? "overview";

  const loadViewer = async () => {
    if (!thread || !selectedResource) {
      setViewerData(null);
      return;
    }
    setLoading(true);
    try {
      const data = await api.viewResourceSurface(thread.id, surface);
      setViewerData(data);
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadViewer();
  }, [thread?.id, selectedResource?.id, surface]);

  const runMockingbirdAction = async (
    payload: Parameters<typeof api.controlMockingbird>[1],
    label: string,
  ) => {
    if (!thread) return;
    setActionBusy(true);
    setActionNotice(null);
    try {
      await api.controlMockingbird(thread.id, payload);
      setActionNotice(label);
      await loadViewer();
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  };

  const runSandboxAction = async (
    sandboxId: string,
    action: "wake" | "sleep" | "checkpoint",
  ) => {
    setActionBusy(true);
    setActionNotice(null);
    try {
      await api.controlSandbox(sandboxId, action);
      setActionNotice(`Sandbox ${action} complete`);
      props.onRefreshThread();
      await loadViewer();
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  };

  const runSimulateWebhook = async (params: SimulateWebhookParams, label: string) => {
    setActionBusy(true);
    setActionNotice(null);
    try {
      const res = await api.simulateWebhook(params);
      setActionNotice(res.summary ?? label);
      props.onRefreshThread();
      await loadViewer();
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  };

  return (
    <aside
      aria-label="Resources"
      className="flex h-full w-full flex-col bg-surface text-foreground"
    >
      {/* Crisp T3-style Sub-Header (h-10, aligned with Thread header) */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
        <div className="flex min-w-0 items-center gap-2">
          {selectedResource && (
            <Button
              size="sm"
              variant="ghost"
              isIconOnly
              aria-label="Back to resources"
              onPress={() => props.onSelectResource(null)}
              className="size-7 rounded-md text-muted hover:text-foreground"
            >
              <ArrowLeft className="size-3.5" />
            </Button>
          )}
          <span className="truncate text-[13px] font-semibold tracking-tight text-foreground">
            {selectedResource ? selectedResource.displayName : "Resources"}
          </span>
          {!selectedResource && (
            <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-default px-1.5 text-[10px] font-semibold tabular-nums text-muted">
              {resources.length}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {selectedResource && (
            <Button
              size="sm"
              variant="ghost"
              isIconOnly
              aria-label="Refresh viewer"
              onPress={() => void loadViewer()}
              className="size-7 rounded-md text-muted hover:text-foreground"
            >
              <RefreshCw className="size-3.5" />
            </Button>
          )}
          <Dropdown>
            <Dropdown.Trigger
              aria-label="Add resource"
              className="inline-flex size-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-default/70 hover:text-foreground"
            >
              <Plus className="size-3.5" />
            </Dropdown.Trigger>
            <Dropdown.Popover>
              <Dropdown.Menu
                aria-label="Add resource options"
                onAction={(key) => {
                  const k = String(key);
                  if (k.startsWith("mention:")) {
                    props.onAddMentionPrefix(k.slice("mention:".length));
                  } else if (k.startsWith("intent:")) {
                    const intentId = k.slice("intent:".length) as IntentShortcutId;
                    const composed = composeIntentInstruction({ intentId });
                    props.onSendIntent(composed.text);
                  }
                }}
              >
                <Dropdown.Item id="mention:@agent:">
                  <span className="inline-flex items-center gap-2 text-xs">
                    <Bot className="size-3.5 text-accent" />
                    <span>Agent</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@agent:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@repo:">
                  <span className="inline-flex items-center gap-2 text-xs">
                    <FolderGit2 className="size-3.5 text-muted" />
                    <span>Repository</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@repo:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@file:">
                  <span className="inline-flex items-center gap-2 text-xs">
                    <FileText className="size-3.5 text-muted" />
                    <span>File</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@file:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@pr:">
                  <span className="inline-flex items-center gap-2 text-xs">
                    <GitPullRequest className="size-3.5 text-accent" />
                    <span>Pull Request</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@pr:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@issue:">
                  <span className="inline-flex items-center gap-2 text-xs">
                    <CircleDot className="size-3.5 text-success" />
                    <span>Issue</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@issue:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@service:">
                  <span className="inline-flex items-center gap-2 text-xs">
                    <Server className="size-3.5 text-success" />
                    <span>Service</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@service:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="intent:start_preview">
                  <span className="inline-flex items-center gap-2 text-xs">
                    <Globe className="size-3.5 text-accent" />
                    <span>Start Preview</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="intent:add_service">
                  <span className="inline-flex items-center gap-2 text-xs">
                    <Server className="size-3.5 text-muted" />
                    <span>Configure Service</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="intent:add_script">
                  <span className="inline-flex items-center gap-2 text-xs">
                    <Terminal className="size-3.5 text-muted" />
                    <span>Add Script</span>
                  </span>
                </Dropdown.Item>
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>
          <Button
            size="sm"
            variant="ghost"
            isIconOnly
            aria-label="Close resources pane"
            onPress={props.onClose}
            className="size-7 rounded-md text-muted hover:text-foreground"
          >
            <X className="size-4" />
          </Button>
        </div>
      </div>

      {actionNotice && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-surface-secondary/70 px-3 py-1.5 text-xs text-muted">
          <span className="truncate">{actionNotice}</span>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={() => setActionNotice(null)}
            className="shrink-0 text-muted hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </div>
      )}

      {/* Body: Compact Resource List OR Selected Resource Viewer */}
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {!selectedResource ? (
          <div className="space-y-4">
            {resources.length === 0 ? (
              <EmptyState className="py-8 text-center">
                <p className="text-xs font-semibold text-foreground">No attached resources</p>
                <p className="mt-1 text-xs leading-relaxed text-muted">
                  Reference <code>@agent:</code>, <code>@repo:</code>, or <code>@file:</code> in
                  chat, or use an action below — resources appear here automatically.
                </p>
              </EmptyState>
            ) : (
              <div className="divide-y divide-border/60 rounded-xl border border-border/80 bg-background/60 overflow-hidden">
                {resources.map((resource) => (
                  <div
                    key={resource.id}
                    className="group px-3 py-2.5 transition-colors hover:bg-default/40"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => props.onSelectResource(resource.id)}
                        className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                      >
                        <span className="mt-0.5 shrink-0">
                          <ResourceTypeIcon type={resource.type} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-xs font-semibold text-foreground">
                            {resource.displayName}
                          </span>
                          <span className="block truncate text-[11px] text-muted">
                            {resource.subtitle}
                          </span>
                        </span>
                      </button>

                      <Chip
                        size="sm"
                        variant="soft"
                        color={resolutionColor(resource.resolution)}
                      >
                        {resource.state}
                      </Chip>
                    </div>

                    <div className="mt-2 flex items-center justify-between gap-2 pl-6 text-[11px]">
                      <span className="text-muted">
                        {resource.role === "blocking" ? "Required to settle" : "Informational"}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() =>
                            props.onToggleRole(
                              resource.id,
                              resource.role === "blocking" ? "informational" : "blocking",
                            )
                          }
                          className="rounded-md px-2 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-default/70 hover:text-foreground"
                        >
                          {resource.role === "blocking" ? "Make informational" : "Require"}
                        </button>
                        <button
                          type="button"
                          onClick={() => props.onSelectResource(resource.id)}
                          className="rounded-md bg-default/70 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-default"
                        >
                          Open
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <Separator />

            {/* Agent-native intent shortcuts */}
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-muted">Agent actions</div>
              <div className="flex flex-wrap gap-1.5">
                {INTENT_SHORTCUTS.map((shortcut) => (
                  <Button
                    key={shortcut.id}
                    size="sm"
                    variant="secondary"
                    onPress={() => {
                      const composed = composeIntentInstruction({ intentId: shortcut.id });
                      props.onSendIntent(composed.text);
                    }}
                    className="h-7 rounded-lg px-2.5 text-xs font-medium"
                  >
                    {shortcut.label}
                  </Button>
                ))}
              </div>
            </div>
          </div>
        ) : loading ? (
          <div className="flex items-center justify-center py-12">
            <Spinner />
          </div>
        ) : (
          <ResourceViewer
            resource={selectedResource}
            data={viewerData}
            viewport={viewport}
            onViewportChange={setViewport}
            actionBusy={actionBusy}
            emulatorMode={Boolean(props.emulatorMode)}
            isResizing={Boolean(props.isResizing)}
            onMockingbirdAction={runMockingbirdAction}
            onSandboxAction={runSandboxAction}
            onSimulateWebhook={runSimulateWebhook}
            onToggleRole={props.onToggleRole}
            onSendIntent={props.onSendIntent}
          />
        )}
      </div>
    </aside>
  );
}

function ResourceViewer(props: {
  resource: ResourceAssociation;
  data: InspectionPayload | null;
  viewport: "desktop" | "tablet" | "mobile";
  onViewportChange: (v: "desktop" | "tablet" | "mobile") => void;
  actionBusy: boolean;
  emulatorMode: boolean;
  isResizing: boolean;
  onMockingbirdAction: (
    payload: Parameters<typeof api.controlMockingbird>[1],
    label: string,
  ) => void;
  onSandboxAction: (sandboxId: string, action: "wake" | "sleep" | "checkpoint") => void;
  onSimulateWebhook: (params: SimulateWebhookParams, label: string) => void;
  onToggleRole: (resourceId: string, role: ResourceRole) => void;
  onSendIntent: (text: string) => void;
}) {
  const { resource, data } = props;

  if (resource.type === "preview" && data?.preview) {
    const widthClass =
      props.viewport === "mobile"
        ? "w-[375px] mx-auto"
        : props.viewport === "tablet"
          ? "w-[768px] max-w-full mx-auto"
          : "w-full";

    return (
      <div className="flex h-full flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-0.5 rounded-lg border border-border/70 bg-background/60 p-0.5">
            <Button
              size="sm"
              variant={props.viewport === "desktop" ? "secondary" : "ghost"}
              isIconOnly
              aria-label="Desktop preview"
              onPress={() => props.onViewportChange("desktop")}
              className="size-6.5 rounded-md"
            >
              <Laptop className="size-3.5" />
            </Button>
            <Button
              size="sm"
              variant={props.viewport === "tablet" ? "secondary" : "ghost"}
              isIconOnly
              aria-label="Tablet preview"
              onPress={() => props.onViewportChange("tablet")}
              className="size-6.5 rounded-md"
            >
              <Tablet className="size-3.5" />
            </Button>
            <Button
              size="sm"
              variant={props.viewport === "mobile" ? "secondary" : "ghost"}
              isIconOnly
              aria-label="Mobile preview"
              onPress={() => props.onViewportChange("mobile")}
              className="size-6.5 rounded-md"
            >
              <Smartphone className="size-3.5" />
            </Button>
          </div>
          <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted">
            <span className="max-w-44 truncate font-mono text-[11px]">
              {data.preview.isolatedOrigin}
            </span>
            <a
              href={data.preview.url}
              target="_blank"
              rel="noreferrer"
              aria-label="Open preview in new tab"
              className="inline-flex items-center gap-1 rounded-md p-1 text-accent hover:bg-accent-soft"
            >
              <ExternalLink className="size-3.5" />
            </a>
          </div>
        </div>
        <div className="flex-1 overflow-auto rounded-xl border border-border bg-surface-secondary">
          <iframe
            title={`Preview ${resource.displayName}`}
            src={data.preview.url}
            sandbox="allow-scripts allow-forms allow-same-origin"
            className={`min-h-[460px] h-full border-0 bg-background ${widthClass} ${
              props.isResizing ? "pointer-events-none" : ""
            }`}
          />
        </div>
      </div>
    );
  }

  if (resource.type === "mockingbird_fleet" && data?.services) {
    const fleet = data.services.fleet;
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            isDisabled={props.actionBusy}
            onPress={() =>
              props.onMockingbirdAction({ type: "reset" }, "Fleet reset to boot state")
            }
            className="h-7 rounded-lg px-2.5 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <RotateCcw className="size-3.5 shrink-0" />
            <span>Reset</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={props.actionBusy}
            onPress={() =>
              props.onMockingbirdAction(
                { type: "clock_advance", value: "1h" },
                "Virtual clock advanced by 1 hour",
              )
            }
            className="h-7 rounded-lg px-2.5 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Clock className="size-3.5 shrink-0" />
            <span>+1h Clock</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={props.actionBusy}
            onPress={() =>
              props.onMockingbirdAction(
                { type: "snapshot_export" },
                "Exported portable Mockingbird snapshot",
              )
            }
            className="h-7 rounded-lg px-2.5 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Save className="size-3.5 shrink-0" />
            <span>Snapshot</span>
          </Button>
          {fleet?.dashboardUrl && (
            <a
              href={fleet.dashboardUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-border px-2.5 text-xs font-medium text-accent hover:bg-default/50"
            >
              <span>Dashboard</span>
              <ExternalLink className="size-3" />
            </a>
          )}
        </div>

        <Tabs defaultSelectedKey="services">
          <Tabs.ListContainer>
            <Tabs.List aria-label="Mockingbird viewer tabs">
              <Tabs.Tab id="services">
                Services ({fleet?.services.length ?? 0})
                <Tabs.Indicator />
              </Tabs.Tab>
              <Tabs.Tab id="notifications">
                Notifications ({data.services.notifications.length})
                <Tabs.Indicator />
              </Tabs.Tab>
            </Tabs.List>
          </Tabs.ListContainer>

          <Tabs.Panel id="services" className="pt-2.5">
            <div className="divide-y divide-border/60 rounded-xl border border-border/80 bg-background/60 overflow-hidden">
              {(fleet?.services ?? []).map((svc) => (
                <div
                  key={svc.name}
                  className="flex items-center justify-between gap-2 px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-foreground">{svc.name}</div>
                    <div className="truncate font-mono text-[11px] text-muted">
                      {svc.protocol} · {svc.url}
                    </div>
                  </div>
                  <Chip size="sm" variant="soft" color={svc.healthy ? "success" : "danger"}>
                    {svc.healthy ? "Healthy" : "Down"}
                  </Chip>
                </div>
              ))}
            </div>
          </Tabs.Panel>

          <Tabs.Panel id="notifications" className="pt-2.5 space-y-2">
            {data.services.notifications.length === 0 ? (
              <p className="py-4 text-xs text-muted">
                No emulated emails, SMS, or push notifications captured yet.
              </p>
            ) : (
              <div className="divide-y divide-border/60 rounded-xl border border-border/80 bg-background/60 overflow-hidden">
                {data.services.notifications.map((n) => (
                  <div key={n.id} className="space-y-1 px-3 py-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <Mail className="size-3 text-accent" />
                        {n.to}
                      </span>
                      <Chip size="sm" variant="soft">
                        {n.channel}
                      </Chip>
                    </div>
                    {n.subject && <div className="text-xs font-medium">{n.subject}</div>}
                    <div className="text-xs text-muted">{n.preview}</div>
                  </div>
                ))}
              </div>
            )}
          </Tabs.Panel>
        </Tabs>
      </div>
    );
  }

  if (resource.type === "github_branch" || resource.type === "github_repo") {
    const files = data?.changes?.files ?? [];
    return (
      <div className="space-y-3">
        <div className="text-xs text-muted">
          {files.length} changed file{files.length === 1 ? "" : "s"}
        </div>
        {files.length === 0 ? (
          <p className="text-xs text-muted">Working tree is clean.</p>
        ) : (
          files.map((f) => (
            <div
              key={`${f.repo}:${f.path}`}
              className="overflow-hidden rounded-xl border border-border/80 bg-background/60"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2 text-xs">
                <span className="truncate font-mono font-medium">{f.path}</span>
                <span className="shrink-0 font-mono text-[11px] text-muted">
                  +{f.additions} -{f.deletions}
                </span>
              </div>
              <pre className="max-h-64 overflow-auto bg-surface-secondary/70 p-2.5 font-mono text-[11px] leading-relaxed">
                {f.patch}
              </pre>
            </div>
          ))
        )}
      </div>
    );
  }

  if (resource.type === "sandbox") {
    const sandboxId = resource.metadata.sandboxId ?? resource.id.replace(/^sandbox:/, "");
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            isDisabled={props.actionBusy}
            onPress={() => props.onSandboxAction(sandboxId, "wake")}
            className="h-7 rounded-lg px-2.5 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Play className="size-3.5 shrink-0" />
            <span>Wake</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={props.actionBusy}
            onPress={() => props.onSandboxAction(sandboxId, "sleep")}
            className="h-7 rounded-lg px-2.5 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Moon className="size-3.5 shrink-0" />
            <span>Checkpoint & Sleep</span>
          </Button>
        </div>

        <Separator />

        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-foreground">Logs</h3>
          {(data?.logs?.streams ?? []).length === 0 ? (
            <p className="text-xs text-muted">No active process logs.</p>
          ) : (
            data?.logs?.streams.map((stream) => (
              <div
                key={stream.name}
                className="overflow-hidden rounded-xl border border-border/80 bg-background/60"
              >
                <div className="flex items-center justify-between border-b border-border/60 px-3 py-1.5 text-xs font-medium">
                  <span>{stream.name}</span>
                  <Chip size="sm" variant="soft">
                    {stream.source}
                  </Chip>
                </div>
                <pre className="max-h-56 overflow-auto bg-surface-secondary/70 p-2.5 font-mono text-[11px] leading-relaxed">
                  {stream.lines.join("\n")}
                </pre>
              </div>
            ))
          )}
        </div>

        {(data?.artifacts?.checkpoints ?? []).length > 0 && (
          <div className="space-y-2">
            <h3 className="text-xs font-semibold text-foreground">Checkpoints (R2)</h3>
            <div className="divide-y divide-border/60 rounded-xl border border-border/80 bg-background/60 overflow-hidden">
              {data?.artifacts?.checkpoints.map((chk) => (
                <div key={chk.id} className="space-y-0.5 px-3 py-2 text-xs">
                  <div className="flex items-center justify-between font-mono">
                    <span>{chk.id}</span>
                    <span className="text-muted">{Math.round(chk.sizeBytes / 1024)} KB</span>
                  </div>
                  <div className="text-[11px] text-muted">
                    Verified {new Date(chk.verifiedAtMs).toLocaleTimeString()} · SHA-256{" "}
                    {chk.sha256.slice(0, 12)}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  // Pull Request / Issue / Check / Artifact Viewer
  const owner = resource.metadata.owner ?? "crvouga";
  const repo = resource.metadata.repo ?? "lark-goods";
  const itemNumber = resource.metadata.number ?? 12;
  const sha = resource.metadata.sha ?? "HEAD";
  const checkName = resource.metadata.checkName ?? "CI / verify";
  const branch = resource.metadata.branch ?? "fix/checkout-tax";
  const baseBranch = resource.metadata.baseBranch ?? "main";
  const isGitHubLifecycleResource =
    resource.type === "github_pr" ||
    resource.type === "github_issue" ||
    resource.type === "github_check";

  const triggerCi = (conclusion: "success" | "failure") => {
    const nowIso = new Date().toISOString();
    props.onSimulateWebhook(
      {
        eventName: "check_run",
        payload: {
          action: "completed",
          repository: {
            name: repo,
            full_name: `${owner}/${repo}`,
            owner: { login: owner },
          },
          check_run: {
            id: Date.now() % 100_000,
            name: checkName,
            head_sha: sha,
            status: "completed",
            conclusion,
            completed_at: nowIso,
            pull_requests: resource.type === "github_pr" ? [{ number: itemNumber }] : [],
          },
        },
      },
      `Simulated CI ${conclusion} for ${owner}/${repo}`,
    );
  };

  const triggerMergePr = () => {
    const nowIso = new Date().toISOString();
    props.onSimulateWebhook(
      {
        eventName: "pull_request",
        payload: {
          action: "closed",
          repository: {
            name: repo,
            full_name: `${owner}/${repo}`,
            owner: { login: owner },
          },
          pull_request: {
            number: itemNumber,
            title: resource.subtitle || resource.displayName,
            state: "closed",
            merged: true,
            draft: false,
            head: { ref: branch, sha },
            base: { ref: baseBranch },
            html_url: resource.url ?? `https://github.com/${owner}/${repo}/pull/${itemNumber}`,
            updated_at: nowIso,
          },
        },
      },
      `Simulated PR #${itemNumber} merged`,
    );
  };

  const triggerReopenIssue = () => {
    const nowIso = new Date().toISOString();
    props.onSimulateWebhook(
      {
        eventName: "issues",
        payload: {
          action: "reopened",
          repository: {
            name: repo,
            full_name: `${owner}/${repo}`,
            owner: { login: owner },
          },
          issue: {
            number: itemNumber,
            title: resource.subtitle || resource.displayName,
            state: "open",
            state_reason: "reopened",
            html_url: resource.url ?? `https://github.com/${owner}/${repo}/issues/${itemNumber}`,
            user: { login: "reviewer" },
            updated_at: nowIso,
          },
        },
      },
      `Simulated Issue #${itemNumber} reopened`,
    );
  };

  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-border/80 bg-background/60 p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground">{resource.displayName}</span>
          <Chip size="sm" variant="soft" color={resolutionColor(resource.resolution)}>
            {resource.state}
          </Chip>
        </div>
        <p className="text-xs leading-relaxed text-muted">{resource.subtitle}</p>
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {resource.url && (
            <a
              href={resource.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-border px-2.5 text-xs font-medium text-accent transition-colors hover:bg-default/50"
            >
              <span>Open on GitHub</span>
              <ExternalLink className="size-3" />
            </a>
          )}
          <Button
            size="sm"
            variant="secondary"
            onPress={() =>
              props.onToggleRole(
                resource.id,
                resource.role === "blocking" ? "informational" : "blocking",
              )
            }
            className="h-7 rounded-lg px-2.5 text-xs"
          >
            {resource.role === "blocking" ? "Make informational" : "Require for settlement"}
          </Button>
          {(resource.resolution === "failed" || resource.type === "github_check") && (
            <Button
              size="sm"
              variant="primary"
              onPress={() => {
                const composed = composeIntentInstruction({ intentId: "fix_ci", resource });
                props.onSendIntent(composed.text);
              }}
              className="h-7 rounded-lg px-2.5 text-xs"
            >
              Fix CI
            </Button>
          )}
          {resource.type === "github_issue" && (
            <Button
              size="sm"
              variant="primary"
              onPress={() => {
                const composed = composeIntentInstruction({ intentId: "reproduce_bug", resource });
                props.onSendIntent(composed.text);
              }}
              className="h-7 rounded-lg px-2.5 text-xs"
            >
              Reproduce Bug
            </Button>
          )}
        </div>
      </div>

      {/* Localhost Emulator Webhook Lifecycle Test Controls */}
      {props.emulatorMode && isGitHubLifecycleResource && (
        <div className="rounded-xl border border-border/80 bg-surface-secondary/50 p-3 space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
            <FlaskConical className="size-3.5 text-accent" />
            <span>Localhost Emulator · Lifecycle Events</span>
          </div>
          <p className="text-[11px] leading-relaxed text-muted">
            Dispatch signed GitHub webhook events locally to test thread wakeup, failure triage,
            and auto-settlement.
          </p>
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            <Button
              size="sm"
              variant="secondary"
              isDisabled={props.actionBusy}
              onPress={() => triggerCi("success")}
              className="h-7 rounded-lg px-2.5 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <CheckCircle2 className="size-3.5 shrink-0 text-success" />
              <span>Simulate CI Pass</span>
            </Button>
            <Button
              size="sm"
              variant="secondary"
              isDisabled={props.actionBusy}
              onPress={() => triggerCi("failure")}
              className="h-7 rounded-lg px-2.5 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <XCircle className="size-3.5 shrink-0 text-danger" />
              <span>Simulate CI Fail</span>
            </Button>
            <Button
              size="sm"
              variant="secondary"
              isDisabled={props.actionBusy}
              onPress={triggerMergePr}
              className="h-7 rounded-lg px-2.5 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <GitMerge className="size-3.5 shrink-0 text-accent" />
              <span>Merge PR</span>
            </Button>
            <Button
              size="sm"
              variant="secondary"
              isDisabled={props.actionBusy}
              onPress={triggerReopenIssue}
              className="h-7 rounded-lg px-2.5 text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <RotateCcw className="size-3.5 shrink-0 text-warning" />
              <span>Reopen Issue</span>
            </Button>
          </div>
        </div>
      )}

      {resource.metadata.mergeable === false && (
        <div className="rounded-xl border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger-soft-foreground">
          Merge conflict detected against {resource.metadata.baseBranch ?? "base branch"}.
        </div>
      )}

      {(data?.checks ?? []).length > 0 && (
        <div className="space-y-1.5">
          <h3 className="text-xs font-semibold text-foreground">Checks</h3>
          <div className="divide-y divide-border/60 rounded-xl border border-border/80 bg-background/60 overflow-hidden">
            {data?.checks?.map((chk) => (
              <div
                key={chk.id}
                className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <span className="truncate">{chk.displayName}</span>
                <Chip size="sm" variant="soft" color={resolutionColor(chk.resolution)}>
                  {chk.state}
                </Chip>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function resolutionColor(
  resolution: ResourceAssociation["resolution"],
): "success" | "danger" | "warning" | "accent" | "default" {
  switch (resolution) {
    case "resolved":
      return "success";
    case "failed":
      return "danger";
    case "in_progress":
      return "accent";
    case "stale":
    case "unknown":
    case "unresolved":
      return "warning";
  }
}
