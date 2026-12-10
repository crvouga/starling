import { createContext, useContext, useLayoutEffect } from "react";
import { primaryShortcut, type ActionId } from "./catalog.ts";
import { detectPlatform, formatShortcut, shortcutKeycaps, type Platform } from "./keymap.ts";

export interface ActionHandler {
  /** Runs the action. From the key dispatcher it receives the shortcut that was pressed (e.g. `mod+3`). */
  readonly run: (shortcut?: string) => void;
  /** Defaults to true. A disabled handler is skipped by the key dispatcher and hidden from the palette. */
  readonly enabled?: boolean;
}

export type ActionHandlers = Partial<Record<ActionId, ActionHandler>>;

export interface KeyboardApi {
  readonly platform: Platform;
  /** True while the user holds the command modifier (or hints are pinned). */
  readonly hintsVisible: boolean;
  readonly hintsPinned: boolean;
  readonly setHintsPinned: (pinned: boolean) => void;
  readonly sheetOpen: boolean;
  readonly setSheetOpen: (open: boolean) => void;
  /** Chords typed so far in an in-progress sequence such as `g …` (empty when idle). */
  readonly pendingSequence: readonly string[];
  /** Registers the live action handlers. Called by the workspace on every render. */
  readonly registerHandlers: (handlers: ActionHandlers) => void;
}

const FALLBACK_API: KeyboardApi = {
  platform: "other",
  hintsVisible: false,
  hintsPinned: false,
  setHintsPinned: () => {},
  sheetOpen: false,
  setSheetOpen: () => {},
  pendingSequence: [],
  registerHandlers: () => {},
};

export const KeyboardContext = createContext<KeyboardApi>(FALLBACK_API);

export function useKeyboard(): KeyboardApi {
  return useContext(KeyboardContext);
}

export function usePlatform(): Platform {
  return useContext(KeyboardContext).platform;
}

export function currentPlatform(): Platform {
  if (typeof navigator === "undefined") return "other";
  return detectPlatform(navigator);
}

/** Human label of an action's primary shortcut, e.g. "⌘⇧N" / "Ctrl+Shift+N" ("" when unbound). */
export function useActionShortcut(id: ActionId): string {
  const platform = usePlatform();
  const shortcut = primaryShortcut(id);
  return shortcut ? formatShortcut(shortcut, platform) : "";
}

export function useActionKeycaps(id: ActionId): string[] {
  const platform = usePlatform();
  const shortcut = primaryShortcut(id);
  return shortcut ? shortcutKeycaps(shortcut, platform) : [];
}

/** Registers the workspace's live action handlers with the global key dispatcher (call on every render). */
export function useActionHandlers(handlers: ActionHandlers): void {
  const { registerHandlers } = useKeyboard();
  useLayoutEffect(() => {
    registerHandlers(handlers);
  });
}
