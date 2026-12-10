import { describe, expect, it } from "vitest";
import { ACTIONS, getAction, primaryShortcut } from "../src/web/keyboard/catalog.ts";
import {
  BROWSER_RESERVED_SHORTCUTS,
  EMPTY_SEQUENCE,
  advanceSequence,
  chordKeycaps,
  conflictsWithBrowser,
  detectPlatform,
  eventKeyToken,
  formatShortcut,
  isBareShortcut,
  isBrowserReserved,
  isTypingTarget,
  parseShortcut,
  shortcutKeycaps,
  shortcutMatches,
  type KeyEventLike,
} from "../src/web/keyboard/keymap.ts";

function ev(key: string, mods: Partial<KeyEventLike> = {}): KeyEventLike {
  return { key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods };
}

describe("shortcut parsing & matching", () => {
  it("treats mod as ⌘ on macOS and Ctrl elsewhere (and never both)", () => {
    expect(shortcutMatches("mod+k", ev("k", { metaKey: true }), "mac")).toBe(true);
    expect(shortcutMatches("mod+k", ev("k", { ctrlKey: true }), "mac")).toBe(false);
    expect(shortcutMatches("mod+k", ev("k", { ctrlKey: true }), "other")).toBe(true);
    expect(shortcutMatches("mod+k", ev("k", { metaKey: true }), "other")).toBe(false);
    expect(shortcutMatches("mod+k", ev("k"), "other")).toBe(false);
  });

  it("requires exact modifiers so ⌘⇧N does not fire for ⌘N or ⌘⌥⇧N", () => {
    const chord = "mod+shift+n";
    expect(shortcutMatches(chord, ev("N", { metaKey: true, shiftKey: true }), "mac")).toBe(true);
    expect(shortcutMatches(chord, ev("n", { metaKey: true }), "mac")).toBe(false);
    expect(
      shortcutMatches(chord, ev("N", { metaKey: true, shiftKey: true, altKey: true }), "mac"),
    ).toBe(false);
  });

  it("resolves ⌥ digit shortcuts from the physical key (macOS rewrites event.key for Option)", () => {
    const e = { ...ev("¡", { altKey: true }), code: "Digit1" };
    expect(eventKeyToken(e)).toBe("1");
    expect(shortcutMatches("alt+1", e, "mac")).toBe(true);
    const letter = { ...ev("¥", { altKey: true }), code: "KeyY" };
    expect(shortcutMatches("alt+y", letter, "mac")).toBe(true);
  });

  it("does not treat AltGr (Ctrl+Alt) as Alt", () => {
    const e = { ...ev("¡", { altKey: true, ctrlKey: true }), code: "Digit1" };
    expect(shortcutMatches("alt+1", e, "other")).toBe(false);
  });

  it("ignores Shift for symbol keys like ? and [", () => {
    expect(shortcutMatches("?", ev("?", { shiftKey: true }), "other")).toBe(true);
    expect(shortcutMatches("?", ev("?"), "other")).toBe(true);
    expect(shortcutMatches("[", ev("["), "other")).toBe(true);
    expect(shortcutMatches("mod+.", ev(".", { ctrlKey: true }), "other")).toBe(true);
    expect(shortcutMatches("mod+\\", ev("\\", { metaKey: true }), "mac")).toBe(true);
  });

  it("matches arrow aliases", () => {
    expect(shortcutMatches("alt+arrowdown", { ...ev("ArrowDown", { altKey: true }), code: "ArrowDown" }, "other")).toBe(true);
    expect(parseShortcut("alt+down")[0]!.key).toBe("arrowdown");
  });

  it("classifies bare shortcuts", () => {
    expect(isBareShortcut("g t")).toBe(true);
    expect(isBareShortcut("c")).toBe(true);
    expect(isBareShortcut("mod+k")).toBe(false);
    expect(isBareShortcut("alt+1")).toBe(false);
  });
});

describe("sequences", () => {
  const sequences = ["g t", "g c", "g r", "g a"];

  it("matches a two-key sequence", () => {
    const first = advanceSequence(sequences, EMPTY_SEQUENCE, ev("g"), "other", 1000);
    expect(first.kind).toBe("pending");
    if (first.kind !== "pending") return;
    const second = advanceSequence(sequences, first.state, ev("t"), "other", 1200);
    expect(second).toEqual({ kind: "match", shortcut: "g t" });
  });

  it("expires a stale prefix", () => {
    const first = advanceSequence(sequences, EMPTY_SEQUENCE, ev("g"), "other", 1000);
    if (first.kind !== "pending") throw new Error("expected pending");
    const late = advanceSequence(sequences, first.state, ev("t"), "other", 5000);
    expect(late.kind).toBe("none");
  });

  it("restarts when the key does not continue the sequence", () => {
    const first = advanceSequence(sequences, EMPTY_SEQUENCE, ev("g"), "other", 1000);
    if (first.kind !== "pending") throw new Error("expected pending");
    const again = advanceSequence(sequences, first.state, ev("g"), "other", 1100);
    expect(again.kind).toBe("pending");
  });

  it("returns none for unrelated keys", () => {
    expect(advanceSequence(sequences, EMPTY_SEQUENCE, ev("x"), "other", 0).kind).toBe("none");
  });
});

describe("formatting", () => {
  it("renders macOS symbols and Windows/Linux words", () => {
    expect(formatShortcut("mod+shift+n", "mac")).toBe("⇧⌘N");
    expect(formatShortcut("mod+shift+n", "other")).toBe("Ctrl+Shift+N");
    expect(formatShortcut("alt+1", "mac")).toBe("⌥1");
    expect(formatShortcut("alt+arrowup", "other")).toBe("Alt+↑");
    expect(formatShortcut("g t", "other")).toBe("G then T");
    expect(formatShortcut("mod+k", "mac")).toBe("⌘K");
  });

  it("builds keycaps for rendering", () => {
    expect(chordKeycaps("mod+k", "mac")).toEqual(["⌘", "K"]);
    expect(shortcutKeycaps("g t", "other")).toEqual(["G", "then", "T"]);
  });

  it("detects the platform", () => {
    expect(detectPlatform({ platform: "MacIntel" })).toBe("mac");
    expect(detectPlatform({ platform: "Linux x86_64", userAgent: "X11" })).toBe("other");
    expect(detectPlatform({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)" })).toBe("mac");
  });
});

describe("typing target detection", () => {
  it("flags text inputs but not buttons", () => {
    expect(isTypingTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isTypingTarget({ tagName: "INPUT", type: "text" })).toBe(true);
    expect(isTypingTarget({ tagName: "INPUT", type: "checkbox" })).toBe(false);
    expect(isTypingTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(isTypingTarget({ tagName: "BUTTON" })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});

describe("action catalog integrity", () => {
  it("has unique action ids", () => {
    const ids = ACTIONS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("only shares a shortcut between actions that are mutually exclusive by design", () => {
    const allowedPairs = new Set(["thread.settle|thread.reopen", "thread.snooze|thread.wake"]);
    const owners = new Map<string, string>();
    for (const action of ACTIONS) {
      for (const shortcut of action.shortcuts) {
        const prior = owners.get(shortcut);
        if (prior && prior !== action.id) {
          expect(allowedPairs.has(`${prior}|${action.id}`)).toBe(true);
        }
        owners.set(shortcut, action.id);
      }
    }
  });

  it("parses every shortcut and keeps sequences bare", () => {
    for (const action of ACTIONS) {
      for (const shortcut of action.shortcuts) {
        const chords = parseShortcut(shortcut);
        expect(chords.length).toBeGreaterThan(0);
        if (chords.length > 1) expect(isBareShortcut(shortcut)).toBe(true);
      }
    }
  });

  it("looks actions up by id", () => {
    expect(getAction("palette.open")?.shortcuts[0]).toBe("p");
    expect(primaryShortcut("thread.new")).toBe("c");
    expect(primaryShortcut("nope")).toBeUndefined();
  });
});

describe("browser compatibility (Starling is one tab among many)", () => {
  /** Modifier shortcuts that are allowed because no browser uses them: the composer's steer key. */
  const MODIFIER_ALLOWLIST = new Set(["mod+enter"]);

  it("never binds a browser or OS shortcut", () => {
    for (const action of ACTIONS) {
      for (const shortcut of action.shortcuts) {
        expect(conflictsWithBrowser(shortcut), `${action.id}: ${shortcut}`).toBe(false);
      }
    }
  });

  it("uses bare keys (inactive while typing) for everything except the composer's own keys", () => {
    for (const action of ACTIONS) {
      for (const shortcut of action.shortcuts) {
        if (!isBareShortcut(shortcut)) expect(MODIFIER_ALLOWLIST.has(shortcut), `${action.id}: ${shortcut}`).toBe(true);
      }
    }
  });

  it("recognises the browser's own shortcuts on every platform", () => {
    for (const platform of ["mac", "other"] as const) {
      const mod = platform === "mac" ? { metaKey: true } : { ctrlKey: true };
      for (const key of ["t", "n", "w", "k", "p", "b", "f", "l", "r", "1", "9", ",", "."]) {
        expect(isBrowserReserved(ev(key, mod), platform), `${platform} mod+${key}`).toBe(true);
      }
      expect(isBrowserReserved(ev("N", { ...mod, shiftKey: true }), platform)).toBe(true); // private window
      expect(isBrowserReserved(ev("Tab", { ctrlKey: true }), platform)).toBe(true);
      expect(isBrowserReserved(ev("ArrowLeft", { altKey: true }), platform)).toBe(true); // back
      // Firefox quick find.
      expect(isBrowserReserved(ev("/"), platform)).toBe(true);
      // Linux tab switching (Alt+digit), resolved from the physical key.
      expect(isBrowserReserved({ ...ev("1", { altKey: true }), code: "Digit1" }, platform)).toBe(true);
      // App keys stay free.
      expect(isBrowserReserved(ev("c"), platform)).toBe(false);
      expect(isBrowserReserved(ev("?", { shiftKey: true }), platform)).toBe(false);
      expect(isBrowserReserved(ev("Enter", mod), platform)).toBe(false);
    }
    expect(BROWSER_RESERVED_SHORTCUTS.length).toBeGreaterThan(50);
  });
});
