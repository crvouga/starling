import { useMemo, useRef, useState } from "react";
import { Button, Chip, ScrollShadow, Separator, Surface } from "@heroui/react";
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
  Copy,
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
import { usePaneKeyHandler, useRovingTabindex } from "../keyboard/list-navigation.ts";
import { findHotkeyItem, useMenu, type MenuEntry } from "./ContextMenu.tsx";
import { ResourceTypeIcon } from "./ThreadPane.tsx";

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
        icon: <ExternalLink className="size-3.5" />,
        shortcut: "enter",
        hotkey: "o",
        onSelect: () => window.open(href, "_blank", "noopener,noreferrer"),
      },
      {
        id: "copy_link",
        label: "Copy link",
        icon: <Copy className="size-3.5" />,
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
        icon: <ShieldCheck className="size-3.5" />,
        hotkey: "r",
        onSelect: () =>
          props.onToggleRole(resource.id, resource.role === "blocking" ? "informational" : "blocking"),
      },
    ];
    if (resource.resolution === "failed") {
      entries.push({
        id: "fix_ci",
        label: "Ask agent to fix",
        icon: <Terminal className="size-3.5 text-accent" />,
        hotkey: "f",
        onSelect: () =>
          props.onSendIntent(composeIntentInstruction({ intentId: "fix_ci", resource }).text),
      });
    }
    if (resource.type === "sandbox" && resource.metadata.sandboxId) {
      const sandboxId = resource.metadata.sandboxId;
      entries.push({
        id: "sleep_sandbox",
        label: "Checkpoint & sleep",
        icon: <Moon className="size-3.5" />,
        onSelect: () => void runSandboxSleep(sandboxId),
      });
    }
    if (resource.type === "mockingbird_fleet") {
      entries.push({
        id: "reset_emulator",
        label: "Reset emulator",
        icon: <RotateCcw className="size-3.5" />,
        onSelect: () => void runEmulatorReset(),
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
          icon: <XCircle className="size-3.5 text-danger" />,
          onSelect: () => simulate(resource, "ci_failed", "Simulated CI failure"),
        },
        {
          id: "sim_ci_pass",
          label: "Simulate CI Pass",
          icon: <CheckCircle2 className="size-3.5 text-success" />,
          onSelect: () => simulate(resource, "ci_passed", "Simulated CI pass"),
        },
        {
          id: "sim_merge",
          label: "Merge PR (webhook)",
          icon: <GitMerge className="size-3.5 text-accent" />,
          onSelect: () => simulate(resource, "pr_merged", "Simulated PR merge"),
        },
      );
    }
    entries.push(
      { id: "sep_remove", type: "separator" },
      {
        id: "remove",
        label: "Remove from thread",
        icon: <Trash2 className="size-3.5" />,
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
      icon: <FolderGit2 className="size-3.5" />,
      onSelect: () => props.onAddMentionPrefix("@repo:"),
    },
    {
      id: "mention:@file:",
      label: "File",
      detail: "@file:",
      hotkey: "f",
      icon: <FileText className="size-3.5" />,
      onSelect: () => props.onAddMentionPrefix("@file:"),
    },
    {
      id: "mention:@pr:",
      label: "Pull Request",
      detail: "@pr:",
      hotkey: "p",
      icon: <GitPullRequest className="size-3.5 text-accent" />,
      onSelect: () => props.onAddMentionPrefix("@pr:"),
    },
    {
      id: "mention:@issue:",
      label: "Issue",
      detail: "@issue:",
      hotkey: "i",
      icon: <CircleDot className="size-3.5 text-success" />,
      onSelect: () => props.onAddMentionPrefix("@issue:"),
    },
    {
      id: "mention:@emulator:",
      label: "Emulator",
      detail: "@emulator:",
      hotkey: "e",
      icon: <Server className="size-3.5 text-success" />,
      onSelect: () => props.onAddMentionPrefix("@emulator:"),
    },
    {
      id: "mention:@url:",
      label: "URL",
      detail: "@url:",
      hotkey: "u",
      icon: <Link2 className="size-3.5" />,
      onSelect: () => props.onAddMentionPrefix("@url:"),
    },
    { id: "sep_intents", type: "separator" },
    {
      id: "intent:start_preview",
      label: "Start Preview",
      hotkey: "v",
      icon: <Globe className="size-3.5 text-accent" />,
      onSelect: () => props.onSendIntent(composeIntentInstruction({ intentId: "start_preview" }).text),
    },
    {
      id: "intent:add_service",
      label: "Configure Emulator",
      hotkey: "c",
      icon: <Server className="size-3.5" />,
      onSelect: () => props.onSendIntent(composeIntentInstruction({ intentId: "add_service" }).text),
    },
    {
      id: "intent:add_script",
      label: "Add Script",
      hotkey: "s",
      icon: <Terminal className="size-3.5" />,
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
        return (
          <li
            key={resource.id}
            onContextMenu={(e) =>
              menu.openFromEvent(e, resourceMenu(resource), `Context menu for ${resource.displayName}`)
            }
            className="group flex items-center gap-1 rounded-lg px-2 py-1.5 transition-colors hover:bg-default/50 focus-within:bg-default/50"
          >
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              data-kb-item=""
              data-resource-id={resource.id}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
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
                  <ExternalLink className="size-2.5 shrink-0 text-muted opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100" />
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
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted opacity-70 transition-opacity hover:bg-default hover:text-foreground group-hover:opacity-100 disabled:opacity-40"
            >
              <MoreHorizontal className="size-3.5" />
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
      className="flex h-full w-full flex-col bg-surface text-foreground select-none"
    >
      {/* Aligned h-10 Sub-Header (exact same level as Threads & Thread headers) */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span
            data-shortcut="pane.focusResources"
            className="truncate text-[13px] font-semibold tracking-tight text-foreground"
          >
            Resources
          </span>
          <Chip size="sm" variant="soft" className="h-4 min-w-4 px-1.5 text-[10px] font-semibold tabular-nums">
            {resources.length}
          </Chip>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            aria-label="Add resource"
            aria-haspopup="menu"
            data-shortcut="resources.add"
            onClick={(e) => openAddMenu(e.currentTarget)}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-default/70 hover:text-foreground"
          >
            <Plus className="size-3.5" />
          </button>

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
      <nav
        aria-label="Resource sections"
        onContextMenu={(e) => menu.openFromEvent(e, addMenu(), "Add resource options")}
        className="flex min-h-0 flex-1 flex-col"
      >
        {/* Upper scrollable area: Attention only */}
        <ScrollShadow className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          <section aria-label={ATTENTION_SECTION.label} className="space-y-0.5">
            <button
              type="button"
              data-kb-item=""
              data-section="attention"
              onClick={() => toggleSection("attention")}
              onContextMenu={(e) => menu.openFromEvent(e, sectionMenu("attention"), "Section actions")}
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
                  data-kb-item=""
                  data-section={section.key}
                  onClick={() => toggleSection(section.key)}
                  onContextMenu={(e) => menu.openFromEvent(e, sectionMenu(section.key), "Section actions")}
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
