import { describe, expect, it } from "vitest";
import { buildThreadTree, visibleThreadTree } from "../src/domain/thread-tree.ts";
import type { ThreadSummary } from "../src/domain/thread.ts";

function thread(id: string, parentThreadId?: string, section: ThreadSummary["section"] = "working"): ThreadSummary {
  return {
    id, parentThreadId, section, title: id, statusLabel: section, resourceBadges: [],
    reasonCode: "agent_running", hasActiveAgent: section === "working", hasPendingApproval: false,
    createdAtMs: 0, updatedAtMs: 0, blockingCount: 0,
    usage: {
      agentRuns: 0, agentSteps: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0,
      sandboxActiveSeconds: 0, ownMachineSandboxSeconds: 0, r2StorageBytes: 0,
      r2Ops: 0, aiUsd: 0, sandboxUsd: 0, r2Usd: 0, totalUsd: 0,
    },
  };
}

describe("thread tree", () => {
  const tree = buildThreadTree([
    thread("review", "build", "attention"),
    thread("solo"),
    thread("build", "lead"),
    thread("lead", undefined, "snoozed"),
    { ...thread("docs", "lead", "settled"), resourceBadges: ["README"] },
  ]);
  const folded = new Set(["lead"]);

  it("keeps standalone roots and groups all descendants across statuses in sibling order", () => {
    expect(tree.map(({ thread, depth }) => [thread.id, depth])).toEqual([
      ["solo", 0], ["lead", 0], ["build", 1], ["review", 2], ["docs", 1],
    ]);
    expect(tree[1]).toMatchObject({ descendants: 3, settled: 1, attention: 1 });
    expect(tree[2]).toMatchObject({ descendants: 1, settled: 0, attention: 1 });
  });

  it("reveals just the selected path through a folded branch", () => {
    const ids = (selection: string | null) =>
      visibleThreadTree(tree, folded, selection, "").visible.map((row) => row.thread.id);
    expect(ids(null)).toEqual(["solo", "lead"]);
    expect(ids("review")).toEqual(["solo", "lead", "build", "review"]);
    expect(ids("docs")).toEqual(["solo", "lead", "docs"]);
  });

  it("searches through folds and distinguishes matches from their ancestors", () => {
    for (const term of ["review", "attention"]) {
      const result = visibleThreadTree(tree, folded, "solo", term);
      expect(result.visible.map((row) => row.thread.id)).toEqual(["lead", "build", "review"]);
      expect([...result.matches]).toEqual(["review"]);
    }
    expect([...visibleThreadTree(tree, folded, null, "readme").matches]).toEqual(["docs"]);
    expect(visibleThreadTree(tree, folded, "solo", "unknown").visible).toEqual([]);
  });

  it("retains orphans and breaks cycles without losing or duplicating attached branches", () => {
    const rows = buildThreadTree([
      thread("leaf", "a"), thread("a", "b"), thread("b", "a"),
      thread("orphan", "missing"), thread("self", "self"), thread("leaf"),
    ]);
    expect(rows.map(({ thread, parentId }) => [thread.id, parentId])).toEqual([
      ["a", null], ["leaf", "a"], ["b", "a"], ["orphan", null], ["self", null],
    ]);
  });

  it("groups named batches across statuses and moves the heading to the first visible match", () => {
    const swarm = { swarmId: "s1", swarmName: "Migration" };
    const rows = buildThreadTree([
      thread("lead"), { ...thread("schema", "lead"), ...swarm },
      thread("other", "lead"), { ...thread("api", "lead", "settled"), ...swarm },
    ]);
    expect(rows.map((row) => row.thread.id)).toEqual(["lead", "schema", "api", "other"]);
    const result = visibleThreadTree(rows, folded, null, "migration");
    expect(result.visible.map((row) => row.thread.id)).toEqual(["lead", "schema", "api"]);
    expect([...result.headers]).toEqual([["schema", { name: "Migration", total: 2, settled: 1 }]]);
    expect([...visibleThreadTree(rows, folded, null, "api").headers.keys()]).toEqual(["api"]);
  });

  it("handles a deep chain without recursive traversal", () => {
    const rows = buildThreadTree(Array.from({ length: 12000 }, (_, i) => thread(String(i), String(i + 1))));
    expect(rows[0]?.descendants).toBe(11999);
    expect(rows.at(-1)?.depth).toBe(11999);
  });
});
