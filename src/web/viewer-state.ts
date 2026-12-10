import { useCallback, useEffect, useRef, useState } from "react";
import {
  isKnownUnframeableUrl,
  resolveResourceDestinationUrl,
  type ResourceAssociation,
} from "../domain/resources.ts";
import {
  EMPTY_VIEWER_TABS,
  activeResourceId,
  parseViewerTabs,
  type ViewerTabs,
} from "../domain/viewer-tabs.ts";
import { api } from "./api.ts";
import { isSignedPreview } from "./resource-opener.ts";

// ---------------------------------------------------------------------------
// Tabs: one browser-like set per thread, restored after a reload
// ---------------------------------------------------------------------------

const TABS_STORAGE_PREFIX = "starling:viewer-tabs:";

function readStoredTabs(threadId: string): ViewerTabs {
  try {
    const raw = localStorage.getItem(TABS_STORAGE_PREFIX + threadId);
    return raw ? parseViewerTabs(JSON.parse(raw)) : EMPTY_VIEWER_TABS;
  } catch {
    return EMPTY_VIEWER_TABS;
  }
}

function writeStoredTabs(threadId: string, tabs: ViewerTabs): void {
  try {
    if (tabs.tabs.length === 0 && tabs.closed.length === 0) localStorage.removeItem(TABS_STORAGE_PREFIX + threadId);
    else localStorage.setItem(TABS_STORAGE_PREFIX + threadId, JSON.stringify(tabs));
  } catch {}
}

export interface ViewerTabsStore {
  /** The viewer tabs of a thread (empty for no thread). */
  readonly tabsFor: (threadId: string | null) => ViewerTabs;
  /** True while a thread's tabs are still exactly what the last session left (nothing done yet). */
  readonly isRestored: (threadId: string | null) => boolean;
  /** Applies one of the pure transitions in `domain/viewer-tabs.ts` to a thread's tabs. */
  readonly update: (threadId: string, transition: (tabs: ViewerTabs) => ViewerTabs) => void;
}

/** Each thread keeps its own viewer tabs, like each browser window keeps its own. */
export function useViewerTabs(): ViewerTabsStore {
  const [byThread, setByThread] = useState<Readonly<Record<string, ViewerTabs>>>({});
  // Threads read from storage but not changed yet.
  const restored = useRef(new Map<string, ViewerTabs>());

  const restore = useCallback((threadId: string): ViewerTabs => {
    let tabs = restored.current.get(threadId);
    if (!tabs) {
      tabs = readStoredTabs(threadId);
      restored.current.set(threadId, tabs);
    }
    return tabs;
  }, []);

  const tabsFor = useCallback(
    (threadId: string | null) => (threadId ? (byThread[threadId] ?? restore(threadId)) : EMPTY_VIEWER_TABS),
    [byThread, restore],
  );

  const update = useCallback(
    (threadId: string, transition: (tabs: ViewerTabs) => ViewerTabs) => {
      setByThread((prev) => {
        const current = prev[threadId] ?? restore(threadId);
        const next = transition(current);
        return next === current ? prev : { ...prev, [threadId]: next };
      });
    },
    [restore],
  );

  useEffect(() => {
    for (const [threadId, tabs] of Object.entries(byThread)) writeStoredTabs(threadId, tabs);
  }, [byThread]);

  const isRestored = useCallback((threadId: string | null) => threadId === null || !(threadId in byThread), [byThread]);

  return { tabsFor, isRestored, update };
}

// ---------------------------------------------------------------------------
// Pages: what a tab can show for a resource
// ---------------------------------------------------------------------------

export interface ViewerPageLoad {
  /** The destination this was worked out for; a resource whose address changes is worked out again. */
  readonly href: string;
  /** The page for the frame: null while it is prepared, or when it cannot be framed. */
  readonly src: string | null;
  readonly status: "preparing" | "ready" | "blocked";
  /** Why the page cannot be shown here (some blocked pages). */
  readonly message?: string;
  /** Grows on every reload so the frame starts over. */
  readonly reloads: number;
}

type Resolved = Pick<ViewerPageLoad, "src" | "status" | "message">;

/**
 * Works out what to show for a resource: a signed preview address is minted, pages on our own origin
 * load as they are, and other sites are shown only when they allow being framed (GitHub never does).
 */
async function resolvePage(resource: ResourceAssociation, threadId: string, href: string): Promise<Resolved> {
  const absolute = new URL(href, window.location.href).toString();
  if (isSignedPreview(resource)) {
    try {
      const { url } = await api.createThreadPreview(threadId, resource.metadata.port!);
      return { src: url, status: "ready" };
    } catch (err) {
      return { src: null, status: "blocked", message: err instanceof Error ? err.message : String(err) };
    }
  }
  if (isKnownUnframeableUrl(absolute)) return { src: null, status: "blocked" };
  if (new URL(absolute).origin === window.location.origin) return { src: href, status: "ready" };
  try {
    const check = await api.frameCheck(absolute);
    return check.embeddable
      ? { src: absolute, status: "ready" }
      : { src: null, status: "blocked", message: check.reason };
  } catch {
    // The check itself failed: let the browser try.
    return { src: absolute, status: "ready" };
  }
}

export interface ViewerPages {
  /** Loads by resource id, for the given thread. */
  readonly pages: Readonly<Record<string, ViewerPageLoad>>;
  /** Starts the resource's page over (a preview gets a fresh signed address). */
  readonly reload: (resourceId: string) => void;
}

/**
 * Loads pages lazily, like a browser restoring tabs: a resource's page is prepared the first time its
 * tab is in front, and kept while the thread stays open.
 */
export function useViewerPages(
  threadId: string | null,
  resources: readonly ResourceAssociation[],
  tabs: ViewerTabs,
): ViewerPages {
  const [byThread, setByThread] = useState<Readonly<Record<string, Readonly<Record<string, ViewerPageLoad>>>>>({});
  const stateRef = useRef(byThread);
  stateRef.current = byThread;
  // The latest load of each page wins over slower, older ones.
  const loadSeq = useRef(new Map<string, number>());

  const load = useCallback((thread: string, resource: ResourceAssociation, reloads: number) => {
    const href = resolveResourceDestinationUrl(resource, thread);
    const key = `${thread}\n${resource.id}`;
    const seq = (loadSeq.current.get(key) ?? 0) + 1;
    loadSeq.current.set(key, seq);
    const put = (page: ViewerPageLoad) =>
      setByThread((prev) => ({ ...prev, [thread]: { ...prev[thread], [resource.id]: page } }));
    put({ href, src: null, status: "preparing", reloads });
    void resolvePage(resource, thread, href).then((resolved) => {
      if (loadSeq.current.get(key) === seq) put({ href, reloads, ...resolved });
    });
  }, []);

  const wanted = tabs.visible ? activeResourceId(tabs) : null;
  const resource = wanted ? resources.find((r) => r.id === wanted) : undefined;
  const href = threadId && resource ? resolveResourceDestinationUrl(resource, threadId) : null;
  const resourceRef = useRef(resource);
  resourceRef.current = resource;

  useEffect(() => {
    const current = resourceRef.current;
    if (!threadId || !current || href === null) return;
    const page = stateRef.current[threadId]?.[current.id];
    if (page?.href === href) return;
    load(threadId, current, page?.reloads ?? 0);
  }, [threadId, resource?.id, href, load]);

  const resourcesRef = useRef(resources);
  resourcesRef.current = resources;
  const reload = useCallback(
    (resourceId: string) => {
      const target = resourcesRef.current.find((r) => r.id === resourceId);
      if (!threadId || !target) return;
      load(threadId, target, (stateRef.current[threadId]?.[resourceId]?.reloads ?? 0) + 1);
    },
    [threadId, load],
  );

  return { pages: (threadId ? byThread[threadId] : undefined) ?? NO_PAGES, reload };
}

const NO_PAGES: Readonly<Record<string, ViewerPageLoad>> = {};
