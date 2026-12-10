import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ACTIONS, type ActionDef } from "./catalog.ts";
import { HintOverlay } from "./HintOverlay.tsx";
import {
  KeyboardContext,
  currentPlatform,
  type ActionHandlers,
  type KeyboardApi,
} from "./keyboard-context.ts";
import {
  EMPTY_SEQUENCE,
  advanceSequence,
  isBareShortcut,
  isBrowserReserved,
  isTypingTarget,
  parseShortcut,
  shortcutMatches,
  type SequenceState,
} from "./keymap.ts";
import { ShortcutsSheet } from "./ShortcutsSheet.tsx";

const HINTS_PINNED_STORAGE_KEY = "starling:shortcut-hints-pinned";
const HINT_HOLD_DELAY_MS = 350;

/** Actions that stay reachable while a dialog (palette, settings, …) is open. */
const ALLOWED_WHILE_OVERLAY_OPEN: ReadonlySet<string> = new Set(["palette.open", "app.shortcuts"]);

const SEQUENCE_SHORTCUTS: readonly string[] = Array.from(
  new Set(ACTIONS.flatMap((a: ActionDef) => a.shortcuts).filter((s) => parseShortcut(s).length > 1)),
);

function readPinned(): boolean {
  try {
    return localStorage.getItem(HINTS_PINNED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function isOverlayOpen(): boolean {
  return document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]') !== null;
}

function isModifierKey(key: string, platform: "mac" | "other"): boolean {
  return key === "Alt" || (platform === "mac" ? key === "Meta" : key === "Control");
}

/**
 * Owns the global key dispatcher, hold-to-reveal hint state, and the shortcut cheat sheet.
 * Mount once around the workspace; register live handlers with `useActionHandlers`.
 */
export function KeyboardProvider(props: { readonly children: ReactNode }) {
  const platform = useMemo(() => currentPlatform(), []);
  const handlersRef = useRef<ActionHandlers>({});
  const sequenceRef = useRef<SequenceState>(EMPTY_SEQUENCE);

  const [holdVisible, setHoldVisible] = useState(false);
  const [hintsPinned, setHintsPinnedState] = useState<boolean>(readPinned);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [pendingSequence, setPendingSequence] = useState<readonly string[]>([]);

  const registerHandlers = useCallback((handlers: ActionHandlers) => {
    handlersRef.current = handlers;
  }, []);

  const setHintsPinned = useCallback((pinned: boolean) => {
    setHintsPinnedState(pinned);
    try {
      localStorage.setItem(HINTS_PINNED_STORAGE_KEY, String(pinned));
    } catch {}
  }, []);

  // ---- Hold-to-reveal -------------------------------------------------------------------------
  useEffect(() => {
    let timer: number | null = null;
    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    const hide = () => {
      clearTimer();
      setHoldVisible(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isModifierKey(e.key, platform)) {
        if (!e.repeat && timer === null) {
          timer = window.setTimeout(() => {
            timer = null;
            setHoldVisible(true);
          }, HINT_HOLD_DELAY_MS);
        }
        return;
      }
      // Shift alone does not cancel; any real key (a browser shortcut, Esc …) means the user acted.
      if (e.key !== "Shift") hide();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (isModifierKey(e.key, platform) && !e.metaKey && !e.ctrlKey && !e.altKey) hide();
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", hide);
    document.addEventListener("visibilitychange", hide);
    return () => {
      clearTimer();
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", hide);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [platform]);

  // ---- Global dispatcher ----------------------------------------------------------------------
  useEffect(() => {
    const resetSequence = () => {
      sequenceRef.current = EMPTY_SEQUENCE;
      setPendingSequence((prev) => (prev.length === 0 ? prev : []));
    };

    const enabledHandler = (id: string) => {
      const handler = handlersRef.current[id as keyof ActionHandlers];
      return handler && handler.enabled !== false ? handler : null;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.key === "Dead") return;
      if (e.key === "Shift" || e.key === "Meta" || e.key === "Control" || e.key === "Alt") return;
      // Browser shortcuts (new tab, find, print, bookmarks, tab switching …) always reach the browser.
      if (isBrowserReserved(e, platform)) {
        if (sequenceRef.current.pending.length > 0) resetSequence();
        return;
      }

      const typing = isTypingTarget(e.target as HTMLElement | null);
      const overlayOpen = isOverlayOpen();
      const hasCommandModifier = e.metaKey || e.ctrlKey || e.altKey;

      // 1. Multi-key sequences (`g t`): bare keys only, never while typing or with a dialog open.
      if (!typing && !overlayOpen && !hasCommandModifier) {
        const result = advanceSequence(
          SEQUENCE_SHORTCUTS,
          sequenceRef.current,
          e,
          platform,
          Date.now(),
        );
        if (result.kind === "match") {
          resetSequence();
          const action = ACTIONS.find(
            (a) => (a.shortcuts as readonly string[]).includes(result.shortcut) && enabledHandler(a.id),
          );
          if (action) {
            e.preventDefault();
            enabledHandler(action.id)?.run();
            return;
          }
        } else if (result.kind === "pending") {
          sequenceRef.current = result.state;
          setPendingSequence(result.state.pending);
          e.preventDefault();
          return;
        } else if (sequenceRef.current.pending.length > 0) {
          resetSequence();
        }
      } else if (sequenceRef.current.pending.length > 0) {
        resetSequence();
      }

      // 2. Single-chord shortcuts.
      for (const action of ACTIONS) {
        const handler = enabledHandler(action.id);
        if (!handler) continue;
        for (const shortcut of action.shortcuts) {
          if (parseShortcut(shortcut).length !== 1) continue;
          const bare = isBareShortcut(shortcut);
          if (bare && (typing || overlayOpen || hasCommandModifier)) continue;
          if (overlayOpen && !ALLOWED_WHILE_OVERLAY_OPEN.has(action.id)) continue;
          if (!shortcutMatches(shortcut, e, platform)) continue;
          e.preventDefault();
          e.stopPropagation();
          handler.run();
          return;
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [platform]);

  const api = useMemo<KeyboardApi>(
    () => ({
      platform,
      hintsVisible: holdVisible || hintsPinned,
      hintsPinned,
      setHintsPinned,
      sheetOpen,
      setSheetOpen,
      pendingSequence,
      registerHandlers,
    }),
    [platform, holdVisible, hintsPinned, setHintsPinned, sheetOpen, pendingSequence, registerHandlers],
  );

  return (
    <KeyboardContext.Provider value={api}>
      {props.children}
      <HintOverlay />
      <ShortcutsSheet />
    </KeyboardContext.Provider>
  );
}
