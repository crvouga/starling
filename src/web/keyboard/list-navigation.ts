import { useCallback, useEffect, useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { isTypingTarget } from "./keymap.ts";
import { useKeyboard } from "./keyboard-context.ts";

/** Rows (and section headers) that participate in arrow-key / J-K list navigation carry this attribute. */
export const ITEM_ATTR = "data-kb-item";
const ITEM_SELECTOR = `[${ITEM_ATTR}]`;
const PAGE_STEP = 8;

/** Rendered and not inside a collapsed (inert) accordion. */
function isNavigable(el: HTMLElement): boolean {
  return el.getClientRects().length > 0 && el.closest("[inert]") === null;
}

export function listItems(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(ITEM_SELECTOR)).filter(isNavigable);
}

export function closestItem(target: EventTarget | null, container: HTMLElement): HTMLElement | null {
  if (!(target instanceof HTMLElement)) return null;
  const item = target.closest<HTMLElement>(ITEM_SELECTOR);
  return item && container.contains(item) ? item : null;
}

function focusItem(el: HTMLElement | undefined): void {
  if (!el) return;
  el.focus();
  el.scrollIntoView({ block: "nearest" });
}

/**
 * Moves focus within a pane's rows. Handles ↑/↓, J/K, Home/End (Shift+G), PageUp/PageDown.
 * Returns true when the key was consumed.
 */
export function handleListNavigation(
  e: ReactKeyboardEvent<HTMLElement>,
  container: HTMLElement,
): boolean {
  if (e.metaKey || e.ctrlKey || e.altKey) return false;
  const current = closestItem(e.target, container);
  if (!current) return false;

  const typing = isTypingTarget(e.target as HTMLElement);
  const key = e.key;
  const vim = !typing && !e.shiftKey ? key.toLowerCase() : "";

  const items = listItems(container);
  const index = items.indexOf(current);
  if (index < 0) return false;

  let next: number | null = null;
  if (key === "ArrowDown" || vim === "j") next = Math.min(index + 1, items.length - 1);
  else if (key === "ArrowUp" || vim === "k") next = Math.max(index - 1, 0);
  else if (key === "Home") next = 0;
  else if (key === "End" || (!typing && key === "G")) next = items.length - 1;
  else if (key === "PageDown") next = Math.min(index + PAGE_STEP, items.length - 1);
  else if (key === "PageUp") next = Math.max(index - PAGE_STEP, 0);

  if (next === null) return false;
  e.preventDefault();
  focusItem(items[next]);
  return true;
}

/**
 * Roving tabindex: only one row per pane is in the Tab order, so Tab hops between panes instead of
 * stepping through every thread/resource. The active row is the last focused one, else `[aria-current]`.
 */
export function useRovingTabindex(containerRef: RefObject<HTMLElement | null>): void {
  const lastFocused = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const items = Array.from(container.querySelectorAll<HTMLElement>(ITEM_SELECTOR));
    const remembered =
      lastFocused.current && items.includes(lastFocused.current) && isNavigable(lastFocused.current)
        ? lastFocused.current
        : null;
    const preferred =
      remembered ??
      items.find((el) => el.getAttribute("aria-current") === "page" && isNavigable(el)) ??
      items.find(isNavigable) ??
      null;
    for (const el of items) el.tabIndex = el === preferred ? 0 : -1;
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onFocusIn = (e: FocusEvent) => {
      const item = closestItem(e.target, container);
      if (!item) return;
      lastFocused.current = item;
      for (const el of container.querySelectorAll<HTMLElement>(ITEM_SELECTOR)) {
        el.tabIndex = el === item ? 0 : -1;
      }
    };
    container.addEventListener("focusin", onFocusIn);
    return () => container.removeEventListener("focusin", onFocusIn);
  }, [containerRef]);
}

/** Focuses the best row in a pane (selected row → roving row → first row). Returns whether focus moved. */
export function focusPaneItem(container: HTMLElement | null): boolean {
  if (!container) return false;
  const items = listItems(container);
  const target =
    items.find((el) => el.getAttribute("aria-current") === "page") ??
    items.find((el) => el.tabIndex === 0) ??
    items[0];
  if (!target) return false;
  focusItem(target);
  return true;
}

/** Stable keydown handler factory for panes: list navigation first, then pane-specific keys. */
export function usePaneKeyHandler(
  containerRef: RefObject<HTMLElement | null>,
  onKey?: (e: ReactKeyboardEvent<HTMLElement>, item: HTMLElement | null, container: HTMLElement) => boolean | void,
): (e: ReactKeyboardEvent<HTMLElement>) => void {
  const { pendingSequence } = useKeyboard();
  const handlerRef = useRef(onKey);
  handlerRef.current = onKey;
  return useCallback(
    (e: ReactKeyboardEvent<HTMLElement>) => {
      const container = containerRef.current;
      if (!container || e.defaultPrevented) return;
      // Let the global dispatcher finish G R (and other sequences) before row hotkeys run.
      if (pendingSequence.length > 0) return;
      if (handleListNavigation(e, container)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target as HTMLElement)) return;
      handlerRef.current?.(e, closestItem(e.target, container), container);
    },
    [containerRef, pendingSequence],
  );
}
