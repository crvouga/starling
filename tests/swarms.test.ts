import { afterEach, describe, expect, it } from "vitest";
import { SwarmSchema } from "../src/domain/delegation.ts";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { World } from "../src/local/world.ts";

const user = "user_alice";
const tasks = [
  { title: "Design", instruction: "Design the interface" },
  { title: "Research", instruction: "Research the market" },
];
const assignment = { name: "Discovery", tasks };
let world: World;
afterEach(async () => { await world?.dispose(); });

describe("swarm delegation", () => {
  it("validates the entire batch before launching", () => {
    for (const invalid of [
      { name: " ", tasks },
      { name: "One", tasks: tasks.slice(0, 1) },
      { name: "Nine", tasks: Array(9).fill(tasks[0]) },
      { name: "Empty", tasks: [...tasks, { title: "Last", instruction: " " }] },
    ]) expect(SwarmSchema.safeParse(invalid).success).toBe(false);
    expect(SwarmSchema.safeParse({ name: "Eight", tasks: Array(8).fill(tasks[0]) }).success).toBe(true);
  });

  it("creates persistent siblings via swarm_create and delivers both results", async () => {
    const ai = createScriptedAi((input) => {
      const last = input.messages.at(-1);
      if (last?.role === "user" && last.content === "Launch") {
        return { toolCalls: [{ name: "swarm_create", args: assignment }] };
      }
      return { text: "Done" };
    });
    world = new World({ ai });
    const { threadId } = await world.startThread(user, "Launch");
    await world.settle();
    const children = world.userSnapshot(user).tables.threads!.filter((t) => t.parent_thread_id === threadId);
    expect(children).toHaveLength(2);
    expect(children[0]!.swarm_id).toBeTruthy();
    const messages = (await world.threadSnapshot(user, threadId)).tables.messages!;
    for (const child of children) {
      expect(child.swarm_id).toBe(children[0]!.swarm_id);
      expect(child.swarm_name).toBe("Discovery");
      const conversation = await world.threadSnapshot(user, String(child.id));
      expect(conversation.tables.messages!.map((m) => m.text)).toEqual([
        tasks.find((t) => t.title === child.title)!.instruction, "Done",
      ]);
      expect(messages.some((m) => String(m.text).includes(`thread_id="${child.id}"`))).toBe(true);
    }
  });

  it("launches single and swarm assignments directly and deduplicates retries", async () => {
    world = new World({ ai: createScriptedAi(() => ({ text: "Done" })) });
    const parentThreadId = "thr_parent";
    await world.mutate(user, "createThread", { threadId: parentThreadId });
    await world.mutate(user, "delegate", { parentThreadId, assignment: tasks[0] });
    for (let i = 0; i < 2; i++) {
      await world.mutate(user, "delegate", { parentThreadId, assignment }, "mut_repeat");
    }
    await world.settle();
    const children = world.userSnapshot(user).tables.threads!.filter((t) => t.parent_thread_id === parentThreadId);
    expect(children).toHaveLength(3);
    expect(children.filter((t) => t.swarm_id)).toHaveLength(2);
    for (const child of children) {
      const conversation = await world.threadSnapshot(user, String(child.id));
      expect(conversation.tables.messages!.map((m) => m.text)).toHaveLength(2);
    }
    await expect(world.mutate(user, "delegate", { parentThreadId: "missing", assignment })).rejects.toThrow("Unknown parent");
  });
});
