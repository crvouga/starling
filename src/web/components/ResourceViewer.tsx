import { EditingResource } from "../file-edits.ts";
import { useFileResources, copyName } from "../file-resources.ts";
import { useLayoutEffect, useState } from "react";
import { Button, Spinner } from "@heroui/react";
import { LayoutGrid } from "lucide-react";
import { resourceQuickActions, type ResourceQuickAction } from "../../domain/resource-actions.ts";
import { resolveResourceDestinationUrl, type ResourceAssociation } from "../../domain/resources.ts";
import { currentResourceId, type ViewerTabs } from "../../domain/viewer-tabs.ts";
import { useResourceOpener } from "../resource-opener.ts";
import { humanizeState, ResourceStateGlyph, ResourceTypeIcon } from "../ui/icons.tsx";
import type { ViewerPageLoad } from "../viewer-state.ts";
import { UploadPreview, uploadUrl } from "./UploadPreview.tsx";
import { A2uiActions } from "./A2uiSurface.tsx";

interface ResourceViewerProps {
  readonly threadId: string;
  readonly tabs: ViewerTabs;
  readonly resources: readonly ResourceAssociation[];
  /** False until the thread's resources have loaded (a restored tab is not "missing" before that). */
  readonly resourcesReady: boolean;
  /** Page loads by resource id. */
  readonly pages: Readonly<Record<string, ViewerPageLoad>>;
  readonly onShowIndex: () => void;
  readonly onNotice: (notice: string) => void;
}

/**
 * The Resource Viewer: what a resource tab of the Resources pane shows. The resource's URL in a
 * sandboxed frame, or — for sites that refuse framing, GitHub above all — the resource itself with its
 * quick actions. This is the only place in the app that frames another page.
 */
export function ResourceViewer(props: ResourceViewerProps) {
  const { tabs, threadId } = props;
  const save = useFileResources();
  const byId = new Map(props.resources.map((r) => [r.id, r] as const));
  // An optimistic attachment can briefly disappear during replica reconciliation.
  // Keep the immutable upload for the lifetime of its tab so edits survive that gap.
  const [opened, setOpened] = useState(new Map<string, ResourceAssociation>());
  useLayoutEffect(() => {
    setOpened(previous => {
      const next = new Map<string, ResourceAssociation>();
      for (const tab of tabs.tabs) {
        const id = currentResourceId(tab);
        const item = props.resources.find(r => r.id === id) ?? previous.get(id);
        if (item && uploadUrl(item)) next.set(id, item);
      }
      return next.size === previous.size && [...next].every(([id, item]) => previous.get(id) === item) ? previous : next;
    });
  }, [tabs, props.resources]);
  const active = tabs.tabs.find((tab) => tab.id === tabs.activeTabId);
  const resource = active ? (byId.get(currentResourceId(active)) ?? null) : null;
  const load = resource ? props.pages[resource.id] : undefined;

  return (
    <>
      {/* A loaded page stays loaded while its tab is in the background, like a browser tab. */}
      {tabs.tabs.map((tab) => {
        const tabResource = byId.get(currentResourceId(tab)) ?? opened.get(currentResourceId(tab));
        const tabLoad = tabResource ? props.pages[tabResource.id] : undefined;
        if (!tabResource || !tabLoad) return null;
        const upload = uploadUrl(tabResource);
        if (upload) {
          return <div key={`${tab.id}:${upload}:${tabLoad.reloads}`} hidden={tab.id !== tabs.activeTabId || !resource} className="absolute inset-0">
            <EditingResource.Provider value={tabResource.id}>
            <UploadPreview url={upload} name={tabResource.displayName} onSave={async file => {
              const existing = props.resources.map(item => item.displayName);
              const name = existing.includes(file.name) ? copyName(file.name, existing) : file.name;
              const saved = await save(threadId, new File([file], name, {type: file.type}));
              props.onNotice("Saved " + saved.displayName + " in Resources");
            }} />
            </EditingResource.Provider>
          </div>;
        }
        if (tabLoad.status !== "ready" || !tabLoad.src) return null;
        return (
          <ViewerFrame
            key={`${tab.id}:${tabLoad.src}:${tabLoad.reloads}`}
            src={tabLoad.src}
            title={tabResource.displayName}
            hidden={tab.id !== tabs.activeTabId}
          />
        );
      })}

      {active && !resource && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
          {props.resourcesReady ? (
            <>
              <p className="max-w-sm text-sm text-muted">This resource is no longer part of the thread.</p>
              <Button variant="secondary" onPress={props.onShowIndex}>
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
          destination={absoluteUrl(resolveResourceDestinationUrl(resource, threadId))}
          message={load.message}
          onNotice={props.onNotice}
        />
      )}
    </>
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
    }).catch(() => props.onNotice("Could not complete this action. Please try again."));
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
          <A2uiActions id={resource.id} actions={actions} onSelect={run} />
        </div>
        <p className="max-w-sm text-xs text-muted">
          {props.message ?? `${hostOf(props.destination)} does not let other apps show its pages, so it opens in a browser tab.`}
        </p>
      </div>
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

function absoluteUrl(src: string): string {
  try {
    return new URL(src, window.location.href).toString();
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
