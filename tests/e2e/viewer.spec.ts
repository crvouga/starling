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

/** The Resources pane: a tab strip whose first tab is the list of the thread's resources. */
function paneOf(page: Page) {
  const pane = page.locator('aside[aria-label="Resources"]');
  return {
    pane,
    tabs: pane.getByRole("tablist", { name: "Resource tabs" }).getByRole("tab"),
    indexTab: pane.getByRole("tab", { name: /^Resources/ }),
    link: (name: RegExp) => pane.getByRole("link", { name }).first(),
    /** The tab in front: a resource's name, or `INDEX` for the list. */
    showing: (title: string | RegExp) => expect(pane.getByRole("tab", { selected: true })).toHaveAccessibleName(title),
  };
}

const INDEX = /^Resources/;
const WORKSPACE = /Workspace/;
const PULL = /octo\/app#7/;

test.describe("Resources pane (desktop)", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium", "the mobile pane has its own test below");
  });

  test("the pane is only tabs: the list first, then a tab per resource, driven like a browser", async ({ page, context }, testInfo) => {
    await threadWithResources(page, `e2e-viewer-tabs-${testInfo.project.name}`);
    const main = page.locator('main[aria-label="Thread"]');
    const { pane, tabs, indexTab, link, showing } = paneOf(page);

    // Nothing but a tab strip: the list of resources is its first tab. No sections, no second pane.
    await showing(INDEX);
    await expect(tabs).toHaveCount(1);
    await expect(pane.getByRole("list", { name: "Associated resources" }).getByRole("link")).toHaveCount(2);
    await expect(pane.getByText(/^(Attention|Settled)$/)).toHaveCount(0);
    await expect(page.locator('[data-zone="viewer"]')).toHaveCount(0);
    const listWidth = (await pane.boundingBox())!.width;

    // Click: the resource opens in a tab of its own, and the pane takes the room a page needs.
    await link(WORKSPACE).click();
    await showing("Workspace");
    await expect(tabs).toHaveCount(2);
    const frame = page.frameLocator('iframe[title="Workspace"]');
    await expect(frame.getByText("Resource ID:")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('iframe[title="Workspace"]')).toHaveAttribute("sandbox", /allow-same-origin/);
    await expect.poll(async () => (await pane.boundingBox())!.width).toBeGreaterThan(listWidth + 100);
    await expect(main).toBeVisible();

    // ⌥T (⌘T where the browser allows it): back to the list, keyboard on it; the pane is a sidebar again.
    await page.keyboard.press("Alt+t");
    await showing(INDEX);
    await expect(pane.locator("[data-kb-item]:focus")).toHaveCount(1);
    await expect.poll(async () => Math.abs((await pane.boundingBox())!.width - listWidth)).toBeLessThan(2);

    // ⌘/Ctrl-click: a background tab. Nothing leaves the app, and the list stays in front.
    await link(PULL).click({ modifiers: ["ControlOrMeta"] });
    await expect(tabs).toHaveCount(3);
    await showing(INDEX);
    expect(context.pages()).toHaveLength(1);

    // Next / previous tab, and ⌘1…⌘9 (⌘1 is the list).
    await page.keyboard.press("ControlOrMeta+Shift+BracketRight");
    await showing("Workspace");
    await page.keyboard.press("ControlOrMeta+Shift+BracketRight");
    await showing(PR);
    await expect(pane.getByRole("heading", { name: PR })).toBeVisible();
    await page.keyboard.press("ControlOrMeta+Shift+BracketLeft");
    await showing("Workspace");
    await page.keyboard.press("ControlOrMeta+9");
    await showing(PR);
    await page.keyboard.press("ControlOrMeta+1");
    await showing(INDEX);

    // A resource that a tab already shows is never opened twice.
    await link(WORKSPACE).click();
    await showing("Workspace");
    await expect(tabs).toHaveCount(3);

    // Close tab (the browser's own ⌘W never reaches a page in a browser tab, so ⌥W does the same),
    // then reopen the closed tab. The list is the one tab that never closes.
    await page.keyboard.press("Alt+w");
    await expect(tabs).toHaveCount(2);
    await showing(PR);
    await page.keyboard.press("ControlOrMeta+w");
    await expect(tabs).toHaveCount(1);
    await showing(INDEX);
    await page.keyboard.press("Alt+Shift+t");
    await expect(tabs).toHaveCount(2);
    await showing(PR);
    await pane.getByRole("button", { name: `Close ${PR}` }).click();
    await expect(tabs).toHaveCount(1);
    await showing(INDEX);

    // A tab has a history: a resource clicked in the conversation loads in the tab in front, and
    // Back and Forward move through it.
    await link(WORKSPACE).click();
    await showing("Workspace");
    await send(page, "Have a look at @repo:octo/app please");
    const chip = main.getByRole("link", { name: /^octo\/app Linked/ }).first();
    await expect(chip).toBeVisible({ timeout: 20_000 });
    await chip.click();
    await showing("octo/app");
    await expect(tabs).toHaveCount(2);
    await page.keyboard.press("ControlOrMeta+BracketLeft");
    await showing("Workspace");
    await expect(frame.getByText("Resource ID:")).toBeVisible();
    await page.keyboard.press("ControlOrMeta+BracketRight");
    await showing("octo/app");
    // The rest of a browser's toolbar is one menu on the tab.
    await pane.getByRole("button", { name: "Tab actions for octo/app" }).click();
    const tabMenu = page.getByRole("menu");
    for (const name of [/^Back/, /^Forward/, /^Reload/, /^New PR/, /^View on GitHub/, /^Close tab/, /^Reopen closed tab/]) {
      await expect(tabMenu.getByRole("menuitem", { name }).first()).toBeVisible();
    }
    await tabMenu.getByRole("menuitem", { name: /^Back/ }).click();
    await showing("Workspace");

    // Resizable: drag or arrow keys; double-click returns to an even split.
    const handle = page.getByRole("separator", { name: "Resize resources sidebar" });
    const before = (await pane.boundingBox())!.width;
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(box.x - 120, box.y + 200, { steps: 6 });
    await page.mouse.up();
    // Grows until the conversation reaches its minimum width (360px).
    await expect.poll(async () => (await pane.boundingBox())!.width).toBeGreaterThan(before + 40);
    expect((await main.boundingBox())!.width).toBeGreaterThanOrEqual(356);
    await handle.focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(async () => (await handle.getAttribute("aria-valuenow")) !== null).toBe(true);
    await handle.dblclick();
    await expect.poll(async () => Math.abs((await pane.boundingBox())!.width - before)).toBeLessThan(4);

    // Closing the pane keeps its tabs.
    await pane.getByRole("button", { name: "Close resources pane" }).click();
    await expect(pane).toHaveCount(0);
    await main.locator("header").getByRole("button", { name: "Toggle resources pane" }).click();
    await showing("Workspace");
    await expect(tabs).toHaveCount(2);

    // Tabs survive a reload, like a browser restoring its session.
    await page.reload();
    await showing("Workspace");
    await expect(tabs).toHaveCount(2);
    await page.keyboard.press("ControlOrMeta+BracketRight");
    await showing("octo/app");

    // Closing the last resource tab leaves the list.
    await pane.getByRole("button", { name: "Close octo/app" }).click();
    await showing(INDEX);
    await expect(indexTab).toHaveAttribute("aria-selected", "true");
    await expect(link(PULL)).toBeVisible();
  });

  test("resources carry quick actions: on their page, in their menu, from the keyboard and the palette", async ({ page }, testInfo) => {
    await threadWithResources(page, `e2e-viewer-actions-${testInfo.project.name}`);
    const main = page.locator('main[aria-label="Thread"]');
    const composer = page.getByLabel("Message composer");
    const { pane, indexTab, link, showing } = paneOf(page);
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
    await link(PULL).click();
    await showing(PR);
    const quick = pane.getByRole("group", { name: "Quick actions" });
    for (const name of ["Merge", "Resolve", "Babysit", "Stack PR…", "View on GitHub"]) {
      await expect(quick.getByRole("button", { name, exact: true })).toBeVisible();
    }

    // View: the real page, in a real browser tab.
    await quick.getByRole("button", { name: "View on GitHub", exact: true }).click();
    expect(await opened()).toEqual(["https://github.com/octo/app/pull/7"]);

    // Babysit: an instruction sent into the thread, where the work happens.
    await quick.getByRole("button", { name: "Babysit", exact: true }).click();
    await expect(pane.getByRole("status")).toHaveText("Sent to the thread");
    await expect(main.getByText(/until it is merged/).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible({ timeout: 20_000 });

    // Stack PR…: the instruction ends where your own words belong, so it lands in the composer.
    await quick.getByRole("button", { name: "Stack PR…", exact: true }).click();
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue(/^Stack a new pull request on top of @pr:octo\/app#7 /);
    await composer.fill("");

    // The same list is the resource's context menu in the list, with a hotkey per action.
    await indexTab.click();
    await link(PULL).click({ button: "right" });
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
    const repo = link(/^octo\/app Linked/);
    await expect(repo).toBeVisible({ timeout: 20_000 });
    await repo.click();
    await showing("octo/app");
    for (const name of ["New PR", "New issue…", "View on GitHub"]) {
      await expect(quick.getByRole("button", { name, exact: true })).toBeVisible();
    }
    await expect(quick.getByRole("button", { name: "Merge", exact: true })).toHaveCount(0);
  });
});

test.describe("Resources pane (mobile)", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-iphone", "desktop is covered above");
  });

  test("the drawer holds the same tabs and hands the conversation back", async ({ page }, testInfo) => {
    await threadWithResources(page, `e2e-viewer-${testInfo.project.name}`);
    const toggle = page.locator('main[aria-label="Thread"] header').getByRole("button", { name: "Toggle resources pane" });
    const { pane, tabs, indexTab, link, showing } = paneOf(page);

    await toggle.click();
    await showing(INDEX);
    await link(PULL).click();
    await showing(PR);
    await expect(pane.getByRole("group", { name: "Quick actions" }).getByRole("button", { name: "Babysit", exact: true })).toBeVisible();

    // The list is always the first tab.
    await indexTab.click();
    await link(WORKSPACE).click();
    await showing("Workspace");
    await expect(tabs).toHaveCount(3);
    await expect(page.frameLocator('iframe[title="Workspace"]').getByText("Resource ID:")).toBeVisible({ timeout: 10_000 });

    // No horizontal scrolling, and the conversation is one tap away.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await pane.getByRole("button", { name: "Close resources pane" }).click();
    await expect(pane).toBeHidden();
    await expect(page.getByLabel("Message composer")).toBeVisible();
  });
});
