import { useEffect, useState, type CSSProperties } from "react";
import { Button, Spinner } from "@heroui/react";
import { ExternalLink, RotateCw, X } from "lucide-react";
import type { ResourceAssociation } from "../../domain/resources.ts";
import { IconButton, ResourceTypeIcon } from "../ui/icons.tsx";

export type ResourceViewerStatus = "preparing" | "loading" | "ready" | "blocked";

export interface ResourceViewerState {
  readonly threadId: string;
  readonly resource: ResourceAssociation;
  /** The page shown in the frame (null while a signed URL is minted or the frame check runs). */
  readonly src: string | null;
  readonly status: ResourceViewerStatus;
  /** Why the page can't be shown here (status "blocked"). */
  readonly message?: string;
}

/**
 * The resource viewer: the resource's URL in a sandboxed frame next to the conversation, with the
 * usual browser chrome (reload, open in a new tab, close). Pages that refuse to be framed show a
 * short explanation and an "Open in new tab" button instead.
 */
export function ResourceViewer(props: {
  readonly state: ResourceViewerState;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly onClose: () => void;
  readonly onOpenInNewTab: () => void;
}) {
  const { state } = props;
  const [reloads, setReloads] = useState(0);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => setLoaded(false), [state.src, reloads]);

  const sameOrigin = state.src !== null && isSameOrigin(state.src);
  const showSpinner = state.status === "preparing" || (state.src !== null && !loaded);
  const shownUrl = state.src ? displayUrl(state.src) : "";

  return (
    <section
      aria-label={`Viewer: ${state.resource.displayName}`}
      data-zone="viewer"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          props.onClose();
        }
      }}
      style={props.style}
      className={`flex h-full min-w-0 flex-col bg-background ${props.className ?? ""}`}
    >
      <header className="flex h-14 shrink-0 items-center gap-1 border-b border-border/60 pr-1 pl-3 md:h-12">
        <ResourceTypeIcon type={state.resource.type} className="size-4 shrink-0" />
        <div className="ml-1.5 min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-foreground">{state.resource.displayName}</div>
          {shownUrl && (
            <div className="truncate text-xs text-muted" title={shownUrl}>
              {shownUrl}
            </div>
          )}
        </div>
        {showSpinner && <Spinner size="sm" aria-label="Loading" className="mr-1 shrink-0" />}
        <IconButton
          label="Reload"
          icon={RotateCw}
          isDisabled={state.src === null}
          onPress={() => setReloads((n) => n + 1)}
        />
        <IconButton label="Open in new tab" icon={ExternalLink} onPress={props.onOpenInNewTab} />
        <IconButton label="Close viewer" icon={X} onPress={props.onClose} />
      </header>

      <div className="relative min-h-0 flex-1 bg-surface">
        {state.status === "blocked" ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="max-w-sm text-sm text-muted">
              {state.message ?? "This page doesn't allow being shown inside Starling."}
            </p>
            <Button size="sm" variant="secondary" onPress={props.onOpenInNewTab}>
              <ExternalLink className="size-4" />
              Open in new tab
            </Button>
          </div>
        ) : state.src ? (
          <iframe
            key={`${state.src}#${reloads}`}
            src={state.src}
            title={state.resource.displayName}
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
        ) : null}
      </div>
    </section>
  );
}

function isSameOrigin(src: string): boolean {
  try {
    return new URL(src, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

/** The address shown under the title, without one-time tickets. */
function displayUrl(src: string): string {
  try {
    const url = new URL(src, window.location.href);
    url.searchParams.delete("ticket");
    return url.toString();
  } catch {
    return src;
  }
}
