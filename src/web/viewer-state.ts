import { actionView, resourceView, type View } from "../domain/views.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  isKnownUnframeableUrl,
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
  /** The resource view tabs of a thread (just the index for no thread). */
  readonly tabsFor: (threadId: string | null) => ViewerTabs;
  /** Applies one of the pure transitions in `domain/viewer-tabs.ts` to a thread's tabs. */
  readonly update: (threadId: string, transition: (tabs: ViewerTabs) => ViewerTabs) => void;
}

/** Each thread keeps its own resource view tabs, like each browser window keeps its own. */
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

  return { tabsFor, update };
}

// ---------------------------------------------------------------------------
// Pages: what a tab can show for a resource
// ---------------------------------------------------------------------------

export interface ViewerPageLoad {
  readonly target: string;
  readonly reloads: number;
  readonly frame?: Resolved;
}

type Resolved =
  | { readonly src: string; readonly status: "ready" }
  | { readonly src: null; readonly status: "blocked"; readonly message?: string };

function viewTarget(resource: ResourceAssociation, view: View): string {
  if (view.kind === "upload") return view.url;
  if (view.kind === "sheet") return JSON.stringify(view);
  if (view.kind === "actions") return view.kind;
  return isSignedPreview(resource) ? `preview:${resource.metadata.sandboxId}:${resource.metadata.port}` : view.href;
}

/** Cache only the frame check or signed URL. Actions always reflect the latest association. */
export function loadedView(resource: ResourceAssociation, threadId: string, load: ViewerPageLoad): View | null {
  const view = resourceView(resource, threadId);
  if (load.target !== viewTarget(resource, view)) return null;
  if (view.kind !== "frame") return view;
  if (!load.frame) return null;
  return load.frame.status === "ready"
    ? { kind: "frame", href: load.frame.src }
    : actionView(resource, load.frame.message);
}

/**
 * Works out what to show for a resource: a signed preview address is minted, pages on our own origin
 * load as they are, and other sites are shown only when they allow being framed (GitHub never does).
 */
async function resolvePage(resource: ResourceAssociation, threadId: string, href: string): Promise<Resolved> {
  let absolute: string;
  try { absolute = new URL(href, window.location.href).toString(); }
  catch { return { src: null, status: "blocked", message: "This resource has an invalid address." }; }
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
    const view = resourceView(resource, thread);
    const target = viewTarget(resource, view);
    const key = `${thread}\n${resource.id}`;
    const seq = (loadSeq.current.get(key) ?? 0) + 1;
    loadSeq.current.set(key, seq);
    const put = (page: ViewerPageLoad) =>
      setByThread((prev) => ({ ...prev, [thread]: { ...prev[thread], [resource.id]: page } }));
    put({ target, reloads });
    if (view.kind !== "frame") return;
    void resolvePage(resource, thread, view.href).then((frame) => {
      if (loadSeq.current.get(key) === seq) put({ target, reloads, frame });
    });
  }, []);

  const wanted = activeResourceId(tabs);
  const resource = wanted ? resources.find((r) => r.id === wanted) : undefined;
  const target = threadId && resource ? viewTarget(resource, resourceView(resource, threadId)) : null;
  const resourceRef = useRef(resource);
  resourceRef.current = resource;

  useEffect(() => {
    const current = resourceRef.current;
    if (!threadId || !current || target === null) return;
    const page = stateRef.current[threadId]?.[current.id];
    if (page?.target === target) return;
    load(threadId, current, page?.reloads ?? 0);
  }, [threadId, resource?.id, target, load]);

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
