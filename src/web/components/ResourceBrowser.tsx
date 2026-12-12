import { dragResource } from "../workspace-drag.ts";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Maximize2, Minimize2, ExternalLink, MoreHorizontal, ChevronRight, RotateCw, X } from "lucide-react";
import type { ThreadSnapshot } from "../../domain/thread.ts";

import { canGoBack, canGoForward, closeOtherTabs, closeTab, currentResourceId, goBack, goForward, reopenClosedTab, selectTab, showIndex, type ViewerTabs } from "../../domain/viewer-tabs.ts";
import { useResourceOpener } from "../resource-opener.ts";
import { ICON_BUTTON_CLASS, IconButton, ResourceTypeIcon } from "../ui/icons.tsx";
import type { ViewerPageLoad } from "../viewer-state.ts";
import { useMenu, type MenuEntry } from "./ContextMenu.tsx";
import { buildResourceMenu } from "./resource-menu.tsx";
import { ResourceViewer } from "./ResourceViewer.tsx";
import { ResourcesPane, type ResourcesPaneProps } from "./ResourcesPane.tsx";

/** Desktop keeps the conversation mounted beside the resource. Small screens use the same tabs one at a time. */
export function ResourceBrowser(props: {
  readonly desktop: boolean;
  readonly width: number;
  readonly divider: ReactNode;
  readonly thread: ThreadSnapshot | null;
  readonly tabs: ViewerTabs;
  readonly pages: Readonly<Record<string, ViewerPageLoad>>;
  readonly conversation: boolean;
  readonly onConversation: () => void;
  readonly onChangeTabs: (transition: (tabs: ViewerTabs) => ViewerTabs, focusView?: boolean) => void;
  readonly focusSeq: number;
  readonly resourcesOpen: boolean;
  readonly onReload: (id: string) => void;
  readonly resourcesProps: ResourcesPaneProps;
  readonly children: ReactNode;
}) {
  const { tabs, thread } = props;
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { setExpanded(false); }, [thread?.id, props.conversation, props.resourcesOpen, props.focusSeq]);
  const showPane = props.desktop ? props.resourcesOpen : !props.conversation;
  const split = props.desktop && !(expanded && showPane && !props.conversation);
  const menu = useMenu();
  const opener = useResourceOpener();
  const stripRef = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const resources = thread?.resources ?? [];
  const byId = new Map(resources.map((r) => [r.id, r]));
  const active = tabs.tabs.find((tab) => tab.id === tabs.activeTabId);
  const resource = active ? byId.get(currentResourceId(active)) : undefined;
  const selected = props.conversation ? "index" : tabs.activeTabId ?? "index";
  const hasStrip = !!thread && (tabs.tabs.length > 0 || !props.conversation);
  useEffect(() => {
    const tab = stripRef.current?.querySelector('[aria-selected="true"]');
    const target = selected === "index" ? tab : tab?.parentElement;
    target?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected]);

  const tabMenu = (id: string): MenuEntry[] => [
    { id: "close", label: "Close tab", icon: <X />, onSelect: () => props.onChangeTabs((t) => closeTab(t, id), false) },
    { id: "close-others", label: "Close other tabs", disabled: tabs.tabs.length < 2, onSelect: () => props.onChangeTabs((t) => closeOtherTabs(t, id), false) },
    { id: "reopen", label: "Reopen closed tab", disabled: tabs.closed.length === 0, onSelect: () => props.onChangeTabs(reopenClosedTab) },
  ];
  const select = (id: string) => props.onChangeTabs(id === "index" ? showIndex : (t) => selectTab(t, id));
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const order = ["index", ...tabs.tabs.map((t) => t.id)];
    const from = order.indexOf((e.target as HTMLElement).dataset.tabId ?? "");
    if (from < 0) return;
    let next: string | undefined;
    if (e.key === "ArrowRight") next = order[(from + 1) % order.length];
    if (e.key === "ArrowLeft") next = order[(from - 1 + order.length) % order.length];
    if (e.key === "Home") next = order[0];
    if (e.key === "End") next = order.at(-1);
    if ((e.key === "Delete" || e.key === "Backspace") && from > 0) {
      e.preventDefault();
      props.onChangeTabs((t) => closeTab(t, order[from]!), false);
      requestAnimationFrame(() => stripRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
      return;
    }
    if (!next) return;
    e.preventDefault();
    select(next);
    requestAnimationFrame(() => stripRef.current?.querySelector<HTMLElement>(`[data-tab-id="${next}"]`)?.focus());
  };
  const tabClass = (id: string) => `flex h-10 min-w-0 items-center gap-2 rounded-t-lg px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${selected === id ? "bg-background text-foreground" : "text-muted hover:bg-default/60"}`;

  return (
    <section aria-label="Workspace" className="flex h-full min-w-0 flex-1 overflow-hidden bg-background">
      <div id="workspace-conversation" hidden={!split && !props.conversation} className="min-h-0 min-w-0 flex-1 [&:not([hidden])]:flex">{props.children}</div>
      {split && showPane && props.divider}
      <div hidden={!showPane} style={split ? { width: props.width, maxWidth: "58%" } : undefined}
        className={split ? "min-w-0 shrink-0" : "min-w-0 flex-1"}>
      {!hasStrip && showPane && <ResourcesPane {...props.resourcesProps} />}
      {hasStrip && <aside aria-label="Resources" data-zone="resources" className="flex h-full min-w-0 flex-col bg-surface">
        <div className="flex h-14 shrink-0 items-center border-b border-border/60 px-1 md:h-12">
          {!props.desktop && <IconButton label="Back to chat" icon={ArrowLeft} onPress={props.onConversation} />}
          <div ref={stripRef} role="tablist" aria-label="Resource tabs" onKeyDown={onKeyDown} className="flex min-w-0 flex-1 items-center overflow-x-auto [scrollbar-width:none]">
            <button role="tab" id="workspace-tab-index" aria-controls="workspace-resource-view" aria-selected={selected === "index"} tabIndex={selected === "index" ? 0 : -1} data-tab-id="index" onClick={() => select("index")} className={`${tabClass("index")} shrink-0`}>Resources</button>
            {tabs.tabs.map((tab) => {
              const item = byId.get(currentResourceId(tab));
              const title = item?.displayName ?? "Resource";
              return (
                <div key={tab.id} className="flex shrink-0 items-center" onContextMenu={(e) => menu.openFromEvent(e, tabMenu(tab.id), `Tab ${title}`)} onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); props.onChangeTabs((t) => closeTab(t, tab.id), false); } }}>
                  <button role="tab" id={`workspace-tab-${tab.id}`} aria-controls="workspace-resource-view" aria-selected={selected === tab.id} tabIndex={selected === tab.id ? 0 : -1} data-tab-id={tab.id} draggable={!!item} onDragStart={(e) => item && dragResource(e.dataTransfer, item)} title={title} onClick={() => select(tab.id)} className={`${tabClass(tab.id)} max-w-56`}>
                    <ResourceTypeIcon type={item?.type ?? "url"} className="size-4" /><span className="truncate">{title}</span>
                  </button>
                  <button aria-label={`Close ${title}`} title={`Close ${title}`} onClick={() => props.onChangeTabs((t) => closeTab(t, tab.id), false)} className={`${ICON_BUTTON_CLASS} shrink-0`}><X /></button>
                </div>
              );
            })}
          </div>
          {selected !== "index" && active && resource && thread && <>
            {props.desktop && <IconButton label={expanded ? "Show thread alongside" : "Expand resource"} icon={expanded ? Minimize2 : Maximize2} onPress={() => setExpanded(!expanded)} />}
            <button aria-label={`Actions for ${resource.displayName}`} className={ICON_BUTTON_CLASS} aria-haspopup="menu"
              onClick={(e) => menu.openAtElement(e.currentTarget, [
                { id: "back", label: "Back", icon: <ArrowLeft />, disabled: !canGoBack(tabs), onSelect: () => props.onChangeTabs(goBack) },
                { id: "forward", label: "Forward", icon: <ArrowRight />, disabled: !canGoForward(tabs), onSelect: () => props.onChangeTabs(goForward) },
                { id: "reload", label: "Reload view", icon: <RotateCw />, onSelect: () => props.onReload(resource.id) },
                { id: "external", label: "Open in browser tab", icon: <ExternalLink />, onSelect: () => opener.openInBrowser(resource, thread.id) },
                ...buildResourceMenu({ resource, threadId: thread.id, opener, navigation: false, onNotice: setNotice }),
                ...tabMenu(active.id),
              ], `Actions for ${resource.displayName}`, "end")}><MoreHorizontal /></button>
          </>}
          {props.desktop && selected === "index" && <IconButton label="Close resources pane" icon={ChevronRight} onPress={props.resourcesProps.onClose} />}
        </div>
      <div id="workspace-resource-view" role="tabpanel" aria-labelledby={`workspace-tab-${selected}`} className="flex min-h-0 flex-1 flex-col">
        {notice && <p role="status" className="px-3 py-2 text-sm text-muted">{notice}</p>}
        <div className="relative min-h-0 flex-1">
          {thread && <div hidden={selected === "index"}><ResourceViewer key={thread.id} threadId={thread.id} tabs={tabs} resources={resources} resourcesReady pages={props.pages} onShowIndex={() => props.onChangeTabs(showIndex)} onNotice={setNotice} /></div>}
          {selected === "index" && <ResourcesPane {...props.resourcesProps} embedded />}
        </div>
      </div>
      </aside>}
      </div>
    </section>
  );
}
