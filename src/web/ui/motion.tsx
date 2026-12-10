import { Component, useState, type ReactNode, type RefObject } from "react";
import { ChevronRight } from "lucide-react";

/*
 * Motion primitives for the sidebars and conversation accordions.
 *
 * - <Collapse>: height + fade accordion (CSS grid 0fr → 1fr). Closed content is `inert` and hidden from
 *   keyboard navigation, so collapsed rows never steal focus.
 * - <DisclosureChevron>: a single chevron that rotates instead of swapping icons.
 * - <AnimatedCount>: a section count that bumps when it changes (never on first paint).
 * - <FlipLayer>: FLIP animations for rows that change state — a thread moving between sections glides
 *   to its new spot, flies out of / into collapsed sections, and new rows fade in.
 */

const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";
const MOVE_MS = 320;

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

export function Collapse(props: {
  readonly open: boolean;
  readonly children: ReactNode;
  readonly className?: string;
  /** Mount the content only once it is first opened (then keep it for the close animation). */
  readonly lazy?: boolean;
}) {
  const [everOpened, setEverOpened] = useState(props.open);
  if (props.open && !everOpened) setEverOpened(true);
  const mounted = !props.lazy || everOpened;
  return (
    <div
      className={`collapse-grid${props.className ? ` ${props.className}` : ""}`}
      data-open={props.open ? "true" : "false"}
      inert={!props.open}
    >
      <div className="collapse-grid__inner">{mounted ? props.children : null}</div>
    </div>
  );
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

interface LayerSnapshot {
  readonly rows: Map<string, RowSnapshot>;
  readonly headers: Map<string, DOMRect>;
}

/** Rows opt in with `data-flip-id` + `data-flip-group`; group headers with `data-flip-header="<group>"`. */
function isShown(el: HTMLElement): boolean {
  return el.closest("[inert]") === null && el.getClientRects().length > 0;
}

function measure(container: HTMLElement): LayerSnapshot {
  const rows = new Map<string, RowSnapshot>();
  for (const el of container.querySelectorAll<HTMLElement>("[data-flip-id]")) {
    const id = el.dataset.flipId!;
    const visible = isShown(el);
    // When a row is rendered twice, the visible copy wins.
    if (rows.get(id)?.visible && !visible) continue;
    rows.set(id, { el, rect: el.getBoundingClientRect(), group: el.dataset.flipGroup ?? "", visible });
  }
  const headers = new Map<string, DOMRect>();
  for (const el of container.querySelectorAll<HTMLElement>("[data-flip-header]")) {
    headers.set(el.dataset.flipHeader!, el.getBoundingClientRect());
  }
  return { rows, headers };
}

function pulse(el: HTMLElement | null | undefined): void {
  el?.animate(
    [
      { backgroundColor: "color-mix(in oklch, var(--accent) 18%, transparent)" },
      { backgroundColor: "transparent" },
    ],
    { duration: 900, easing: "ease-out" },
  );
}

/** A detached copy of a row, fixed on top of the page so scroll containers never clip it. */
function makeGhost(source: HTMLElement, at: DOMRect): HTMLElement {
  const ghost = source.cloneNode(true) as HTMLElement;
  for (const node of [ghost, ...ghost.querySelectorAll<HTMLElement>("*")]) {
    for (const attr of ["data-flip-id", "data-thread-id", "data-resource-id", "data-kb-item", "aria-current", "id"]) {
      node.removeAttribute(attr);
    }
  }
  ghost.setAttribute("aria-hidden", "true");
  ghost.tabIndex = -1;
  Object.assign(ghost.style, {
    position: "fixed",
    left: `${at.left}px`,
    top: `${at.top}px`,
    width: `${at.width}px`,
    height: `${at.height}px`,
    margin: "0",
    pointerEvents: "none",
    zIndex: "60",
    transformOrigin: "left center",
  });
  document.body.appendChild(ghost);
  return ghost;
}

function removeWhenDone(ghost: HTMLElement, animation: Animation): void {
  const cleanup = () => ghost.remove();
  animation.onfinish = cleanup;
  animation.oncancel = cleanup;
}

/** The real row is gone or hidden: fly a copy into `to` (a collapsed section's header) or fade it out in place. */
function flyAway(source: HTMLElement, from: DOMRect, to: DOMRect | null): void {
  const ghost = makeGhost(source, from);
  const end = to
    ? `translate(${to.left - from.left}px, ${to.top + to.height / 2 - (from.top + from.height / 2)}px) scale(0.6)`
    : "translateX(-12px) scale(0.96)";
  const animation = ghost.animate(
    [
      { transform: "none", opacity: 1 },
      { transform: end, opacity: 0 },
    ],
    { duration: to ? 420 : 240, easing: to ? "cubic-bezier(0.55, 0, 0.45, 1)" : "ease-in" },
  );
  removeWhenDone(ghost, animation);
}

/**
 * A row moved to another section (possibly another scroll container): a copy of its new self glides
 * from the old spot to the new one above everything, while the real row waits invisibly underneath.
 */
function flyBetween(target: HTMLElement, from: DOMRect, to: DOMRect, fromHeader: boolean): void {
  const ghost = makeGhost(target, to);
  const dx = from.left - to.left;
  const dy = fromHeader ? from.top + from.height / 2 - (to.top + to.height / 2) : from.top - to.top;
  const animation = ghost.animate(
    [
      {
        transform: `translate(${dx}px, ${dy}px)${fromHeader ? " scale(0.6)" : ""}`,
        opacity: fromHeader ? 0 : 1,
        boxShadow: "0 8px 24px -8px color-mix(in oklch, var(--foreground) 25%, transparent)",
      },
      { transform: "none", opacity: 1, boxShadow: "0 0 0 0 transparent" },
    ],
    { duration: 380, easing: EASE_OUT },
  );
  removeWhenDone(ghost, animation);
  target.animate([{ opacity: 0 }, { opacity: 0 }], { duration: 380 });
  target.animate(
    [
      { boxShadow: "inset 0 0 0 1.5px color-mix(in oklch, var(--accent) 55%, transparent)" },
      { boxShadow: "inset 0 0 0 1.5px transparent" },
    ],
    { duration: 1100, delay: 380, easing: "ease-out" },
  );
}

/**
 * Animates rows inside `containerRef` across renders. Measures right before React commits DOM changes
 * (getSnapshotBeforeUpdate), so scroll position and in-flight accordion transitions are accounted for.
 */
export class FlipLayer extends Component<{
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly children: ReactNode;
}> {
  override getSnapshotBeforeUpdate(): LayerSnapshot | null {
    const container = this.props.containerRef.current;
    if (!container || prefersReducedMotion()) return null;
    return measure(container);
  }

  override componentDidUpdate(_prevProps: unknown, _prevState: unknown, before: LayerSnapshot | null): void {
    const container = this.props.containerRef.current;
    // Skip the very first data load so the whole list doesn't animate in at once.
    if (!before || !container || before.rows.size === 0) return;
    const after = measure(container);
    const header = (group: string) =>
      container.querySelector<HTMLElement>(`[data-flip-header="${CSS.escape(group)}"]`);

    for (const [id, now] of after.rows) {
      const prev = before.rows.get(id);
      if (!now.visible) {
        // Was on screen, now tucked into a collapsed section elsewhere → fly into that section's header.
        if (prev?.visible && prev.group !== now.group) {
          flyAway(prev.el, prev.rect, after.headers.get(now.group) ?? null);
          pulse(header(now.group));
        } else if (!prev || prev.group !== now.group) {
          pulse(header(now.group));
        }
        continue;
      }

      if (!prev) {
        // Brand-new row (new thread / resource).
        now.el.animate(
          [
            { opacity: 0, transform: "translateY(-6px) scale(0.98)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: 260, easing: EASE_OUT },
        );
        continue;
      }

      const changedGroup = prev.group !== now.group;
      // Hidden → shown within the same group is just the accordion opening; CSS handles that.
      if (!prev.visible && !changedGroup) continue;

      const from = prev.visible ? prev.rect : (before.headers.get(prev.group) ?? null);
      if (!from) continue;
      const dx = from.left - now.rect.left;
      const dy = from.top - now.rect.top;
      if (changedGroup) {
        flyBetween(now.el, from, now.rect, !prev.visible);
        pulse(header(now.group));
        continue;
      }
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      // Same section, new position (re-sorted): a plain FLIP inside its own list.
      now.el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], {
        duration: MOVE_MS,
        easing: EASE_OUT,
      });
    }

    // Rows that left the list entirely (deleted, archived) fade out where they were.
    for (const [id, prev] of before.rows) {
      if (prev.visible && !after.rows.has(id)) flyAway(prev.el, prev.rect, null);
    }
  }

  override render(): ReactNode {
    return this.props.children;
  }
}

/** Re-renders `children` with a soft fade-in whenever `value` changes (e.g. a thread's status line). */
export function Swap(props: { readonly value: string; readonly className?: string; readonly children: ReactNode }) {
  const [seen, setSeen] = useState({ value: props.value, generation: 0 });
  if (seen.value !== props.value) setSeen({ value: props.value, generation: seen.generation + 1 });
  return (
    <span
      key={seen.generation}
      className={`${seen.generation > 0 ? "swap-in " : ""}${props.className ?? ""}`}
    >
      {props.children}
    </span>
  );
}
