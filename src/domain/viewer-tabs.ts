/**
 * Resource views form a tab strip in the workspace. Its first resource tab is permanent: the index, the list
 * of everything the thread involves. Every other tab shows one resource, has its own back / forward
 * history, and can be closed and reopened.
 *
 * Everything here is pure state and transitions (no DOM, no storage), so every browser behaviour is
 * unit-tested. A transition that changes nothing returns the same object.
 */

export interface ViewerTab {
  readonly id: string;
  /** Resources visited in this tab (their ids), oldest first. Never empty. */
  readonly history: readonly string[];
  /** Position in `history` of the resource shown now. */
  readonly cursor: number;
}

export interface ClosedViewerTab {
  readonly tab: ViewerTab;
  /** Where the tab sat in the strip, so reopening puts it back. */
  readonly index: number;
}

export interface ViewerTabs {
  /** The resource tabs, in strip order. The index tab is not one of them: it is always there, first. */
  readonly tabs: readonly ViewerTab[];
  /** The tab in front. `null` is the index. */
  readonly activeTabId: string | null;
  /** Recently closed tabs, most recent last. */
  readonly closed: readonly ClosedViewerTab[];
  /** Source of tab ids. */
  readonly seq: number;
}

export const EMPTY_VIEWER_TABS: ViewerTabs = {
  tabs: [],
  activeTabId: null,
  closed: [],
  seq: 0,
};

/** How many closed tabs "Reopen closed tab" remembers. */
export const MAX_CLOSED_TABS = 10;

/** The resource a tab shows now. */
export function currentResourceId(tab: ViewerTab): string {
  return tab.history[tab.cursor] ?? tab.history[0]!;
}

/** The resource tab in front; `null` while the index is. */
export function activeTab(state: ViewerTabs): ViewerTab | null {
  return state.tabs.find((tab) => tab.id === state.activeTabId) ?? null;
}

/** The resource shown in front; `null` while the index is. */
export function activeResourceId(state: ViewerTabs): string | null {
  const tab = activeTab(state);
  return tab ? currentResourceId(tab) : null;
}

function tabShowing(state: ViewerTabs, resourceId: string): ViewerTab | undefined {
  return state.tabs.find((tab) => currentResourceId(tab) === resourceId);
}

function addTab(
  state: ViewerTabs,
  resourceId: string,
  options: { readonly at: number; readonly activate: boolean },
): ViewerTabs {
  const seq = state.seq + 1;
  const tab: ViewerTab = { id: `t${seq}`, history: [resourceId], cursor: 0 };
  const tabs = [...state.tabs];
  tabs.splice(Math.min(Math.max(options.at, 0), tabs.length), 0, tab);
  return { ...state, tabs, seq, activeTabId: options.activate ? tab.id : state.activeTabId };
}

function activate(state: ViewerTabs, tabId: string | null): ViewerTabs {
  return state.activeTabId === tabId ? state : { ...state, activeTabId: tabId };
}

function navigate(state: ViewerTabs, tab: ViewerTab, resourceId: string): ViewerTabs {
  if (currentResourceId(tab) === resourceId) return activate(state, tab.id);
  // Like a browser: going somewhere new drops the forward history.
  const history = [...tab.history.slice(0, tab.cursor + 1), resourceId];
  const next: ViewerTab = { ...tab, history, cursor: history.length - 1 };
  return { ...state, tabs: state.tabs.map((t) => (t.id === tab.id ? next : t)), activeTabId: tab.id };
}

/**
 * How a resource opens:
 *  - `current`    a plain click: it loads in the tab in front (Back returns to what was there). From
 *                 the index, which never navigates away, it opens a tab of its own;
 *  - `new`        a new tab next to the one in front, brought to the front;
 *  - `background` a new tab next to the one in front, left in the background (⌘/Ctrl-click).
 * A resource that some tab already shows is never opened twice: that tab is used instead.
 */
export type OpenMode = "current" | "new" | "background";

export function openResource(state: ViewerTabs, resourceId: string, mode: OpenMode = "current"): ViewerTabs {
  const existing = tabShowing(state, resourceId);
  if (existing) return mode === "background" ? state : activate(state, existing.id);
  const active = activeTab(state);
  if (!active) return addTab(state, resourceId, { at: state.tabs.length, activate: mode !== "background" });
  if (mode === "current") return navigate(state, active, resourceId);
  return addTab(state, resourceId, { at: state.tabs.indexOf(active) + 1, activate: mode === "new" });
}

/** ⌘T: the index comes to the front. It is the new-tab page, and there is only ever one. */
export function showIndex(state: ViewerTabs): ViewerTabs {
  return activate(state, null);
}

/** Closes tabs. The tab to the right of the closed front tab takes over, else the one to its left, else the index. */
export function closeTabs(state: ViewerTabs, tabIds: readonly string[]): ViewerTabs {
  const closing = new Set(tabIds.filter((id) => state.tabs.some((tab) => tab.id === id)));
  if (closing.size === 0) return state;
  const closed = [
    ...state.closed,
    ...state.tabs.map((tab, index) => ({ tab, index })).filter((entry) => closing.has(entry.tab.id)),
  ].slice(-MAX_CLOSED_TABS);
  return {
    ...state,
    tabs: state.tabs.filter((tab) => !closing.has(tab.id)),
    closed,
    activeTabId: survivor(state, closing),
  };
}

/** Who is in front once `leaving` tabs are gone. */
function survivor(state: ViewerTabs, leaving: ReadonlySet<string>): string | null {
  const activeTabId = state.activeTabId;
  if (activeTabId === null || !leaving.has(activeTabId)) return activeTabId;
  const from = state.tabs.findIndex((tab) => tab.id === activeTabId);
  const right = state.tabs.slice(from + 1).find((tab) => !leaving.has(tab.id));
  const left = state.tabs.slice(0, from).reverse().find((tab) => !leaving.has(tab.id));
  return (right ?? left)?.id ?? null;
}

/** ⌘W. The index cannot be closed. */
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
  return { tabs, seq, closed: state.closed.slice(0, -1), activeTabId: tab.id };
}

export function selectTab(state: ViewerTabs, tabId: string): ViewerTabs {
  return state.tabs.some((tab) => tab.id === tabId) ? activate(state, tabId) : state;
}

/** The strip as the eye sees it: the index first, then the resource tabs. */
function strip(state: ViewerTabs): readonly (string | null)[] {
  return [null, ...state.tabs.map((tab) => tab.id)];
}

/** ⌘1 … ⌘8 pick a tab by position (⌘1 is the index); ⌘9 is always the last tab. */
export function selectTabAt(state: ViewerTabs, position: number): ViewerTabs {
  if (!Number.isInteger(position) || position < 1) return state;
  const order = strip(state);
  const target = position >= 9 ? order[order.length - 1] : order[position - 1];
  return target === undefined ? state : activate(state, target);
}

/** Next (`1`) or previous (`-1`) tab, wrapping around the ends. */
export function cycleTab(state: ViewerTabs, delta: 1 | -1): ViewerTabs {
  const order = strip(state);
  const from = Math.max(order.indexOf(state.activeTabId), 0);
  return activate(state, order[(from + delta + order.length) % order.length]!);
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

/**
 * A resource left the thread: it disappears from every tab's history and from closed tabs. A tab with
 * nothing else to show closes (without being remembered).
 */
export function forgetResource(state: ViewerTabs, resourceId: string): ViewerTabs {
  const mentions = (tab: ViewerTab) => tab.history.includes(resourceId);
  if (!state.tabs.some(mentions) && !state.closed.some((entry) => mentions(entry.tab))) return state;

  const without = (tab: ViewerTab): ViewerTab | null => {
    if (!mentions(tab)) return tab;
    const history: string[] = [];
    let cursor = 0;
    tab.history.forEach((id, index) => {
      // Consecutive duplicates would make Back look like it did nothing.
      if (id !== resourceId && history[history.length - 1] !== id) history.push(id);
      if (index === tab.cursor) cursor = Math.max(history.length - 1, 0);
    });
    return history.length === 0 ? null : { ...tab, history, cursor };
  };

  const dropped = new Set<string>();
  const tabs = state.tabs.flatMap((tab) => {
    const next = without(tab);
    if (!next) dropped.add(tab.id);
    return next ? [next] : [];
  });
  const closed = state.closed.flatMap((entry) => {
    const tab = without(entry.tab);
    return tab ? [{ ...entry, tab }] : [];
  });
  return { ...state, tabs, closed, activeTabId: survivor(state, dropped) };
}

// ---------------------------------------------------------------------------
// Session restore: tabs survive a reload, like a browser restoring its window.
// ---------------------------------------------------------------------------

function parseTab(value: unknown): ViewerTab | null {
  if (typeof value !== "object" || value === null) return null;
  const tab = value as { id?: unknown; history?: unknown; cursor?: unknown };
  if (typeof tab.id !== "string" || !Array.isArray(tab.history)) return null;
  const history = tab.history.filter((id): id is string => typeof id === "string" && id.length > 0);
  if (history.length === 0 || history.length !== tab.history.length) return null;
  const cursor = typeof tab.cursor === "number" && Number.isInteger(tab.cursor) ? tab.cursor : history.length - 1;
  return { id: tab.id, history, cursor: Math.min(Math.max(cursor, 0), history.length - 1) };
}

/** Rebuilds the tabs from stored JSON; anything malformed is left out (worst case: just the index). */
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
  const activeTabId = typeof raw.activeTabId === "string" && seen.has(raw.activeTabId) ? raw.activeTabId : null;
  // Ids are `t<n>`: never hand out one that a restored or closed tab already uses.
  const highest = [...tabs, ...closed.map((entry) => entry.tab)].reduce((max, tab) => {
    const n = Number(/^t(\d+)$/.exec(tab.id)?.[1] ?? 0);
    return Number.isFinite(n) ? Math.max(max, n) : max;
  }, 0);
  const seq = typeof raw.seq === "number" && Number.isInteger(raw.seq) ? Math.max(raw.seq, highest) : highest;
  return { tabs, activeTabId, closed: closed.slice(-MAX_CLOSED_TABS), seq };
}
