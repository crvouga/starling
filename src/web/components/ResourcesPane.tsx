import { useMemo, useRef, useState } from "react";
import { Chip, ScrollShadow, Separator, Surface } from "@heroui/react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  Copy,
  ExternalLink,
  GitMerge,
  Moon,
  MoreHorizontal,
  Plus,
  ShieldCheck,
  Terminal,
  Trash2,
} from "lucide-react";
import { formatBytes, formatDurationSeconds, formatUsd } from "../../domain/cost.ts";
import { composeIntentInstruction, type IntentShortcutId } from "../../domain/intents.ts";
import {
  groupResourcesBySection,
  resolveResourceDestinationUrl,
  type ResourceAssociation,
  type ResourceRole,
  type ResourceSection,
} from "../../domain/resources.ts";
import type { ThreadSnapshot } from "../../domain/thread.ts";
import { getThreadSandbox } from "../../sync/queries.ts";
import { useQuery } from "../../sync/react.tsx";
import { api, type SimulateWebhookParams } from "../api.ts";
import {
  humanizeState,
  ICON_BUTTON_CLASS,
  IconButton,
  ResourceStateGlyph,
  ResourceTypeIcon,
  SectionIcon,
} from "../ui/icons.tsx";
import { usePaneKeyHandler, useRovingTabindex } from "../keyboard/list-navigation.ts";
import { findHotkeyItem, useMenu, type MenuEntry } from "./ContextMenu.tsx";

interface ResourcesPaneProps {
  readonly thread: ThreadSnapshot | null;
  readonly onClose: () => void;
  readonly onToggleRole: (resourceId: string, role: ResourceRole) => void;
  readonly onRemoveResource: (resourceId: string) => void;
  readonly onSendIntent: (text: string) => void;
  readonly onAddMentionPrefix: (prefix: string) => void;
  readonly emulatorMode?: boolean;
  /** Escape inside the list hands focus back to the composer. */
  readonly onExit?: () => void;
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
  const threadSandbox = useQuery(getThreadSandbox, { threadId: thread?.id ?? null }, null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Mirror ThreadsPane: only Attention is expanded by default; Working & Settled are neutral and collapsed at bottom.
  const [collapsed, setCollapsed] = useState<Record<ResourceSection, boolean>>({
    attention: false,
    working: true,
    settled: true,
  });

  const grouped = useMemo(() => groupResourcesBySection(resources), [resources]);

  const asideRef = useRef<HTMLElement | null>(null);
  const menu = useMenu();
  useRovingTabindex(asideRef);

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

  const absoluteUrl = (href: string) => {
    try {
      return new URL(href, window.location.origin).toString();
    } catch {
      return href;
    }
  };

  const simulate = (resource: ResourceAssociation, kind: SimulateWebhookParams["kind"], label: string) => {
    const { owner, repo, number, sha } = resource.metadata;
    if (!owner || !repo || !number) return;
    void runSimulateWebhook({ kind, owner, repo, number, sha }, label);
  };

  const resourceMenu = (resource: ResourceAssociation): MenuEntry[] => {
    const href = resolveResourceDestinationUrl(resource, thread?.id ?? "");
    const entries: MenuEntry[] = [
      {
        id: "open",
        label: "Open in new tab",
        icon: <ExternalLink />,
        shortcut: "enter",
        hotkey: "o",
        onSelect: () => {
          if (resource.type === "preview" && !resource.url && resource.metadata.port) {
            void openPreview(resource);
          } else {
            window.open(href, "_blank", "noopener,noreferrer");
          }
        },
      },
      {
        id: "copy_link",
        label: "Copy link",
        icon: <Copy />,
        hotkey: "c",
        onSelect: () => {
          void navigator.clipboard?.writeText(absoluteUrl(href)).then(
            () => setNotice("Link copied"),
            () => setNotice("Could not copy link"),
          );
        },
      },
      {
        id: "toggle_role",
        label: resource.role === "blocking" ? "Make informational" : "Require for settlement",
        icon: <ShieldCheck />,
        hotkey: "r",
        onSelect: () =>
          props.onToggleRole(resource.id, resource.role === "blocking" ? "informational" : "blocking"),
      },
    ];
    if (resource.resolution === "failed") {
      entries.push({
        id: "fix_ci",
        label: "Ask agent to fix",
        icon: <Terminal />,
        hotkey: "f",
        onSelect: () =>
          props.onSendIntent(composeIntentInstruction({ intentId: "fix_ci", resource }).text),
      });
    }
    if (
      resource.type === "sandbox" ||
      resource.availableActions.some((a) => a.kind === "sleep_sandbox")
    ) {
      entries.push({
        id: "sleep_sandbox",
        label: "Checkpoint & sleep",
        icon: <Moon />,
        onSelect: () => void runSandboxSleep(),
      });
    }
    if (
      props.emulatorMode &&
      resource.type === "github_pr" &&
      resource.metadata.owner &&
      resource.metadata.repo &&
      resource.metadata.number
    ) {
      entries.push(
        { id: "sep_sim", type: "separator" },
        {
          id: "sim_ci_fail",
          label: "Simulate CI Fail",
          icon: <CircleAlert />,
          onSelect: () => simulate(resource, "ci_failed", "Simulated CI failure"),
        },
        {
          id: "sim_ci_pass",
          label: "Simulate CI Pass",
          icon: <CircleCheck />,
          onSelect: () => simulate(resource, "ci_passed", "Simulated CI pass"),
        },
        {
          id: "sim_merge",
          label: "Merge PR (webhook)",
          icon: <GitMerge />,
          onSelect: () => simulate(resource, "pr_merged", "Simulated PR merge"),
        },
      );
    }
    entries.push(
      { id: "sep_remove", type: "separator" },
      {
        id: "remove",
        label: "Remove from thread",
        icon: <Trash2 />,
        danger: true,
        onSelect: () => props.onRemoveResource(resource.id),
      },
    );
    return entries;
  };

  const addMenu = (): MenuEntry[] => [
    {
      id: "mention:@repo:",
      label: "Repository",
      detail: "@repo:",
      hotkey: "r",
      icon: <ResourceTypeIcon type="github_repo" />,
      onSelect: () => props.onAddMentionPrefix("@repo:"),
    },
    {
      id: "mention:@file:",
      label: "File",
      detail: "@file:",
      hotkey: "f",
      icon: <ResourceTypeIcon type="artifact" />,
      onSelect: () => props.onAddMentionPrefix("@file:"),
    },
    {
      id: "mention:@pr:",
      label: "Pull Request",
      detail: "@pr:",
      hotkey: "p",
      icon: <ResourceTypeIcon type="github_pr" />,
      onSelect: () => props.onAddMentionPrefix("@pr:"),
    },
    {
      id: "mention:@issue:",
      label: "Issue",
      detail: "@issue:",
      hotkey: "i",
      icon: <ResourceTypeIcon type="github_issue" />,
      onSelect: () => props.onAddMentionPrefix("@issue:"),
    },
    {
      id: "mention:@emulator:",
      label: "Emulator",
      detail: "@emulator:",
      hotkey: "e",
      icon: <ResourceTypeIcon type="mockingbird_fleet" />,
      onSelect: () => props.onAddMentionPrefix("@emulator:"),
    },
    {
      id: "mention:@url:",
      label: "URL",
      detail: "@url:",
      hotkey: "u",
      icon: <ResourceTypeIcon type="url" />,
      onSelect: () => props.onAddMentionPrefix("@url:"),
    },
    { id: "sep_intents", type: "separator" },
    {
      id: "intent:start_preview",
      label: "Start Preview",
      hotkey: "v",
      icon: <ResourceTypeIcon type="preview" />,
      onSelect: () => props.onSendIntent(composeIntentInstruction({ intentId: "start_preview" }).text),
    },
    {
      id: "intent:add_service",
      label: "Configure Emulator",
      hotkey: "c",
      icon: <ResourceTypeIcon type="mockingbird_fleet" />,
      onSelect: () => props.onSendIntent(composeIntentInstruction({ intentId: "add_service" }).text),
    },
    {
      id: "intent:add_script",
      label: "Add Script",
      hotkey: "s",
      icon: <Terminal />,
      onSelect: () => props.onSendIntent(composeIntentInstruction({ intentId: "add_script" }).text),
    },
  ];

  const sectionMenu = (key: ResourceSection): MenuEntry[] => [
    {
      id: "toggle",
      label: collapsed[key] ? "Expand section" : "Collapse section",
      onSelect: () => toggleSection(key),
    },
    { id: "sep", type: "separator" },
    {
      id: "expand-all",
      label: "Expand all sections",
      onSelect: () => setCollapsed({ attention: false, working: false, settled: false }),
    },
    {
      id: "collapse-all",
      label: "Collapse all sections",
      onSelect: () => setCollapsed({ attention: true, working: true, settled: true }),
    },
  ];

  const openAddMenu = (anchor?: HTMLElement | null) => {
    const el = anchor ?? asideRef.current?.querySelector<HTMLElement>('[data-shortcut="resources.add"]');
    if (el) menu.openAtElement(el, addMenu(), "Add resource options", "end");
  };

  const onPaneKeyDown = usePaneKeyHandler(asideRef, (e, item) => {
    if (e.key === "Escape") {
      e.preventDefault();
      props.onExit?.();
      return;
    }
    if (e.key.toLowerCase() === "a") {
      e.preventDefault();
      openAddMenu();
      return;
    }
    if (!item) return;
    const sectionKey = item.dataset.section as ResourceSection | undefined;
    if (sectionKey) {
      if (e.key === "ArrowRight") {
        e.preventDefault();
        setCollapsed((prev) => ({ ...prev, [sectionKey]: false }));
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        setCollapsed((prev) => ({ ...prev, [sectionKey]: true }));
      } else if (e.key.toLowerCase() === "m") {
        e.preventDefault();
        menu.openAtElement(item, sectionMenu(sectionKey), "Section actions");
      }
      return;
    }
    const resource = resources.find((r) => r.id === item.dataset.resourceId);
    if (!resource) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      const section = grouped.attention.includes(resource)
        ? "attention"
        : grouped.working.includes(resource)
          ? "working"
          : "settled";
      asideRef.current?.querySelector<HTMLElement>(`[data-section="${section}"]`)?.focus();
      return;
    }
    const items = resourceMenu(resource);
    if (e.key.toLowerCase() === "m") {
      e.preventDefault();
      menu.openAtElement(item, items, `Context menu for ${resource.displayName}`);
      return;
    }
    const hit = findHotkeyItem(items, e.key);
    if (hit && hit.id !== "open") {
      e.preventDefault();
      hit.onSelect?.();
    }
  });

  const renderResourceList = (items: readonly ResourceAssociation[], colored: boolean) => (
    <ul aria-label="Associated resources" className="space-y-0.5">
      {items.map((resource) => {
        const href = resolveResourceDestinationUrl(resource, thread?.id ?? "");
        const isSignedPreview = resource.type === "preview" && !resource.url && Boolean(resource.metadata.port);
        const sandboxDetails: string[] = [];
        if (resource.type === "sandbox" && threadSandbox) {
          if (threadSandbox.computeKind === "own_machine") {
            sandboxDetails.push("Own machine ($0)");
            if (threadSandbox.machineActiveSeconds > 0) {
              sandboxDetails.push(formatDurationSeconds(threadSandbox.machineActiveSeconds));
            }
          } else {
            sandboxDetails.push(formatUsd(threadSandbox.estimatedUsd, { compact: true }));
            if (threadSandbox.cloudActiveSeconds > 0) {
              sandboxDetails.push(formatDurationSeconds(threadSandbox.cloudActiveSeconds));
            }
            if (threadSandbox.checkpointBytes > 0) {
              sandboxDetails.push(formatBytes(threadSandbox.checkpointBytes));
            }
          }
        }
        const subtitle = [
          humanizeState(resource.state),
          ...sandboxDetails,
          colored && resource.role === "blocking" ? "Required" : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <li
            key={resource.id}
            onContextMenu={(e) =>
              menu.openFromEvent(e, resourceMenu(resource), `Context menu for ${resource.displayName}`)
            }
            className="group flex items-center gap-1 rounded-xl pr-1 pl-3 transition-colors hover:bg-default/60 focus-within:bg-default/60"
          >
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              data-kb-item=""
              data-resource-id={resource.id}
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

            <button
              type="button"
              tabIndex={-1}
              aria-label={`Actions for ${resource.displayName}`}
              aria-haspopup="menu"
              disabled={busy}
              onClick={(e) =>
                menu.openAtElement(
                  e.currentTarget,
                  resourceMenu(resource),
                  `Context menu for ${resource.displayName}`,
                  "end",
                )
              }
              className={ICON_BUTTON_CLASS}
            >
              <MoreHorizontal />
            </button>
          </li>
        );
      })}
    </ul>
  );

  const attentionItems = grouped.attention;
  const attentionCollapsed = collapsed.attention;

  return (
    <aside
      ref={asideRef}
      aria-label="Resources"
      data-zone="resources"
      onKeyDown={onPaneKeyDown}
      className="safe-top flex h-full w-full flex-col bg-surface text-foreground select-none"
    >
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border/60 pr-2 pl-4 md:h-12">
        <div className="flex min-w-0 items-baseline gap-2">
          <span
            data-shortcut="pane.focusResources"
            className="truncate text-lg font-semibold tracking-tight text-foreground md:text-[0.9375rem]"
          >
            Resources
          </span>
          <span className="text-sm tabular-nums text-muted md:text-xs">{resources.length}</span>
        </div>

        <div className="flex shrink-0 items-center">
          <button
            type="button"
            aria-label="Add resource"
            aria-haspopup="menu"
            data-shortcut="resources.add"
            onClick={(e) => openAddMenu(e.currentTarget)}
            className={ICON_BUTTON_CLASS}
          >
            <Plus />
          </button>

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
      <nav
        aria-label="Resource sections"
        onContextMenu={(e) => menu.openFromEvent(e, addMenu(), "Add resource options")}
        className="flex min-h-0 flex-1 flex-col"
      >
        <ScrollShadow className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          <section aria-label={ATTENTION_SECTION.label} className="space-y-1">
            <button
              type="button"
              data-kb-item=""
              data-section="attention"
              onClick={() => toggleSection("attention")}
              onContextMenu={(e) => menu.openFromEvent(e, sectionMenu("attention"), "Section actions")}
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
                  data-kb-item=""
                  data-section={section.key}
                  onClick={() => toggleSection(section.key)}
                  onContextMenu={(e) => menu.openFromEvent(e, sectionMenu(section.key), "Section actions")}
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
