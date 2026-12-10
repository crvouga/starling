import { expect, test, type Page } from "@playwright/test";

async function signInAs(page: Page, login: string) {
  const res = await page.request.post("/auth/local", { data: { login } });
  expect(res.ok()).toBe(true);
  const userSocket = page.waitForEvent("websocket", (ws) => ws.url().includes("/api/sync/user/ws"));
  await page.goto("/");
  await userSocket;
  await expect(page.getByLabel("Message composer")).toBeVisible();
}

async function send(page: Page, text: string) {
  await page.getByLabel("Message composer").fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

test.describe("Conversation flow (desktop)", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium", "one viewport is enough for conversation semantics");
  });

  test("clicking a resource opens its URL in the viewer; ⌘/Ctrl-click opens a browser tab", async ({ page, context }, testInfo) => {
    await signInAs(page, `e2e-viewer-${testInfo.project.name}`);
    const main = page.locator('main[aria-label="Thread"]');
    await send(page, "/exec echo viewer-resource");
    await expect(main.getByText(/viewer-resource/).first()).toBeVisible({ timeout: 30_000 });

    const resources = page.locator('aside[aria-label="Resources"]');
    const workspace = resources.getByRole("link", { name: /Workspace/ }).first();
    await expect(workspace).toBeVisible();

    // Plain click: the resource page loads in the viewer beside the conversation.
    await workspace.click();
    const viewer = page.getByRole("region", { name: "Viewer: Workspace" });
    await expect(viewer).toBeVisible();
    const frame = page.frameLocator('iframe[title="Workspace"]');
    await expect(frame.getByText("Resource ID:")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator("iframe")).toHaveAttribute("sandbox", /allow-same-origin/);
    await expect(main).toBeVisible();

    // Resizable like the sidebars: drag or arrow keys; double-click returns to an even split.
    const handle = page.getByRole("separator", { name: "Resize resource viewer" });
    const before = (await viewer.boundingBox())!.width;
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(box.x - 120, box.y + 200, { steps: 6 });
    await page.mouse.up();
    // Grows until the conversation reaches its minimum width (360px).
    await expect.poll(async () => (await viewer.boundingBox())!.width).toBeGreaterThan(before + 40);
    expect((await main.boundingBox())!.width).toBeGreaterThanOrEqual(356);
    await handle.focus();
    await page.keyboard.press("ArrowRight");
    await handle.press("ArrowRight");
    await expect.poll(async () => (await handle.getAttribute("aria-valuenow")) !== null).toBe(true);
    const narrowed = Number(await handle.getAttribute("aria-valuenow"));
    expect(narrowed).toBeLessThan((await viewer.boundingBox())!.width + 40);
    await handle.dblclick();
    await expect.poll(async () => Math.abs((await viewer.boundingBox())!.width - before)).toBeLessThan(4);

    // Esc (focus in the viewer chrome) or the close button dismisses it.
    await viewer.getByRole("button", { name: "Close viewer" }).click();
    await expect(viewer).toHaveCount(0);

    // Command/Ctrl-click: a new browser tab, no viewer.
    const popup = context.waitForEvent("page");
    await workspace.click({ modifiers: ["ControlOrMeta"] });
    const tab = await popup;
    await tab.waitForLoadState();
    expect(tab.url()).toContain("/resources/");
    await expect(viewer).toHaveCount(0);
    await tab.close();
  });

  test("steps collapse into one quiet line and the assistant has no persona byline", async ({ page }, testInfo) => {
    await signInAs(page, `e2e-steps-${testInfo.project.name}`);
    const main = page.locator('main[aria-label="Thread"]');
    await send(page, "/exec echo collapsed-step-output");
    await expect(main.getByText(/Command finished/).first()).toBeVisible({ timeout: 30_000 });

    const group = main.getByRole("button", { name: "1 step" });
    await expect(group).toHaveAttribute("aria-expanded", "false");
    // The collapsed group (HeroUI Pro ChatToolGroup) keeps its steps in the DOM, hidden.
    await expect(main.getByText("Exec command")).toBeHidden();
    await group.click();
    await expect(group).toHaveAttribute("aria-expanded", "true");
    await expect(main.getByText("Exec command")).toBeVisible();
    await expect(main.getByText("Starling", { exact: true })).toHaveCount(0);
  });

  test("a sub-agent runs in a child thread and reports back to its parent", async ({ page }, testInfo) => {
    await signInAs(page, `e2e-subagent-${testInfo.project.name}`);
    const main = page.locator('main[aria-label="Thread"]');
    await send(page, "/delegate summarize the repo layout");
    await expect(main.getByText(/sub-agent reported back/i)).toBeVisible({ timeout: 30_000 });
    await expect(main.getByText(/Sub-agent finished/)).toBeVisible();

    await main.getByRole("button", { name: /^Sub-agent\s/ }).first().click();
    await expect(main.locator("h1")).toHaveText("summarize the repo layout");
    await expect(main.getByText("Simulated reply: summarize the repo layout")).toBeVisible();
    await main.getByRole("button", { name: /delegate summarize/ }).click();
    await expect(main.locator("h1")).toHaveText("/delegate summarize the repo layout");
  });

  test("A2UI surfaces render interactively and send the user's action back to the agent", async ({ page }, testInfo) => {
    await signInAs(page, `e2e-a2ui-${testInfo.project.name}`);
    const main = page.locator('main[aria-label="Thread"]');
    await send(page, "/ui");
    const surface = main.locator('[data-a2ui-surface="deploy"]');
    await expect(surface).toBeVisible({ timeout: 20_000 });
    await expect(surface.getByText("Deploy preview")).toBeVisible();
    await expect(main.getByText('"surfaceUpdate"')).toHaveCount(0);

    await surface.getByRole("button", { name: "Production" }).click();
    await surface.getByLabel("Release notes").fill("ship it");
    await surface.getByRole("button", { name: /^Deploy/ }).click();
    await expect(main.getByText(/Received your choice/)).toBeVisible({ timeout: 20_000 });
    await expect(main.getByText(/"name":"deploy"/)).toBeVisible();
    await expect(main.getByText(/"notes":"ship it"/)).toBeVisible();
  });

  test("a failed run shows its error inline, the thread keeps flowing, and dismissal sticks", async ({ page }, testInfo) => {
    await signInAs(page, `e2e-errors-${testInfo.project.name}`);
    const main = page.locator('main[aria-label="Thread"]');
    await send(page, "/fail");
    const error = main.locator("[data-feed-error]");
    await expect(error).toBeVisible({ timeout: 20_000 });
    await expect(error).toContainText("Simulated model failure");

    await send(page, "after the failure");
    await expect(main.getByText("Simulated reply: after the failure")).toBeVisible({ timeout: 20_000 });
    // Chronological: the error sits between the failed turn and the next one.
    const errorBox = (await error.boundingBox())!;
    const replyBox = (await main.getByText("Simulated reply: after the failure").boundingBox())!;
    expect(errorBox.y).toBeLessThan(replyBox.y);

    await main.getByRole("button", { name: "Dismiss error" }).click();
    await expect(error).toHaveCount(0);
    await page.reload();
    await expect(main.getByText("Simulated reply: after the failure")).toBeVisible({ timeout: 20_000 });
    await expect(main.locator("[data-feed-error]")).toHaveCount(0);
  });
});
