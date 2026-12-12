import {afterEach,expect,it} from "vitest";
import {Workspace,scopedReference,threadReference} from "../src/domain/workspace.ts";
import {createScriptedAi} from "../src/local/scripted-ai.ts";
import {World} from "../src/local/world.ts";

let world: World;
afterEach(async()=>world.dispose());

it("traverses scoped attachments and children once, including duplicate file names",async()=>{
  world=new World();
  for(const [threadId,parentThreadId] of [["parent",null],["child","parent"]] as const) {
    await world.mutate("alice","createThread",{threadId,parentThreadId});
    await world.mutate("alice","attachResource",{threadId,reference:"@file:SKILL.md"});
  }
  const graph=new Workspace(world.user("alice").getWorkspaceResources("parent"));
  const nodes=graph.query({reference:threadReference("parent"),depth:5});
  expect(new Set(nodes.map(n=>n.reference)).size).toBe(nodes.length);
  expect(nodes.filter(n=>n.type==="thread")).toHaveLength(2);
  const skills=nodes.filter(n=>n.type==="skill");
  expect(skills).toHaveLength(2);
  expect(skills[0]?.reference).not.toEqual(skills[1]?.reference);
  expect(graph.resolve(skills[0]!.reference)?.capabilities).toContain("inspect");
  expect(graph.query({type:"skill",limit:1,offset:1})).toHaveLength(1);
});

it("resolves exact message references for agents and keeps other tenants outside the graph",async()=>{
  const ai=createScriptedAi(input=>{
    const last=input.messages.at(-1);
    return last?.role==="user" && last.content==="Lookup" ?
      {toolCalls:["mine","other"].map(id=>({name:"resource_inspect",args:{query:{reference:scopedReference("message",id,"note")}}}))} : {text:"Done"};
  });
  world=new World({ai});
  for(const [owner,threadId,text] of [["alice","mine","Working estimate"],["bob","other","Confidential note"]] as const){
    await world.mutate(owner,"createThread",{threadId});
    await world.send(owner,threadId,text,{messageId:"note"});
  }
  await world.settle();
  await world.startThread("alice","Lookup");
  await world.settle();
  const data=JSON.stringify(ai.calls.at(-1)?.messages);
  expect(data).toContain("Working estimate");
  expect(data).not.toContain("Confidential note");
  expect(data).toContain("Unknown thread");
});

it("agents can inspect a scoped range without receiving credentials or write authority",async()=>{
  let resourceId="";
  const ai=createScriptedAi(input=>input.messages.at(-1)?.role==="user"
    ? {toolCalls:[{name:"resource_inspect",args:{resourceId}}]} : {text:"Done"});
  world=new World({ai});
  const threadId="budget";
  await world.mutate("alice","createThread",{threadId});
  const user=world.user("alice");
  const {credentialId}=await user.sheetAction({action:"connect",threadId,spreadsheetId:"demo-sheet",range:"Sheet1!A1:B2",accessToken:"local-fixture"});
  resourceId="sheets:"+credentialId;
  await world.send("alice",threadId,"Read the forecast");
  await world.settle();
  const response=JSON.stringify(ai.calls.at(-1)?.messages);
  expect(response).toContain("24000");
  expect(response).not.toContain("local-fixture");
  const {history}=await user.sheetAction({action:"history",threadId,credentialId});
  expect(history?.[0]).toMatchObject({actor:"agent",action:"inspect",success:true});
  expect(user.applyThreadOp({kind:"remove_resource",threadId,resourceId,opId:"hide"})).toMatchObject({status:"denied"});
});
