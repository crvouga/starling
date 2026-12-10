import { createContext, useContext, type MouseEvent as ReactMouseEvent } from "react";
import { resolveResourceDestinationUrl, type ResourceAssociation } from "../domain/resources.ts";

/**
 * How resources open: a plain click (or Enter) shows the resource's URL in the IDE's resource viewer;
 * ⌘/Ctrl/Shift-click, middle-click or ⌘Enter opens it in a new browser tab. Sites that refuse to be
 * framed (github.com …) always open in a tab.
 */
export interface ResourceOpener {
  open(resource: ResourceAssociation, threadId: string, options?: { readonly newTab?: boolean }): void;
}

/** Previews have no stored URL: a signed, short-lived one is minted per open. */
export function isSignedPreview(resource: ResourceAssociation): boolean {
  return resource.type === "preview" && !resource.url && Boolean(resource.metadata.port);
}

/** Without a workspace (tests, signed-out shell) everything opens in a new tab. */
const fallbackOpener: ResourceOpener = {
  open(resource, threadId) {
    window.open(resolveResourceDestinationUrl(resource, threadId), "_blank", "noopener,noreferrer");
  },
};

export const ResourceOpenerContext = createContext<ResourceOpener>(fallbackOpener);

export function useResourceOpener(): ResourceOpener {
  return useContext(ResourceOpenerContext);
}

/** The browser's own "open in a new tab" gestures. */
export function wantsNewTab(event: {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly button?: number;
}): boolean {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.button === 1;
}

/**
 * onClick for an `<a href={destination} target="_blank">` that points at a resource: plain clicks open
 * the viewer; new-tab gestures keep the link's native behaviour (signed previews mint their URL first).
 */
export function resourceLinkClick(opener: ResourceOpener, resource: ResourceAssociation, threadId: string) {
  return (event: ReactMouseEvent<HTMLAnchorElement>) => {
    const newTab = wantsNewTab(event);
    if (newTab && !isSignedPreview(resource)) return;
    event.preventDefault();
    opener.open(resource, threadId, { newTab });
  };
}
