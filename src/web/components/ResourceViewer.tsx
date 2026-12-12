import { EditingResource } from "../file-edits.ts";
import { useFileResources, copyName } from "../file-resources.ts";
import { useLayoutEffect, useState } from "react";
import { Button, Spinner } from "@heroui/react";
import { LayoutGrid } from "lucide-react";
import type { ResourceQuickAction } from "../../domain/resource-actions.ts";
import type { ResourceAssociation } from "../../domain/resources.ts";
import { currentResourceId, type ViewerTabs } from "../../domain/viewer-tabs.ts";
import { useResourceOpener } from "../resource-opener.ts";
import { humanizeState, ResourceStateGlyph, ResourceTypeIcon } from "../ui/icons.tsx";
import { loadedView, type ViewerPageLoad } from "../viewer-state.ts";
import { uploadUrl, type View } from "../../domain/views.ts";
import { SheetView } from "./SheetView.tsx";
import { UploadPreview } from "./UploadPreview.tsx";
import { A2uiActions } from "./A2uiSurface.tsx";

interface ResourceViewerProps {
  readonly threadId: string;
  readonly tabs: ViewerTabs;
  readonly resources: readonly ResourceAssociation[];
  /** False until the thread's resources have loaded. */
  readonly resourcesReady: boolean;
  readonly pages: Readonly<Record<string, ViewerPageLoad>>;
  readonly onShowIndex: () => void;
  readonly onNotice: (notice: string) => void;
}

/** Keep visited tabs mounted, including editors with unsaved changes. */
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
  const resource = active ? (byId.get(currentResourceId(active)) ?? opened.get(currentResourceId(active)) ?? null) : null;

  function render(resource: ResourceAssociation, view: View, visible: boolean) {
    switch (view.kind) {
      case "sheet":
        return <SheetView threadId={threadId} view={view} resources={props.resources} visible={visible} />;
      case "upload":
        return (
          <EditingResource.Provider value={resource.id}>
            <UploadPreview url={view.url} format={view.format} name={resource.displayName} onSave={async file => {
              const existing = props.resources.map(item => item.displayName);
              const name = existing.includes(file.name) ? copyName(file.name, existing) : file.name;
              const saved = await save(threadId, new File([file], name, { type: file.type }));
              props.onNotice("Saved " + saved.displayName + " in Resources");
            }} />
          </EditingResource.Provider>
        );
      case "actions":
        return <ResourcePage resource={resource} threadId={threadId} view={view} onNotice={props.onNotice} />;
      case "frame":
        return <ViewerFrame src={view.href} title={resource.displayName} />;
    }
  }

  return (
    <>
      {tabs.tabs.map(tab => {
        const id = currentResourceId(tab);
        const item = byId.get(id) ?? opened.get(id);
        if (!item) return null;
        const load = props.pages[id];
        const view = load && loadedView(item, threadId, load);
        const hidden = tab.id !== tabs.activeTabId || !resource;
        if (!load || !view) {
          return hidden ? null : <div key={tab.id} className="absolute inset-0 grid place-items-center">
            <Spinner size="sm" aria-label="Loading" />
          </div>;
        }
        return (
          <div key={`${tab.id}:${load.target}:${load.reloads}`} hidden={hidden} className="absolute inset-0">
            {render(item, view, !hidden)}
          </div>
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
    </>
  );
}

/** One page in a sandboxed frame. */
function ViewerFrame(props: { readonly src: string; readonly title: string }) {
  const [loaded, setLoaded] = useState(false);
  const sameOrigin = isSameOrigin(props.src);
  return (
    <>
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
    </>
  );
}

function ResourcePage(props: {
  readonly resource: ResourceAssociation;
  readonly threadId: string;
  readonly view: Extract<View, { kind: "actions" }>;
  readonly onNotice: (notice: string) => void;
}) {
  const { resource } = props;
  const opener = useResourceOpener();
  const { actions, message } = props.view;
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
        {message && <p className="max-w-sm text-xs text-muted">{message}</p>}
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
