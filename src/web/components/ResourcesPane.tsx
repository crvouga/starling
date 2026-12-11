import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ScrollShadow } from "@heroui/react";
import {
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  GitMerge,
  Layers,
  MoreHorizontal,
  Plus,
  RotateCw,
  Terminal,
  X,
} from "lucide-react";
import { formatBytes, formatDurationSeconds, formatUsd } from "../../domain/cost.ts";
import { composeIntentInstruction } from "../../domain/intents.ts";
import {
  groupResourcesBySection,
  resolveResourceDestinationUrl,
  type ResourceAssociation,
} from "../../domain/resources.ts";
import type { ThreadSnapshot } from "../../domain/thread.ts";
import {
  canGoBack,
  canGoForward,
  closeOtherTabs,
  closeTab,
  currentResourceId,
  goBack,
  goForward,
  reopenClosedTab,
  selectTab,
  showIndex,
  type ViewerTab,
  type ViewerTabs,
} from "../../domain/viewer-tabs.ts";
import { getThreadSandbox } from "../../sync/queries.ts";
import { useQuery } from "../../sync/react.tsx";
import { api, type SimulateWebhookParams } from "../api.ts";
import { primaryShortcut } from "../keyboard/catalog.ts";
import { usePaneKeyHandler, useRovingTabindex } from "../keyboard/list-navigation.ts";
import { resourceLinkHandlers, useResourceOpener } from "../resource-opener.ts";
import {
  humanizeState,
  ICON_BUTTON_CLASS,
  IconButton,
  ResourceStateGlyph,
  ResourceTypeIcon,
} from "../ui/icons.tsx";
import { FlipLayer } from "../ui/motion.tsx";
import type { ViewerPageLoad } from "../viewer-state.ts";
import { findHotkeyItem, useMenu, type MenuEntry } from "./ContextMenu.tsx";
import { buildResourceMenu } from "./resource-menu.tsx";
import { ResourceViewer } from "./ResourceViewer.tsx";

interface ResourcesPaneProps {
  /** The selected thread, once its resources are known. */
  readonly thread: ThreadSnapshot | null;
  /** The pane's tabs (see `domain/viewer-tabs.ts`): the index first, then one tab per open resource. */
  readonly tabs: ViewerTabs;
  /** Page loads by resource id. */
  readonly pages: Readonly<Record<string, ViewerPageLoad>>;
  /** Applies a tab transition from `domain/viewer-tabs.ts`. */
  readonly onChangeTabs: (transition: (tabs: ViewerTabs) => ViewerTabs) => void;
  readonly onReload: (resourceId: string) => void;
  readonly onClose: () => void;
  readonly onSendIntent: (text: string) => void;
  readonly onAddMentionPrefix: (prefix: string) => void;
  readonly emulatorMode?: boolean;
  /** Escape hands the keyboard back to the composer. */
  readonly onExit?: () => void;
}

const NO_RESOURCES: readonly ResourceAssociation[] = [];
const INDEX_TAB = "index";

const TAB_CLASS = "flex h-11 items-center rounded-xl transition-colors md:h-9 md:rounded-lg";
const TAB_ON = "bg-default text-foreground";
const TAB_OFF = "text-muted hover:bg-default/60 hover:text-foreground";

/**
 * The Resources pane: nothing but tabs, like a browser. The first tab never closes: it lists every
 * resource of the thread. A resource opens in a tab of its own (the Resource Viewer), with back and
 * forward, and its quick actions one menu away.
 */
export function ResourcesPane(props: ResourcesPaneProps) {
  const { thread, tabs } = props;
  const threadId = thread?.id ?? null;
  const resources = thread?.resources ?? NO_RESOURCES;
  const threadSandbox = useQuery(getThreadSandbox, { threadId }, null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const asideRef = useRef<HTMLElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const menu = useMenu();
  const opener = useResourceOpener();
  useRovingTabindex(asideRef);

  const byId = useMemo(() => new Map(resources.map((r) => [r.id, r] as const)), [resources]);
  // Live resources first, then the ones that are done; no sections.
  const { ordered, settled } = useMemo(() => {
    const grouped = groupResourcesBySection(resources);
    return { ordered: [...grouped.attention, ...grouped.settled], settled: new Set(grouped.settled) };
  }, [resources]);

  const front = tabs.tabs.find((tab) => tab.id === tabs.activeTabId) ?? null;
  const indexInFront = front === null;
  const tabTitle = (tab: ViewerTab) => byId.get(currentResourceId(tab))?.displayName ?? "Resource";

  // The tab in front is always in view, however many tabs the strip holds.
  useEffect(() => {
    const strip = stripRef.current;
    const tab = strip?.querySelector<HTMLElement>('[data-front="true"]');
    if (!strip || !tab) return;
    const outer = strip.getBoundingClientRect();
    const inner = tab.getBoundingClientRect();
    if (inner.left < outer.left) strip.scrollLeft -= outer.left - inner.left;
    else if (inner.right > outer.right) strip.scrollLeft += inner.right - outer.right;
  }, [tabs.activeTabId, tabs.tabs.length]);

  // ---- Menus --------------------------------------------------------------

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

  const simulate = (resource: ResourceAssociation, kind: SimulateWebhookParams["kind"], label: string) => {
    const { owner, repo, number, sha } = resource.metadata;
    if (!owner || !repo || !number) return;
    void runSimulateWebhook({ kind, owner, repo, number, sha }, label);
  };

  /** Open, quick actions, manage: the menu of a resource in the list. */
  const resourceMenu = (resource: ResourceAssociation): MenuEntry[] => {
    if (!threadId) return [];
    const entries = buildResourceMenu({ resource, threadId, opener, onNotice: setNotice });
    if (
      props.emulatorMode &&
      resource.type === "github_pr" &&
      resource.metadata.owner &&
      resource.metadata.repo &&
      resource.metadata.number
    ) {
      // Local development only: stand in for the GitHub webhooks that would follow.
      const removeAt = entries.findIndex((entry) => entry.id === "sep_remove");
      entries.splice(
        removeAt < 0 ? entries.length : removeAt,
        0,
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
    return entries;
  };

  /** A resource tab's menu: where the tab can go, what can be done to its resource, and the tab itself. */
  const tabMenu = (tab: ViewerTab): MenuEntry[] => {
    const resource = byId.get(currentResourceId(tab));
    const inFront = tab.id === tabs.activeTabId;
    const entries: MenuEntry[] = [];
    if (inFront) {
      entries.push(
        {
          id: "back",
          label: "Back",
          icon: <ArrowLeft />,
          shortcut: primaryShortcut("viewer.back"),
          disabled: !canGoBack(tabs),
          onSelect: () => props.onChangeTabs(goBack),
        },
        {
          id: "forward",
          label: "Forward",
          icon: <ArrowRight />,
          shortcut: primaryShortcut("viewer.forward"),
          disabled: !canGoForward(tabs),
          onSelect: () => props.onChangeTabs(goForward),
        },
        {
          id: "reload",
          label: "Reload",
          icon: <RotateCw />,
          shortcut: primaryShortcut("viewer.reload"),
          disabled: !resource,
          onSelect: () => resource && props.onReload(resource.id),
        },
        { id: "sep_page", type: "separator" },
      );
    }
    if (resource && threadId) {
      const actions = buildResourceMenu({ resource, threadId, opener, navigation: false, onNotice: setNotice });
      // A resource without quick actions of its own starts with a separator: leave that out.
      entries.push(...actions.slice(actions[0]?.type === "separator" ? 1 : 0), { id: "sep_tab", type: "separator" });
    }
    entries.push(
      {
        id: "close",
        label: "Close tab",
        icon: <X />,
        shortcut: inFront ? primaryShortcut("viewer.closeTab") : undefined,
        onSelect: () => props.onChangeTabs((t) => closeTab(t, tab.id)),
      },
      {
        id: "close_others",
        label: "Close other tabs",
        disabled: tabs.tabs.length < 2,
        onSelect: () => props.onChangeTabs((t) => closeOtherTabs(t, tab.id)),
      },
      {
        id: "reopen",
        label: "Reopen closed tab",
        shortcut: primaryShortcut("viewer.reopenTab"),
        disabled: tabs.closed.length === 0,
        onSelect: () => props.onChangeTabs(reopenClosedTab),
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

  const openAddMenu = (anchor?: HTMLElement | null) => {
    const el = anchor ?? asideRef.current?.querySelector<HTMLElement>('[data-shortcut="resources.add"]');
    if (el) menu.openAtElement(el, addMenu(), "Add resource options");
  };

  // ---- Keyboard -----------------------------------------------------------

  const onPaneKeyDown = usePaneKeyHandler(asideRef, (e, item) => {
    if (e.key === "Escape") {
      e.preventDefault();
      props.onExit?.();
      return;
    }
    if (!indexInFront) return;
    if (e.key.toLowerCase() === "a") {
      e.preventDefault();
      openAddMenu();
      return;
    }
    const resource = item ? byId.get(item.dataset.resourceId ?? "") : undefined;
    if (!item || !resource) return;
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

  /** ←/→ walk the strip (the index, then the resource tabs), like the tabs of any tab list. */
  const onTabListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const order = [INDEX_TAB, ...tabs.tabs.map((tab) => tab.id)];
    const from = order.indexOf((e.target as HTMLElement).dataset.tabId ?? "");
    if (from < 0) return;
    let to: number | null = null;
    if (e.key === "ArrowRight") to = (from + 1) % order.length;
    else if (e.key === "ArrowLeft") to = (from - 1 + order.length) % order.length;
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = order.length - 1;
    else if ((e.key === "Delete" || e.key === "Backspace") && from > 0) {
      e.preventDefault();
      props.onChangeTabs((t) => closeTab(t, order[from]!));
      return;
    }
    const target = to === null ? undefined : order[to];
    if (target === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    props.onChangeTabs((t) => (target === INDEX_TAB ? showIndex(t) : selectTab(t, target)));
    const strip = e.currentTarget;
    requestAnimationFrame(() => strip.querySelector<HTMLElement>(`[data-tab-id="${target}"]`)?.focus());
  };

  // ---- The index: every resource of the thread ------------------------------

  const subtitleOf = (resource: ResourceAssociation): string => {
    const details: (string | null)[] = [humanizeState(resource.state)];
    if (resource.type === "sandbox" && threadSandbox) {
      if (threadSandbox.computeKind === "own_machine") {
        details.push("Own machine ($0)");
        if (threadSandbox.machineActiveSeconds > 0) details.push(formatDurationSeconds(threadSandbox.machineActiveSeconds));
      } else {
        details.push(formatUsd(threadSandbox.estimatedUsd, { compact: true }));
        if (threadSandbox.cloudActiveSeconds > 0) details.push(formatDurationSeconds(threadSandbox.cloudActiveSeconds));
        if (threadSandbox.checkpointBytes > 0) details.push(formatBytes(threadSandbox.checkpointBytes));
      }
    }
    if (!settled.has(resource) && resource.role === "blocking") details.push("Required");
    return details.filter(Boolean).join(" · ");
  };

  const index = (
    <FlipLayer containerRef={asideRef}>
      <ScrollShadow
        onContextMenu={(e) => menu.openFromEvent(e, addMenu(), "Add resource options")}
        className="safe-bottom absolute inset-0 overflow-y-auto px-2 py-2"
      >
        <ul aria-label="Associated resources" className="space-y-0.5">
          {ordered.map((resource) => {
            const live = !settled.has(resource);
            return (
              <li
                key={resource.id}
                data-flip-id={resource.id}
                data-flip-group="resources"
                onContextMenu={(e) =>
                  menu.openFromEvent(e, resourceMenu(resource), `Context menu for ${resource.displayName}`)
                }
                className="group flex items-center gap-1 rounded-xl pr-1 pl-3 transition-colors hover:bg-default/60 focus-within:bg-default/60"
              >
                <a
                  href={resolveResourceDestinationUrl(resource, threadId ?? "")}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-kb-item=""
                  data-resource-id={resource.id}
                  // Click / Enter: a tab for the resource. ⌘/Ctrl-click or middle-click: in the background.
                  {...(threadId ? resourceLinkHandlers(opener, resource, threadId) : {})}
                  className="flex min-h-14 min-w-0 flex-1 items-center gap-3 py-2 text-left md:min-h-12"
                >
                  <ResourceTypeIcon type={resource.type} className="size-5 md:size-4" />
                  <span className="min-w-0 flex-1">
                    <span
                      className={`block truncate text-base leading-snug md:text-sm ${
                        live ? "font-semibold text-foreground" : "font-medium text-foreground/85"
                      }`}
                    >
                      {resource.displayName}
                    </span>
                    <span className="block truncate text-sm text-muted md:text-xs">{subtitleOf(resource)}</span>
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

        <button
          type="button"
          data-kb-item=""
          data-shortcut="resources.add"
          aria-haspopup="menu"
          onClick={(e) => openAddMenu(e.currentTarget)}
          className="flex min-h-14 w-full items-center gap-3 rounded-xl px-3 text-left text-base text-muted transition-colors hover:bg-default/60 hover:text-foreground md:min-h-12 md:text-sm"
        >
          <Plus aria-hidden="true" className="size-5 shrink-0 md:size-4" />
          Add resource
        </button>
      </ScrollShadow>
    </FlipLayer>
  );

  return (
    <aside
      ref={asideRef}
      aria-label="Resources"
      data-zone="resources"
      onKeyDown={onPaneKeyDown}
      className="@container safe-top flex h-full w-full flex-col bg-surface text-foreground select-none"
    >
      {/* The whole chrome of the pane: its tabs. */}
      <div className="flex h-14 shrink-0 items-center gap-0.5 border-b border-border/60 pr-1 pl-2 md:h-12">
        <div
          role="tablist"
          aria-label="Resource tabs"
          onKeyDown={onTabListKeyDown}
          className="flex min-w-0 flex-1 items-center gap-1"
        >
          <button
            type="button"
            role="tab"
            id="resources-tab-index"
            aria-selected={indexInFront}
            aria-controls="resources-panel"
            tabIndex={indexInFront ? 0 : -1}
            data-tab-id={INDEX_TAB}
            data-front={indexInFront}
            data-shortcut="pane.focusResources"
            onClick={() => props.onChangeTabs(showIndex)}
            className={`${TAB_CLASS} shrink-0 gap-2 px-3 ${indexInFront ? TAB_ON : TAB_OFF}`}
          >
            {/* Behind a resource tab in a narrow pane, the list's tab is down to its glyph and count. */}
            {!indexInFront && <Layers aria-hidden="true" className="size-5 shrink-0 @min-[26rem]:hidden md:size-4" />}
            <span
              className={`text-lg font-semibold tracking-tight md:text-[0.9375rem] ${indexInFront ? "" : "@max-[26rem]:sr-only"}`}
            >
              Resources
            </span>
            <span className="text-sm tabular-nums text-muted md:text-xs">{resources.length}</span>
          </button>

          {/* Resource tabs scroll when there are many; the list's tab stays put. */}
          <div
            ref={stripRef}
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >

            {tabs.tabs.map((tab) => {
              const selected = tab.id === tabs.activeTabId;
              const title = tabTitle(tab);
              const resource = byId.get(currentResourceId(tab));
              return (
                <div
                  key={tab.id}
                  role="presentation"
                  onContextMenu={(e) => menu.openFromEvent(e, tabMenu(tab), `Tab ${title}`)}
                  onAuxClick={(e) => {
                    // Middle-click closes a tab, as in every browser.
                    if (e.button !== 1) return;
                    e.preventDefault();
                    props.onChangeTabs((t) => closeTab(t, tab.id));
                  }}
                  data-front={selected}
                  // Background tabs give way first, down to their icon; the tab in front keeps its name.
                  className={`${TAB_CLASS} max-w-52 flex-1 basis-36 shrink ${selected ? `min-w-32 ${TAB_ON}` : `min-w-11 ${TAB_OFF}`}`}
                >
                  <button
                    type="button"
                    role="tab"
                    id={`resources-tab-${tab.id}`}
                    aria-selected={selected}
                    aria-controls="resources-panel"
                    tabIndex={selected ? 0 : -1}
                    data-tab-id={tab.id}
                    title={title}
                    onClick={() => props.onChangeTabs((t) => selectTab(t, tab.id))}
                    className={`flex h-full min-w-0 flex-1 items-center gap-2 rounded-[inherit] pl-2.5 text-left text-sm ${selected ? "pr-1" : "pr-2.5"}`}
                  >
                    <ResourceTypeIcon type={resource?.type ?? "url"} className="size-4" />
                    <span className={`truncate ${selected ? "font-medium" : ""}`}>{title}</span>
                  </button>
                  {selected && (
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={`Close ${title}`}
                      data-shortcut="viewer.closeTab"
                      onClick={() => props.onChangeTabs((t) => closeTab(t, tab.id))}
                      className="mr-1 inline-flex size-9 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-default hover:text-foreground md:size-7 md:rounded-md"
                    >
                      <X aria-hidden="true" className="size-4 md:size-3.5" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {front && (
          <button
            type="button"
            aria-label={`Tab actions for ${tabTitle(front)}`}
            aria-haspopup="menu"
            onClick={(e) =>
              menu.openAtElement(e.currentTarget, tabMenu(front), `Tab actions for ${tabTitle(front)}`, "end")
            }
            className={ICON_BUTTON_CLASS}
          >
            <MoreHorizontal />
          </button>
        )}
        <IconButton label="Close resources pane" icon={ChevronRight} onPress={props.onClose} />
      </div>

      {notice && (
        <div
          role="status"
          className="shrink-0 truncate border-b border-border/60 px-4 py-1.5 text-sm text-muted md:text-xs"
        >
          {notice}
        </div>
      )}

      <div
        role="tabpanel"
        id="resources-panel"
        aria-labelledby={front ? `resources-tab-${front.id}` : "resources-tab-index"}
        className="relative min-h-0 flex-1"
      >
        {threadId && (
          <ResourceViewer
            key={threadId}
            threadId={threadId}
            tabs={tabs}
            resources={resources}
            resourcesReady={thread !== null}
            pages={props.pages}
            onShowIndex={() => props.onChangeTabs(showIndex)}
            onNotice={setNotice}
          />
        )}
        {indexInFront && index}
      </div>
    </aside>
  );
}
