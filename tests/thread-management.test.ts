import { afterEach, expect, it } from "vitest";
import { createScriptedAi } from "../src/local/scripted-ai.ts";
import { World } from "../src/local/world.ts";

let world: World;
afterEach(async () => { await world.dispose(); });

it("organizes owned threads, rejects cycles and restores a trashed thread after restart", async () => {
  world = new World({ ai: createScriptedAi(() => ({ text: "Done" })) });
  const { threadId } = await world.startThread("alice", "Planning");
  const { threadId: other } = await world.startThread("bob", "Private");
  await world.settle();
  let seq = 0;
  const manage = (request: unknown, opId = String(++seq)) =>
    world.user("alice").applyThreadOp({ kind: "thread_manage", threadId, request, opId });
  const create = { action: "create", title: "Budget" };
  const result = manage(create, "same");
  expect(manage(create, "same")).toEqual(result);
  if (result.status !== "ok" || typeof result.value?.threadId !== "string") throw new Error("Creation failed");
  const targetThreadId = result.value.threadId;
  expect(manage({ action: "rename", targetThreadId: other, title: "No" })).toMatchObject({status: "denied"});
  expect(manage({ action: "rename", targetThreadId, title: "Forecast" })).toMatchObject({status: "ok"});
  expect(manage({ action: "move", targetThreadId, parentThreadId: threadId })).toMatchObject({status: "ok"});
  expect(manage({ action: "move", targetThreadId: threadId, parentThreadId: targetThreadId })).toMatchObject({code: "CYCLE"});
  expect(manage({ action: "delete", targetThreadId })).toMatchObject({status: "ok"});
  expect(world.user("alice").getThreadMeta(targetThreadId)).toBeNull();
  expect(manage({ action: "list" })).toMatchObject({value:{threads:[{id:threadId}]}});
  await world.restartUser("alice");
  expect(manage({ action: "trash" })).toMatchObject({value:{threads:[{id:targetThreadId}]}});
  expect(manage({ action: "restore", targetThreadId })).toMatchObject({status: "ok"});
  expect(world.user("alice").getThreadMeta(targetThreadId)).toMatchObject({title:"Forecast", parentThreadId:threadId});
});

it("reads another owned conversation through the agent tool and prevents cross-account reads", async () => {
  let owned = "", foreign = "";
  const ai = createScriptedAi(input => {
    const last = input.messages.at(-1);
    if (last?.role === "user" && last.content.startsWith("Read")) {
      return {toolCalls: [owned, foreign].map(targetThreadId => ({
        name: "thread_status", args: {targetThreadId, includeMessages: true},
      }))};
    }
    return {text: "Done"};
  });
  world = new World({ ai });
  owned = (await world.startThread("alice", "Forecast is 23000")).threadId;
  foreign = (await world.startThread("bob", "Private note")).threadId;
  await world.settle();
  await world.startThread("alice", "Read @thread:" + owned);
  await world.settle();
  const data = JSON.stringify(ai.calls.at(-1)?.messages.filter(m => m.role === "tool"));
  expect(data).toContain("Forecast is 23000");
  expect(data).toContain("not_found");
  expect(data).not.toContain("Private note");
});

it("updates a resource without losing identity or link metadata", async () => {
  world = new World({ ai: createScriptedAi(() => ({text: "Done"})) });
  const {threadId} = await world.startThread("alice", "Read @url:https://example.com/report");
  await world.settle();
  const user = world.user("alice");
  const original = user.getThreadResources(threadId)[0]!;
  expect(user.applyThreadOp({kind:"resource_update", opId:"label", threadId,
    request:{resourceId:original.id, displayName:"Quarterly report", role:"blocking"}})).toMatchObject({status:"ok"});
  expect(user.getThreadResources(threadId)[0]).toMatchObject({id:original.id, metadata:original.metadata, displayName:"Quarterly report", role:"blocking"});
});

it("adds and detaches a resource on another owned thread through chat", async () => {
  let targetThreadId = "", resourceId = "";
  const ai = createScriptedAi(input => {
    const last = input.messages.at(-1);
    if (last?.role === "user" && last.content === "Add brief") {
      return {toolCalls:[{name:"resource_associate",args:{
        targetThreadId, id:"brief", type:"custom", displayName:"Board brief", state:"ready",
      }}]};
    }
    if (last?.role === "user" && last.content === "Remove brief") {
      return {toolCalls:[{name:"resource_remove",args:{targetThreadId, resourceId}}]};
    }
    return {text:"Done"};
  });
  world = new World({ai});
  targetThreadId = (await world.startThread("alice", "Prepare agenda")).threadId;
  await world.settle();
  const {threadId} = await world.startThread("alice", "Add brief");
  await world.settle();
  const user = world.user("alice");
  expect(user.getThreadResources(threadId)).toHaveLength(0);
  const [brief] = user.getThreadResources(targetThreadId);
  expect(brief?.displayName).toBe("Board brief");
  resourceId = brief!.id;
  await world.startThread("alice", "Remove brief");
  await world.settle();
  expect(user.getThreadResources(targetThreadId)).toHaveLength(0);
});
