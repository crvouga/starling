import { describe, expect, it } from "vitest";
import { ACTIONS, getAction, primaryShortcut } from "../src/web/keyboard/catalog.ts";
import {
  BROWSER_UNREACHABLE_SHORTCUTS,
  EMPTY_SEQUENCE,
  advanceSequence,
  chordKeycaps,
  detectPlatform,
  eventKeyToken,
  formatShortcut,
  isBareShortcut,
  isBrowserUnreachable,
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

  it("matches ⌘ brackets by physical key, so Shift tells back/forward from previous/next tab", () => {
    const bracket = (code: string, key: string, mods: Partial<KeyEventLike>) => ({ ...ev(key, mods), code });
    // US layout: Shift+] reports "}".
    const next = bracket("BracketRight", "}", { metaKey: true, shiftKey: true });
    expect(shortcutMatches("mod+shift+]", next, "mac")).toBe(true);
    expect(shortcutMatches("mod+]", next, "mac")).toBe(false);
    const forward = bracket("BracketRight", "]", { metaKey: true });
    expect(shortcutMatches("mod+]", forward, "mac")).toBe(true);
    expect(shortcutMatches("mod+shift+]", forward, "mac")).toBe(false);
    expect(shortcutMatches("mod+shift+[", bracket("BracketLeft", "{", { ctrlKey: true, shiftKey: true }), "other")).toBe(true);
    // A layout where that key is not a bracket at all still works by position.
    expect(shortcutMatches("mod+[", bracket("BracketLeft", "ü", { metaKey: true }), "mac")).toBe(true);
    // Bare brackets (previous / next thread) still follow the typed character.
    expect(shortcutMatches("[", bracket("BracketLeft", "[", {}), "mac")).toBe(true);
    expect(shortcutMatches("]", bracket("BracketLeft", "ü", {}), "mac")).toBe(false);
  });

  it("matches Ctrl+Tab on every platform", () => {
    expect(shortcutMatches("ctrl+tab", ev("Tab", { ctrlKey: true }), "mac")).toBe(true);
    expect(shortcutMatches("ctrl+tab", ev("Tab", { ctrlKey: true }), "other")).toBe(true);
    expect(shortcutMatches("ctrl+shift+tab", ev("Tab", { ctrlKey: true, shiftKey: true }), "mac")).toBe(true);
    expect(shortcutMatches("ctrl+tab", ev("Tab", { ctrlKey: true, shiftKey: true }), "mac")).toBe(false);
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
    expect(getAction("palette.open")?.shortcuts[0]).toBe("mod+k");
    expect(primaryShortcut("nope")).toBeUndefined();
  });
});

describe("IDE-conventional shortcuts", () => {
  it("uses the conventional desktop IDE keys", () => {
    const first = (id: string) => getAction(id)?.shortcuts[0];
    expect(getAction("palette.open")?.shortcuts).toEqual(["mod+k", "mod+shift+p", "f1"]);
    expect(first("threads.switcher")).toBe("mod+p");
    expect(first("thread.new")).toBe("mod+n");
    expect(first("view.toggleThreads")).toBe("mod+b");
    expect(first("view.toggleResources")).toBe("mod+alt+b");
    expect(first("app.settings")).toBe("mod+,");
    expect(first("composer.steer")).toBe("mod+enter");
    expect(first("thread.next")).toBe("alt+arrowdown");
  });

  it("knows which keys a browser tab never delivers", () => {
    for (const shortcut of ["mod+n", "mod+shift+n", "mod+t", "mod+w", "ctrl+tab"]) {
      expect(isBrowserUnreachable(shortcut), shortcut).toBe(true);
    }
    for (const shortcut of ["mod+k", "mod+p", "mod+b", "mod+shift+o", "c", "g t"]) {
      expect(isBrowserUnreachable(shortcut), shortcut).toBe(false);
    }
    expect(BROWSER_UNREACHABLE_SHORTCUTS).toContain("mod+w");
  });

  it("gives every action bound to an unreachable key a modifier alternate that works in a tab", () => {
    for (const action of ACTIONS) {
      if (!action.shortcuts.some((s) => isBrowserUnreachable(s))) continue;
      const alternate = action.shortcuts.find((s) => !isBrowserUnreachable(s) && !isBareShortcut(s));
      expect(alternate, action.id).toBeDefined();
    }
  });

  it("gives the viewer a browser's tab keys", () => {
    const first = (id: string) => getAction(id)?.shortcuts[0];
    expect(first("viewer.newTab")).toBe("mod+t");
    expect(first("viewer.closeTab")).toBe("mod+w");
    expect(first("viewer.reopenTab")).toBe("mod+shift+t");
    expect(getAction("viewer.nextTab")?.shortcuts).toEqual(["mod+shift+]", "mod+alt+arrowright", "ctrl+tab"]);
    expect(getAction("viewer.prevTab")?.shortcuts).toEqual(["mod+shift+[", "mod+alt+arrowleft", "ctrl+shift+tab"]);
    expect(first("viewer.back")).toBe("mod+[");
    expect(first("viewer.forward")).toBe("mod+]");
    expect(first("viewer.reload")).toBe("mod+r");
    expect(getAction("viewer.selectTab")?.shortcuts).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `mod+${n}`));
  });

  it("falls back to keys that reach a browser tab for new / close / reopen tab", () => {
    expect(primaryShortcut("viewer.newTab", { inBrowserTab: true })).toBe("alt+t");
    expect(primaryShortcut("viewer.closeTab", { inBrowserTab: true })).toBe("alt+w");
    expect(primaryShortcut("viewer.reopenTab", { inBrowserTab: true })).toBe("alt+shift+t");
    expect(primaryShortcut("viewer.nextTab", { inBrowserTab: true })).toBe("mod+shift+]");
    expect(primaryShortcut("viewer.closeTab", { inBrowserTab: false })).toBe("mod+w");
    // ⌥W on macOS types "∑": the physical key is what matches.
    const optionW = { ...ev("∑", { altKey: true }), code: "KeyW" };
    expect(shortcutMatches("alt+w", optionW, "mac")).toBe(true);
  });

  it("shows the IDE key in a desktop shell and the reachable alternate in a browser tab", () => {
    expect(primaryShortcut("thread.new", { inBrowserTab: false })).toBe("mod+n");
    expect(primaryShortcut("thread.new", { inBrowserTab: true })).toBe("mod+shift+o");
    expect(primaryShortcut("palette.open", { inBrowserTab: true })).toBe("mod+k");
  });
});
