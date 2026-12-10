/**
 * The Resource Viewer behaves like a browser whose pages are a thread's resources: tabs, each with its
 * own back/forward history, a new-tab page (the Resources index) and a stack of recently closed tabs.
 *
 * Everything here is pure state and transitions (no DOM, no storage), so every browser behaviour is
 * unit-tested. A transition that changes nothing returns the same object.
 */

/** What a tab shows: the Resources index (the new-tab page) or one resource. */
export type ViewerPage =
  | { readonly kind: "index" }
  | { readonly kind: "resource"; readonly resourceId: string };

export interface ViewerTab {
  readonly id: string;
  /** Pages visited in this tab, oldest first. Never empty. */
  readonly history: readonly ViewerPage[];
  /** Position in `history` of the page shown now. */
  readonly cursor: number;
}

export interface ClosedViewerTab {
  readonly tab: ViewerTab;
  /** Where the tab sat in the strip, so reopening puts it back. */
  readonly index: number;
}

export interface ViewerTabs {
  readonly tabs: readonly ViewerTab[];
  readonly activeTabId: string | null;
  /** False hides the viewer and keeps its tabs. */
  readonly visible: boolean;
  /** Recently closed tabs, most recent last. */
  readonly closed: readonly ClosedViewerTab[];
  /** Source of tab ids. */
  readonly seq: number;
}

export const EMPTY_VIEWER_TABS: ViewerTabs = {
  tabs: [],
  activeTabId: null,
  visible: false,
  closed: [],
  seq: 0,
};

/** How many closed tabs "Reopen closed tab" remembers. */
export const MAX_CLOSED_TABS = 10;

const INDEX_PAGE: ViewerPage = { kind: "index" };

export function currentPage(tab: ViewerTab): ViewerPage {
  return tab.history[tab.cursor] ?? INDEX_PAGE;
}

export function activeTab(state: ViewerTabs): ViewerTab | null {
  return state.tabs.find((tab) => tab.id === state.activeTabId) ?? null;
}

/** The resource shown in the active tab, if it shows one. */
export function activeResourceId(state: ViewerTabs): string | null {
  const tab = activeTab(state);
  if (!tab) return null;
  const page = currentPage(tab);
  return page.kind === "resource" ? page.resourceId : null;
}

function samePage(a: ViewerPage, b: ViewerPage): boolean {
  if (a.kind === "index" || b.kind === "index") return a.kind === b.kind;
  return a.resourceId === b.resourceId;
}

function tabShowing(state: ViewerTabs, page: ViewerPage): ViewerTab | undefined {
  return state.tabs.find((tab) => samePage(currentPage(tab), page));
}

function addTab(
  state: ViewerTabs,
  page: ViewerPage,
  options: { readonly at: number; readonly activate: boolean },
): ViewerTabs {
  const seq = state.seq + 1;
  const tab: ViewerTab = { id: `t${seq}`, history: [page], cursor: 0 };
  const tabs = [...state.tabs];
  tabs.splice(Math.min(Math.max(options.at, 0), tabs.length), 0, tab);
  return {
    ...state,
    tabs,
    seq,
    visible: true,
    activeTabId: options.activate || state.activeTabId === null ? tab.id : state.activeTabId,
  };
}

function activate(state: ViewerTabs, tabId: string): ViewerTabs {
  if (state.activeTabId === tabId && state.visible) return state;
  return { ...state, activeTabId: tabId, visible: true };
}

function navigate(state: ViewerTabs, tab: ViewerTab, page: ViewerPage): ViewerTabs {
  if (samePage(currentPage(tab), page)) return activate(state, tab.id);
  // Like a browser: going somewhere new drops the forward history.
  const history = [...tab.history.slice(0, tab.cursor + 1), page];
  const next: ViewerTab = { ...tab, history, cursor: history.length - 1 };
  return {
    ...state,
    tabs: state.tabs.map((t) => (t.id === tab.id ? next : t)),
    activeTabId: tab.id,
    visible: true,
  };
}

/**
 * How a resource opens:
 *  - `current`    a plain click: it loads in the active tab (Back returns to what was there);
 *  - `new`        a new tab next to the active one, brought to the front;
 *  - `background` a new tab next to the active one, left in the background (⌘/Ctrl-click).
 * A resource that some tab already shows is never opened twice: that tab is used instead.
 */
export type OpenMode = "current" | "new" | "background";

export function openResource(state: ViewerTabs, resourceId: string, mode: OpenMode = "current"): ViewerTabs {
  const page: ViewerPage = { kind: "resource", resourceId };
  const existing = tabShowing(state, page);
  if (existing) {
    if (mode === "background" && state.activeTabId !== null) {
      return state.visible ? state : { ...state, visible: true };
    }
    return activate(state, existing.id);
  }
  const active = activeTab(state);
  if (!active) return addTab(state, page, { at: state.tabs.length, activate: true });
  if (mode === "current") return navigate(state, active, page);
  return addTab(state, page, { at: state.tabs.indexOf(active) + 1, activate: mode === "new" });
}

/** ⌘T: the Resources index in a new tab at the end of the strip (one index tab is enough). */
export function newTab(state: ViewerTabs): ViewerTabs {
  const existing = tabShowing(state, INDEX_PAGE);
  if (existing) return activate(state, existing.id);
  return addTab(state, INDEX_PAGE, { at: state.tabs.length, activate: true });
}

/** Shows the Resources index in the active tab (the browser's Home button). */
export function showIndex(state: ViewerTabs): ViewerTabs {
  const active = activeTab(state);
  return active ? navigate(state, active, INDEX_PAGE) : newTab(state);
}

function isWorthReopening(tab: ViewerTab): boolean {
  return tab.history.some((page) => page.kind === "resource");
}

/** Closes tabs. The tab to the right of the closed active tab takes over, else the one to its left. */
export function closeTabs(state: ViewerTabs, tabIds: readonly string[]): ViewerTabs {
  const closing = new Set(tabIds.filter((id) => state.tabs.some((tab) => tab.id === id)));
  if (closing.size === 0) return state;
  const remaining = state.tabs.filter((tab) => !closing.has(tab.id));
  const closed = [
    ...state.closed,
    ...state.tabs
      .map((tab, index) => ({ tab, index }))
      .filter((entry) => closing.has(entry.tab.id) && isWorthReopening(entry.tab)),
  ].slice(-MAX_CLOSED_TABS);

  let activeTabId = state.activeTabId;
  if (activeTabId !== null && closing.has(activeTabId)) {
    const from = state.tabs.findIndex((tab) => tab.id === activeTabId);
    const right = state.tabs.slice(from + 1).find((tab) => !closing.has(tab.id));
    const left = state.tabs.slice(0, from).reverse().find((tab) => !closing.has(tab.id));
    activeTabId = (right ?? left)?.id ?? null;
  }
  return {
    ...state,
    tabs: remaining,
    closed,
    activeTabId,
    // Closing the last tab closes the viewer, like the last tab of a browser window.
    visible: remaining.length > 0 && state.visible,
  };
}

/** ⌘W. */
export function closeTab(state: ViewerTabs, tabId: string | null = state.activeTabId): ViewerTabs {
  return tabId === null ? state : closeTabs(state, [tabId]);
}

export function closeOtherTabs(state: ViewerTabs, tabId: string): ViewerTabs {
  if (!state.tabs.some((tab) => tab.id === tabId)) return state;
  return activate(
    closeTabs(
      state,
      state.tabs.filter((tab) => tab.id !== tabId).map((tab) => tab.id),
    ),
    tabId,
  );
}

/** ⌘⇧T: the most recently closed tab returns to where it was, with its history. */
export function reopenClosedTab(state: ViewerTabs): ViewerTabs {
  const last = state.closed[state.closed.length - 1];
  if (!last) return state;
  const seq = state.seq + 1;
  const tab: ViewerTab = { ...last.tab, id: `t${seq}` };
  const tabs = [...state.tabs];
  tabs.splice(Math.min(last.index, tabs.length), 0, tab);
  return { tabs, seq, closed: state.closed.slice(0, -1), activeTabId: tab.id, visible: true };
}

export function selectTab(state: ViewerTabs, tabId: string): ViewerTabs {
  return state.tabs.some((tab) => tab.id === tabId) ? activate(state, tabId) : state;
}

/** ⌘1 … ⌘8 pick a tab by position; ⌘9 is always the last tab. */
export function selectTabAt(state: ViewerTabs, position: number): ViewerTabs {
  if (state.tabs.length === 0 || !Number.isInteger(position) || position < 1) return state;
  const tab = position >= 9 ? state.tabs[state.tabs.length - 1] : state.tabs[position - 1];
  return tab ? activate(state, tab.id) : state;
}

/** Next (`1`) or previous (`-1`) tab, wrapping around the ends. */
export function cycleTab(state: ViewerTabs, delta: 1 | -1): ViewerTabs {
  const count = state.tabs.length;
  if (count === 0) return state;
  const from = state.tabs.findIndex((tab) => tab.id === state.activeTabId);
  const next = state.tabs[(Math.max(from, 0) + delta + count) % count]!;
  return activate(state, next.id);
}

export function canGoBack(state: ViewerTabs): boolean {
  const tab = activeTab(state);
  return tab !== null && tab.cursor > 0;
}

export function canGoForward(state: ViewerTabs): boolean {
  const tab = activeTab(state);
  return tab !== null && tab.cursor < tab.history.length - 1;
}

function step(state: ViewerTabs, delta: 1 | -1): ViewerTabs {
  const tab = activeTab(state);
  if (!tab) return state;
  const cursor = tab.cursor + delta;
  if (cursor < 0 || cursor >= tab.history.length) return state;
  return { ...state, tabs: state.tabs.map((t) => (t.id === tab.id ? { ...tab, cursor } : t)) };
}

/** ⌘[ */
export function goBack(state: ViewerTabs): ViewerTabs {
  return step(state, -1);
}

/** ⌘] */
export function goForward(state: ViewerTabs): ViewerTabs {
  return step(state, 1);
}

/** Hides the viewer (its tabs stay), or brings it back; with no tabs, showing opens the index. */
export function setViewerVisible(state: ViewerTabs, visible: boolean): ViewerTabs {
  if (!visible) return state.visible ? { ...state, visible: false } : state;
  if (state.tabs.length === 0) return newTab(state);
  if (state.visible && activeTab(state)) return state;
  return { ...state, visible: true, activeTabId: activeTab(state)?.id ?? state.tabs[0]!.id };
}

/**
 * A resource left the thread: it disappears from every tab's history and from closed tabs. A tab with
 * nothing else to show closes (without being remembered).
 */
export function forgetResource(state: ViewerTabs, resourceId: string): ViewerTabs {
  const mentions = (tab: ViewerTab) =>
    tab.history.some((page) => page.kind === "resource" && page.resourceId === resourceId);
  if (!state.tabs.some(mentions) && !state.closed.some((entry) => mentions(entry.tab))) return state;

  const strip = (tab: ViewerTab): ViewerTab | null => {
    if (!mentions(tab)) return tab;
    const history: ViewerPage[] = [];
    let cursor = 0;
    tab.history.forEach((page, index) => {
      const gone = page.kind === "resource" && page.resourceId === resourceId;
      // Consecutive duplicates would make Back look like it did nothing.
      const previous = history[history.length - 1];
      if (!gone && !(previous && samePage(previous, page))) history.push(page);
      if (index === tab.cursor) cursor = Math.max(history.length - 1, 0);
    });
    return history.length === 0 ? null : { ...tab, history, cursor };
  };

  const dropped: string[] = [];
  const tabs = state.tabs.flatMap((tab) => {
    const next = strip(tab);
    if (!next) dropped.push(tab.id);
    return next ? [next] : [];
  });
  const closed = state.closed.flatMap((entry) => {
    const tab = strip(entry.tab);
    return tab && isWorthReopening(tab) ? [{ ...entry, tab }] : [];
  });

  let activeTabId = state.activeTabId;
  if (activeTabId !== null && dropped.includes(activeTabId)) {
    const from = state.tabs.findIndex((tab) => tab.id === activeTabId);
    const right = state.tabs.slice(from + 1).find((tab) => !dropped.includes(tab.id));
    const left = state.tabs.slice(0, from).reverse().find((tab) => !dropped.includes(tab.id));
    activeTabId = (right ?? left)?.id ?? null;
  }
  return { ...state, tabs, closed, activeTabId, visible: tabs.length > 0 && state.visible };
}

// ---------------------------------------------------------------------------
// Session restore: tabs survive a reload, like a browser restoring its window.
// ---------------------------------------------------------------------------

function parsePage(value: unknown): ViewerPage | null {
  if (typeof value !== "object" || value === null) return null;
  const page = value as { kind?: unknown; resourceId?: unknown };
  if (page.kind === "index") return INDEX_PAGE;
  if (page.kind === "resource" && typeof page.resourceId === "string" && page.resourceId.length > 0) {
    return { kind: "resource", resourceId: page.resourceId };
  }
  return null;
}

function parseTab(value: unknown): ViewerTab | null {
  if (typeof value !== "object" || value === null) return null;
  const tab = value as { id?: unknown; history?: unknown; cursor?: unknown };
  if (typeof tab.id !== "string" || !Array.isArray(tab.history)) return null;
  const history = tab.history.map(parsePage).filter((page): page is ViewerPage => page !== null);
  if (history.length === 0 || history.length !== tab.history.length) return null;
  const cursor = typeof tab.cursor === "number" && Number.isInteger(tab.cursor) ? tab.cursor : history.length - 1;
  return { id: tab.id, history, cursor: Math.min(Math.max(cursor, 0), history.length - 1) };
}

/** Rebuilds viewer tabs from stored JSON; anything malformed yields a clean, empty viewer. */
export function parseViewerTabs(value: unknown): ViewerTabs {
  if (typeof value !== "object" || value === null) return EMPTY_VIEWER_TABS;
  const raw = value as Partial<Record<keyof ViewerTabs, unknown>>;
  if (!Array.isArray(raw.tabs)) return EMPTY_VIEWER_TABS;
  const seen = new Set<string>();
  const tabs: ViewerTab[] = [];
  for (const entry of raw.tabs) {
    const tab = parseTab(entry);
    if (!tab || seen.has(tab.id)) continue;
    seen.add(tab.id);
    tabs.push(tab);
  }
  const closed: ClosedViewerTab[] = [];
  for (const entry of Array.isArray(raw.closed) ? raw.closed : []) {
    const tab = parseTab((entry as { tab?: unknown } | null)?.tab);
    const index = (entry as { index?: unknown } | null)?.index;
    if (tab) closed.push({ tab, index: typeof index === "number" && index >= 0 ? Math.floor(index) : 0 });
  }
  const activeTabId =
    typeof raw.activeTabId === "string" && seen.has(raw.activeTabId) ? raw.activeTabId : (tabs[0]?.id ?? null);
  // Ids are `t<n>`: never hand out one that a restored or closed tab already uses.
  const highest = [...tabs, ...closed.map((entry) => entry.tab)].reduce((max, tab) => {
    const n = Number(/^t(\d+)$/.exec(tab.id)?.[1] ?? 0);
    return Number.isFinite(n) ? Math.max(max, n) : max;
  }, 0);
  const seq = typeof raw.seq === "number" && Number.isInteger(raw.seq) ? Math.max(raw.seq, highest) : highest;
  return {
    tabs,
    activeTabId,
    visible: raw.visible === true && tabs.length > 0,
    closed: closed.slice(-MAX_CLOSED_TABS),
    seq,
  };
}
