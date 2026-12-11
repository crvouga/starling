import { describe, expect, it } from "vitest";
import {
  EMPTY_VIEWER_TABS,
  MAX_CLOSED_TABS,
  activeResourceId,
  activeTab,
  canGoBack,
  canGoForward,
  closeOtherTabs,
  closeTab,
  currentResourceId,
  cycleTab,
  forgetResource,
  goBack,
  goForward,
  openResource,
  parseViewerTabs,
  reopenClosedTab,
  selectTab,
  selectTabAt,
  showIndex,
  type ViewerTabs,
} from "../src/domain/viewer-tabs.ts";

/**
 * The Resources pane is a tab strip: the index (the list of all resources) is always its first tab,
 * and every other tab shows one resource. These are a browser's tab rules.
 */

/** The resource tabs, left to right (the index, always first, is not listed). */
function shown(state: ViewerTabs): string[] {
  return state.tabs.map(currentResourceId);
}

/** What is in front: a resource id, or "index". */
function front(state: ViewerTabs): string {
  return activeResourceId(state) ?? "index";
}

function open(...steps: Array<[string, ("current" | "new" | "background")?]>): ViewerTabs {
  return steps.reduce((state, [id, mode]) => openResource(state, id, mode), EMPTY_VIEWER_TABS);
}

describe("the index", () => {
  it("is what an empty pane shows", () => {
    expect(front(EMPTY_VIEWER_TABS)).toBe("index");
    expect(activeTab(EMPTY_VIEWER_TABS)).toBeNull();
  });

  it("comes to the front with ⌘T and keeps the resource tabs", () => {
    const state = showIndex(open(["a"], ["b", "new"]));
    expect(front(state)).toBe("index");
    expect(shown(state)).toEqual(["a", "b"]);
    expect(showIndex(state)).toBe(state);
  });

  it("cannot be closed", () => {
    const state = showIndex(open(["a"]));
    expect(closeTab(state)).toBe(state);
  });
});

describe("opening resources", () => {
  it("from the index, a resource opens in a tab of its own, in front", () => {
    const state = openResource(EMPTY_VIEWER_TABS, "pr");
    expect(shown(state)).toEqual(["pr"]);
    expect(front(state)).toBe("pr");
    // The index never navigates away: the next one from the index is another tab.
    const second = openResource(showIndex(state), "repo");
    expect(shown(second)).toEqual(["pr", "repo"]);
    expect(front(second)).toBe("repo");
  });

  it("from the index, ⌘-click opens a tab in the background and the index stays in front", () => {
    const state = openResource(openResource(EMPTY_VIEWER_TABS, "a", "background"), "b", "background");
    expect(shown(state)).toEqual(["a", "b"]);
    expect(front(state)).toBe("index");
  });

  it("a plain open loads in the tab in front and keeps where it was in history", () => {
    const state = open(["pr"], ["preview"]);
    expect(shown(state)).toEqual(["preview"]);
    expect(canGoBack(state)).toBe(true);
    expect(front(goBack(state))).toBe("pr");
  });

  it("opens a new tab next to the one in front, in front or in the background", () => {
    const state = open(["a"], ["b", "new"], ["c", "new"]);
    expect(shown(state)).toEqual(["a", "b", "c"]);
    expect(front(state)).toBe("c");

    const background = openResource(selectTab(state, state.tabs[0]!.id), "d", "background");
    expect(shown(background)).toEqual(["a", "d", "b", "c"]);
    expect(front(background)).toBe("a");
  });

  it("never opens a resource twice: the tab that shows it comes forward", () => {
    const state = open(["a"], ["b", "new"]);
    const again = openResource(state, "a");
    expect(shown(again)).toEqual(["a", "b"]);
    expect(front(again)).toBe("a");
    expect(openResource(state, "a", "new").tabs).toHaveLength(2);
    // In the background there is nothing to do.
    expect(openResource(state, "a", "background")).toBe(state);
  });
});

describe("closing and reopening", () => {
  it("hands the front to the tab on the right, else the one on the left, else the index", () => {
    const state = open(["a"], ["b", "new"], ["c", "new"]);
    const middle = selectTab(state, state.tabs[1]!.id);
    expect(front(closeTab(middle))).toBe("c");
    expect(front(closeTab(state))).toBe("b");
    const last = closeTab(closeTab(closeTab(state)));
    expect(shown(last)).toEqual([]);
    expect(front(last)).toBe("index");
  });

  it("closing a background tab leaves the front alone", () => {
    const state = open(["a"], ["b", "new"]);
    const closed = closeTab(state, state.tabs[0]!.id);
    expect(shown(closed)).toEqual(["b"]);
    expect(front(closed)).toBe("b");
    expect(closeTab(state, "nope")).toBe(state);
  });

  it("closes the other tabs and brings the kept one to the front", () => {
    const state = open(["a"], ["b", "new"], ["c", "new"]);
    const only = closeOtherTabs(state, state.tabs[0]!.id);
    expect(shown(only)).toEqual(["a"]);
    expect(front(only)).toBe("a");
    expect(only.closed).toHaveLength(2);
  });

  it("reopens the last closed tab where it was, with its history", () => {
    let state = open(["a"], ["x"], ["b", "new"], ["c", "new"]);
    state = closeTab(state, state.tabs[0]!.id);
    expect(shown(state)).toEqual(["b", "c"]);
    state = reopenClosedTab(state);
    expect(shown(state)).toEqual(["x", "b", "c"]);
    expect(front(state)).toBe("x");
    expect(front(goBack(state))).toBe("a");
    expect(reopenClosedTab(state)).toBe(state);
  });

  it("reopens from the index too, and gives the tab a fresh id", () => {
    const opened = open(["a"]);
    const closed = closeTab(opened);
    expect(front(closed)).toBe("index");
    const reopened = reopenClosedTab(closed);
    expect(front(reopened)).toBe("a");
    expect(reopened.tabs[0]!.id).not.toBe(opened.tabs[0]!.id);
  });

  it("remembers a bounded number of closed tabs", () => {
    let state = EMPTY_VIEWER_TABS;
    for (let i = 0; i < MAX_CLOSED_TABS + 5; i++) state = closeTab(openResource(state, `r${i}`));
    expect(state.closed).toHaveLength(MAX_CLOSED_TABS);
    expect(front(reopenClosedTab(state))).toBe(`r${MAX_CLOSED_TABS + 4}`);
  });
});

describe("moving between tabs", () => {
  const state = open(["a"], ["b", "new"], ["c", "new"]);

  it("⌘1 is the index, ⌘2… the resource tabs, ⌘9 always the last tab", () => {
    expect(front(selectTabAt(state, 1))).toBe("index");
    expect(front(selectTabAt(state, 2))).toBe("a");
    expect(front(selectTabAt(state, 4))).toBe("c");
    expect(front(selectTabAt(selectTabAt(state, 1), 9))).toBe("c");
    expect(selectTabAt(state, 7)).toBe(state);
    expect(selectTabAt(state, 0)).toBe(state);
    expect(front(selectTabAt(EMPTY_VIEWER_TABS, 9))).toBe("index");
  });

  it("cycles through the index and the resource tabs, wrapping around", () => {
    expect(front(cycleTab(state, 1))).toBe("index");
    expect(front(cycleTab(cycleTab(state, 1), 1))).toBe("a");
    expect(front(cycleTab(state, -1))).toBe("b");
    expect(front(cycleTab(showIndex(state), -1))).toBe("c");
    expect(cycleTab(EMPTY_VIEWER_TABS, 1)).toBe(EMPTY_VIEWER_TABS);
  });

  it("selects a tab by id and ignores unknown ids", () => {
    expect(front(selectTab(state, state.tabs[0]!.id))).toBe("a");
    expect(selectTab(state, "nope")).toBe(state);
  });
});

describe("back and forward", () => {
  it("walks one tab's history and drops forward history on a new visit", () => {
    let state = open(["a"], ["b"], ["c"]);
    expect(canGoForward(state)).toBe(false);
    state = goBack(goBack(state));
    expect(front(state)).toBe("a");
    expect(canGoBack(state)).toBe(false);
    expect(goBack(state)).toBe(state);
    state = goForward(state);
    expect(front(state)).toBe("b");
    state = openResource(state, "d");
    expect(canGoForward(state)).toBe(false);
    expect(state.tabs[0]!.history).toEqual(["a", "b", "d"]);
  });

  it("does nothing on the index", () => {
    const state = showIndex(open(["a"], ["b"]));
    expect(canGoBack(state)).toBe(false);
    expect(goBack(state)).toBe(state);
    expect(goForward(state)).toBe(state);
  });
});

describe("a resource leaves the thread", () => {
  it("disappears from histories; a tab with nothing left closes and is not remembered", () => {
    let state = open(["a"], ["b"], ["c", "new"]);
    state = forgetResource(state, "c");
    expect(shown(state)).toEqual(["b"]);
    expect(front(state)).toBe("b");
    expect(state.closed).toHaveLength(0);

    state = forgetResource(state, "b");
    expect(shown(state)).toEqual(["a"]);
    expect(canGoForward(state)).toBe(false);
  });

  it("falls back to the index when the last tab goes, and forgets closed tabs of the resource", () => {
    const state = forgetResource(closeTab(open(["a"], ["b", "new"])), "a");
    expect(shown(state)).toEqual([]);
    expect(front(state)).toBe("index");
    expect(forgetResource(state, "b").closed).toHaveLength(0);
  });

  it("collapses duplicates the removal leaves next to each other", () => {
    const state = forgetResource(open(["a"], ["b"], ["a"]), "b");
    expect(state.tabs[0]!.history).toEqual(["a"]);
  });

  it("changes nothing for a resource no tab knows", () => {
    const state = open(["a"]);
    expect(forgetResource(state, "zzz")).toBe(state);
  });
});

describe("session restore", () => {
  it("round-trips through JSON", () => {
    const state = closeTab(open(["a"], ["b"], ["c", "new"], ["d", "new"]));
    expect(parseViewerTabs(JSON.parse(JSON.stringify(state)))).toEqual(state);
    const onIndex = showIndex(state);
    expect(parseViewerTabs(JSON.parse(JSON.stringify(onIndex)))).toEqual(onIndex);
  });

  it("starts on the index for anything malformed", () => {
    for (const value of [null, 3, "x", {}, { tabs: "no" }, { tabs: [{ id: 1 }] }]) {
      expect(parseViewerTabs(value)).toEqual(EMPTY_VIEWER_TABS);
    }
  });

  it("drops broken tabs, clamps cursors and never reuses a tab id", () => {
    const state = parseViewerTabs({
      tabs: [
        { id: "t7", history: ["a", "b"], cursor: 99 },
        { id: "t7", history: ["dup"], cursor: 0 },
        { id: "t2", history: [], cursor: 0 },
        { id: "t3", history: [{ kind: "resource", resourceId: "old-format" }], cursor: 0 },
      ],
      activeTabId: "gone",
      closed: [{ tab: { id: "t9", history: ["c"], cursor: 0 }, index: -4 }],
      seq: 1,
    });
    expect(shown(state)).toEqual(["b"]);
    expect(front(state)).toBe("index");
    expect(state.closed).toEqual([{ tab: { id: "t9", history: ["c"], cursor: 0 }, index: 0 }]);
    expect(openResource(state, "z", "new").tabs.map((tab) => tab.id)).toContain("t10");
  });
});
