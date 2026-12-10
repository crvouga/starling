import { afterEach, describe, expect, it } from "vitest";
import type { WorkersAiRunInput } from "../src/integrations/workers-ai/agent.ts";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { World } from "../src/local/world.ts";

let world: World;
afterEach(async () => {
  await world?.dispose();
});

const ALICE = "user_alice";

type Row = Record<string, unknown>;
const rows = (snap: { tables: Record<string, Row[] | undefined> }, table: string): Row[] => snap.tables[table] ?? [];

const lastUserText = (input: WorkersAiRunInput): string => {
  const last = [...input.messages].reverse().find((m) => m.role === "user");
  return typeof last?.content === "string" ? last.content : "";
};

describe("sub-agents", () => {
  it("a child thread runs its instruction and reports the result back to the parent, which continues", async () => {
    const ai = createScriptedAi((input) => {
      const last = input.messages[input.messages.length - 1];
      const text = lastUserText(input);
      if (last?.role === "tool") return { text: "Delegated; waiting for the sub-agent." };
      if (text.startsWith("<sub_agent_result")) return { text: "Parent saw: " + (/answer=(\d+)/.exec(text)?.[1] ?? "?") };
      if (text === "compute the answer") return { text: "answer=42" };
      return {
        toolCalls: [{ name: "thread_create_child", args: { title: "Compute", instruction: "compute the answer" } }],
      };
    });
    world = new World({ ai });
    const { threadId: parentId } = await world.startThread(ALICE, "please delegate");
    await world.settle();

    const threads = rows(world.userSnapshot(ALICE) as never, "threads");
    const child = threads.find((t) => t.parent_thread_id === parentId);
    expect(child).toBeDefined();
    const childId = String(child!.id);

    const childMessages = rows((await world.threadSnapshot(ALICE, childId)) as never, "messages");
    expect(childMessages.map((m) => m.text)).toEqual(["compute the answer", "answer=42"]);

    const parentMessages = rows((await world.threadSnapshot(ALICE, parentId)) as never, "messages").map((m) =>
      String(m.text),
    );
    const report = parentMessages.find((t) => t.startsWith("<sub_agent_result"));
    expect(report).toContain(`thread_id="${childId}"`);
    expect(report).toContain('status="completed"');
    expect(report).toContain("answer=42");
    expect(parentMessages[parentMessages.length - 1]).toBe("Parent saw: 42");
  });

  it("a top-level thread never reports anywhere", async () => {
    const ai = createScriptedAi(() => ({ text: "hello" }));
    world = new World({ ai });
    const { threadId } = await world.startThread(ALICE, "hi");
    await world.settle();
    const messages = rows((await world.threadSnapshot(ALICE, threadId)) as never, "messages");
    expect(messages.map((m) => m.text)).toEqual(["hi", "hello"]);
    expect(ai.calls).toHaveLength(1);
  });
});
