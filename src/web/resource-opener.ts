import { dragResource } from "./workspace-drag.ts";
import { createContext, useContext, type MouseEvent as ReactMouseEvent } from "react";
import type { ResourceQuickAction } from "../domain/resource-actions.ts";
import { resolveResourceDestinationUrl, type ResourceAssociation } from "../domain/resources.ts";
import type { OpenMode } from "../domain/viewer-tabs.ts";

/**
 * How resources open and what can be done with them, from anywhere in the UI.
 *
 * A resource opens in a workspace tab, which works like a browser: a plain click (or
 * Enter) loads it in the tab in front (from the pane's list: in a tab of its own), ⌘/Ctrl-click or a
 * middle-click opens a background tab, adding Shift (or ⌘Enter) brings the new tab to the front. Leaving the app for the resource's own page is always an
 * explicit choice ("View on GitHub", "Open in browser").
 */
export interface ResourceOpener {
  open(resource: ResourceAssociation, threadId: string, mode?: OpenMode): void;
  /** The resource's own page in a real browser tab. */
  openInBrowser(resource: ResourceAssociation, threadId: string): void;
  /** Runs a quick action. Resolves to a short notice to show the user, if there is one. */
  runAction(
    resource: ResourceAssociation,
    threadId: string,
    action: ResourceQuickAction,
  ): Promise<string | null>;
}

/** Previews have no stored URL: a signed, short-lived one is minted per open. */
export function isSignedPreview(resource: ResourceAssociation): boolean {
  return resource.type === "preview" && !resource.url && Boolean(resource.metadata.port);
}

function openInBrowserTab(resource: ResourceAssociation, threadId: string): void {
  window.open(resolveResourceDestinationUrl(resource, threadId), "_blank", "noopener,noreferrer");
}

/** Without a workspace (tests, the signed-out shell) there is no viewer: resources open in a browser tab. */
const fallbackOpener: ResourceOpener = {
  open: openInBrowserTab,
  openInBrowser: openInBrowserTab,
  runAction: async () => null,
};

export const ResourceOpenerContext = createContext<ResourceOpener>(fallbackOpener);

export function useResourceOpener(): ResourceOpener {
  return useContext(ResourceOpenerContext);
}

interface OpenGesture {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly button?: number;
}

/** The browser's own gestures: ⌘/Ctrl-click and middle-click mean a new tab; with Shift it comes to the front. */
export function openModeFor(event: OpenGesture): OpenMode {
  const newTab = event.metaKey || event.ctrlKey || event.button === 1;
  if (!newTab) return event.shiftKey ? "new" : "current";
  return event.shiftKey ? "new" : "background";
}

/**
 * Handlers for an `<a href={destination}>` that points at a resource: every click opens the viewer
 * (the href stays so the link can be copied or dragged like any link).
 */
export function resourceLinkHandlers(opener: ResourceOpener, resource: ResourceAssociation, threadId: string) {
  const open = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    opener.open(resource, threadId, openModeFor(event));
  };
  return {
    draggable: true,
    onDragStart: (event: React.DragEvent) => dragResource(event.dataTransfer, resource),
    onClick: open,
    // Middle-click: browsers report it as `auxclick`, never `click`.
    onAuxClick: (event: ReactMouseEvent<HTMLAnchorElement>) => {
      if (event.button === 1) open(event);
    },
  };
}
