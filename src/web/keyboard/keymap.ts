/**
 * Pure keyboard layer for the Starling IDE shell (no DOM / React imports so it is unit-testable in Node).
 *
 * A *shortcut* is a string such as `mod+shift+n`, `alt+1`, `?`, or a sequence like `g t`
 * (space-separated chords pressed one after the other, Gmail/Linear style).
 *
 *   mod   ⌘ on macOS, Ctrl everywhere else
 *   alt   ⌥ on macOS, Alt everywhere else
 *   shift ⇧
 *
 * Shortcuts without `mod`/`alt` are "bare" keys: they only fire when the user is not typing in a
 * text field and no dialog/menu is open, so they never steal characters from the composer.
 */

export type Platform = "mac" | "other";

export interface KeyEventLike {
  readonly key: string;
  readonly code?: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

export interface ParsedChord {
  readonly key: string;
  readonly mod: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly ctrl: boolean;
}

const KEY_ALIASES: Readonly<Record<string, string>> = {
  esc: "escape",
  return: "enter",
  up: "arrowup",
  down: "arrowdown",
  left: "arrowleft",
  right: "arrowright",
  space: " ",
  plus: "+",
  del: "delete",
};

export function detectPlatform(nav?: { platform?: string; userAgent?: string }): Platform {
  const source = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
  return /Mac|iPhone|iPad|iPod/i.test(source) ? "mac" : "other";
}

export function parseChord(chord: string): ParsedChord {
  const parts = chord.toLowerCase().split("+");
  // A trailing "+" key (e.g. "mod++") produces an empty last segment.
  let key = parts.pop() ?? "";
  if (key === "" && parts.length > 0) key = "+";
  let mod = false;
  let alt = false;
  let shift = false;
  let ctrl = false;
  for (const part of parts) {
    if (part === "mod") mod = true;
    else if (part === "alt" || part === "opt" || part === "option") alt = true;
    else if (part === "shift") shift = true;
    else if (part === "ctrl" || part === "control") ctrl = true;
  }
  return { key: KEY_ALIASES[key] ?? key, mod, alt, shift, ctrl };
}

export function parseShortcut(shortcut: string): readonly ParsedChord[] {
  return shortcut
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0)
    .map(parseChord);
}

/** Bare shortcuts carry no command modifier and are suppressed while typing. */
export function isBareShortcut(shortcut: string): boolean {
  const chords = parseShortcut(shortcut);
  return chords.every((c) => !c.mod && !c.alt && !c.ctrl);
}

function isSymbolKey(key: string): boolean {
  return key.length === 1 && !/[a-z0-9]/i.test(key) && key !== " ";
}

/**
 * Normalizes the pressed key. Option/Alt rewrites `event.key` on macOS (⌥1 → "¡"), so whenever Alt is
 * held we resolve the physical key from `event.code` instead.
 */
export function eventKeyToken(event: KeyEventLike): string {
  if (event.altKey && event.code) {
    const code = event.code;
    if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^Numpad[0-9]$/.test(code)) return code.slice(6);
    if (code === "Slash") return "/";
    if (code === "Period") return ".";
    if (code === "Comma") return ",";
    if (code === "Backslash") return "\\";
  }
  // Brackets are browser keys (⌘[ back, ⌘⇧] next tab) by physical position: with Shift they report
  // "{" / "}", and on many layouts they are not "[" / "]" at all.
  if ((event.metaKey || event.ctrlKey) && event.code) {
    if (event.code === "BracketLeft") return "[";
    if (event.code === "BracketRight") return "]";
  }
  const key = event.key.toLowerCase();
  return KEY_ALIASES[key] ?? key;
}

/** With a command modifier a bracket is matched by its physical key, so Shift tells ⌘[ from ⌘⇧[. */
function isPhysicalBracketChord(chord: ParsedChord): boolean {
  return (chord.key === "[" || chord.key === "]") && (chord.mod || chord.ctrl);
}

export function chordMatches(chord: ParsedChord, event: KeyEventLike, platform: Platform): boolean {
  const wantsMeta = chord.mod && platform === "mac";
  const wantsCtrl = chord.ctrl || (chord.mod && platform === "other");
  if (event.metaKey !== wantsMeta) return false;
  if (event.ctrlKey !== wantsCtrl) return false;
  if (event.altKey !== chord.alt) return false;
  // Symbols such as "?" or "[" are produced with/without Shift depending on the keyboard layout.
  const shiftMatters = !isSymbolKey(chord.key) || isPhysicalBracketChord(chord);
  if (shiftMatters && event.shiftKey !== chord.shift) return false;
  return eventKeyToken(event) === chord.key;
}

/** Single-chord match (used for modifier combos and one-key bindings). */
export function shortcutMatches(shortcut: string, event: KeyEventLike, platform: Platform): boolean {
  const chords = parseShortcut(shortcut);
  if (chords.length !== 1) return false;
  return chordMatches(chords[0]!, event, platform);
}

// ---------------------------------------------------------------------------
// Keys a web page never receives
// ---------------------------------------------------------------------------

/**
 * Shortcuts that browsers handle before the page ever sees them (new window / tab, close tab, reopen tab,
 * switch tab, quit), in Chrome, Edge, Firefox and Safari. VS Code for the Web has the same limits.
 * Starling binds IDE-conventional keys even where they shadow a browser feature, but an action bound
 * to one of these also needs an alternate that works in a tab (see `primaryShortcut` in catalog.ts).
 * `mod` is ⌘ on macOS, Ctrl elsewhere.
 */
export const BROWSER_UNREACHABLE_SHORTCUTS: readonly string[] = [
  "mod+n",
  "mod+shift+n",
  "mod+t",
  "mod+shift+t",
  "mod+w",
  "mod+shift+w",
  "mod+q",
  "ctrl+tab",
  "ctrl+shift+tab",
  "mod+pageup",
  "mod+pagedown",
];

const UNREACHABLE_CHORDS: readonly ParsedChord[] = BROWSER_UNREACHABLE_SHORTCUTS.map(parseChord);

/** True when `shortcut` (a single chord) is one a page in a browser tab can never receive. */
export function isBrowserUnreachable(shortcut: string): boolean {
  const chords = parseShortcut(shortcut);
  if (chords.length !== 1) return false;
  const chord = chords[0]!;
  return UNREACHABLE_CHORDS.some(
    (u) => u.key === chord.key && u.mod === chord.mod && u.alt === chord.alt && u.ctrl === chord.ctrl && u.shift === chord.shift,
  );
}

// ---------------------------------------------------------------------------
// Sequence ("g t") matching
// ---------------------------------------------------------------------------

export interface SequenceState {
  /** Chords already pressed in the current sequence (as raw shortcut chunks, e.g. ["g"]). */
  readonly pending: readonly string[];
  readonly startedAtMs: number;
}

export const EMPTY_SEQUENCE: SequenceState = { pending: [], startedAtMs: 0 };
export const SEQUENCE_TIMEOUT_MS = 1200;

export type SequenceResult =
  | { readonly kind: "match"; readonly shortcut: string }
  | { readonly kind: "pending"; readonly state: SequenceState }
  | { readonly kind: "none" };

/**
 * Feeds one key press into the sequence matcher. `sequences` is the list of multi-chord shortcut strings
 * (e.g. ["g t", "g r"]). A key that does not continue the pending sequence resets it and is retried as the
 * first key of a new sequence, so "g g t" still resolves "g t".
 */
export function advanceSequence(
  sequences: readonly string[],
  state: SequenceState,
  event: KeyEventLike,
  platform: Platform,
  nowMs: number,
): SequenceResult {
  const fresh = state.pending.length === 0 || nowMs - state.startedAtMs > SEQUENCE_TIMEOUT_MS;
  const base: readonly string[] = fresh ? [] : state.pending;

  const attempt = (prefix: readonly string[]): SequenceResult => {
    let partial = false;
    for (const sequence of sequences) {
      const chords = parseShortcut(sequence);
      if (chords.length <= prefix.length) continue;
      const prefixOk = prefix.every((_, i) => {
        const chord = chords[i]!;
        const typed = parseChord(prefix[i]!);
        return (
          chord.key === typed.key &&
          chord.mod === typed.mod &&
          chord.alt === typed.alt &&
          chord.shift === typed.shift
        );
      });
      if (!prefixOk) continue;
      const next = chords[prefix.length]!;
      if (!chordMatches(next, event, platform)) continue;
      if (chords.length === prefix.length + 1) return { kind: "match", shortcut: sequence };
      partial = true;
    }
    if (partial) {
      const token = eventKeyToken(event);
      return {
        kind: "pending",
        state: { pending: [...prefix, token], startedAtMs: prefix.length === 0 ? nowMs : state.startedAtMs },
      };
    }
    return { kind: "none" };
  };

  const continued = attempt(base);
  if (continued.kind !== "none" || base.length === 0) return continued;
  return attempt([]);
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const MAC_SYMBOLS: Readonly<Record<string, string>> = {
  mod: "⌘",
  alt: "⌥",
  shift: "⇧",
  ctrl: "⌃",
};

const KEY_LABELS: Readonly<Record<string, { mac: string; other: string }>> = {
  enter: { mac: "↵", other: "Enter" },
  escape: { mac: "Esc", other: "Esc" },
  arrowup: { mac: "↑", other: "↑" },
  arrowdown: { mac: "↓", other: "↓" },
  arrowleft: { mac: "←", other: "←" },
  arrowright: { mac: "→", other: "→" },
  backspace: { mac: "⌫", other: "Backspace" },
  delete: { mac: "⌦", other: "Del" },
  tab: { mac: "⇥", other: "Tab" },
  " ": { mac: "Space", other: "Space" },
};

function keyLabel(key: string, platform: Platform): string {
  const label = KEY_LABELS[key];
  if (label) return label[platform];
  return key.length === 1 ? key.toUpperCase() : key;
}

/** Keycaps for one chord, e.g. ["⌘","⇧","N"] on macOS or ["Ctrl","Shift","N"] elsewhere. */
export function chordKeycaps(chord: string, platform: Platform): string[] {
  const parsed = parseChord(chord);
  const caps: string[] = [];
  if (platform === "mac") {
    if (parsed.ctrl) caps.push(MAC_SYMBOLS.ctrl!);
    if (parsed.alt) caps.push(MAC_SYMBOLS.alt!);
    if (parsed.shift) caps.push(MAC_SYMBOLS.shift!);
    if (parsed.mod) caps.push(MAC_SYMBOLS.mod!);
  } else {
    if (parsed.mod || parsed.ctrl) caps.push("Ctrl");
    if (parsed.alt) caps.push("Alt");
    if (parsed.shift) caps.push("Shift");
  }
  caps.push(keyLabel(parsed.key, platform));
  return caps;
}

/** Keycaps for a whole shortcut. Sequences are flattened with a "then" separator. */
export function shortcutKeycaps(shortcut: string, platform: Platform): string[] {
  const chords = shortcut.trim().split(/\s+/).filter(Boolean);
  const out: string[] = [];
  chords.forEach((chord, index) => {
    if (index > 0) out.push("then");
    out.push(...chordKeycaps(chord, platform));
  });
  return out;
}

/** Compact single-line label ("⌘⇧N", "Ctrl+Shift+N", "G then T"). */
export function formatShortcut(shortcut: string, platform: Platform): string {
  const chords = shortcut.trim().split(/\s+/).filter(Boolean);
  return chords
    .map((chord) => {
      const caps = chordKeycaps(chord, platform);
      return platform === "mac" ? caps.join("") : caps.join("+");
    })
    .join(" then ");
}

// ---------------------------------------------------------------------------
// Typing-target detection
// ---------------------------------------------------------------------------

export interface ElementLike {
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
  readonly type?: string;
}

const NON_TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
  "button",
  "checkbox",
  "radio",
  "range",
  "submit",
  "reset",
  "image",
  "file",
  "color",
]);

/** True when key presses should be treated as text entry (inputs, textareas, contenteditable, selects). */
export function isTypingTarget(target: ElementLike | null | undefined): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = (target.tagName ?? "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") return !NON_TEXT_INPUT_TYPES.has((target.type ?? "text").toLowerCase());
  return false;
}
