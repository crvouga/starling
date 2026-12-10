import { expect, test, type Page } from "@playwright/test";

const PR = "octo/app#7";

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

/** A thread with a Workspace (a page the viewer can frame) and a pull request (a site it cannot). */
async function threadWithResources(page: Page, login: string) {
  await signInAs(page, login);
  const main = page.locator('main[aria-label="Thread"]');
  await send(page, "/exec echo viewer-resource");
  await expect(main.getByText(/viewer-resource/).first()).toBeVisible({ timeout: 30_000 });
  await send(page, `/pr ${PR}`);
  await expect(main.getByText(/Command finished/).nth(1)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible({ timeout: 20_000 });
}

function viewerOf(page: Page) {
  const viewer = page.locator('section[data-zone="viewer"]');
  return {
    viewer,
    tabs: viewer.getByRole("tablist", { name: "Viewer tabs" }).getByRole("tab"),
    tab: (name: string) => viewer.getByRole("tab", { name, exact: true }),
    showing: (title: string) => expect(viewer).toHaveAttribute("aria-label", `Viewer: ${title}`),
  };
}

test.describe("Resource Viewer (desktop)", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium", "the mobile viewer has its own test below");
  });

  test("tabs, history and the Resources index work like a browser, from the keyboard too", async ({ page, context }, testInfo) => {
    await threadWithResources(page, `e2e-viewer-tabs-${testInfo.project.name}`);
    const main = page.locator('main[aria-label="Thread"]');
    const resources = page.locator('aside[aria-label="Resources"]');
    const workspace = resources.getByRole("link", { name: /Workspace/ }).first();
    const pr = resources.getByRole("link", { name: /octo\/app#7/ }).first();
    const { viewer, tabs, tab, showing } = viewerOf(page);

    // Plain click: the resource loads in a viewer tab beside the conversation.
    await workspace.click();
    await showing("Workspace");
    await expect(tabs).toHaveCount(1);
    const frame = page.frameLocator('iframe[title="Workspace"]');
    await expect(frame.getByText("Resource ID:")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('iframe[title="Workspace"]')).toHaveAttribute("sandbox", /allow-same-origin/);
    await expect(main).toBeVisible();

    // ⌘/Ctrl-click: a background tab in the viewer. Nothing leaves the app.
    await pr.click({ modifiers: ["ControlOrMeta"] });
    await expect(tabs).toHaveCount(2);
    await expect(tab("Workspace")).toHaveAttribute("aria-selected", "true");
    expect(context.pages()).toHaveLength(1);

    // Next / previous tab, and ⌘1…⌘9.
    await page.keyboard.press("ControlOrMeta+Shift+BracketRight");
    await showing(PR);
    await expect(viewer.getByRole("heading", { name: PR })).toBeVisible();
    await page.keyboard.press("ControlOrMeta+Shift+BracketLeft");
    await showing("Workspace");
    await page.keyboard.press("ControlOrMeta+9");
    await showing(PR);
    await page.keyboard.press("ControlOrMeta+1");
    await showing("Workspace");

    // A resource that a tab already shows is never opened twice.
    await pr.click();
    await showing(PR);
    await expect(tabs).toHaveCount(2);

    // New tab: the Resources index, search focused; Enter goes to the best match.
    await page.keyboard.press("Alt+t");
    await showing("Resources");
    await expect(tabs).toHaveCount(3);
    const search = viewer.getByLabel("Search resources");
    await expect(search).toBeFocused();
    await search.fill("workspace");
    await expect(viewer.locator("[data-resource-id]")).toHaveCount(1);
    await search.press("Enter");
    await showing("Workspace");
    await expect(tabs).toHaveCount(3);

    // Close tab (the browser's own ⌘W never reaches a page in a browser tab, so ⌥W does the same),
    // then reopen the closed tab.
    await page.keyboard.press("ControlOrMeta+9");
    await showing("Resources");
    await page.keyboard.press("Alt+w");
    await expect(tabs).toHaveCount(2);
    await showing(PR);
    await page.keyboard.press("ControlOrMeta+w");
    await expect(tabs).toHaveCount(1);
    await showing("Workspace");
    await page.keyboard.press("Alt+Shift+t");
    await expect(tabs).toHaveCount(2);
    await showing(PR);
    await viewer.getByRole("button", { name: `Close ${PR}` }).click();
    await expect(tabs).toHaveCount(1);

    // One tab has a history: a plain click navigates it, Back and Forward move through it.
    await pr.click();
    await showing(PR);
    await expect(tabs).toHaveCount(1);
    await page.keyboard.press("ControlOrMeta+BracketLeft");
    await showing("Workspace");
    await expect(frame.getByText("Resource ID:")).toBeVisible();
    await page.keyboard.press("ControlOrMeta+BracketRight");
    await showing(PR);
    await viewer.getByRole("button", { name: "All resources" }).click();
    await showing("Resources");
    await viewer.getByRole("button", { name: "Back", exact: true }).click();
    await showing(PR);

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
    await handle.dblclick();
    await expect.poll(async () => Math.abs((await viewer.boundingBox())!.width - before)).toBeLessThan(4);

    // Hiding the viewer keeps its tabs; the Resources pane brings it back.
    await viewer.getByRole("button", { name: "Hide viewer" }).click();
    await expect(viewer).toHaveCount(0);
    await resources.getByRole("button", { name: "Show resource viewer" }).click();
    await showing(PR);
    await page.keyboard.press("ControlOrMeta+j");
    await expect(viewer).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+j");
    await showing(PR);

    // Tabs survive a reload, like a browser restoring its session.
    await page.reload();
    await showing(PR);
    await expect(tabs).toHaveCount(1);
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await showing("Workspace");

    // Closing the last tab closes the viewer.
    await viewer.getByRole("button", { name: "Close Workspace" }).click();
    await expect(viewer).toHaveCount(0);
    await expect(page.getByLabel("Message composer")).toBeVisible();
  });

  test("resources carry quick actions: on their page, in their menu, from the keyboard and the palette", async ({ page }, testInfo) => {
    await threadWithResources(page, `e2e-viewer-actions-${testInfo.project.name}`);
    const main = page.locator('main[aria-label="Thread"]');
    const resources = page.locator('aside[aria-label="Resources"]');
    const pr = resources.getByRole("link", { name: /octo\/app#7/ }).first();
    const composer = page.getByLabel("Message composer");
    const { viewer, showing } = viewerOf(page);
    await page.evaluate(() => {
      const opened: string[] = [];
      (window as unknown as { opened: string[] }).opened = opened;
      window.open = (url) => {
        opened.push(String(url));
        return null;
      };
    });
    const opened = () => page.evaluate(() => (window as unknown as { opened: string[] }).opened);

    // GitHub cannot be framed, so the tab shows the pull request itself with what you can do to it.
    await pr.click();
    await showing(PR);
    const quick = viewer.getByRole("group", { name: "Quick actions" });
    for (const name of ["Merge", "Resolve", "Babysit", "Stack PR…", "View on GitHub"]) {
      await expect(quick.getByRole("button", { name, exact: true })).toBeVisible();
    }

    // View: the real page, in a real browser tab.
    await quick.getByRole("button", { name: "View on GitHub", exact: true }).click();
    expect(await opened()).toEqual(["https://github.com/octo/app/pull/7"]);

    // Babysit: an instruction sent into the thread, where the work happens.
    await quick.getByRole("button", { name: "Babysit", exact: true }).click();
    await expect(viewer.getByRole("status")).toHaveText("Sent to the thread");
    await expect(main.getByText(/until it is merged/).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible({ timeout: 20_000 });

    // Stack PR…: the instruction ends where your own words belong, so it lands in the composer.
    await quick.getByRole("button", { name: "Stack PR…", exact: true }).click();
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue(/^Stack a new pull request on top of @pr:octo\/app#7 /);
    await composer.fill("");

    // The same list is the resource's context menu, with a hotkey per action.
    await pr.click({ button: "right" });
    const menu = page.getByRole("menu");
    for (const name of [/^Open/, /^Merge/, /^Resolve/, /^Babysit/, /^Stack PR…/, /^View on GitHub/, /^Copy link/, /^Remove from thread/]) {
      await expect(menu.getByRole("menuitem", { name }).first()).toBeVisible();
    }
    await page.keyboard.press("v");
    await expect(menu).toHaveCount(0);
    expect(await opened()).toHaveLength(2);

    // …and a Command Palette search away.
    await page.keyboard.press("ControlOrMeta+k");
    const paletteInput = page.getByRole("textbox", { name: "Command palette search" });
    await paletteInput.fill("babysit");
    const results = page.getByRole("listbox", { name: "Command palette results" });
    await expect(results.getByRole("option", { name: /Babysit octo\/app#7/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(paletteInput).toBeHidden();

    // A repository has its own: New PR, New issue…, View.
    await send(page, "Have a look at @repo:octo/app please");
    const repo = resources.getByRole("link", { name: /^octo\/app Linked/ }).first();
    await expect(repo).toBeVisible({ timeout: 20_000 });
    await repo.click();
    await showing("octo/app");
    for (const name of ["New PR", "New issue…", "View on GitHub"]) {
      await expect(quick.getByRole("button", { name, exact: true })).toBeVisible();
    }
    await expect(quick.getByRole("button", { name: "Merge", exact: true })).toHaveCount(0);
  });
});

test.describe("Resource Viewer (mobile)", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-iphone", "desktop is covered above");
  });

  test("the viewer takes the screen, keeps its tabs, and hands the conversation back", async ({ page }, testInfo) => {
    await threadWithResources(page, `e2e-viewer-${testInfo.project.name}`);
    const resources = page.locator('aside[aria-label="Resources"]');
    const toggle = page.locator('main[aria-label="Thread"] header').getByRole("button", { name: "Toggle resources pane" });
    const { viewer, tabs, showing } = viewerOf(page);

    await toggle.click();
    await resources.getByRole("link", { name: /octo\/app#7/ }).first().click();
    await showing(PR);
    await expect(viewer.getByRole("group", { name: "Quick actions" }).getByRole("button", { name: "Babysit", exact: true })).toBeVisible();

    // New tab: the index of everything the thread involves.
    await viewer.getByRole("button", { name: "New tab" }).click();
    await showing("Resources");
    await viewer.locator("[data-resource-id]").filter({ hasText: "Workspace" }).first().click();
    await showing("Workspace");
    await expect(tabs).toHaveCount(2);
    await expect(page.frameLocator('iframe[title="Workspace"]').getByText("Resource ID:")).toBeVisible({ timeout: 10_000 });

    // No horizontal scrolling, and the conversation is one tap away.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await viewer.getByRole("button", { name: "Hide viewer" }).click();
    await expect(viewer).toHaveCount(0);
    await expect(page.getByLabel("Message composer")).toBeVisible();
  });
});
