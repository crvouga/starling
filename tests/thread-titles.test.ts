import { afterEach, describe, expect, it } from "vitest";
import { createScriptedAi, createSimulatedAi } from "../src/local/scripted-ai.ts";
import { World } from "../src/local/world.ts";
import { cleanThreadTitle, titleExcerpt } from "../src/integrations/workers-ai/thread-title.ts";

let world: World;
afterEach(async () => {
  await world?.dispose();
});

const ALICE = "user_alice";
type Row = Record<string, unknown>;
const threadTitle = (w: World, threadId: string) =>
  ((w.userSnapshot(ALICE) as { tables: Record<string, Row[] | undefined> }).tables.threads ?? []).find((r) => r.id === threadId)?.title;

/** The simulated agent, with titles chosen by the test. */
function aiWithTitles(title: (callIndex: number) => string | Promise<string>) {
  const sim = createSimulatedAi();
  return createScriptedAi(
    async (input) => {
      const raw = (await sim.run("sim", input)) as { choices: [{ message: { content: string } }] };
      return { text: raw.choices[0].message.content };
    },
    { title: (_input, i) => title(i) },
  );
}

describe("thread titles", () => {
  it("the model titles a new thread from its first message", async () => {
    const ai = aiWithTitles(() => "Fix flaky login test in CI");
    world = new World({ ai });
    const { threadId } = await world.startThread(ALICE, "hello, the login test keeps failing on CI, can you look?");
    await world.settle();
    expect(threadTitle(world, threadId)).toBe("Fix flaky login test in CI");
    expect(ai.titleCalls).toHaveLength(1);
    expect(String(ai.titleCalls[0]!.messages.at(-1)!.content)).toContain("login test keeps failing");
  });

  it("keeps the first line as the title when the model fails", async () => {
    world = new World({
      ai: aiWithTitles(() => {
        throw new Error("400: invalid response_format");
      }),
    });
    const { threadId } = await world.startThread(ALICE, "Refactor the billing module\nmore detail here");
    await world.settle();
    expect(threadTitle(world, threadId)).toBe("Refactor the billing module");
  });

  it("regenerates from the conversation so far, on request", async () => {
    const titles = ["Greeting", "Add dark mode to settings"];
    const ai = aiWithTitles((i) => titles[Math.min(i, titles.length - 1)]!);
    world = new World({ ai });
    const { threadId } = await world.startThread(ALICE, "hello");
    await world.settle();
    expect(threadTitle(world, threadId)).toBe("Greeting");

    await world.send(ALICE, threadId, "add a dark mode toggle to the settings page");
    await world.settle();
    expect(threadTitle(world, threadId)).toBe("Greeting"); // later messages do not retitle on their own

    await world.mutate(ALICE, "regenerateThreadTitle", { threadId });
    await world.settle();
    expect(threadTitle(world, threadId)).toBe("Add dark mode to settings");
    expect(String(ai.titleCalls.at(-1)!.messages.at(-1)!.content)).toContain("dark mode toggle");
  });

  it("a slow earlier answer never overwrites a newer one", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
    let firstAsked = false;
    const ai = aiWithTitles(async (i) => {
      if (i === 0) {
        firstAsked = true;
        await firstGate;
        return "Stale automatic title";
      }
      return "Fresh regenerated title";
    });
    world = new World({ ai });
    const { threadId } = await world.startThread(ALICE, "hello");
    // Wait until the automatic title request is in flight, then ask again before it answers.
    while (!firstAsked) await new Promise((resolve) => setImmediate(resolve));
    await world.mutate(ALICE, "regenerateThreadTitle", { threadId });
    releaseFirst();
    await world.settle();
    expect(threadTitle(world, threadId)).toBe("Fresh regenerated title");
  });

  it("completes unchanged titles and does not regenerate a replayed mutation", async () => {
    const ai = aiWithTitles(() => "Fix login tests");
    world = new World({ ai });
    const { threadId } = await world.startThread(ALICE, "fix login tests");
    await world.settle();
    const first = await world.mutate(ALICE, "regenerateThreadTitle", { threadId }, "regen-once");
    expect(first.result.error).toBeUndefined();
    const replay = await world.mutate(ALICE, "regenerateThreadTitle", { threadId }, "regen-once");
    expect(replay.deduplicated).toBe(true);
    expect(ai.titleCalls).toHaveLength(2);
    expect(threadTitle(world, threadId)).toBe("Fix login tests");
  });

  it("reports a failed regeneration and preserves the existing title", async () => {
    world = new World({ ai: aiWithTitles((i) => {
      if (i > 0) throw new Error("400: invalid response_format");
      return "Fix login tests";
    }) });
    const { threadId } = await world.startThread(ALICE, "fix login tests");
    await world.settle();
    const result = await world.mutate(ALICE, "regenerateThreadTitle", { threadId });
    expect(result.result.error).toContain("Couldn't regenerate");
    expect(threadTitle(world, threadId)).toBe("Fix login tests");
  });
});

describe("cleanThreadTitle", () => {
  it("strips what models wrap titles in", () => {
    expect(cleanThreadTitle('"Fix the login bug."')).toBe("Fix the login bug");
    expect(cleanThreadTitle("Title: Add dark mode")).toBe("Add dark mode");
    expect(cleanThreadTitle("## Ship v2\nextra line")).toBe("Ship v2");
    expect(cleanThreadTitle("   ")).toBeNull();
    const long = cleanThreadTitle("word ".repeat(40))!;
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith("…")).toBe(true);
  });

  it("titles from the opening requests and the latest agent reply", () => {
    const excerpt = titleExcerpt([
      { role: "user", content: "hello" },
      { role: "assistant", content: "Hi! What should I work on?" },
      { role: "user", content: "add dark mode" },
    ]);
    expect(excerpt).toBe("User: hello\n\nUser: add dark mode\n\nAgent: Hi! What should I work on?");
  });
});
