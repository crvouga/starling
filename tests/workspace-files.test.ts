import { writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { inspectWorkspace } from "../src/compute/workspace-view.ts";
import { readWorkspaceText, WORKSPACE_VIEW_BYTES } from "../src/compute/workspace-file.ts";
import { LocalDirRawPort } from "../src/local/local-port.ts";
import { World } from "../src/local/world.ts";
import { createLocalControlPlane } from "../src/local/host.ts";
import { createStarlingApp } from "../src/worker/app.ts";

const ports: LocalDirRawPort[] = [];
let world: World | undefined;
afterEach(async () => {
  for (const port of ports.splice(0)) port.kill();
  await world?.dispose();
  world = undefined;
});

it("reads bounded workspace text and rejects traversal, symlink escapes, directories, and binary files", async () => {
  const raw = new LocalDirRawPort();
  ports.push(raw);
  const port = raw.port();
  raw.write("notes.txt", "A useful file");
  expect(await readWorkspaceText(port, "/workspace/notes.txt")).toEqual({ content: "A useful file", truncated: false });
  const optionLikeName = "--eval=process.stdout.write('unsafe')";
  raw.write(optionLikeName, "Read as a filename");
  expect((await readWorkspaceText(port, optionLikeName)).content).toBe("Read as a filename");
  raw.write("large.txt", "x".repeat(WORKSPACE_VIEW_BYTES + 20));
  const large = await readWorkspaceText(port, "large.txt");
  expect(large.content.length).toBe(WORKSPACE_VIEW_BYTES);
  expect(large.truncated).toBe(true);
  writeFileSync(join(raw.root, "outside.txt"), "private");
  symlinkSync(join(raw.root, "outside.txt"), raw.path("escape"));
  raw.write("binary.dat", new Uint8Array([0, 1, 2]));
  for (const path of ["../outside.txt", "/etc/passwd", "escape", "missing.txt"]) {
    await expect(readWorkspaceText(port, path)).rejects.toThrow();
  }
  await expect(readWorkspaceText(port, "binary.dat")).rejects.toThrow("Binary files");
  raw.write("directory/child", "child");
  await expect(readWorkspaceText(port, "directory")).rejects.toThrow("could not be read");
});

it("resource URLs show real files and durable command output, enforce ownership, and never wake sleeping compute", async () => {
  const appOrigin = "https://app.test";
  world = new World({ appOrigin });
  const app = createStarlingApp(createLocalControlPlane(world, { appOrigin, previewOrigin: "https://preview.test", previewSigningSecret: "test-secret" }));
  const login = await app.request(`${appOrigin}/auth/local`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ login: "files" }) });
  const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0]! };
  const userId = "local:files";
  const { threadId } = await world.startThread(userId, "/exec echo meaningful-command-output");
  await world.settle();
  await world.thread(userId, threadId).sandboxSession.use((p) => p.writeFile("/workspace/report%ready.txt", "<script>alert('no')</script>\nReal file content"));
  await world.send(userId, threadId, "@file:report%ready.txt @folder:/workspace @service:postgres @process:dev");
  await world.settle();
  const url = `${appOrigin}/resources/${threadId}/${encodeURIComponent("artifact:file:report%ready.txt")}`;
  const file = await app.request(url, { headers });
  expect(file.status).toBe(200);
  const html = await file.text();
  expect(html).toContain("Real file content");
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("<script>");
  expect(file.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(file.headers.get("cache-control")).toBe("no-store");
  expect((await app.request(url)).status).toBe(401);

  const resourceUrl = (id: string) => `${appOrigin}/resources/${threadId}/${encodeURIComponent(id)}`;
  const folderUrl = resourceUrl("folder:/workspace");
  expect(await (await app.request(folderUrl, { headers })).text()).toContain("?path=report%25ready.txt");
  expect(await (await app.request(folderUrl + "?path=report%25ready.txt", { headers })).text()).toContain("Real file content");
  expect(await (await app.request(resourceUrl("service:postgres"), { headers })).text()).toContain("Emulators are stopped");
  expect(await (await app.request(resourceUrl("process:dev"), { headers })).text()).toContain("not registered");
  const other = await app.request(`${appOrigin}/auth/local`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ login: "other" }) });
  expect((await app.request(url, { headers: { cookie: other.headers.get("set-cookie")!.split(";")[0]! } })).status).toBe(404);

  const sandboxId = world.user(userId).sandboxIdForThread(threadId)!;
  const workspaceUrl = `${appOrigin}/resources/${threadId}/${encodeURIComponent(`sandbox:${sandboxId}`)}`;
  expect(await (await app.request(workspaceUrl, { headers })).text()).toContain("meaningful-command-output");
  await world.thread(userId, threadId).sleepSandbox({ userId, threadId });
  const allocations = world.allocations.length;
  expect(await (await app.request(url, { headers })).text()).toContain("workspace is asleep");
  expect(await (await app.request(workspaceUrl, { headers })).text()).toContain("meaningful-command-output");
  expect(world.allocations).toHaveLength(allocations);
});

it("browses nested directories without exposing sibling paths or following links", async () => {
  const raw = new LocalDirRawPort();
  ports.push(raw);
  raw.write("reports/weekly/results.txt", "12 orders");
  raw.write("private.txt", "other");
  symlinkSync(raw.path("private.txt"), raw.path("reports/link"));
  const browse = (child: string) => inspectWorkspace(raw.port(), { kind: "folder", name: "reports", child });
  expect((await browse("")).entries).toEqual([{ name: "weekly", directory: true }]);
  expect((await browse("weekly/results.txt")).content).toBe("12 orders");
  await expect(browse("../private.txt")).rejects.toThrow();
  await expect(browse("link")).rejects.toThrow();
});
