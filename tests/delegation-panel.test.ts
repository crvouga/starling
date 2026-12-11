import { DatabaseSync } from "node:sqlite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { wrapNodeSqlite } from "../src/local/sqlite.ts";
import { World } from "../src/local/world.ts";
import { LocalReplicaEngine } from "../src/sync/client-engine.ts";
import { getThreads, getThreadSnapshot } from "../src/sync/queries.ts";
import { DelegationPanel } from "../src/web/components/DelegationPanel.tsx";

vi.mock("../src/sync/react.tsx", () => ({ useMutation: () => ({ pending: false, mutate: vi.fn() }) }));

it("shows a replicated swarm once with its children’s live statuses and excludes unrelated threads", async () => {
  const world = new World({ ai: createScriptedAi(() => ({ text: "Done" })) });
  const db = new DatabaseSync(":memory:");
  try {
    const user = "user_alice";
    await world.mutate(user, "createThread", { threadId: "parent" });
    await world.mutate(user, "createThread", { threadId: "other", title: "Unrelated" });
    await world.mutate(user, "delegate", {
      parentThreadId: "parent",
      assignment: {
        name: "Discovery",
        tasks: [{ title: "Design", instruction: "Design it" }, { title: "Research", instruction: "Research it" }],
      },
    });
    await world.settle();
    const sql = wrapNodeSqlite(db);
    const replica = new LocalReplicaEngine(sql);
    replica.initializeForUser(user);
    replica.applySnapshot(world.userSnapshot(user));
    const { attention, working, snoozed, settled } = getThreads.run(sql, {});
    const threads = [...attention, ...working, ...snoozed, ...settled];
    const html = renderToStaticMarkup(createElement(DelegationPanel, {
      thread: getThreadSnapshot.run(sql, { threadId: "parent" })!,
      threadsById: new Map(threads.map((thread) => [thread.id, thread])),
      onSelectThread: vi.fn(),
    }));
    expect(html.match(/Discovery/g)).toHaveLength(1);
    expect(html).toContain("Design");
    expect(html).toContain("Research");
    expect(html).not.toContain("Unrelated");
    for (const child of threads.filter((thread) => thread.swarmId)) {
      expect(html).toContain(child.statusLabel);
      expect(getThreadSnapshot.run(sql, { threadId: child.id })?.swarmId).toBe(child.swarmId);
    }
  } finally {
    db.close();
    await world.dispose();
  }
});
