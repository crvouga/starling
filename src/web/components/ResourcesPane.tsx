import { useMemo, useState } from "react";
import { Chip, Dropdown, ScrollShadow, Separator, Surface } from "@heroui/react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  ExternalLink,
  GitMerge,
  Moon,
  MoreHorizontal,
  Plus,
  ShieldCheck,
  Terminal,
  Trash2,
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
import {
  humanizeState,
  ICON_BUTTON_CLASS,
  IconButton,
  ResourceStateGlyph,
  ResourceTypeIcon,
  SectionIcon,
} from "../ui/icons.tsx";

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

  const runSandboxSleep = async () => {
    if (!thread) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.sleepThreadSandbox(thread.id);
      setNotice(
        res.released
          ? "Workspace saved & sleeping ($0/hr)"
          : "Workspace is busy — try again when the agent is idle",
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  /** Previews are served from signed, short-lived URLs minted per click and opened in a NEW tab. */
  const openPreview = async (resource: ResourceAssociation) => {
    const port = resource.metadata.port;
    if (!thread || !port) return;
    // Open synchronously so the browser attributes the tab to the user's click.
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    setBusy(true);
    setNotice(null);
    try {
      const { url } = await api.createThreadPreview(thread.id, port);
      if (tab) tab.location.href = url;
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch (err) {
      tab?.close();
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
        const isSignedPreview = resource.type === "preview" && !resource.url && Boolean(resource.metadata.port);
        const subtitle = [
          humanizeState(resource.state),
          colored && resource.role === "blocking" ? "Required" : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <li
            key={resource.id}
            className="group flex items-center gap-1 rounded-xl pr-1 pl-3 transition-colors hover:bg-default/60"
          >
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={
                isSignedPreview
                  ? (event) => {
                      event.preventDefault();
                      void openPreview(resource);
                    }
                  : undefined
              }
              className="flex min-h-14 min-w-0 flex-1 items-center gap-3 py-2 text-left md:min-h-12"
            >
              <ResourceTypeIcon type={resource.type} className="size-5 md:size-4" />
              <span className="min-w-0 flex-1">
                <span
                  className={`block truncate text-base leading-snug md:text-sm ${
                    colored ? "font-semibold text-foreground" : "font-medium text-foreground/85"
                  }`}
                >
                  {resource.displayName}
                </span>
                <span className="block truncate text-sm text-muted md:text-xs">{subtitle}</span>
              </span>
              <ResourceStateGlyph resource={resource} />
            </a>

            <Dropdown>
              <Dropdown.Trigger
                aria-label={`Actions for ${resource.displayName}`}
                isDisabled={busy}
                className={ICON_BUTTON_CLASS}
              >
                <MoreHorizontal />
              </Dropdown.Trigger>
              <Dropdown.Popover>
                <Dropdown.Menu
                  aria-label={`Context menu for ${resource.displayName}`}
                  onAction={(key) => {
                    const k = String(key);
                    if (k === "open") {
                      if (isSignedPreview) void openPreview(resource);
                      else window.open(href, "_blank", "noopener,noreferrer");
                    } else if (k === "toggle_role") {
                      props.onToggleRole(
                        resource.id,
                        resource.role === "blocking" ? "informational" : "blocking",
                      );
                    } else if (k === "fix_ci") {
                      props.onSendIntent(
                        composeIntentInstruction({ intentId: "fix_ci", resource }).text,
                      );
                    } else if (k === "sleep_sandbox") {
                      void runSandboxSleep();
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
                    <MenuLabel icon={<ExternalLink />}>Open in new tab</MenuLabel>
                  </Dropdown.Item>
                  <Dropdown.Item id="toggle_role">
                    <MenuLabel icon={<ShieldCheck />}>
                      {resource.role === "blocking" ? "Make informational" : "Require for settlement"}
                    </MenuLabel>
                  </Dropdown.Item>
                  {resource.resolution === "failed" && (
                    <Dropdown.Item id="fix_ci">
                      <MenuLabel icon={<Terminal />}>Ask agent to fix</MenuLabel>
                    </Dropdown.Item>
                  )}
                  {(resource.type === "sandbox" ||
                    resource.availableActions.some((a) => a.kind === "sleep_sandbox")) && (
                    <Dropdown.Item id="sleep_sandbox">
                      <MenuLabel icon={<Moon />}>Checkpoint &amp; sleep</MenuLabel>
                    </Dropdown.Item>
                  )}
                  {props.emulatorMode &&
                    resource.type === "github_pr" &&
                    resource.metadata.owner &&
                    resource.metadata.repo &&
                    resource.metadata.number && (
                      <>
                        <Dropdown.Item id="sim_ci_fail">
                          <MenuLabel icon={<CircleAlert />}>Simulate CI Fail</MenuLabel>
                        </Dropdown.Item>
                        <Dropdown.Item id="sim_ci_pass">
                          <MenuLabel icon={<CircleCheck />}>Simulate CI Pass</MenuLabel>
                        </Dropdown.Item>
                        <Dropdown.Item id="sim_merge">
                          <MenuLabel icon={<GitMerge />}>Merge PR (webhook)</MenuLabel>
                        </Dropdown.Item>
                      </>
                    )}
                  <Dropdown.Item id="remove" variant="danger">
                    <MenuLabel icon={<Trash2 />}>Remove from thread</MenuLabel>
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
      className="safe-top flex h-full w-full flex-col bg-surface text-foreground select-none"
    >
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border/60 pr-2 pl-4 md:h-12">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-lg font-semibold tracking-tight text-foreground md:text-[0.9375rem]">
            Resources
          </span>
          <span className="text-sm tabular-nums text-muted md:text-xs">{resources.length}</span>
        </div>

        <div className="flex shrink-0 items-center">
          <Dropdown>
            <Dropdown.Trigger aria-label="Add resource" className={ICON_BUTTON_CLASS}>
              <Plus />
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
                {ADD_RESOURCE_MENTIONS.map((item) => (
                  <Dropdown.Item key={item.prefix} id={`mention:${item.prefix}`}>
                    <MenuLabel icon={<ResourceTypeIcon type={item.type} />} hint={item.prefix}>
                      {item.label}
                    </MenuLabel>
                  </Dropdown.Item>
                ))}
                <Dropdown.Item id="intent:start_preview">
                  <MenuLabel icon={<ResourceTypeIcon type="preview" />}>Start Preview</MenuLabel>
                </Dropdown.Item>
                <Dropdown.Item id="intent:add_service">
                  <MenuLabel icon={<ResourceTypeIcon type="mockingbird_fleet" />}>
                    Configure Emulator
                  </MenuLabel>
                </Dropdown.Item>
                <Dropdown.Item id="intent:add_script">
                  <MenuLabel icon={<Terminal />}>Add Script</MenuLabel>
                </Dropdown.Item>
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>

          <IconButton label="Close resources pane" icon={ChevronRight} onPress={props.onClose} />
        </div>
      </div>

      {notice && (
        <Surface
          variant="secondary"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 py-1 pr-1 pl-4 text-sm text-muted md:text-xs"
        >
          <span className="truncate">{notice}</span>
          <IconButton label="Dismiss notice" icon={ChevronUp} onPress={() => setNotice(null)} />
        </Surface>
      )}

      {/* Attention (colored, top) | Working & Settled (neutral, bottom dock) */}
      <nav aria-label="Resource sections" className="flex min-h-0 flex-1 flex-col">
        <ScrollShadow className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          <section aria-label={ATTENTION_SECTION.label} className="space-y-1">
            <button
              type="button"
              onClick={() => toggleSection("attention")}
              aria-expanded={!attentionCollapsed}
              className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-3 text-left transition-colors hover:bg-default/60 md:min-h-9"
            >
              <span className="inline-flex min-w-0 items-center gap-2.5">
                <SectionIcon section="attention" className="size-5 md:size-4" />
                <span className="truncate text-base font-semibold text-foreground md:text-sm">
                  {ATTENTION_SECTION.label}
                </span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-2">
                {attentionItems.length > 0 && (
                  <Chip
                    size="sm"
                    variant="soft"
                    color="accent"
                    className="h-5 min-w-5 justify-center px-1.5 text-xs font-semibold tabular-nums"
                  >
                    {attentionItems.length}
                  </Chip>
                )}
                {attentionCollapsed ? (
                  <ChevronRight className="size-4 shrink-0 text-muted" />
                ) : (
                  <ChevronDown className="size-4 shrink-0 text-muted" />
                )}
              </span>
            </button>

            {!attentionCollapsed && (
              <div className="space-y-0.5">
                {attentionItems.length === 0 ? (
                  <p className="px-3 py-2 text-sm text-muted md:text-xs">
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
        <div className="safe-bottom shrink-0 space-y-0.5 px-2 py-2">
          {NEUTRAL_DOCK_SECTIONS.map((section) => {
            const items = grouped[section.key];
            const isCollapsed = collapsed[section.key];

            return (
              <section key={section.key} aria-label={section.label}>
                <button
                  type="button"
                  onClick={() => toggleSection(section.key)}
                  aria-expanded={!isCollapsed}
                  className="flex min-h-11 w-full items-center justify-between rounded-xl px-3 text-base font-medium text-muted transition-colors hover:bg-default/60 hover:text-foreground md:min-h-9 md:text-sm"
                >
                  <span className="inline-flex min-w-0 items-center gap-2.5">
                    <SectionIcon section={section.key} className="size-5 md:size-4" />
                    <span className="truncate">{section.label}</span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-2 tabular-nums">
                    <span className="text-sm md:text-xs">{items.length}</span>
                    {isCollapsed ? (
                      <ChevronRight className="size-4 shrink-0 opacity-70" />
                    ) : (
                      <ChevronDown className="size-4 shrink-0 opacity-70" />
                    )}
                  </span>
                </button>

                {!isCollapsed && (
                  <div className="mt-0.5 max-h-64 overflow-y-auto pb-1">
                    {items.length === 0 ? (
                      <p className="px-3 py-2 text-sm text-muted md:text-xs">{section.emptyText}</p>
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
    </aside>
  );
}

const ADD_RESOURCE_MENTIONS: readonly {
  readonly prefix: string;
  readonly label: string;
  readonly type: ResourceAssociation["type"];
}[] = [
  { prefix: "@repo:", label: "Repository", type: "github_repo" },
  { prefix: "@file:", label: "File", type: "artifact" },
  { prefix: "@pr:", label: "Pull Request", type: "github_pr" },
  { prefix: "@issue:", label: "Issue", type: "github_issue" },
  { prefix: "@emulator:", label: "Emulator", type: "mockingbird_fleet" },
  { prefix: "@url:", label: "URL", type: "url" },
];

/** Menu row: neutral leading icon, label, optional mono hint. Sized for touch. */
function MenuLabel(props: { icon: React.ReactNode; hint?: string; children: React.ReactNode }) {
  return (
    <span className="flex w-full items-center gap-3 py-1 text-base md:gap-2.5 md:py-0 md:text-sm [&>svg]:size-5 [&>svg]:shrink-0 [&>svg]:text-muted md:[&>svg]:size-4">
      {props.icon}
      <span className="min-w-0 flex-1 truncate">{props.children}</span>
      {props.hint && <span className="font-mono text-xs text-muted">{props.hint}</span>}
    </span>
  );
}
