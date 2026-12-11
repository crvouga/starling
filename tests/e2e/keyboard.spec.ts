import { expect, test, type Page } from "@playwright/test";

/**
 * Keyboard-first IDE behaviour: hold-to-reveal hints, cheat sheet, pane focus, list navigation,
 * thread switching, and right-click / keyboard context menus. Desktop only (shortcuts are a desktop affordance).
 */
async function signIn(page: Page) {
  // The dev server keeps all state in memory and is shared by every test, and a fresh user has no
  // threads, so each test signs in as its own user and creates a few threads to navigate between.
  // Local login truncates at 40 characters; keep the unique part inside that limit.
  const login = `kb-${Date.now()}-${test.info().title.replace(/[^a-z0-9]+/gi, "-").toLowerCase().slice(0, 20)}`;
  const res = await page.request.post("/auth/local", { data: { login } });
  expect(res.ok()).toBe(true);
  const userSocket = page.waitForEvent("websocket", (ws) => ws.url().includes("/api/sync/user/ws"));
  await page.goto("/");
  await userSocket;
  const composer = page.getByLabel("Message composer");
  await expect(composer).toBeVisible();

  const title = page.locator('main[aria-label="Thread"] h1');
  const sendButton = page.getByRole("button", { name: "Send", exact: true });
  const names = ["Alpha thread", "Beta thread", "Gamma thread"];
  for (const [i, name] of names.entries()) {
    if (i > 0) {
      await page.locator('aside[aria-label="Threads"]').getByRole("button", { name: "New thread" }).click();
      await expect(title).toHaveText("New thread");
    }
    await composer.fill(name);
    await sendButton.click();
    await expect(title).toHaveText(name);
    // The Send button can still be visible before the run's first patch. Wait for the
    // reply as well, so background completions cannot reorder rows during keyboard checks.
    await expect(page.getByRole("log", { name: "Conversation" })).toContainText(`Simulated reply: ${name}`);
    await expect(sendButton).toBeVisible({ timeout: 20_000 });
  }
  await expect(page.getByRole("region", { name: "Attention" }).locator("[data-thread-id]")).toHaveCount(3);
}

test.describe("Keyboard-first workspace (desktop)", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium", "keyboard shortcuts are desktop-only");
  });

  test("holding the modifier reveals shortcut hints and releasing hides them", async ({ page }) => {
    await signIn(page);
    const hints = page.getByTestId("shortcut-hints");
    await expect(hints).toHaveCount(0);

    await page.keyboard.down("Control");
    await expect(hints).toBeVisible();
    // New-thread, settings, usage, pane titles … all get a badge.
    await expect(hints.locator("kbd")).not.toHaveCount(0);
    await expect(hints).toContainText("CtrlShiftO"); // New thread: ⌘⇧O in a browser tab (⌘N never reaches the page)

    await page.keyboard.up("Control");
    await expect(hints).toHaveCount(0);

    // A real shortcut (Ctrl+K) must never leave hints stuck on screen.
    await page.keyboard.down("Control");
    await page.keyboard.press("k");
    await page.keyboard.up("Control");
    await expect(page.getByRole("textbox", { name: "Command palette search" })).toBeVisible();
    await expect(hints).toHaveCount(0);
  });

  test("IDE shortcuts work from inside the composer", async ({ page }) => {
    await signIn(page);
    const composer = page.getByLabel("Message composer");
    const threadsAside = page.locator('aside[aria-label="Threads"]');
    const resourcesAside = page.locator('aside[aria-label="Resources"]');
    await composer.click();

    // ⌘B / ⌘⌥B (Ctrl elsewhere) toggle the sidebars, like VS Code.
    await page.keyboard.press("Control+b");
    await expect(threadsAside).toBeHidden();
    await page.keyboard.press("Control+b");
    await expect(threadsAside).toBeVisible();
    await page.keyboard.press("Control+Alt+b");
    await expect(resourcesAside).toBeHidden();
    await page.keyboard.press("Control+Alt+b");
    await expect(resourcesAside).toBeVisible();

    // ⌘⇧P opens the palette; ⌘, opens Settings; ⌘/ opens the cheat sheet.
    await composer.click();
    await page.keyboard.press("Control+Shift+p");
    await expect(page.getByRole("textbox", { name: "Command palette search" })).toBeVisible();
    await page.keyboard.press("Escape");
    await composer.click();
    await page.keyboard.press("Control+,");
    await expect(page.getByRole("dialog", { name: /Settings/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await composer.click();
    await page.keyboard.press("Control+/");
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    await page.keyboard.press("Escape");

    // ⌘⇧O starts a new thread (⌘N never reaches a page in a browser tab).
    await composer.click();
    await page.keyboard.press("Control+Shift+o");
    await expect(page.locator('main[aria-label="Thread"] h1')).toHaveText("New thread");
  });

  test("? opens the generated shortcut cheat sheet", async ({ page }) => {
    await signIn(page);
    // Leave the composer so bare keys are active.
    await page.getByLabel("Message composer").press("Escape");
    await page.keyboard.press("?");
    const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText("Focus Threads")).toBeVisible();
    await expect(sheet.getByText("Lists & menus")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
  });

  test("bare keys never fire while typing in the composer", async ({ page }) => {
    await signIn(page);
    const composer = page.getByLabel("Message composer");
    await composer.click();
    await composer.pressSequentially("g t c r ? [ ]");
    await expect(composer).toHaveValue("g t c r ? [ ]");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("R and the command palette regenerate the current thread title", async ({ page }) => {
    await signIn(page);
    const regenerate = page.getByRole("button", { name: "Regenerate title", exact: true });
    const nextRegeneration = () => page.waitForResponse((res) =>
      res.url().endsWith("/api/sync/mutate") && res.request().postDataJSON().name === "regenerateThreadTitle",
    );
    await page.getByLabel("Message composer").press("Escape");
    const keyboardResponse = nextRegeneration();
    await page.keyboard.press("r");
    expect((await keyboardResponse).ok()).toBe(true);
    await expect(regenerate).toBeEnabled();

    await page.keyboard.press("Control+k");
    await page.getByRole("textbox", { name: "Command palette search" }).fill("is:action regenerate");
    const paletteResponse = nextRegeneration();
    await page.getByRole("option", { name: /Regenerate title/ }).click();
    expect((await paletteResponse).ok()).toBe(true);
    await expect(regenerate).toBeEnabled();
  });

  test("⌘⇧E / ⌘L / ⌘⇧R and g-sequences move focus between panes", async ({ page }) => {
    await signIn(page);
    const threadsAside = page.locator('aside[aria-label="Threads"]');
    const resourcesAside = page.locator('aside[aria-label="Resources"]');
    const composer = page.getByLabel("Message composer");

    await page.keyboard.press("Control+Shift+e");
    await expect(threadsAside.locator(":focus")).toHaveCount(1);

    await page.keyboard.press("Control+Shift+r");
    await expect(resourcesAside.locator(":focus")).toHaveCount(1);

    await page.keyboard.press("Control+l");
    await expect(composer).toBeFocused();

    await composer.press("Escape");
    await expect(page.getByRole("log", { name: "Conversation" })).toBeFocused();

    await page.keyboard.press("g");
    await page.keyboard.press("t");
    await expect(threadsAside.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("g");
    await page.keyboard.press("r");
    await expect(resourcesAside.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("g");
    await page.keyboard.press("c");
    await expect(composer).toBeFocused();
  });

  test("threads list: J/K and arrows move focus, Enter opens and focuses the composer, roving Tab stop", async ({ page }) => {
    await signIn(page);
    const threadsAside = page.locator('aside[aria-label="Threads"]');
    const rows = threadsAside.locator("[data-thread-id]");
    await expect(rows.first()).toBeVisible();

    // Expand every section so there are several rows to walk through.
    for (const name of ["Working", "Snoozed", "Settled"]) {
      const toggle = threadsAside.getByRole("region", { name }).getByRole("button", { name: new RegExp(name) }).first();
      if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
    }
    const total = await rows.count();
    expect(total).toBeGreaterThan(1);

    // Only one item per pane is in the Tab order.
    await expect(threadsAside.locator('[data-kb-item][tabindex="0"]')).toHaveCount(1);

    await page.keyboard.press("Control+Shift+e");
    await expect(threadsAside.locator("[data-thread-id]:focus")).toHaveCount(1);
    const focusedId = await threadsAside.locator(":focus").getAttribute("data-thread-id");
    expect(focusedId).toBeTruthy();

    await page.keyboard.press("ArrowDown");
    const afterDown = await threadsAside.locator(":focus").evaluate((el) => el.getAttribute("data-thread-id") ?? el.getAttribute("data-section"));
    expect(afterDown).not.toBe(focusedId);
    await page.keyboard.press("k");
    const afterK = await threadsAside.locator(":focus").evaluate((el) => el.getAttribute("data-thread-id") ?? el.getAttribute("data-section"));
    expect(afterK).toBe(focusedId);

    // End jumps to the last item (possibly an empty section header); walk back up to a thread row.
    await page.keyboard.press("End");
    await expect(threadsAside.locator(":focus")).toHaveCount(1);
    for (let i = 0; i < 6; i++) {
      if (await threadsAside.locator("[data-thread-id]:focus").count()) break;
      await page.keyboard.press("ArrowUp");
    }
    const last = threadsAside.locator("[data-thread-id]:focus");
    const lastId = await last.getAttribute("data-thread-id");
    expect(lastId).toBeTruthy();
    const lastTitle = (await last.locator("span").first().innerText()).trim();

    await page.keyboard.press("Enter");
    await expect(page.locator('main[aria-label="Thread"] h1')).toHaveText(lastTitle);
    await expect(page.getByLabel("Message composer")).toBeFocused();
  });

  test("Alt+Up/Down and [ ] switch threads", async ({ page }) => {
    await signIn(page);
    const title = page.locator('main[aria-label="Thread"] h1');
    const first = (await title.innerText()).trim();

    // From inside the composer (typing context): modifier combos still work.
    await page.getByLabel("Message composer").click();
    await page.keyboard.press("Alt+ArrowDown");
    await expect(title).not.toHaveText(first);
    const second = (await title.innerText()).trim();

    await page.keyboard.press("Alt+ArrowUp");
    await expect(title).toHaveText(first);

    // Bare bracket keys work once focus leaves the composer.
    await page.getByLabel("Message composer").press("Escape");
    await page.keyboard.press("]");
    await expect(title).toHaveText(second);
    await page.keyboard.press("[");
    await expect(title).toHaveText(first);
  });

  test("right-click and keyboard open the thread context menu with hotkeys", async ({ page }) => {
    await signIn(page);
    const threadsAside = page.locator('aside[aria-label="Threads"]');
    const rowId = await threadsAside.locator("[data-thread-id]").first().getAttribute("data-thread-id");
    const row = threadsAside.locator(`[data-thread-id="${rowId}"]`);
    await row.click({ button: "right" });

    const menu = page.getByRole("menu", { name: "Thread actions" });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /Open thread/ })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /Settle thread/ })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /Snooze/ })).toBeVisible();

    // Arrow navigation + Escape returns focus to the row.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(row).toBeFocused();

    // `M` opens the same menu from the keyboard, → drills into Snooze, Esc steps back out.
    await page.keyboard.press("m");
    await expect(menu).toBeVisible();
    await menu.getByRole("menuitem", { name: /Snooze/ }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(menu.getByRole("menuitem", { name: "For 1 hour" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu.getByRole("menuitem", { name: /Settle thread/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  });

  test("snoozing from the keyboard moves the thread into Snoozed", async ({ page }) => {
    await signIn(page);
    const threadsAside = page.locator('aside[aria-label="Threads"]');
    const snoozedRegion = threadsAside.getByRole("region", { name: "Snoozed" });
    const before = Number((await snoozedRegion.getByRole("button", { name: /Snoozed/ }).first().innerText()).match(/\d+/)?.[0] ?? "0");

    await page.keyboard.press("Control+Shift+e");
    await expect(threadsAside.locator("[data-thread-id]:focus")).toHaveCount(1);
    await page.keyboard.press("s");
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem", { name: "For 1 hour" })).toBeVisible();
    await page.keyboard.press("1");
    await expect(menu).toBeHidden();

    await expect(async () => {
      const text = await snoozedRegion.getByRole("button", { name: /Snoozed/ }).first().innerText();
      expect(Number(text.match(/\d+/)?.[0] ?? "0")).toBe(before + 1);
    }).toPass({ timeout: 10_000 });
  });

  test("resources pane: add menu is keyboard operable and attaches a service without sending a message", async ({ page }) => {
    await signIn(page);
    const resourcesAside = page.locator('aside[aria-label="Resources"]');
    await page.keyboard.press("Control+Shift+r");
    await expect(resourcesAside.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("a");
    const menu = page.getByRole("menu", { name: /Add resource/i });
    await expect(menu).toBeVisible();
    await page.keyboard.press("e");
    await expect(menu).toBeHidden();
    const service = resourcesAside.getByRole("textbox", { name: "Service emulator" });
    await expect(service).toBeFocused();
    await service.fill("postgres");
    await service.press("Enter");
    await expect(resourcesAside.getByRole("link", { name: /postgres/ })).toBeVisible();
    await expect(page.getByLabel("Message composer")).toHaveValue("");
    await expect(resourcesAside).toBeVisible();
  });

  test("palette lists shortcut labels for commands and runs focus commands", async ({ page }) => {
    await signIn(page);
    // ⌘K / Ctrl+K opens the palette even from inside the composer; P does too once focus leaves it.
    await page.getByLabel("Message composer").press("Control+k");
    const input = page.getByRole("textbox", { name: "Command palette search" });
    await input.fill("is:action focus");
    const results = page.getByRole("listbox", { name: "Command palette results" });
    const focusThreads = results.getByRole("option", { name: /Focus Threads/ });
    await expect(focusThreads).toBeVisible();
    await expect(focusThreads).toContainText(/Ctrl\+Shift\+E|⇧⌘E/);
    await focusThreads.click();
    await expect(page.locator('aside[aria-label="Threads"]').locator(":focus")).toHaveCount(1);
  });

  test("Zen mode hides both sidebars and restores them", async ({ page }) => {
    await signIn(page);
    const threadsAside = page.locator('aside[aria-label="Threads"]');
    const resourcesAside = page.locator('aside[aria-label="Resources"]');
    await expect(threadsAside).toBeVisible();
    await expect(resourcesAside).toBeVisible();
    await page.keyboard.press("Control+\\");
    await expect(threadsAside).toBeHidden();
    await expect(resourcesAside).toBeHidden();
    await page.keyboard.press("Control+\\");
    await expect(threadsAside).toBeVisible();
    await expect(resourcesAside).toBeVisible();
  });
});
