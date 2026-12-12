import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_WORKERS_AI_MODEL, WORKERS_AI_EVALUATED_CANDIDATES } from "../src/domain/ai-config.ts";
import { ModelManagementSchema } from "../src/domain/model-management.ts";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { World } from "../src/local/world.ts";

const kimi = "@cf/moonshotai/kimi-k2.7-code";
const gpt = "@cf/openai/gpt-oss-120b";
let world: World;
afterEach(async () => { await world?.dispose(); });

describe("model_manage", () => {
  it("persists presets per user, replays operations and copies settings into an already open thread", async () => {
    const ai = createScriptedAi(() => ({ text: "done" }));
    world = new World({ ai });
    const { threadId } = await world.startThread("alice", "source");
    const { threadId: targetThreadId } = await world.startThread("alice", "target");
    const { threadId: other } = await world.startThread("bob", "other");
    await world.settle();
    let seq = 0;
    const manage = (request: unknown, opId = String(++seq)) =>
      world.user("alice").applyThreadOp({ kind: "model_manage", opId, threadId, request });
    const create = { action: "create", name: "Fast", model: gpt, effort: "low" };
    expect(manage(create, "create")).toMatchObject({ status: "ok" });
    expect(manage(create, "create")).toMatchObject({ status: "ok" });
    expect(manage(create)).toMatchObject({ code: "PRESET_EXISTS" });
    await world.restartUser("alice");
    expect(manage({ action: "list" })).toMatchObject({
      value: { models: WORKERS_AI_EVALUATED_CANDIDATES, presets: [{ name: "Fast", model: gpt, effort: "low" }] },
    });
    expect(world.user("bob").applyThreadOp({
      kind: "model_manage", opId: "bob-list", threadId: other, request: { action: "list" },
    })).toMatchObject({ value: { presets: [] } });
    expect(manage({ action: "select", name: "Fast", targetThreadId: other })).toMatchObject({ status: "denied" });
    expect(manage({ action: "update", name: "fast", effort: "xhigh" })).toMatchObject({
      value: { preset: { model: gpt, effort: "xhigh" } },
    });
    expect(manage({ action: "select", name: "Fast", targetThreadId })).toMatchObject({ status: "ok" });
    expect(manage({ action: "delete", name: "Fast" })).toMatchObject({ status: "ok" });
    expect(manage({ action: "select", name: "Fast" })).toMatchObject({ code: "PRESET_NOT_FOUND" });
    await world.send("alice", targetThreadId, "continue");
    await world.settle();
    expect(ai.calls.at(-1)?.reasoning_effort).toBe("max");
    expect(world.opLog.filter(op => op.kind === "settle_run").at(-1)).toMatchObject({ model: gpt });
    expect(world.userStore("alice").getThreadMeta(threadId)?.model).toBe(DEFAULT_WORKERS_AI_MODEL);
  });

  it("keeps a selection made inside a turn through settlement and prices fallback usage separately", async () => {
    const script = createScriptedAi((_, i) => i === 0
      ? { toolCalls: [{ name: "model_manage", args: { action: "select", model: kimi, effort: "low" } }] }
      : { text: "done" });
    const models: string[] = [];
    world = new World({ ai: { async run(model, input) {
      if (input.tools) models.push(model);
      if (model === kimi) throw new Error("5028: model was deprecated");
      return script.run(model, input);
    } } });
    const { threadId } = await world.startThread("alice", "switch");
    await world.settle();
    expect(world.userStore("alice").getThreadMeta(threadId)).toMatchObject({ model: kimi, effort: "low" });
    await world.restartThread("alice", threadId);
    await world.send("alice", threadId, "continue");
    await world.settle();
    expect(models).toEqual([DEFAULT_WORKERS_AI_MODEL, DEFAULT_WORKERS_AI_MODEL, kimi, DEFAULT_WORKERS_AI_MODEL]);
    expect(script.calls.at(-1)?.reasoning_effort).toBe("low");
    const reservation = world.opLog.filter(op => op.kind === "reserve_run").at(-1)!;
    expect(world.user("alice").applyThreadOp(reservation)).toMatchObject({
      value: { model: kimi, reservedUsd: 4.5 },
    });
    expect(world.user("alice").getUsageReport().models.map(m => m.model)).toEqual([DEFAULT_WORKERS_AI_MODEL]);
    expect(world.userStore("alice").getThreadMeta(threadId)?.model).toBe(kimi);
    await world.send("alice", threadId, "@model:gpt-oss-120b @effort:xhigh override");
    await world.settle();
    expect(models.at(-1)).toBe(gpt);
    expect(script.calls.at(-1)?.reasoning_effort).toBe("max");
  });

  it("rejects unsupported models, incomplete presets and ambiguous selectors", () => {
    for (const request of [
      { action: "create", name: "bad", model: "@cf/unknown" },
      { action: "create", name: "   ", model: gpt },
      { action: "create", name: "empty" },
      { action: "update", name: "unchanged" },
      { action: "select", model: kimi, name: "conflict" },
      { action: "select", model: gpt, effort: "invalid" },
    ]) expect(ModelManagementSchema.safeParse(request).success).toBe(false);
  });
});
