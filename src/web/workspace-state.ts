import { mayDiscardEdits } from "./file-edits.ts";
import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { readWorkspaceLocation, workspaceUrl, type WorkspaceLocation } from "../domain/workspace-location.ts";

export function useWorkspaceLocation() {
  const [location, setLocation] = useState(() => readWorkspaceLocation(new URL(window.location.href)));
  const navigate = useCallback((next: WorkspaceLocation, replace = false) => {
    const current = readWorkspaceLocation(new URL(window.location.href));
    if (next.threadId !== current.threadId && !mayDiscardEdits()) return;
    const url = workspaceUrl(window.location.href, next);
    if (url !== window.location.href) window.history[replace ? "replaceState" : "pushState"](null, "", url);
    setLocation(next);
  }, []);
  useEffect(() => {
    const onPop = () => {
      const next = readWorkspaceLocation(new URL(window.location.href));
      if (location.threadId !== next.threadId && !mayDiscardEdits()) {
        window.history.pushState(null, "", workspaceUrl(window.location.href, location));
        return;
      }
      setLocation(next);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [location]);
  return { location, navigate };
}

const draftKey = (userId: string) => `starling:drafts:${userId}`;
export function clearWorkspaceDrafts(userId: string) {
  try { localStorage.removeItem(draftKey(userId)); } catch {}
}

/** Save on input, not on unload: reloads and browser crashes must not eat unfinished messages. */
export function useWorkspaceDrafts(userId: string | null) {
  const [drafts, setState] = useState<Record<string, string>>(() => {
    if (!userId) return {};
    try {
      const value: unknown = JSON.parse(localStorage.getItem(draftKey(userId)) ?? "{}");
      return value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).filter(([key, text]) => key.length <= 128 && typeof text === "string")) : {};
    } catch { return {}; }
  });
  const [saveError, setSaveError] = useState(false);
  const current = useRef(drafts);
  const setDrafts = useCallback((action: SetStateAction<Record<string, string>>) => {
    const next = typeof action === "function" ? action(current.current) : action;
    current.current = next;
    setState(next);
    if (userId) {
      try { localStorage.setItem(draftKey(userId), JSON.stringify(Object.fromEntries(Object.entries(next).filter(([, text]) => text.length > 0)))); setSaveError(false); } catch { setSaveError(true); }
    }
  }, [userId]);
  return [drafts, setDrafts, saveError] as const;
}
