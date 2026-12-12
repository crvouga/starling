import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import sharp from "sharp";
import { afterEach, expect, it } from "vitest";
import { World } from "../src/local/world.ts";
import { createLocalControlPlane } from "../src/local/host.ts";
import { MessageMarkdown } from "../src/web/components/MessageMarkdown.tsx";
import { createStarlingApp } from "../src/worker/app.ts";

const owner = "local:reviewer";
let world: World;
afterEach(async () => world.dispose());

async function publish(prompt: string) {
  const appOrigin = "https://app.test";
  world = new World({ appOrigin });
  const app = createStarlingApp(createLocalControlPlane(world, {
    appOrigin, previewOrigin: "https://preview.test", previewSigningSecret: "test-secret",
  }));
  async function download(login: string, id: string) {
    const session = await app.request(`${appOrigin}/auth/local`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ login }),
    });
    const cookie = session.headers.get("set-cookie")!.split(";")[0]!;
    return app.request(`${appOrigin}/api/uploads/${id}`, { headers: { cookie } });
  }
  const { threadId } = await world.startThread(owner, prompt);
  await world.settle();
  const { tables } = await world.threadSnapshot(owner, threadId);
  const reply = String(tables.messages?.at(-1)?.text);
  expect(reply).toContain("[Download ");
  expect(tables.timeline_items).toContainEqual(expect.objectContaining({ title: "publish_file", status: "completed" }));
  world.killEnvironment(world.allocations[0]!);
  const resources = await world.user(owner).getThreadResources(threadId);
  const file = resources.find(r => r.type === "artifact")!;
  expect(JSON.parse(String(tables.messages?.at(-1)?.inline_resource_ids_json))).toEqual([file.id]);
  const id = file.metadata.artifactKey!.slice("upload:".length);
  const upload = await download("reviewer", id);
  expect(upload.status).toBe(200);
  expect((await download("other", id)).status).toBe(404);
  expect(world.allocations).toHaveLength(1);
  return { file, id, reply, body: Buffer.from(await upload.arrayBuffer()) };
}

it("renders and persists a diagram for inline review after losing the sandbox", async () => {
  const { file, id, reply, body } = await publish("Render a PNG diagram of how a file moves from sandbox to Resources to chat");
  expect(file.subtitle).toContain("saved in Resources");
  expect(reply).toContain(`![${file.subtitle}](/api/uploads/${id})`);
  const html = renderToStaticMarkup(createElement(MessageMarkdown, { text: reply }));
  expect(html).toContain(`<img src="/api/uploads/${id}" alt="${file.subtitle}"`);
  const { data, info } = await sharp(body).raw().toBuffer({ resolveWithObject: true });
  expect(info).toMatchObject({ width: 1200, height: 380 });
  expect(new Set(data).size).toBeGreaterThan(100);
});

it("publishes the proposed sheet edit for review without claiming it was applied", async () => {
  const { file, reply, body } = await publish("Set West revenue to 28000 in the connected sheet");
  expect(file.displayName).toBe("west-revenue.sheet.json");
  expect(reply).toContain("before applying");
  expect(JSON.parse(body.toString())).toEqual({ version: 1, steps: [{ action: "set", cell: "B2", value: 28000 }] });
});
