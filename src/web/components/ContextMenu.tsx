import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { ShortcutKeycaps } from "../keyboard/Keycaps.tsx";

export interface MenuItem {
  readonly type?: "item";
  readonly id: string;
  readonly label: string;
  /** Mono hint text shown on the right (e.g. `@repo:`). Part of the accessible name. */
  readonly detail?: string;
  readonly icon?: ReactNode;
  /** Shortcut string (`mod+shift+e`, `e`) rendered as keycaps. Display only. */
  readonly shortcut?: string;
  /** Single key that activates this item while the menu (or the owning list) has focus. */
  readonly hotkey?: string;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly onSelect?: () => void;
  /** Drill-in submenu. Selecting the item (or pressing →) replaces the menu content. */
  readonly children?: readonly MenuEntry[];
}

export interface MenuSeparator {
  readonly type: "separator";
  readonly id: string;
}

export type MenuEntry = MenuItem | MenuSeparator;

export type MenuAnchor =
  | { readonly kind: "point"; readonly x: number; readonly y: number }
  | { readonly kind: "element"; readonly element: HTMLElement; readonly align?: "start" | "end" };

export interface OpenMenuOptions {
  readonly label: string;
  readonly items: readonly MenuEntry[];
  readonly anchor: MenuAnchor;
  /** Element that receives focus again when the menu closes. Defaults to the previously focused element. */
  readonly returnFocusTo?: HTMLElement | null;
}

export interface MenuApi {
  readonly open: (options: OpenMenuOptions) => void;
  /** Opens at the pointer for right-clicks, or under the element for keyboard-triggered context menus. */
  readonly openFromEvent: (
    event: ReactMouseEvent<HTMLElement>,
    items: readonly MenuEntry[],
    label?: string,
  ) => void;
  /** Opens beneath `element`, e.g. from a `⋯` button or the `M` key. */
  readonly openAtElement: (
    element: HTMLElement,
    items: readonly MenuEntry[],
    label?: string,
    align?: "start" | "end",
  ) => void;
  readonly close: () => void;
}

const NOOP_API: MenuApi = { open: () => {}, openFromEvent: () => {}, openAtElement: () => {}, close: () => {} };
const MenuContext = createContext<MenuApi>(NOOP_API);

export function useMenu(): MenuApi {
  return useContext(MenuContext);
}

export function isSeparator(entry: MenuEntry): entry is MenuSeparator {
  return entry.type === "separator";
}

/** Finds the first enabled item with a matching `hotkey` (used by list panes for single-key actions). */
export function findHotkeyItem(items: readonly MenuEntry[], key: string): MenuItem | undefined {
  const wanted = key.toLowerCase();
  for (const entry of items) {
    if (isSeparator(entry)) continue;
    if (!entry.disabled && entry.hotkey?.toLowerCase() === wanted) return entry;
  }
  return undefined;
}

interface MenuState {
  readonly options: OpenMenuOptions;
  /** Drill-in stack: each level is a list of entries plus the parent label. */
  readonly levels: readonly { readonly title: string | null; readonly items: readonly MenuEntry[] }[];
  readonly restoreFocusTo: HTMLElement | null;
  readonly focusFirst: boolean;
}

const VIEWPORT_PAD = 8;

export function MenuProvider(props: { readonly children: ReactNode }) {
  const [state, setState] = useState<MenuState | null>(null);
  const stateRef = useRef<MenuState | null>(null);
  stateRef.current = state;

  const close = useCallback(() => {
    const current = stateRef.current;
    if (!current) return;
    setState(null);
    const target = current.restoreFocusTo;
    if (target && target.isConnected) {
      requestAnimationFrame(() => target.focus({ preventScroll: true }));
    }
  }, []);

  const open = useCallback((options: OpenMenuOptions) => {
    if (options.items.length === 0) return;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setState({
      options,
      levels: [{ title: null, items: options.items }],
      restoreFocusTo: options.returnFocusTo ?? active,
      focusFirst: options.anchor.kind === "element",
    });
  }, []);

  const openFromEvent = useCallback(
    (event: ReactMouseEvent<HTMLElement>, items: readonly MenuEntry[], label = "Context menu") => {
      event.preventDefault();
      event.stopPropagation();
      const target = event.currentTarget;
      // Keyboard-invoked context menus (Menu key / Shift+F10) report (0,0) — anchor to the element instead.
      const fromKeyboard = event.clientX === 0 && event.clientY === 0;
      open({
        label,
        items,
        anchor: fromKeyboard
          ? { kind: "element", element: target }
          : { kind: "point", x: event.clientX, y: event.clientY },
        returnFocusTo: target.matches("[data-kb-item], button, a, [tabindex]") ? target : null,
      });
    },
    [open],
  );

  const openAtElement = useCallback(
    (element: HTMLElement, items: readonly MenuEntry[], label = "Context menu", align?: "start" | "end") => {
      open({ label, items, anchor: { kind: "element", element, align }, returnFocusTo: element });
    },
    [open],
  );

  const api = useMemo<MenuApi>(
    () => ({ open, openFromEvent, openAtElement, close }),
    [open, openFromEvent, openAtElement, close],
  );

  return (
    <MenuContext.Provider value={api}>
      {props.children}
      {state && typeof document !== "undefined"
        ? createPortal(<MenuSurface state={state} setState={setState} close={close} />, document.body)
        : null}
    </MenuContext.Provider>
  );
}

function MenuSurface(props: {
  readonly state: MenuState;
  readonly setState: (next: MenuState | null | ((prev: MenuState | null) => MenuState | null)) => void;
  readonly close: () => void;
}) {
  const { state, close } = props;
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const level = state.levels[state.levels.length - 1]!;

  // ---- Positioning (measure, then clamp into the viewport) ----
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const { width, height } = menu.getBoundingClientRect();
    const anchor = state.options.anchor;
    let left: number;
    let top: number;
    if (anchor.kind === "point") {
      left = anchor.x;
      top = anchor.y;
      if (left + width > window.innerWidth - VIEWPORT_PAD) left = anchor.x - width;
      if (top + height > window.innerHeight - VIEWPORT_PAD) top = anchor.y - height;
    } else {
      const rect = anchor.element.getBoundingClientRect();
      left = anchor.align === "end" ? rect.right - width : rect.left;
      top = rect.bottom + 4;
      if (top + height > window.innerHeight - VIEWPORT_PAD) top = rect.top - height - 4;
    }
    left = Math.min(Math.max(left, VIEWPORT_PAD), Math.max(VIEWPORT_PAD, window.innerWidth - width - VIEWPORT_PAD));
    top = Math.min(Math.max(top, VIEWPORT_PAD), Math.max(VIEWPORT_PAD, window.innerHeight - height - VIEWPORT_PAD));
    setPosition({ left, top });
  }, [state.options.anchor, level]);

  // ---- Focus management: first item for keyboard opens, the menu itself for pointer opens ----
  // (the menu stays `visibility: hidden` until positioned, and hidden elements cannot take focus)
  const positioned = position !== null;
  useEffect(() => {
    const menu = menuRef.current;
    if (!menu || !positioned) return;
    const items = enabledItems(menu);
    if (state.focusFirst || state.levels.length > 1) items[0]?.focus({ preventScroll: true });
    else menu.focus({ preventScroll: true });
  }, [state.levels.length, state.focusFirst, positioned]);

  // ---- Dismiss on viewport changes ----
  useEffect(() => {
    const dismiss = () => close();
    const dismissOnOutsideScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      close();
    };
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    window.addEventListener("scroll", dismissOnOutsideScroll, true);
    return () => {
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("scroll", dismissOnOutsideScroll, true);
    };
  }, [close]);

  const drillIn = (item: MenuItem) => {
    if (!item.children) return;
    props.setState((prev) =>
      prev ? { ...prev, levels: [...prev.levels, { title: item.label, items: item.children! }] } : prev,
    );
  };

  const drillOut = () => {
    props.setState((prev) => (prev && prev.levels.length > 1 ? { ...prev, levels: prev.levels.slice(0, -1) } : prev));
  };

  const activate = (item: MenuItem) => {
    if (item.disabled) return;
    if (item.children) {
      drillIn(item);
      return;
    }
    close();
    item.onSelect?.();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const menu = menuRef.current;
    if (!menu) return;
    const items = enabledItems(menu);
    const current = items.indexOf(document.activeElement as HTMLElement);

    const move = (index: number) => {
      const next = items[(index + items.length) % items.length];
      next?.focus();
      next?.scrollIntoView({ block: "nearest" });
    };

    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        move(current + 1);
        return;
      case "ArrowUp":
        e.preventDefault();
        move(current < 0 ? items.length - 1 : current - 1);
        return;
      case "Home":
        e.preventDefault();
        move(0);
        return;
      case "End":
        e.preventDefault();
        move(items.length - 1);
        return;
      case "ArrowRight": {
        const entry = entryForElement(level.items, document.activeElement);
        if (entry?.children) {
          e.preventDefault();
          drillIn(entry);
        }
        return;
      }
      case "ArrowLeft":
        e.preventDefault();
        if (state.levels.length > 1) drillOut();
        else close();
        return;
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        if (state.levels.length > 1) drillOut();
        else close();
        return;
      case "Tab":
        e.preventDefault();
        close();
        return;
    }

    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const hit = findHotkeyItem(level.items, e.key);
      if (hit) {
        e.preventDefault();
        e.stopPropagation();
        activate(hit);
      }
    }
  };

  return (
    <>
      <div
        data-testid="menu-backdrop"
        className="fixed inset-0 z-[300]"
        onPointerDown={close}
        onContextMenu={(e) => {
          e.preventDefault();
          close();
        }}
      />
      <div
        ref={menuRef}
        role="menu"
        aria-label={state.options.label}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        style={{ left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? "visible" : "hidden" }}
        className="fixed z-[301] max-h-[min(24rem,calc(100vh-1rem))] min-w-52 max-w-80 overflow-y-auto rounded-xl border border-border bg-surface p-1 shadow-lg outline-none select-none"
      >
        {level.title !== null && (
          <button
            type="button"
            data-menu-back
            onClick={drillOut}
            className="mb-1 flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[11px] font-medium text-muted hover:bg-default/60 hover:text-foreground"
          >
            <ChevronLeft className="size-3.5" />
            <span className="truncate">{level.title}</span>
          </button>
        )}
        {level.items.map((entry) =>
          isSeparator(entry) ? (
            <div key={entry.id} role="separator" className="my-1 h-px bg-border/70" />
          ) : (
            <button
              key={entry.id}
              type="button"
              role="menuitem"
              data-menu-item
              data-menu-item-id={entry.id}
              tabIndex={-1}
              aria-disabled={entry.disabled || undefined}
              aria-haspopup={entry.children ? "menu" : undefined}
              onClick={() => activate(entry)}
              onMouseMove={(e) => {
                if (!entry.disabled && document.activeElement !== e.currentTarget) e.currentTarget.focus({ preventScroll: true });
              }}
              className={`flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-base outline-none md:min-h-0 md:gap-2 md:px-2 md:text-xs transition-colors focus:bg-default aria-disabled:cursor-default aria-disabled:opacity-45 ${
                entry.danger ? "text-danger" : "text-foreground"
              }`}
            >
              {entry.icon && <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted [&>svg]:size-4 md:size-3.5 md:[&>svg]:size-3.5">{entry.icon}</span>}
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              {entry.detail && <span className="shrink-0 font-mono text-[10px] text-muted">{entry.detail}</span>}
              {entry.shortcut && <ShortcutKeycaps shortcut={entry.shortcut} className="shrink-0" />}
              {entry.children && <ChevronRight className="size-3 shrink-0 text-muted" />}
            </button>
          ),
        )}
      </div>
    </>
  );
}

function enabledItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(
    menu.querySelectorAll<HTMLElement>('[data-menu-item]:not([aria-disabled="true"]), [data-menu-back]'),
  );
}

function entryForElement(entries: readonly MenuEntry[], element: Element | null): MenuItem | undefined {
  const id = (element as HTMLElement | null)?.dataset?.menuItemId;
  if (!id) return undefined;
  for (const entry of entries) {
    if (!isSeparator(entry) && entry.id === id) return entry;
  }
  return undefined;
}
