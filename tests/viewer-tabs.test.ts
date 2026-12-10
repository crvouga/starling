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
  currentPage,
  cycleTab,
  forgetResource,
  goBack,
  goForward,
  newTab,
  openResource,
  parseViewerTabs,
  reopenClosedTab,
  selectTab,
  selectTabAt,
  setViewerVisible,
  showIndex,
  type ViewerTabs,
} from "../src/domain/viewer-tabs.ts";

/** The Resource Viewer is a browser for a thread's resources: these are a browser's tab rules. */

function shown(state: ViewerTabs): string[] {
  return state.tabs.map((tab) => {
    const page = currentPage(tab);
    return page.kind === "index" ? "index" : page.resourceId;
  });
}

function open(...steps: Array<[string, ("current" | "new" | "background")?]>): ViewerTabs {
  return steps.reduce((state, [id, mode]) => openResource(state, id, mode), EMPTY_VIEWER_TABS);
}

describe("opening resources", () => {
  it("opens the first resource in a first tab and shows the viewer", () => {
    const state = openResource(EMPTY_VIEWER_TABS, "pr");
    expect(shown(state)).toEqual(["pr"]);
    expect(state.visible).toBe(true);
    expect(activeResourceId(state)).toBe("pr");
  });

  it("a plain open loads in the active tab and keeps where it was in history", () => {
    const state = open(["pr"], ["preview"]);
    expect(shown(state)).toEqual(["preview"]);
    expect(canGoBack(state)).toBe(true);
    expect(activeResourceId(goBack(state))).toBe("pr");
  });

  it("opens a new tab next to the active one, in front or in the background", () => {
    const front = open(["a"], ["b", "new"], ["c", "new"]);
    expect(shown(front)).toEqual(["a", "b", "c"]);
    expect(activeResourceId(front)).toBe("c");

    const background = openResource(selectTabAt(front, 1), "d", "background");
    expect(shown(background)).toEqual(["a", "d", "b", "c"]);
    expect(activeResourceId(background)).toBe("a");
  });

  it("never opens one resource in two tabs: the tab that shows it is used", () => {
    const state = open(["a"], ["b", "new"]);
    const again = openResource(state, "a");
    expect(shown(again)).toEqual(["a", "b"]);
    expect(activeResourceId(again)).toBe("a");
    expect(openResource(again, "b", "new").activeTabId).toBe(state.activeTabId);
    // A background open of something already open changes nothing.
    expect(openResource(state, "a", "background")).toBe(state);
  });

  it("brings a hidden viewer back when a resource is opened", () => {
    const hidden = setViewerVisible(open(["a"]), false);
    expect(hidden.visible).toBe(false);
    expect(openResource(hidden, "a").visible).toBe(true);
    expect(openResource(hidden, "b", "background").visible).toBe(true);
  });
});

describe("the index (new tab page)", () => {
  it("opens at the end of the strip, and only once", () => {
    const state = newTab(open(["a"], ["b", "new"]));
    expect(shown(state)).toEqual(["a", "b", "index"]);
    expect(activeResourceId(state)).toBeNull();
    const back = selectTabAt(state, 1);
    expect(shown(newTab(back))).toEqual(["a", "b", "index"]);
    expect(newTab(back).activeTabId).toBe(state.activeTabId);
  });

  it("a resource picked on the index loads in that tab, and Back returns to the index", () => {
    const state = openResource(newTab(EMPTY_VIEWER_TABS), "a");
    expect(shown(state)).toEqual(["a"]);
    expect(shown(goBack(state))).toEqual(["index"]);
  });

  it("shows the index in the active tab like a Home button", () => {
    const state = showIndex(open(["a"]));
    expect(shown(state)).toEqual(["index"]);
    expect(activeResourceId(goBack(state))).toBe("a");
    expect(shown(showIndex(EMPTY_VIEWER_TABS))).toEqual(["index"]);
  });
});

describe("closing and reopening", () => {
  it("hands the tab to the right the focus, then the one to the left", () => {
    const state = selectTabAt(open(["a"], ["b", "new"], ["c", "new"]), 2);
    const afterB = closeTab(state);
    expect(shown(afterB)).toEqual(["a", "c"]);
    expect(activeResourceId(afterB)).toBe("c");
    const afterC = closeTab(afterB);
    expect(activeResourceId(afterC)).toBe("a");
  });

  it("closing a background tab leaves the active tab alone", () => {
    const state = open(["a"], ["b", "new"]);
    const closed = closeTab(state, state.tabs[0]!.id);
    expect(shown(closed)).toEqual(["b"]);
    expect(activeResourceId(closed)).toBe("b");
  });

  it("closing the last tab closes the viewer", () => {
    const state = closeTab(open(["a"]));
    expect(state.tabs).toEqual([]);
    expect(state.visible).toBe(false);
    expect(state.activeTabId).toBeNull();
    expect(closeTab(state)).toBe(state);
  });

  it("reopens the most recently closed tab where it was, with its history", () => {
    const state = open(["a"], ["b", "new"], ["c", "new"]);
    const visited = openResource(selectTabAt(state, 2), "b2");
    const closed = closeTab(visited);
    expect(shown(closed)).toEqual(["a", "c"]);
    const reopened = reopenClosedTab(closed);
    expect(shown(reopened)).toEqual(["a", "b2", "c"]);
    expect(activeResourceId(reopened)).toBe("b2");
    expect(activeResourceId(goBack(reopened))).toBe("b");
    expect(reopenClosedTab(reopened)).toBe(reopened);
  });

  it("reopens the viewer itself after its last tab was closed", () => {
    const reopened = reopenClosedTab(closeTab(open(["a"])));
    expect(shown(reopened)).toEqual(["a"]);
    expect(reopened.visible).toBe(true);
  });

  it("reopens in reverse order, never reuses a tab id, and forgets beyond the limit", () => {
    let state = EMPTY_VIEWER_TABS;
    for (let i = 0; i < MAX_CLOSED_TABS + 3; i += 1) state = closeTab(openResource(state, `r${i}`));
    expect(state.closed).toHaveLength(MAX_CLOSED_TABS);
    const first = reopenClosedTab(state);
    const second = reopenClosedTab(first);
    expect(shown(second).sort()).toEqual([`r${MAX_CLOSED_TABS + 1}`, `r${MAX_CLOSED_TABS + 2}`].sort());
    expect(new Set(second.tabs.map((tab) => tab.id)).size).toBe(2);
  });

  it("does not remember a tab that only ever showed the index", () => {
    const state = closeTab(newTab(EMPTY_VIEWER_TABS));
    expect(state.closed).toEqual([]);
  });

  it("closes every other tab", () => {
    const state = open(["a"], ["b", "new"], ["c", "new"]);
    const only = closeOtherTabs(state, state.tabs[1]!.id);
    expect(shown(only)).toEqual(["b"]);
    expect(activeResourceId(only)).toBe("b");
    expect(only.closed).toHaveLength(2);
  });
});

describe("moving between tabs", () => {
  const state = open(["a"], ["b", "new"], ["c", "new"]);

  it("cycles forwards and backwards around the ends", () => {
    expect(activeResourceId(cycleTab(state, 1))).toBe("a");
    expect(activeResourceId(cycleTab(state, -1))).toBe("b");
    expect(activeResourceId(cycleTab(cycleTab(state, 1), -1))).toBe("c");
    expect(cycleTab(EMPTY_VIEWER_TABS, 1)).toBe(EMPTY_VIEWER_TABS);
  });

  it("picks tabs by number, with 9 as the last tab", () => {
    expect(activeResourceId(selectTabAt(state, 1))).toBe("a");
    expect(activeResourceId(selectTabAt(selectTabAt(state, 1), 9))).toBe("c");
    expect(selectTabAt(state, 5)).toBe(state);
    expect(selectTabAt(state, 0)).toBe(state);
  });

  it("selects by id and ignores unknown tabs", () => {
    expect(selectTab(state, state.tabs[0]!.id).activeTabId).toBe(state.tabs[0]!.id);
    expect(selectTab(state, "nope")).toBe(state);
  });
});

describe("back and forward", () => {
  it("walks one tab's history and drops forward history on a new visit", () => {
    const state = open(["a"], ["b"], ["c"]);
    expect(canGoForward(state)).toBe(false);
    const back = goBack(goBack(state));
    expect(activeResourceId(back)).toBe("a");
    expect(canGoBack(back)).toBe(false);
    expect(goBack(back)).toBe(back);
    expect(activeResourceId(goForward(back))).toBe("b");

    const branched = openResource(goBack(state), "d");
    expect(activeTab(branched)!.history.map((p) => (p.kind === "resource" ? p.resourceId : "index"))).toEqual([
      "a",
      "b",
      "d",
    ]);
    expect(canGoForward(branched)).toBe(false);
  });

  it("keeps each tab's history to itself", () => {
    const state = open(["a"], ["b"], ["c", "new"]);
    expect(canGoBack(state)).toBe(false);
    expect(canGoBack(selectTabAt(state, 1))).toBe(true);
  });
});

describe("hiding the viewer", () => {
  it("keeps the tabs and brings them back", () => {
    const state = open(["a"], ["b", "new"]);
    const hidden = setViewerVisible(state, false);
    expect(shown(hidden)).toEqual(["a", "b"]);
    const back = setViewerVisible(hidden, true);
    expect(back.visible).toBe(true);
    expect(activeResourceId(back)).toBe("b");
  });

  it("opens the index when there is nothing to show", () => {
    expect(shown(setViewerVisible(EMPTY_VIEWER_TABS, true))).toEqual(["index"]);
    expect(setViewerVisible(EMPTY_VIEWER_TABS, false)).toBe(EMPTY_VIEWER_TABS);
  });
});

describe("a resource that leaves the thread", () => {
  it("leaves every tab's history and closes tabs with nothing else to show", () => {
    const state = open(["a"], ["b"], ["c", "new"]);
    const without = forgetResource(state, "c");
    expect(shown(without)).toEqual(["b"]);
    expect(activeResourceId(without)).toBe("b");
    expect(without.closed).toEqual([]);

    const earlier = forgetResource(state, "a");
    expect(shown(earlier)).toEqual(["b", "c"]);
    expect(canGoBack(selectTabAt(earlier, 1))).toBe(false);
    expect(forgetResource(state, "zzz")).toBe(state);
  });

  it("falls back to an earlier page of the same tab and forgets closed tabs", () => {
    const state = open(["a"], ["b"]);
    expect(activeResourceId(forgetResource(state, "b"))).toBe("a");
    const closed = closeTab(open(["x"]));
    expect(forgetResource(closed, "x").closed).toEqual([]);
    expect(forgetResource(open(["only"]), "only").visible).toBe(false);
  });
});

describe("session restore", () => {
  it("round-trips through JSON", () => {
    const state = closeTab(open(["a"], ["b", "new"], ["c", "new"]));
    expect(parseViewerTabs(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it("starts clean from anything malformed", () => {
    for (const junk of [null, 3, "x", {}, { tabs: "no" }, { tabs: [{ id: 1 }] }]) {
      expect(parseViewerTabs(junk).tabs).toEqual([]);
      expect(parseViewerTabs(junk).visible).toBe(false);
    }
  });

  it("repairs what it can: bad cursor, missing active tab, duplicate ids, id collisions", () => {
    const restored = parseViewerTabs({
      tabs: [
        { id: "t4", history: [{ kind: "resource", resourceId: "a" }], cursor: 99 },
        { id: "t4", history: [{ kind: "index" }], cursor: 0 },
        { id: "t7", history: [{ kind: "nope" }], cursor: 0 },
      ],
      activeTabId: "gone",
      visible: true,
      seq: 1,
    });
    expect(restored.tabs).toHaveLength(1);
    expect(restored.tabs[0]!.cursor).toBe(0);
    expect(restored.activeTabId).toBe("t4");
    expect(openResource(restored, "b", "new").tabs[1]!.id).toBe("t5");
  });
});
