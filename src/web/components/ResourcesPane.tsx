import { useMemo, useState } from "react";
import {
  Button,
  Chip,
  Dropdown,
  ScrollShadow,
  Separator,
  Surface,
} from "@heroui/react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDot,
  ExternalLink,
  FileText,
  FolderGit2,
  GitMerge,
  GitPullRequest,
  Globe,
  Link2,
  Loader2,
  Moon,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Server,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { composeIntentInstruction, type IntentShortcutId } from "../../domain/intents.ts";
import {
  groupResourcesBySection,
  resolveResourceDestinationUrl,
  type ResourceAssociation,
  type ResourceRole,
  type ResourceSection,
} from "../../domain/resources.ts";
import type { ThreadSnapshot } from "../../domain/thread.ts";
import { api, type SimulateWebhookParams } from "../api.ts";
import { ResourceTypeIcon } from "./ThreadPane.tsx";

interface ResourcesPaneProps {
  readonly thread: ThreadSnapshot | null;
  readonly onClose: () => void;
  readonly onToggleRole: (resourceId: string, role: ResourceRole) => void;
  readonly onRemoveResource: (resourceId: string) => void;
  readonly onSendIntent: (text: string) => void;
  readonly onAddMentionPrefix: (prefix: string) => void;
  readonly emulatorMode?: boolean;
}

const RESOURCE_SECTIONS: readonly {
  readonly key: ResourceSection;
  readonly label: string;
  readonly emptyText: string;
  readonly placement: "primary" | "dock";
}[] = [
  {
    key: "attention",
    label: "Attention",
    emptyText: "No resources need attention",
    placement: "primary",
  },
  {
    key: "working",
    label: "Working",
    emptyText: "No active resources",
    placement: "dock",
  },
  {
    key: "settled",
    label: "Settled",
    emptyText: "No settled resources",
    placement: "dock",
  },
];

const ATTENTION_SECTION = RESOURCE_SECTIONS[0]!;
const NEUTRAL_DOCK_SECTIONS = RESOURCE_SECTIONS.slice(1);

const INTENT_SHORTCUTS: readonly { id: IntentShortcutId; label: string }[] = [
  { id: "add_service", label: "Add Emulator" },
  { id: "add_script", label: "Add Script" },
  { id: "start_preview", label: "Start Preview" },
  { id: "configure_ci", label: "Configure CI" },
  { id: "run_tests", label: "Run Tests" },
  { id: "configure_deployment", label: "Configure Deployment" },
];

/**
 * Compact stateful Resources sidebar — exact right-hand mirror of ThreadsPane:
 * - Upper scrollable `Attention` section (blue, expanded by default)
 * - Bottom-anchored neutral dock (`Working`, `Settled` — collapsed by default)
 * - Clicking any resource opens its destination directly in a new browser tab.
 */
export function ResourcesPane(props: ResourcesPaneProps) {
  const { thread } = props;
  const resources = thread?.resources ?? [];
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Mirror ThreadsPane: only Attention is expanded by default; Working & Settled are neutral and collapsed at bottom.
  const [collapsed, setCollapsed] = useState<Record<ResourceSection, boolean>>({
    attention: false,
    working: true,
    settled: true,
  });

  const grouped = useMemo(() => groupResourcesBySection(resources), [resources]);

  const toggleSection = (key: ResourceSection) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const runSandboxSleep = async (sandboxId: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await api.controlSandbox(sandboxId, "sleep");
      setNotice("Sandbox checkpointed & sleeping ($0/hr)");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const runEmulatorReset = async () => {
    if (!thread) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.controlEmulator(thread.id, { type: "reset" });
      setNotice("Emulator reset cleanly");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const runSimulateWebhook = async (params: SimulateWebhookParams, fallback: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.simulateWebhook(params);
      setNotice(res.summary ?? fallback);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const renderResourceList = (items: readonly ResourceAssociation[], colored: boolean) => (
    <ul aria-label="Associated resources" className="space-y-0.5">
      {items.map((resource) => {
        const href = resolveResourceDestinationUrl(resource, thread?.id ?? "");
        return (
          <li
            key={resource.id}
            className="group flex items-center gap-1 rounded-lg px-2 py-1.5 transition-colors hover:bg-default/50"
          >
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="flex min-w-0 flex-1 items-center gap-2 text-left"
            >
              <span className="shrink-0">
                <ResourceTypeIcon type={resource.type} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span
                    className={`truncate text-xs ${
                      colored ? "font-semibold text-foreground" : "font-medium text-foreground/85"
                    }`}
                  >
                    {resource.displayName}
                  </span>
                  <ExternalLink className="size-2.5 shrink-0 text-muted opacity-0 transition-opacity group-hover:opacity-100" />
                </span>
                <span className="flex items-center gap-1.5 text-[10px] text-muted">
                  <span className="truncate">{resource.subtitle}</span>
                  {colored && resource.role === "blocking" && (
                    <span className="shrink-0 font-medium text-accent">· required</span>
                  )}
                </span>
              </span>
              <ResourceStatusChip resource={resource} colored={colored} />
            </a>

            <Dropdown>
              <Dropdown.Trigger
                aria-label={`Actions for ${resource.displayName}`}
                isDisabled={busy}
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted opacity-70 transition-opacity hover:bg-default hover:text-foreground group-hover:opacity-100"
              >
                <MoreHorizontal className="size-3.5" />
              </Dropdown.Trigger>
              <Dropdown.Popover>
                <Dropdown.Menu
                  aria-label={`Context menu for ${resource.displayName}`}
                  onAction={(key) => {
                    const k = String(key);
                    if (k === "open") {
                      window.open(href, "_blank", "noopener,noreferrer");
                    } else if (k === "toggle_role") {
                      props.onToggleRole(
                        resource.id,
                        resource.role === "blocking" ? "informational" : "blocking",
                      );
                    } else if (k === "fix_ci") {
                      props.onSendIntent(
                        composeIntentInstruction({ intentId: "fix_ci", resource }).text,
                      );
                    } else if (k === "sleep_sandbox" && resource.metadata.sandboxId) {
                      void runSandboxSleep(resource.metadata.sandboxId);
                    } else if (k === "reset_emulator") {
                      void runEmulatorReset();
                    } else if (
                      k === "sim_ci_fail" &&
                      resource.metadata.owner &&
                      resource.metadata.repo &&
                      resource.metadata.number
                    ) {
                      void runSimulateWebhook(
                        {
                          kind: "ci_failed",
                          owner: resource.metadata.owner,
                          repo: resource.metadata.repo,
                          number: resource.metadata.number,
                          sha: resource.metadata.sha,
                        },
                        "Simulated CI failure",
                      );
                    } else if (
                      k === "sim_ci_pass" &&
                      resource.metadata.owner &&
                      resource.metadata.repo &&
                      resource.metadata.number
                    ) {
                      void runSimulateWebhook(
                        {
                          kind: "ci_passed",
                          owner: resource.metadata.owner,
                          repo: resource.metadata.repo,
                          number: resource.metadata.number,
                          sha: resource.metadata.sha,
                        },
                        "Simulated CI pass",
                      );
                    } else if (
                      k === "sim_merge" &&
                      resource.metadata.owner &&
                      resource.metadata.repo &&
                      resource.metadata.number
                    ) {
                      void runSimulateWebhook(
                        {
                          kind: "pr_merged",
                          owner: resource.metadata.owner,
                          repo: resource.metadata.repo,
                          number: resource.metadata.number,
                          sha: resource.metadata.sha,
                        },
                        "Simulated PR merge",
                      );
                    } else if (k === "remove") {
                      props.onRemoveResource(resource.id);
                    }
                  }}
                >
                  <Dropdown.Item id="open">
                    <span className="inline-flex items-center gap-2 text-xs">
                      <ExternalLink className="size-3.5 text-muted" />
                      <span>Open in new tab</span>
                    </span>
                  </Dropdown.Item>
                  <Dropdown.Item id="toggle_role">
                    <span className="inline-flex items-center gap-2 text-xs">
                      <ShieldCheck className="size-3.5 text-muted" />
                      <span>
                        {resource.role === "blocking"
                          ? "Make informational"
                          : "Require for settlement"}
                      </span>
                    </span>
                  </Dropdown.Item>
                  {resource.resolution === "failed" && (
                    <Dropdown.Item id="fix_ci">
                      <span className="inline-flex items-center gap-2 text-xs">
                        <Terminal className="size-3.5 text-accent" />
                        <span>Ask agent to fix</span>
                      </span>
                    </Dropdown.Item>
                  )}
                  {resource.type === "sandbox" && resource.metadata.sandboxId && (
                    <Dropdown.Item id="sleep_sandbox">
                      <span className="inline-flex items-center gap-2 text-xs">
                        <Moon className="size-3.5 text-muted" />
                        <span>Checkpoint &amp; sleep</span>
                      </span>
                    </Dropdown.Item>
                  )}
                  {resource.type === "mockingbird_fleet" && (
                    <Dropdown.Item id="reset_emulator">
                      <span className="inline-flex items-center gap-2 text-xs">
                        <RotateCcw className="size-3.5 text-muted" />
                        <span>Reset emulator</span>
                      </span>
                    </Dropdown.Item>
                  )}
                  {props.emulatorMode &&
                    resource.type === "github_pr" &&
                    resource.metadata.owner &&
                    resource.metadata.repo &&
                    resource.metadata.number && (
                      <>
                        <Dropdown.Item id="sim_ci_fail">
                          <span className="inline-flex items-center gap-2 text-xs">
                            <XCircle className="size-3.5 text-danger" />
                            <span>Simulate CI Fail</span>
                          </span>
                        </Dropdown.Item>
                        <Dropdown.Item id="sim_ci_pass">
                          <span className="inline-flex items-center gap-2 text-xs">
                            <CheckCircle2 className="size-3.5 text-success" />
                            <span>Simulate CI Pass</span>
                          </span>
                        </Dropdown.Item>
                        <Dropdown.Item id="sim_merge">
                          <span className="inline-flex items-center gap-2 text-xs">
                            <GitMerge className="size-3.5 text-accent" />
                            <span>Merge PR (webhook)</span>
                          </span>
                        </Dropdown.Item>
                      </>
                    )}
                  <Dropdown.Item id="remove" variant="danger">
                    <span className="inline-flex items-center gap-2 text-xs">
                      <Trash2 className="size-3.5" />
                      <span>Remove from thread</span>
                    </span>
                  </Dropdown.Item>
                </Dropdown.Menu>
              </Dropdown.Popover>
            </Dropdown>
          </li>
        );
      })}
    </ul>
  );

  const attentionItems = grouped.attention;
  const attentionCollapsed = collapsed.attention;

  return (
    <aside
      aria-label="Resources"
      className="flex h-full w-full flex-col bg-surface text-foreground select-none"
    >
      {/* Aligned h-10 Sub-Header (exact same level as Threads & Thread headers) */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-semibold tracking-tight text-foreground">
            Resources
          </span>
          <Chip size="sm" variant="soft" className="h-4 min-w-4 px-1.5 text-[10px] font-semibold tabular-nums">
            {resources.length}
          </Chip>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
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
                <Dropdown.Item id="mention:@repo:">
                  <span className="inline-flex w-full items-center gap-2 text-xs">
                    <FolderGit2 className="size-3.5 text-muted" />
                    <span>Repository</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@repo:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@file:">
                  <span className="inline-flex w-full items-center gap-2 text-xs">
                    <FileText className="size-3.5 text-muted" />
                    <span>File</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@file:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@pr:">
                  <span className="inline-flex w-full items-center gap-2 text-xs">
                    <GitPullRequest className="size-3.5 text-accent" />
                    <span>Pull Request</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@pr:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@issue:">
                  <span className="inline-flex w-full items-center gap-2 text-xs">
                    <CircleDot className="size-3.5 text-success" />
                    <span>Issue</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@issue:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@emulator:">
                  <span className="inline-flex w-full items-center gap-2 text-xs">
                    <Server className="size-3.5 text-success" />
                    <span>Emulator</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@emulator:</span>
                  </span>
                </Dropdown.Item>
                <Dropdown.Item id="mention:@url:">
                  <span className="inline-flex w-full items-center gap-2 text-xs">
                    <Link2 className="size-3.5 text-muted" />
                    <span>URL</span>
                    <span className="ml-auto font-mono text-[10px] text-muted">@url:</span>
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
                    <span>Configure Emulator</span>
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

      {notice && (
        <Surface
          variant="secondary"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-1.5 text-[11px] text-muted"
        >
          <span className="truncate">{notice}</span>
          <Button
            size="sm"
            variant="ghost"
            isIconOnly
            aria-label="Dismiss notice"
            onPress={() => setNotice(null)}
            className="size-5 min-w-5 shrink-0 text-muted hover:text-foreground"
          >
            <X className="size-3" />
          </Button>
        </Surface>
      )}

      {/* Symmetric 3-Section Resource Navigation: Attention (blue, top) | Working & Settled (neutral, bottom dock) */}
      <nav aria-label="Resource sections" className="flex min-h-0 flex-1 flex-col">
        {/* Upper scrollable area: Attention only */}
        <ScrollShadow className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          <section aria-label={ATTENTION_SECTION.label} className="space-y-0.5">
            <button
              type="button"
              onClick={() => toggleSection("attention")}
              aria-expanded={!attentionCollapsed}
              className="flex w-full items-center justify-between gap-1.5 rounded-md px-2 py-1 text-left text-[11px] font-medium text-foreground/90 transition-colors hover:bg-default/50"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <CircleDot className="size-3.5 shrink-0 text-accent" />
                <span className="truncate">{ATTENTION_SECTION.label}</span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1">
                <Chip
                  size="sm"
                  variant="soft"
                  color="accent"
                  className="h-4 min-w-4 px-1.5 text-[10px] font-semibold tabular-nums"
                >
                  {attentionItems.length}
                </Chip>
                {attentionCollapsed ? (
                  <ChevronRight className="size-3 shrink-0 text-muted" />
                ) : (
                  <ChevronDown className="size-3 shrink-0 text-muted" />
                )}
              </span>
            </button>

            {!attentionCollapsed && (
              <div className="space-y-0.5 pt-0.5">
                {attentionItems.length === 0 ? (
                  <p className="px-2.5 py-1.5 text-[11px] text-muted/80">
                    {ATTENTION_SECTION.emptyText}
                  </p>
                ) : (
                  renderResourceList(attentionItems, true)
                )}
              </div>
            )}
          </section>
        </ScrollShadow>

        {/* Bottom-anchored strictly neutral dock: Working & Settled (collapsed by default) */}
        <Separator />
        <div className="shrink-0 space-y-0.5 px-2 py-1.5">
          {NEUTRAL_DOCK_SECTIONS.map((section) => {
            const items = grouped[section.key];
            const isCollapsed = collapsed[section.key];

            return (
              <section key={section.key} aria-label={section.label}>
                <button
                  type="button"
                  onClick={() => toggleSection(section.key)}
                  aria-expanded={!isCollapsed}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs font-medium text-muted transition-colors hover:bg-default/50 hover:text-foreground"
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <NeutralResourceSectionIcon section={section.key} />
                    <span className="truncate">{section.label}</span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 tabular-nums text-[11px] text-muted">
                    <span>{items.length}</span>
                    {isCollapsed ? (
                      <ChevronRight className="size-3.5 opacity-70" />
                    ) : (
                      <ChevronDown className="size-3.5 opacity-70" />
                    )}
                  </span>
                </button>

                {!isCollapsed && (
                  <div className="mt-0.5 max-h-48 overflow-y-auto pb-1">
                    {items.length === 0 ? (
                      <p className="px-2.5 py-1 text-[11px] text-muted/80">{section.emptyText}</p>
                    ) : (
                      renderResourceList(items, false)
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </nav>

      {/* Compact Agent-Native Intent Shortcuts */}
      <Separator />
      <div className="shrink-0 space-y-1.5 px-3 py-2.5">
        <p className="text-[10px] font-medium tracking-wide text-muted uppercase">Agent Actions</p>
        <div className="flex flex-wrap gap-1">
          {INTENT_SHORTCUTS.map((shortcut) => (
            <Button
              key={shortcut.id}
              size="sm"
              variant="ghost"
              onPress={() => {
                const composed = composeIntentInstruction({ intentId: shortcut.id });
                props.onSendIntent(composed.text);
              }}
              className="h-6 rounded-md border border-border/70 px-2 text-[11px] font-normal text-muted hover:bg-default/60 hover:text-foreground"
            >
              {shortcut.label}
            </Button>
          ))}
        </div>
      </div>
    </aside>
  );
}

function NeutralResourceSectionIcon({ section }: { section: ResourceSection }) {
  switch (section) {
    case "working":
      return <Loader2 className="size-3.5 text-muted" />;
    case "settled":
      return <CheckCircle2 className="size-3.5 text-muted" />;
    case "attention":
      return <CircleDot className="size-3.5 text-muted" />;
  }
}

function ResourceStatusChip(props: { resource: ResourceAssociation; colored: boolean }) {
  const color = !props.colored
    ? "default"
    : props.resource.resolution === "failed"
      ? "danger"
      : "accent";

  return (
    <Chip
      size="sm"
      variant="soft"
      color={color}
      className="h-5 shrink-0 px-1.5 text-[10px] font-medium whitespace-nowrap"
    >
      {props.resource.state}
    </Chip>
  );
}
