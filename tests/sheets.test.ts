import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SheetClientRequestSchema, SheetScriptSchema } from "../src/domain/sheets.ts";
import { World } from "../src/local/world.ts";
import { sheetAction } from "../src/worker/sheets.ts";

let world: World;
const threadId = "thr_sheet";
const connect = { action: "connect", threadId, spreadsheetId: "demo-sheet", range: "Sheet1!A1:B2", accessToken: "local-fixture" } as const;
const scriptId = "artifact:upload:upl_demo";
const script = (cell: string, value: unknown) => JSON.stringify({ version: 1, steps: [{ action: "set", cell, value }] });
const run = { action: "run", threadId, scriptId, script: script("B2", 26000) } as const;
const config = { vaultKey: btoa("a".repeat(32)) };
const store = () => world.userStore("alice");

beforeEach(async () => {
  world = new World();
  await world.mutate("alice", "createThread", { threadId });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await world.dispose();
});

it("accepts only strict, finite operations and keeps inline scripts outside the client boundary", () => {
  for (const range of ["A1:B2", "Sheet1!A:B", "Sheet1!A1:ZZ99999", "Sheet1!B2:A1", "Tab!A1,Tab!C2"]) {
    expect(SheetClientRequestSchema.safeParse({ ...connect, range }).success).toBe(false);
  }
  expect(SheetClientRequestSchema.safeParse({ ...run, credentialId: crypto.randomUUID() }).success).toBe(false);
  for (const text of ["fetch('x')", script("Sheet2!B2", 1), script("B0", 1), script("A1", " =IMPORTDATA('x')"),
    script("B2", {}), script("C3", 1).replace('"set"', '"get"'), script("B2", 1).replace('1}', '1,"extra":1}')]) {
    expect(SheetScriptSchema.safeParse(text).success).toBe(false);
  }
});

it("persists encrypted credentials across restart, audits only metadata and keeps history after revocation", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { credentialId, simulated } = await world.user("alice").sheetAction(connect);
  expect(simulated).toBe(true);
  const stored = store().sheetCredential(threadId, credentialId);
  expect(JSON.stringify(stored)).not.toMatch(/local-fixture|demo-sheet|Sheet1/);
  await world.restartUser("alice");
  const user = world.user("alice");
  const id = { threadId, credentialId };
  await expect(user.sheetAction({ ...id, action: "inspect" })).resolves.toMatchObject({ values: [["Region", "Revenue"], ["West", 24000]] });
  await expect(user.sheetAction({ ...run, credentialId, script: script("C2", 1) })).rejects.toThrow();
  const result = await user.sheetAction({ ...run, credentialId });
  expect(result.before?.[1]?.[1]).toBe(24000);
  expect(result.values?.[1]?.[1]).toBe(26000);
  await user.sheetAction({ ...id, action: "revoke" });
  expect(store().sheetCredential(threadId, credentialId).token).toBeNull();
  const history = await user.sheetAction({ ...id, action: "history" });
  expect(history.history?.map(e => [e.action, e.success])).toEqual([
    ["revoke", true], ["run", true], ["run", false], ["inspect", true], ["connect", true],
  ]);
  expect(history.history?.[1]).toMatchObject({ userId: "alice", scriptId });
  expect(JSON.stringify([history, world.userSnapshot("alice"), world.opLog])).not.toMatch(/local-fixture|26000/);
  await expect(user.sheetAction({ ...run, credentialId })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it("checks the authoritative user, thread and deletion status", async () => {
  const user = world.user("alice");
  const { credentialId } = await user.sheetAction(connect);
  await world.mutate("bob", "createThread", { threadId });
  await world.mutate("alice", "createThread", { threadId: "other" });
  await expect(world.user("bob").sheetAction({ ...run, credentialId })).rejects.toThrow();
  await expect(user.sheetAction({ ...run, credentialId, threadId: "other" })).rejects.toThrow();
  expect(user.applyThreadOp({ kind: "thread_manage", opId: "before-revoke", threadId: "other",
    request: { action: "delete", targetThreadId: threadId } })).toMatchObject({ status: "denied" });
  await user.sheetAction({ action: "revoke", threadId, credentialId });
  expect(user.applyThreadOp({ kind: "thread_manage", opId: "delete", threadId: "other",
    request: { action: "delete", targetThreadId: threadId } })).toMatchObject({ status: "ok" });
  await expect(user.sheetAction({ action: "history", threadId, credentialId })).rejects.toThrow();
  await expect(user.sheetAction(connect)).rejects.toThrow();
});

it("fails closed on absent or wrong key and redacts provider failures", async () => {
  const fetch = vi.fn().mockRejectedValue(new Error(connect.accessToken));
  vi.stubGlobal("fetch", fetch);
  await expect(sheetAction(store(), {}, connect)).rejects.toThrow("Sheet operation failed");
  const { credentialId } = await sheetAction(store(), config, connect);
  await expect(sheetAction(store(), { vaultKey: btoa("b".repeat(32)) }, { ...run, credentialId })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  await expect(sheetAction(store(), config, { ...run, credentialId })).rejects.toThrow(/^Sheet operation failed$/);
});

it("writes only exact cells with RAW and rejects a mismatched readback", async () => {
  const fetch = vi.fn().mockImplementation(async () => Response.json({ values: [[24000]] }));
  vi.stubGlobal("fetch", fetch);
  const { credentialId } = await sheetAction(store(), config, { ...connect, range: "Budget!B2" });
  await expect(sheetAction(store(), config, { ...run, credentialId })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(3);
  for (const [url, options] of fetch.mock.calls) {
    expect(new URL(url).origin).toBe("https://sheets.googleapis.com");
    expect(options.redirect).toBe("error");
    expect(options.signal).toBeDefined();
  }
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({
    valueInputOption: "RAW", data: [{ range: "'Budget'!B2", values: [[26000]] }],
  });
  expect(store().sheetHistory(threadId, credentialId)[0]).toMatchObject({ action: "run", success: false });
});

it("cannot write if revoked during the initial read", async () => {
  const { credentialId } = await sheetAction(store(), config, connect);
  const fetch = vi.fn(async () => {
    await sheetAction(store(), config, { action: "revoke", threadId, credentialId });
    return Response.json({ values: [] });
  });
  vi.stubGlobal("fetch", fetch);
  await expect(sheetAction(store(), config, { ...run, credentialId })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("rejects oversized or credential-bearing responses before writing", async () => {
  const { credentialId } = await sheetAction(store(), config, connect);
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ values: [["x".repeat(256 * 1024)]] }))
    .mockResolvedValueOnce(Response.json({ values: [["Bearer " + connect.accessToken]] }));
  vi.stubGlobal("fetch", fetch);
  for (let i = 0; i < 2; i++) {
    await expect(sheetAction(store(), config, { ...run, credentialId })).rejects.toThrow(/^Sheet operation failed$/);
  }
  expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "GET"]);
});

it("verifies a non-origin range using absolute coordinates and preserves false and zero", async () => {
  const { credentialId } = await sheetAction(store(), config, { ...connect, range: "Budget!B2:C2" });
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ values: [[0, true]] }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ values: [[0, false]] }));
  vi.stubGlobal("fetch", fetch);
  const result = await sheetAction(store(), config, { ...run, credentialId, script: script("C2", false) });
  expect(result).toMatchObject({ before: [[0, true]], values: [[0, false]], simulated: false });
});

it("can revoke and audit a grant without the encryption key", async () => {
  const { credentialId } = await sheetAction(store(), config, connect);
  const id = { threadId, credentialId };
  await sheetAction(store(), {}, { ...id, action: "revoke" });
  expect(store().sheetCredential(threadId, credentialId).token).toBeNull();
  const result = await sheetAction(store(), {}, { ...id, action: "history" });
  expect(result.revoked).toBe(true);
  expect(result.history?.[0]).toMatchObject({ action: "revoke", success: true });
});
