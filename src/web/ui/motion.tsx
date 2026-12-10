import { Component, useEffect, useRef, useState, type HTMLAttributes, type ReactNode, type RefObject } from "react";
import { ChevronRight } from "lucide-react";

/*
 * Motion primitives for the sidebars and conversation accordions. The rule is "calm": things fold
 * open and closed in place and neighbours slide to make room. Nothing flies across the screen,
 * flashes, or bounces.
 *
 * - <Collapse>: height + fade accordion (CSS grid 0fr → 1fr). Closed content is `inert`, so collapsed
 *   rows never steal focus. With `appear`, it mounts closed and unfolds.
 * - usePresence(): keeps removed list items around (closed) long enough to fold away.
 * - <DisclosureChevron>: a single chevron that rotates instead of swapping icons.
 * - <AnimatedCount>: a section count that gives a small nudge when it changes (never on first paint).
 * - <FlipLayer>: rows that change order within the same list glide to their new spot.
 * - <Swap>: a soft cross-fade when a short piece of text changes in place.
 */

const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";
const MOVE_MS = 280;
/** Matches the `.collapse-grid` transition in theme.css, plus a little slack. */
export const FOLD_MS = 280;

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

export function Collapse({
  open,
  children,
  className,
  lazy,
  appear,
  ...rest
}: {
  readonly open: boolean;
  readonly children: ReactNode;
  readonly className?: string;
  /** Mount the content only once it is first opened (then keep it for the close animation). */
  readonly lazy?: boolean;
  /** Start closed and unfold on mount (for items added to a list after it first rendered). */
  readonly appear?: boolean;
} & Omit<HTMLAttributes<HTMLDivElement>, "children" | "className">) {
  const [entered, setEntered] = useState(() => !appear || prefersReducedMotion());
  useEffect(() => {
    if (entered) return;
    // Two frames: let the browser paint the closed state first so the unfold actually transitions.
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setEntered(true));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [entered]);

  const isOpen = open && entered;
  const [everOpened, setEverOpened] = useState(open);
  if (open && !everOpened) setEverOpened(true);
  const mounted = !lazy || everOpened;
  return (
    <div
      {...rest}
      className={`collapse-grid${className ? ` ${className}` : ""}`}
      data-open={isOpen ? "true" : "false"}
      inert={!isOpen}
    >
      <div className="collapse-grid__inner">{mounted ? children : null}</div>
    </div>
  );
}

export interface PresenceEntry<T> {
  readonly key: string;
  readonly item: T;
  /** False while the item is folding away after it was removed from the list. */
  readonly present: boolean;
}

/**
 * Returns `items` plus recently removed ones (with `present: false`) at the position they left, kept
 * for `exitMs` so they can fold closed instead of vanishing. `animateEnter` is false on the first
 * render so an initial list does not unfold all at once.
 */
export function usePresence<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  exitMs: number = FOLD_MS,
): {
  readonly entries: readonly PresenceEntry<T>[];
  readonly animateEnter: boolean;
} {
  const previous = useRef<readonly PresenceEntry<T>[]>([]);
  const leaving = useRef(new Map<string, { item: T; index: number; until: number }>());
  const [hasRendered, setHasRendered] = useState(false);
  const [, setTick] = useState(0);
  const reduced = prefersReducedMotion();
  const now = Date.now();

  const current = new Map(items.map((item) => [keyOf(item), item]));
  if (!reduced) {
    previous.current.forEach((entry, index) => {
      if (!current.has(entry.key) && !leaving.current.has(entry.key)) {
        leaving.current.set(entry.key, {
          item: entry.item,
          index,
          until: now + exitMs,
        });
      }
    });
  }
  for (const [key, gone] of leaving.current) {
    if (current.has(key) || gone.until <= now || reduced) leaving.current.delete(key);
  }

  const entries: PresenceEntry<T>[] = items.map((item) => ({
    key: keyOf(item),
    item,
    present: true,
  }));
  const leftovers = [...leaving.current].sort((a, b) => a[1].index - b[1].index);
  for (const [key, gone] of leftovers) {
    entries.splice(Math.min(gone.index, entries.length), 0, {
      key,
      item: gone.item,
      present: false,
    });
  }
  previous.current = entries;

  const nextExpiry = Math.min(...[...leaving.current.values()].map((gone) => gone.until));
  useEffect(() => {
    if (!hasRendered) setHasRendered(true);
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.max(0, nextExpiry - Date.now()) + 16);
    return () => clearTimeout(timer);
  });

  return { entries, animateEnter: hasRendered };
}

export function DisclosureChevron(props: { readonly open: boolean; readonly className?: string }) {
  return (
    <ChevronRight
      aria-hidden="true"
      className={`shrink-0 transition-transform duration-200 ease-out motion-reduce:transition-none ${
        props.open ? "rotate-90" : ""
      } ${props.className ?? ""}`}
    />
  );
}

export function AnimatedCount(props: { readonly value: number; readonly className?: string }) {
  const [seen, setSeen] = useState({ value: props.value, generation: 0 });
  if (seen.value !== props.value) setSeen({ value: props.value, generation: seen.generation + 1 });
  const bumped = seen.generation > 0;
  return (
    <span
      key={seen.generation}
      className={`inline-block${bumped ? " count-bump" : ""}${props.className ? ` ${props.className}` : ""}`}
    >
      {props.value}
    </span>
  );
}

interface RowSnapshot {
  readonly el: HTMLElement;
  readonly rect: DOMRect;
  readonly group: string;
  readonly visible: boolean;
}

/** Rows opt in with `data-flip-id` + `data-flip-group`. */
function isShown(el: HTMLElement): boolean {
  return el.closest("[inert]") === null && el.getClientRects().length > 0;
}

function measure(container: HTMLElement): Map<string, RowSnapshot> {
  const rows = new Map<string, RowSnapshot>();
  for (const el of container.querySelectorAll<HTMLElement>("[data-flip-id]")) {
    const id = el.dataset.flipId!;
    const visible = isShown(el);
    if (rows.get(id)?.visible && !visible) continue;
    rows.set(id, {
      el,
      rect: el.getBoundingClientRect(),
      group: el.dataset.flipGroup ?? "",
      visible,
    });
  }
  return rows;
}

/**
 * Animates rows inside `containerRef` across renders. Measures right before React commits DOM changes
 * (getSnapshotBeforeUpdate), so scroll position and in-flight accordion transitions are accounted for.
 *
 * Only two things move: a row re-sorted within its own list glides to its new place, and a brand-new
 * row fades in. Moves between lists are left to <Collapse>/usePresence (fold out here, unfold there).
 */
export class FlipLayer extends Component<{
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly children: ReactNode;
}> {
  override getSnapshotBeforeUpdate(): Map<string, RowSnapshot> | null {
    const container = this.props.containerRef.current;
    if (!container || prefersReducedMotion()) return null;
    return measure(container);
  }

  override componentDidUpdate(_prevProps: unknown, _prevState: unknown, before: Map<string, RowSnapshot> | null): void {
    const container = this.props.containerRef.current;
    // Skip the very first data load so the whole list doesn't animate in at once.
    if (!before || !container || before.size === 0) return;

    for (const [id, now] of measure(container)) {
      if (!now.visible) continue;
      const prev = before.get(id);
      if (!prev) {
        now.el.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: 220,
          easing: "ease-out",
        });
        continue;
      }
      if (!prev.visible || prev.group !== now.group) continue;
      const dx = prev.rect.left - now.rect.left;
      const dy = prev.rect.top - now.rect.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      now.el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], {
        duration: MOVE_MS,
        easing: EASE_OUT,
      });
    }
  }

  override render(): ReactNode {
    return this.props.children;
  }
}

/** Re-renders `children` with a soft fade whenever `value` changes (e.g. a thread's status line). */
export function Swap(props: { readonly value: string; readonly className?: string; readonly children: ReactNode }) {
  const [seen, setSeen] = useState({ value: props.value, generation: 0 });
  if (seen.value !== props.value) setSeen({ value: props.value, generation: seen.generation + 1 });
  return (
    <span key={seen.generation} className={`${seen.generation > 0 ? "swap-in " : ""}${props.className ?? ""}`}>
      {props.children}
    </span>
  );
}
