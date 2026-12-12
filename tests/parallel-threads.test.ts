import { afterEach, describe, expect, it } from "vitest";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { World } from "../src/local/world.ts";

const user = "user_alice";
const tasks = [
  { title: "Design", instruction: "Design the interface" },
  { title: "Research", instruction: "Research the market" },
];

let world: World;
afterEach(async () => { await world?.dispose(); });

describe("child threads", () => {
  it("creates independent siblings from repeated thread_create_child calls and delivers both results", async () => {
    const ai = createScriptedAi((input) => {
      const last = input.messages.at(-1);
      if (last?.role === "user" && last.content === "Launch") {
        return { toolCalls: tasks.map(args => ({ name: "thread_create_child", args })) };
      }
      return { text: "Done" };
    });
    world = new World({ ai });
    const { threadId } = await world.startThread(user, "Launch");
    await world.settle();
    const children = world.userSnapshot(user).tables.threads!.filter((t) => t.parent_thread_id === threadId);
    expect(children).toHaveLength(2);
    const messages = (await world.threadSnapshot(user, threadId)).tables.messages!;
    for (const child of children) {
      const conversation = await world.threadSnapshot(user, String(child.id));
      expect(conversation.tables.messages!.map((m) => m.text)).toEqual([
        tasks.find((t) => t.title === child.title)!.instruction, "Done",
      ]);
      expect(messages.some((m) => String(m.text).includes(`thread_id="${child.id}"`))).toBe(true);
    }
  });

  it("validates parents and deduplicates retried child creation", async () => {
    world = new World({ ai: createScriptedAi(() => ({ text: "Done" })) });
    await world.mutate(user, "createThread", { threadId: "parent" });
    for (let i = 0; i < 2; i++) {
      await world.mutate(user, "createThread", { parentThreadId: "parent", threadId: "child" }, "mut_repeat");
    }
    expect(world.userSnapshot(user).tables.threads!.filter(t => t.parent_thread_id === "parent")).toHaveLength(1);
    for (const parentThreadId of ["missing", "self"]) {
      await expect(world.mutate(user, "createThread", { threadId: "self", parentThreadId })).rejects.toThrow("Unknown parent");
    }
  });
});
