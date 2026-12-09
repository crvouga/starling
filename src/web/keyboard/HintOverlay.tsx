import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { getAction } from "./catalog.ts";
import { useKeyboard } from "./keyboard-context.ts";
import { Keycaps } from "./Keycaps.tsx";
import { shortcutKeycaps } from "./keymap.ts";

interface Hint {
  readonly key: string;
  readonly left: number;
  readonly top: number;
  readonly transform: string;
  readonly caps: readonly string[];
}

const HINT_HEIGHT = 20;

/** Rough pill width from its keycap labels (10px mono keys + padding), used only for collision avoidance. */
function estimateWidth(caps: readonly string[]): number {
  return caps.reduce((sum, cap) => sum + (cap === "then" ? 24 : Math.max(16, cap.length * 6.2 + 10)), 0) + 10;
}

function anchorOffset(transform: string, width: number): number {
  if (transform.includes("-50%")) return -width / 2;
  if (transform.includes("-100%")) return -width;
  return 0;
}

/**
 * Keeps every badge fully on screen and nudges badges that would overlap a neighbour (e.g. the Snooze and
 * Settle buttons sit only a few pixels apart) onto their own row so every shortcut stays readable.
 */
function resolveCollisions(input: readonly Hint[]): Hint[] {
  const placed: { x0: number; x1: number; y0: number; y1: number }[] = [];
  const out: Hint[] = [];
  const sorted = [...input].sort((a, b) => a.top - b.top || a.left - b.left);
  for (const hint of sorted) {
    const width = estimateWidth(hint.caps);
    const offset = anchorOffset(hint.transform, width);
    const x0 = Math.min(
      Math.max(hint.left + offset, VIEWPORT_MARGIN),
      window.innerWidth - width - VIEWPORT_MARGIN,
    );
    let top = hint.top;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const clash = placed.some(
        (box) => x0 < box.x1 + 2 && x0 + width > box.x0 - 2 && top < box.y1 && top + HINT_HEIGHT > box.y0,
      );
      if (!clash) break;
      top += HINT_HEIGHT + 2;
    }
    top = Math.min(top, window.innerHeight - HINT_HEIGHT - VIEWPORT_MARGIN);
    placed.push({ x0, x1: x0 + width, y0: top, y1: top + HINT_HEIGHT });
    out.push({ ...hint, left: x0 - 0, top, transform: "none" });
  }
  return out;
}

type Placement = "bottom" | "top-left" | "top-right" | "center";

const VIEWPORT_MARGIN = 6;

function isRendered(el: Element, rect: DOMRect): boolean {
  if (rect.width === 0 || rect.height === 0) return false;
  if (rect.bottom < 0 || rect.right < 0) return false;
  if (rect.top > window.innerHeight || rect.left > window.innerWidth) return false;
  const style = window.getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none";
}

function placeHint(rect: DOMRect, placement: Placement): { left: number; top: number; transform: string } {
  switch (placement) {
    case "top-left":
      return { left: rect.left + 6, top: rect.top + 4, transform: "none" };
    case "top-right":
      return { left: rect.right - 6, top: rect.top + 4, transform: "translateX(-100%)" };
    case "center":
      return { left: rect.left + rect.width / 2, top: rect.top + rect.height / 2, transform: "translate(-50%, -50%)" };
    case "bottom":
    default:
      return { left: rect.left + rect.width / 2, top: rect.bottom - 3, transform: "translateX(-50%)" };
  }
}

/** Collects every `[data-shortcut]` element on screen and resolves its badge position. */
function collectHints(platform: "mac" | "other"): Hint[] {
  const hints: Hint[] = [];
  const seen = new Set<string>();
  const nodes = document.querySelectorAll<HTMLElement>("[data-shortcut], [data-shortcut-text]");
  nodes.forEach((el, index) => {
    const rect = el.getBoundingClientRect();
    if (!isRendered(el, rect)) return;
    if (el.closest('[aria-hidden="true"]')) return;

    let caps: string[] | null = null;
    const actionId = el.dataset.shortcut;
    if (actionId) {
      const shortcut = getAction(actionId)?.shortcuts[0];
      if (shortcut) caps = shortcutKeycaps(shortcut, platform);
    } else if (el.dataset.shortcutText) {
      caps = el.dataset.shortcutText.split(" ");
    }
    if (!caps || caps.length === 0) return;

    const placement = (el.dataset.shortcutPlacement as Placement | undefined) ?? "bottom";
    const pos = placeHint(rect, placement);
    // De-duplicate badges that would land on the exact same spot (e.g. mobile + desktop copies of a control).
    const dedupe = `${caps.join("")}@${Math.round(pos.left)}x${Math.round(pos.top)}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    hints.push({
      key: `${dedupe}#${index}`,
      left: pos.left,
      top: Math.max(pos.top, VIEWPORT_MARGIN),
      transform: pos.transform,
      caps,
    });
  });
  return resolveCollisions(hints);
}

/**
 * Hold-to-reveal shortcut hints. While the command modifier is held (or hints are pinned) a badge with the
 * element's keyboard shortcut is drawn on top of every visible `[data-shortcut]` control.
 */
export function HintOverlay() {
  const { hintsVisible, platform } = useKeyboard();
  const [hints, setHints] = useState<readonly Hint[]>([]);

  useEffect(() => {
    if (!hintsVisible) {
      setHints([]);
      return;
    }
    const refresh = () => setHints(collectHints(platform));
    refresh();
    window.addEventListener("resize", refresh);
    window.addEventListener("scroll", refresh, true);
    const interval = window.setInterval(refresh, 250);
    return () => {
      window.removeEventListener("resize", refresh);
      window.removeEventListener("scroll", refresh, true);
      window.clearInterval(interval);
    };
  }, [hintsVisible, platform]);

  if (!hintsVisible || hints.length === 0 || typeof document === "undefined") return null;

  return createPortal(
    <div
      aria-hidden="true"
      data-testid="shortcut-hints"
      className="pointer-events-none fixed inset-0 z-[200]"
    >
      {hints.map((hint) => (
        <span
          key={hint.key}
          style={{ left: hint.left, top: hint.top, transform: hint.transform }}
          className="absolute rounded-md border border-accent/60 bg-foreground px-1 py-0.5 shadow-lg"
        >
          <Keycaps keys={hint.caps} className="[&_kbd]:border-background/30 [&_kbd]:bg-transparent [&_kbd]:text-background [&>span]:text-background/70" />
        </span>
      ))}
    </div>,
    document.body,
  );
}
