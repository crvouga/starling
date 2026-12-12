import { afterEach, expect, it } from "vitest";
import {
  ResourceUpdateSchema,
  UpdateResourceInput,
  resourceActions,
  resolveResourceAction,
} from "../src/domain/resource-actions.ts";
import { ThreadToUserOpSchema } from "../src/domain/ops.ts";
import { World } from "../src/local/world.ts";

let world: World | undefined;
afterEach(async () => {
  await world?.dispose();
  world = undefined;
});

async function fixture() {
  const w = world = new World();
  await w.mutate("alice", "createThread", { threadId: "target" });
  await w.mutate("alice", "createThread", { threadId: "source" });
  const reference = "@pr:octo/app#12";
  await w.mutate("alice", "attachResource", { threadId: "target", reference });
  const user = w.user("alice");
  const resource = user.getThreadResources("target")[0]!;
  return { w, user, resource, reference };
}

it("discovers actions from current state and rejects stale work and provider-only hints", async () => {
  const { resource } = await fixture();
  const ids = resourceActions(resource).map(action => action.id);
  expect(ids).toEqual(expect.arrayContaining(["inspect", "update", "remove", "merge"]));
  expect(new Set(ids).size).toBe(ids.length);
  expect(resolveResourceAction(resource, "merge").effect.kind).toBe("ask");
  const merged = { ...resource, state: "merged", resolution: "resolved" as const };
  expect(() => resolveResourceAction(merged, "merge")).toThrow("unavailable");
  expect(resourceActions(merged).map(a => a.id)).not.toContain("open_external");
});

it("validates the same edits on each transport and rejects attempts to write observed state", () => {
  for (const patch of [{}, { displayName: "   " }, { role: "blocked" }, { subtitle: "s".repeat(513) }, { state: "merged" }]) {
    expect(ResourceUpdateSchema.safeParse({ resourceId: "pr", ...patch }).success).toBe(false);
    expect(UpdateResourceInput.safeParse({ threadId: "a", resourceId: "pr", ...patch }).success).toBe(false);
  }
});

it("replays role-only clients and preserves metadata and edits across reattachment and retries", async () => {
  const { w, user, resource, reference } = await fixture();
  const input = { threadId: "target", resourceId: resource.id };
  await w.mutate("alice", "setResourceRole", { ...input, role: "informational" });
  await w.mutate("alice", "updateResource", { ...input, displayName: "  Release  ", subtitle: "Review" });
  const before = user.getThreadResource("target", resource.id)!;
  expect(before).toMatchObject({ displayName: "Release", subtitle: "Review", role: "informational", metadata: resource.metadata });
  expect(before.version).toBeGreaterThan(resource.version);
  const op = { kind: "resource_update", opId: "edit", threadId: "source",
    request: { targetThreadId: "target", resourceId: resource.id, role: "blocking" } } as const;
  const result = user.applyThreadOp(op);
  expect(result).toMatchObject({ status: "ok", value: { displayName: "Release", role: "blocking" } });
  expect(user.applyThreadOp(op)).toEqual(result);
  await w.mutate("alice", "attachResource", { threadId: "target", reference });
  expect(user.getThreadResource("target", resource.id)).toEqual({ ...before, role: "blocking", version: before.version + 1 });
  await w.mutate("alice", "removeResource", input);
  expect(user.getThreadResources("target")).toEqual([]);
  expect(user.applyThreadOp({ ...op, opId: "missing" })).toMatchObject({ code: "RESOURCE_NOT_FOUND" });
});

it("accepts previous operation envelopes and rejects malformed observations before writing", async () => {
  const { user, resource } = await fixture();
  const remove = { kind: "remove_resource", threadId: "target", resourceId: resource.id, opId: "legacy-remove" } as const;
  const attach = { kind: "associate_resource", threadId: "target", resource, opId: "legacy-attach" } as const;
  expect(user.applyThreadOp(remove)).toEqual({ status: "ok" });
  expect(user.applyThreadOp(attach)).toEqual({ status: "ok" });
  expect(user.getThreadResources("target")).toEqual([resource]);
  expect(ThreadToUserOpSchema.safeParse({ ...attach, resource: { ...resource, role: "invalid" } }).success).toBe(false);
});

it("denies a deleted source or target on every write path", async () => {
  const { w, user, resource, reference } = await fixture();
  await w.mutate("alice", "createThread", { threadId: "manager" });
  const trash = (targetThreadId: string) => user.applyThreadOp({
    kind: "thread_manage", threadId: "manager", opId: "delete-" + targetThreadId, request: { action: "delete", targetThreadId },
  });
  expect(trash("source")).toMatchObject({ status: "ok" });
  const address = { threadId: "target", sourceThreadId: "source" };
  expect(user.applyThreadOp({ ...address, opId: "a", kind: "associate_resource", resource })).toMatchObject({ code: "THREAD_NOT_FOUND" });
  expect(user.applyThreadOp({ ...address, opId: "b", kind: "remove_resource", resourceId: resource.id })).toMatchObject({ code: "THREAD_NOT_FOUND" });
  expect(user.applyThreadOp({ threadId: "source", opId: "c", kind: "resource_update",
    request: { targetThreadId: "target", resourceId: resource.id, displayName: "No" } })).toMatchObject({ code: "THREAD_NOT_FOUND" });
  expect(user.getThreadResources("target")).toEqual([resource]);
  expect(trash("target")).toMatchObject({ status: "ok" });
  const input = { threadId: "target", resourceId: resource.id };
  await expect(w.mutate("alice", "attachResource", { threadId: "target", reference })).rejects.toThrow("Unknown thread");
  await expect(w.mutate("alice", "updateResource", { ...input, role: "blocking" })).rejects.toThrow("Unknown thread");
  await expect(w.mutate("alice", "removeResource", input)).rejects.toThrow("Unknown thread");
});
