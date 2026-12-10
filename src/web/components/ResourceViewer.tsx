import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Button, ScrollShadow, Spinner, Tooltip } from "@heroui/react";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  LayoutGrid,
  MoreHorizontal,
  Plus,
  RotateCw,
  Search,
  X,
} from "lucide-react";
import { resourceQuickActions, type ResourceQuickAction } from "../../domain/resource-actions.ts";
import {
  groupResourcesBySection,
  resolveResourceDestinationUrl,
  type ResourceAssociation,
  type ResourceSection,
} from "../../domain/resources.ts";
import {
  activeTab,
  canGoBack,
  canGoForward,
  closeOtherTabs,
  closeTab,
  currentPage,
  goBack,
  goForward,
  newTab,
  reopenClosedTab,
  selectTab,
  setViewerVisible,
  showIndex,
  type ViewerPage,
  type ViewerTab,
  type ViewerTabs,
} from "../../domain/viewer-tabs.ts";
import { primaryShortcut } from "../keyboard/catalog.ts";
import { usePaneKeyHandler, useRovingTabindex } from "../keyboard/list-navigation.ts";
import { resourceLinkHandlers, useResourceOpener } from "../resource-opener.ts";
import {
  humanizeState,
  ICON_BUTTON_CLASS,
  IconButton,
  ResourceStateGlyph,
  ResourceTypeIcon,
  SectionIcon,
} from "../ui/icons.tsx";
import type { ViewerPageLoad } from "../viewer-state.ts";
import { findHotkeyItem, useMenu, type MenuEntry } from "./ContextMenu.tsx";
import { buildResourceMenu, quickActionIcon } from "./resource-menu.tsx";

interface ResourceViewerProps {
  readonly threadId: string;
  readonly tabs: ViewerTabs;
  readonly resources: readonly ResourceAssociation[];
  /** False until the thread's resources have loaded (a restored tab is not "missing" before that). */
  readonly resourcesReady: boolean;
  /** Page loads by resource id. */
  readonly pages: Readonly<Record<string, ViewerPageLoad>>;
  /** True while the tabs are as a reload restored them: such pages must not grab the keyboard. */
  readonly restored?: boolean;
  /** Phone layout: the viewer covers the screen. */
  readonly compact?: boolean;
  readonly className?: string;
  readonly style?: CSSProperties;
  /** Applies a tab transition from `domain/viewer-tabs.ts`. */
  readonly onChangeTabs: (transition: (tabs: ViewerTabs) => ViewerTabs) => void;
  readonly onReload: (resourceId: string) => void;
  /** Escape hands the keyboard back to the composer. */
  readonly onExit: () => void;
}

const INDEX_TITLE = "Resources";

/**
 * The Resource Viewer: a browser for the thread's resources, beside the conversation. Tabs (each with
 * back / forward), a new-tab page that lists every resource, and one page per resource: its URL in a
 * sandboxed frame, or — for sites that refuse framing, GitHub above all — the resource itself with its
 * quick actions. This is the only place in the app that frames another page.
 */
export function ResourceViewer(props: ResourceViewerProps) {
  const { tabs, threadId, resources } = props;
  const opener = useResourceOpener();
  const menu = useMenu();
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const byId = useMemo(() => new Map(resources.map((r) => [r.id, r] as const)), [resources]);
  const pageTitle = (page: ViewerPage) =>
    page.kind === "index" ? INDEX_TITLE : (byId.get(page.resourceId)?.displayName ?? "Resource");

  const active = activeTab(tabs);
  const page = active ? currentPage(active) : null;
  const resource = page?.kind === "resource" ? (byId.get(page.resourceId) ?? null) : null;
  const load = resource ? props.pages[resource.id] : undefined;
  const title = page ? pageTitle(page) : "";
  const destination = resource
    ? absoluteUrl(load?.src ?? resolveResourceDestinationUrl(resource, threadId))
    : "";
  const viewAction = resource ? resourceQuickActions(resource).find((a) => a.id === "view") : undefined;

  const tabMenu = (tab: ViewerTab): MenuEntry[] => [
    {
      id: "close",
      label: "Close tab",
      shortcut: tab.id === tabs.activeTabId ? primaryShortcut("viewer.closeTab") : undefined,
      onSelect: () => props.onChangeTabs((t) => closeTab(t, tab.id)),
    },
    {
      id: "close_others",
      label: "Close other tabs",
      disabled: tabs.tabs.length < 2,
      onSelect: () => props.onChangeTabs((t) => closeOtherTabs(t, tab.id)),
    },
    { id: "sep", type: "separator" },
    {
      id: "reopen",
      label: "Reopen closed tab",
      shortcut: primaryShortcut("viewer.reopenTab"),
      disabled: tabs.closed.length === 0,
      onSelect: () => props.onChangeTabs(reopenClosedTab),
    },
  ];

  const onTabListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const from = tabs.tabs.findIndex((tab) => tab.id === (e.target as HTMLElement).dataset.tabId);
    if (from < 0) return;
    let to: number | null = null;
    if (e.key === "ArrowRight") to = (from + 1) % tabs.tabs.length;
    else if (e.key === "ArrowLeft") to = (from - 1 + tabs.tabs.length) % tabs.tabs.length;
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = tabs.tabs.length - 1;
    else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      props.onChangeTabs((t) => closeTab(t, tabs.tabs[from]!.id));
      return;
    }
    const target = to === null ? undefined : tabs.tabs[to];
    if (!target) return;
    e.preventDefault();
    props.onChangeTabs((t) => selectTab(t, target.id));
    const strip = e.currentTarget;
    requestAnimationFrame(() => strip.querySelector<HTMLElement>(`[data-tab-id="${target.id}"]`)?.focus());
  };

  return (
    <section
      aria-label={`Viewer: ${title}`}
      data-zone="viewer"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          props.onExit();
        }
      }}
      style={props.style}
      className={`safe-top flex h-full min-w-0 flex-col bg-background ${props.className ?? ""}`}
    >
      {/* Tab strip */}
      <header className="flex h-14 shrink-0 items-center gap-0.5 border-b border-border/60 pr-1 pl-2 md:h-12">
        <div
          role="tablist"
          aria-label="Viewer tabs"
          onKeyDown={onTabListKeyDown}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1"
        >
          {tabs.tabs.map((tab) => {
            const tabPage = currentPage(tab);
            const selected = tab.id === tabs.activeTabId;
            const tabResource = tabPage.kind === "resource" ? byId.get(tabPage.resourceId) : undefined;
            const tabTitle = pageTitle(tabPage);
            return (
              <div
                key={tab.id}
                role="presentation"
                onContextMenu={(e) => menu.openFromEvent(e, tabMenu(tab), `Tab ${tabTitle}`)}
                onAuxClick={(e) => {
                  // Middle-click closes a tab, as in every browser.
                  if (e.button !== 1) return;
                  e.preventDefault();
                  props.onChangeTabs((t) => closeTab(t, tab.id));
                }}
                className={`group/tab flex h-11 max-w-52 min-w-24 flex-1 basis-36 items-center rounded-xl transition-colors md:h-9 md:rounded-lg ${
                  selected ? "bg-default text-foreground" : "text-muted hover:bg-default/60 hover:text-foreground"
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  id={`viewer-tab-${tab.id}`}
                  aria-selected={selected}
                  aria-controls="viewer-panel"
                  tabIndex={selected ? 0 : -1}
                  data-tab-id={tab.id}
                  title={tabTitle}
                  onClick={() => props.onChangeTabs((t) => selectTab(t, tab.id))}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-[inherit] pr-1 pl-2.5 text-left text-sm"
                >
                  {tabPage.kind === "index" ? (
                    <LayoutGrid aria-hidden="true" className="size-4 shrink-0 text-muted" />
                  ) : (
                    <ResourceTypeIcon type={tabResource?.type ?? "url"} className="size-4" />
                  )}
                  <span className={`truncate ${selected ? "font-medium" : ""}`}>{tabTitle}</span>
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={`Close ${tabTitle}`}
                  data-shortcut={selected ? "viewer.closeTab" : undefined}
                  onClick={() => props.onChangeTabs((t) => closeTab(t, tab.id))}
                  className="mr-1 inline-flex size-9 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-default hover:text-foreground md:size-7 md:rounded-md"
                >
                  <X aria-hidden="true" className="size-4 md:size-3.5" />
                </button>
              </div>
            );
          })}
        </div>
        <IconButton
          label="New tab"
          icon={Plus}
          shortcutId="viewer.newTab"
          onPress={() => props.onChangeTabs(newTab)}
        />
        <IconButton
          label="Hide viewer"
          icon={props.compact ? ChevronDown : ChevronRight}
          shortcutId="view.toggleViewer"
          onPress={() => {
            props.onChangeTabs((t) => setViewerVisible(t, false));
            props.onExit();
          }}
        />
      </header>

      {/* Toolbar: back, forward, reload, address, quick actions */}
      <div className="flex h-12 shrink-0 items-center gap-0.5 border-b border-border/60 px-1 md:h-11">
        <IconButton
          label="Back"
          icon={ArrowLeft}
          shortcutId="viewer.back"
          isDisabled={!canGoBack(tabs)}
          onPress={() => props.onChangeTabs(goBack)}
        />
        <IconButton
          label="Forward"
          icon={ArrowRight}
          shortcutId="viewer.forward"
          isDisabled={!canGoForward(tabs)}
          onPress={() => props.onChangeTabs(goForward)}
        />
        <IconButton
          label="Reload"
          icon={RotateCw}
          shortcutId="viewer.reload"
          isDisabled={!resource}
          onPress={() => resource && props.onReload(resource.id)}
        />
        <div
          title={destination || undefined}
          className="mx-1 flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg bg-default/60 px-2.5 text-sm text-muted md:h-8 md:text-xs"
        >
          {resource ? (
            <ResourceStateGlyph resource={resource} />
          ) : (
            <LayoutGrid aria-hidden="true" className="size-4 shrink-0" />
          )}
          <span className="truncate">{resource ? destination : page?.kind === "index" ? INDEX_TITLE : title}</span>
        </div>
        {page?.kind === "resource" && (
          <IconButton
            label="All resources"
            icon={LayoutGrid}
            onPress={() => props.onChangeTabs(showIndex)}
          />
        )}
        {resource && (
          <button
            type="button"
            aria-label={`Quick actions for ${title}`}
            aria-haspopup="menu"
            onClick={(e) =>
              menu.openAtElement(
                e.currentTarget,
                buildResourceMenu({ resource, threadId, opener, navigation: false, onNotice: setNotice }),
                `Quick actions for ${title}`,
                "end",
              )
            }
            className={ICON_BUTTON_CLASS}
          >
            <MoreHorizontal />
          </button>
        )}
        {resource && viewAction && (
          <IconButton
            label={viewAction.label}
            icon={ExternalLink}
            onPress={() => opener.openInBrowser(resource, threadId)}
          />
        )}
      </div>

      {notice && (
        <div role="status" className="shrink-0 truncate border-b border-border/60 bg-surface px-4 py-1.5 text-sm text-muted md:text-xs">
          {notice}
        </div>
      )}

      <div
        role="tabpanel"
        id="viewer-panel"
        aria-labelledby={active ? `viewer-tab-${active.id}` : undefined}
        className="relative min-h-0 flex-1 bg-surface"
      >
        {/* A loaded page stays loaded while its tab is in the background, like a browser tab. */}
        {tabs.tabs.map((tab) => {
          const tabPage = currentPage(tab);
          if (tabPage.kind !== "resource") return null;
          const tabResource = byId.get(tabPage.resourceId);
          const tabLoad = props.pages[tabPage.resourceId];
          if (!tabResource || tabLoad?.status !== "ready" || !tabLoad.src) return null;
          return (
            <ViewerFrame
              key={`${tab.id}:${tabLoad.src}:${tabLoad.reloads}`}
              src={tabLoad.src}
              title={tabResource.displayName}
              hidden={tab.id !== tabs.activeTabId}
            />
          );
        })}

        {page?.kind === "index" && (
          <ResourceIndex
            threadId={threadId}
            resources={resources}
            ready={props.resourcesReady}
            autoFocus={!props.restored}
            onNotice={setNotice}
          />
        )}

        {page?.kind === "resource" && !resource && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
            {props.resourcesReady ? (
              <>
                <p className="max-w-sm text-sm text-muted">This resource is no longer part of the thread.</p>
                <Button variant="secondary" onPress={() => props.onChangeTabs(showIndex)}>
                  <LayoutGrid className="size-4" />
                  All resources
                </Button>
              </>
            ) : (
              <Spinner size="sm" aria-label="Loading" />
            )}
          </div>
        )}

        {resource && (!load || load.status === "preparing") && (
          <div className="absolute inset-0 flex items-center justify-center">
            <Spinner size="sm" aria-label="Loading" />
          </div>
        )}

        {resource && load?.status === "blocked" && (
          <ResourcePage
            resource={resource}
            threadId={threadId}
            destination={destination}
            message={load.message}
            onNotice={setNotice}
          />
        )}
      </div>
    </section>
  );
}

/** One page in a sandboxed frame. */
function ViewerFrame(props: { readonly src: string; readonly title: string; readonly hidden: boolean }) {
  const [loaded, setLoaded] = useState(false);
  const sameOrigin = isSameOrigin(props.src);
  return (
    <div hidden={props.hidden} className="absolute inset-0">
      <iframe
        src={props.src}
        title={props.title}
        onLoad={() => setLoaded(true)}
        // Same-origin pages (our standalone resource pages) never get scripts, so they can't reach
        // the app; other origins are isolated by the browser and may run their own scripts.
        sandbox={
          sameOrigin
            ? "allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            : "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"
        }
        allow="clipboard-write; fullscreen"
        referrerPolicy="no-referrer"
        className="absolute inset-0 h-full w-full border-0 bg-white"
      />
      {!loaded && (
        <div className="pointer-events-none absolute top-3 right-3 rounded-full bg-surface p-1.5 shadow-sm">
          <Spinner size="sm" aria-label="Loading" />
        </div>
      )}
    </div>
  );
}

/**
 * The page of a resource whose site cannot be framed: what it is, where it stands, and its quick
 * actions. Not a replacement for the site ("View on GitHub" is one click away), just the resource.
 */
function ResourcePage(props: {
  readonly resource: ResourceAssociation;
  readonly threadId: string;
  readonly destination: string;
  readonly message?: string;
  readonly onNotice: (notice: string) => void;
}) {
  const { resource } = props;
  const opener = useResourceOpener();
  const actions = resourceQuickActions(resource).filter((a) => a.group === "work");
  const run = (action: ResourceQuickAction) => {
    void opener.runAction(resource, props.threadId, action).then((notice) => {
      if (notice) props.onNotice(notice);
    });
  };
  const { branch, baseBranch } = resource.metadata;
  const facts = [
    humanizeState(resource.state),
    resource.type === "github_pr" && branch && baseBranch ? `${branch} → ${baseBranch}` : null,
    resource.role === "blocking" ? "Required" : null,
  ].filter(Boolean);

  return (
    <div className="absolute inset-0 overflow-y-auto">
      <div className="mx-auto flex min-h-full w-full max-w-md flex-col items-center justify-center gap-5 px-6 py-10 text-center">
        <ResourceTypeIcon type={resource.type} className="size-8" />
        <div className="min-w-0 max-w-full">
          <h2 className="text-lg font-semibold break-words text-foreground">{resource.displayName}</h2>
          {resource.subtitle && <p className="mt-1 text-sm break-words text-muted">{resource.subtitle}</p>}
        </div>
        <p className="inline-flex max-w-full items-center gap-2 text-sm text-muted">
          <ResourceStateGlyph resource={resource} />
          <span className="min-w-0 break-words">{facts.join(" · ")}</span>
        </p>
        <div role="group" aria-label="Quick actions" className="flex flex-wrap justify-center gap-2">
          {actions.map((action) => {
            const Icon = quickActionIcon(action.id);
            return (
              <Tooltip key={action.id} delay={600}>
                <Button variant="secondary" onPress={() => run(action)}>
                  <Icon aria-hidden="true" className="size-4" />
                  {action.label}
                </Button>
                <Tooltip.Content>{action.description}</Tooltip.Content>
              </Tooltip>
            );
          })}
        </div>
        <p className="max-w-sm text-xs text-muted">
          {props.message ?? `${hostOf(props.destination)} does not let other apps show its pages, so it opens in a browser tab.`}
        </p>
      </div>
    </div>
  );
}

const INDEX_SECTIONS: readonly { readonly key: ResourceSection; readonly label: string }[] = [
  { key: "attention", label: "Attention" },
  { key: "settled", label: "Settled" },
];

/**
 * The Resources index, the viewer's new-tab page: every resource of the thread, searchable. Enter or a
 * click opens one in this tab; ⌘/Ctrl-click (or ⌘Enter) opens it in another.
 */
function ResourceIndex(props: {
  readonly threadId: string;
  readonly resources: readonly ResourceAssociation[];
  readonly ready: boolean;
  readonly autoFocus: boolean;
  readonly onNotice: (notice: string) => void;
}) {
  const { threadId } = props;
  const opener = useResourceOpener();
  const menu = useMenu();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  useRovingTabindex(containerRef);
  useEffect(() => {
    // Only when the index page appears.
    if (props.autoFocus) inputRef.current?.focus();
  }, []);

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matching = props.resources.filter((r) => {
    const hay = `${r.displayName} ${r.subtitle} ${r.type.replace(/_/g, " ")} ${humanizeState(r.state)}`.toLowerCase();
    return terms.every((term) => hay.includes(term));
  });
  const grouped = groupResourcesBySection(matching);
  const rowMenu = (resource: ResourceAssociation) =>
    buildResourceMenu({ resource, threadId, opener, onNotice: props.onNotice });

  const onKeyDown = usePaneKeyHandler(containerRef, (e, item) => {
    if (e.key === "/") {
      e.preventDefault();
      inputRef.current?.focus();
      return;
    }
    const resource = props.resources.find((r) => r.id === item?.dataset.resourceId);
    if (!item || !resource) return;
    const entries = rowMenu(resource);
    if (e.key.toLowerCase() === "m") {
      e.preventDefault();
      menu.openAtElement(item, entries, `Context menu for ${resource.displayName}`);
      return;
    }
    const hit = findHotkeyItem(entries, e.key);
    if (hit && hit.id !== "open") {
      e.preventDefault();
      hit.onSelect?.();
    }
  });

  const firstRow = () => containerRef.current?.querySelector<HTMLElement>("[data-resource-id]") ?? null;

  return (
    <div ref={containerRef} onKeyDown={onKeyDown} className="absolute inset-0 flex flex-col">
      <div className="mx-auto w-full max-w-2xl shrink-0 px-4 pt-5 pb-2">
        <label className="flex h-12 items-center gap-2.5 rounded-xl border border-border bg-background px-3 focus-within:border-foreground/40 md:h-11">
          <Search aria-hidden="true" className="size-5 shrink-0 text-muted md:size-4" />
          <input
            ref={inputRef}
            type="text"
            aria-label="Search resources"
            placeholder="Search resources"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                firstRow()?.focus();
              } else if (e.key === "Enter") {
                // Like a browser's address bar: Enter goes to the best match.
                const first = matching[0];
                if (!first) return;
                e.preventDefault();
                opener.open(first, threadId, e.metaKey || e.ctrlKey ? "new" : "current");
              } else if (e.key === "Escape" && query) {
                e.preventDefault();
                setQuery("");
              }
            }}
            className="h-full w-full min-w-0 border-0 bg-transparent text-base text-foreground outline-none placeholder:text-muted md:text-sm"
          />
        </label>
      </div>

      <ScrollShadow className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-2xl px-2 pb-6">
          {!props.ready ? (
            <div className="flex justify-center py-10">
              <Spinner size="sm" aria-label="Loading" />
            </div>
          ) : matching.length === 0 ? (
            <p className="px-3 py-8 text-center text-sm text-muted">
              {props.resources.length === 0
                ? "This thread has no resources yet. Mention one with @ in the composer, or let the agent attach what it works on."
                : "No resources match."}
            </p>
          ) : (
            INDEX_SECTIONS.map((section) => {
              const items = grouped[section.key];
              if (items.length === 0) return null;
              return (
                <section key={section.key} aria-label={section.label} className="mt-3">
                  <h3 className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-muted md:text-xs">
                    <SectionIcon section={section.key} tone="muted" className="size-4" />
                    {section.label}
                    <span className="tabular-nums">{items.length}</span>
                  </h3>
                  <ul aria-label={`${section.label} resources`} className="space-y-0.5">
                    {items.map((resource) => (
                      <li
                        key={resource.id}
                        onContextMenu={(e) =>
                          menu.openFromEvent(e, rowMenu(resource), `Context menu for ${resource.displayName}`)
                        }
                        className="group flex items-center gap-1 rounded-xl pr-1 pl-3 transition-colors hover:bg-default/60 focus-within:bg-default/60"
                      >
                        <a
                          href={resolveResourceDestinationUrl(resource, threadId)}
                          data-kb-item=""
                          data-resource-id={resource.id}
                          {...resourceLinkHandlers(opener, resource, threadId)}
                          className="flex min-h-14 min-w-0 flex-1 items-center gap-3 py-2 text-left md:min-h-12"
                        >
                          <ResourceTypeIcon type={resource.type} className="size-5 md:size-4" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-base font-medium text-foreground md:text-sm">
                              {resource.displayName}
                            </span>
                            <span className="block truncate text-sm text-muted md:text-xs">
                              {[humanizeState(resource.state), resource.subtitle].filter(Boolean).join(" · ")}
                            </span>
                          </span>
                          <ResourceStateGlyph resource={resource} />
                        </a>
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-label={`Actions for ${resource.displayName}`}
                          aria-haspopup="menu"
                          onClick={(e) =>
                            menu.openAtElement(
                              e.currentTarget,
                              rowMenu(resource),
                              `Context menu for ${resource.displayName}`,
                              "end",
                            )
                          }
                          className={ICON_BUTTON_CLASS}
                        >
                          <MoreHorizontal />
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })
          )}
        </div>
      </ScrollShadow>
    </div>
  );
}

function isSameOrigin(src: string): boolean {
  try {
    return new URL(src, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

/** The address shown in the toolbar: absolute, without one-time tickets. */
function absoluteUrl(src: string): string {
  try {
    const url = new URL(src, window.location.href);
    url.searchParams.delete("ticket");
    return url.toString();
  } catch {
    return src;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "This site";
  }
}
