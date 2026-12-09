import { expect, test, type Page } from "@playwright/test";

const SEEDED_LARK_TITLE = "Verify Lark Goods checkout across Postgres, S3, Stripe, and Resend";

/**
 * Verifies the mandatory blocking sign-in modal appears while unauthenticated,
 * cannot be dismissed with Escape, and signs in via Localhost Dev Mode.
 */
async function signInViaBlockingModal(page: Page) {
  await page.goto("/");

  const loginDialog = page.getByRole("dialog");
  await expect(loginDialog).toBeVisible();
  await expect(loginDialog.getByRole("heading", { name: "Sign in to continue" })).toBeVisible();
  await expect(
    loginDialog.getByText(/GitHub is the only way to sign in to Starling/i),
  ).toBeVisible();

  // Pressing Escape MUST NOT dismiss the mandatory login gate
  await page.keyboard.press("Escape");
  await expect(loginDialog).toBeVisible();
  await expect(loginDialog.getByRole("heading", { name: "Sign in to continue" })).toBeVisible();

  // Clicking Localhost Dev Mode signs in cleanly and dismisses the modal
  const loginBtn = loginDialog.getByRole("button", { name: /Continue in Localhost Dev Mode/i });
  await expect(loginBtn).toBeVisible();
  await loginBtn.click();
  await expect(loginDialog).toBeHidden();

  await expect(page.getByLabel("Message composer")).toBeVisible();
}

test.describe("Starling Thread-First IDE (Canonical Desktop 1440×900 & Mobile 390×844)", () => {
  test("enforces blocking login modal, 3-pane desktop / symmetric mobile sidebars, destination-first resources, and @mention insertion", async ({
    page,
    isMobile,
  }) => {
    await signInViaBlockingModal(page);

    const topBar = page.locator('header[aria-label="Workspace"]');
    const mainPane = page.locator('main[aria-label="Thread"]');
    const centerHeader = mainPane.locator("> header");
    const composer = page.getByLabel("Message composer");
    const threadsAside = page.locator('aside[aria-label="Threads"]');
    const resourcesAside = page.locator('aside[aria-label="Resources"]');

    // Wait for local SQLite WASM snapshot hydration to auto-select a thread
    await expect(mainPane.locator("h1")).not.toHaveText("New thread", { timeout: 15_000 });

    // Global top bar: Bird logo + Starling left; Command Palette (⌘K), theme toggle, Settings right; ZERO sidebar toggles
    await expect(topBar.locator("svg").first()).toBeVisible();
    await expect(topBar.getByText("Starling", { exact: true })).toBeVisible();
    const paletteBtn = topBar.getByRole("button", { name: "Open command palette" });
    const themeBtn = topBar.getByRole("button", { name: /Switch to (dark|light) mode/i });
    const settingsBtn = topBar.getByRole("button", { name: "Settings and usage" });
    await expect(paletteBtn).toBeVisible();
    await expect(paletteBtn).toContainText(/(⌘K|CtrlK)/);
    await expect(themeBtn).toBeVisible();
    await expect(settingsBtn).toBeVisible();
    await expect(topBar.getByRole("button", { name: /threads|resources/i })).toHaveCount(0);

    const brandBox = (await topBar.getByText("Starling", { exact: true }).boundingBox())!;
    const paletteBox = (await paletteBtn.boundingBox())!;
    expect(brandBox.x).toBeLessThan(paletteBox.x);

    // Center Thread header: Threads toggle on the left, Resources toggle on the right, NO horizontal resource bar underneath
    const threadsToggle = centerHeader.getByRole("button", { name: "Toggle threads sidebar" });
    const resourcesToggle = centerHeader.getByRole("button", { name: "Toggle resources pane" });
    await expect(threadsToggle).toBeVisible();
    await expect(resourcesToggle).toBeVisible();
    const threadsToggleBox = (await threadsToggle.boundingBox())!;
    const resourcesToggleBox = (await resourcesToggle.boundingBox())!;
    expect(threadsToggleBox.x).toBeLessThan(resourcesToggleBox.x);

    // Strictly 3 direct children in <main>: <header>, scrollable timeline, floating composer (NO horizontal resource strip!)
    await expect(mainPane.locator("> *")).toHaveCount(3);
    await expect(mainPane.locator("header")).toHaveCount(1);

    // Ultra-minimal composer: NO legacy attach/model/effort pickers
    await expect(page.getByRole("button", { name: "Attach resource" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Select model" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Select reasoning effort" })).toHaveCount(0);

    // ZERO embedded <iframe> viewers anywhere in the IDE
    await expect(page.locator("iframe")).toHaveCount(0);

    if (!isMobile) {
      // -------- Desktop 3-Pane Minimal Layout (1440×900) --------
      await expect(threadsAside).toBeVisible();
      await expect(resourcesAside).toBeVisible();
      await expect(threadsAside.getByText("Threads", { exact: true }).first()).toBeVisible();
      await expect(resourcesAside.getByText("Resources", { exact: true }).first()).toBeVisible();

      // Aligned sub-headers across Threads, Thread, and Resources panes
      const threadsBox = (await threadsAside.boundingBox())!;
      const centerHeaderBox = (await centerHeader.boundingBox())!;
      const resourcesBox = (await resourcesAside.boundingBox())!;
      expect(Math.abs(threadsBox.y - centerHeaderBox.y)).toBeLessThanOrEqual(2);
      expect(Math.abs(threadsBox.y - resourcesBox.y)).toBeLessThanOrEqual(2);

      // Left Threads sidebar: Attention expanded at top; Working, Snoozed, Settled collapsed at bottom
      const nav = threadsAside.getByRole("navigation", { name: "Thread sections" });
      const attentionToggle = nav
        .getByRole("region", { name: "Attention" })
        .getByRole("button", { name: /Attention/i })
        .first();
      const workingToggle = nav
        .getByRole("region", { name: "Working" })
        .getByRole("button", { name: /Working/i })
        .first();
      const snoozedToggle = nav
        .getByRole("region", { name: "Snoozed" })
        .getByRole("button", { name: /Snoozed/i })
        .first();
      const settledToggle = nav
        .getByRole("region", { name: "Settled" })
        .getByRole("button", { name: /Settled/i })
        .first();

      await expect(attentionToggle).toHaveAttribute("aria-expanded", "true");
      await expect(workingToggle).toHaveAttribute("aria-expanded", "false");
      await expect(snoozedToggle).toHaveAttribute("aria-expanded", "false");
      await expect(settledToggle).toHaveAttribute("aria-expanded", "false");

      const attnBox = (await attentionToggle.boundingBox())!;
      const workBox = (await workingToggle.boundingBox())!;
      const snoozeBox = (await snoozedToggle.boundingBox())!;
      const settleBox = (await settledToggle.boundingBox())!;
      expect(attnBox.y).toBeLessThan(workBox.y);
      expect(workBox.y).toBeLessThan(snoozeBox.y);
      expect(snoozeBox.y).toBeLessThan(settleBox.y);

      // Right Resources sidebar: symmetric 3 sections (Attention expanded at top; Working & Settled neutral & collapsed at bottom; NO Agent Actions footer)
      await expect(resourcesAside.getByText(/Agent Actions/i)).toHaveCount(0);
      const resNav = resourcesAside.getByRole("navigation", { name: "Resource sections" });
      const resAttentionToggle = resNav
        .getByRole("region", { name: "Attention" })
        .getByRole("button", { name: /Attention/i })
        .first();
      const resWorkingToggle = resNav
        .getByRole("region", { name: "Working" })
        .getByRole("button", { name: /Working/i })
        .first();
      const resSettledToggle = resNav
        .getByRole("region", { name: "Settled" })
        .getByRole("button", { name: /Settled/i })
        .first();

      await expect(resAttentionToggle).toHaveAttribute("aria-expanded", "true");
      await expect(resWorkingToggle).toHaveAttribute("aria-expanded", "false");
      await expect(resSettledToggle).toHaveAttribute("aria-expanded", "false");

      const resAttnBox = (await resAttentionToggle.boundingBox())!;
      const resWorkBox = (await resWorkingToggle.boundingBox())!;
      const resSettleBox = (await resSettledToggle.boundingBox())!;
      expect(resAttnBox.y).toBeLessThan(resWorkBox.y);
      expect(resWorkBox.y).toBeLessThan(resSettleBox.y);

      // Blocking PR needing review lives in Attention (expanded by default)
      await expect(
        resNav.getByRole("region", { name: "Attention" }).getByText("crvouga/lark-goods#1"),
      ).toBeVisible();

      // Expand Settled section to verify destination-first external links & Emulator wording
      await resSettledToggle.click();
      await expect(resSettledToggle).toHaveAttribute("aria-expanded", "true");
      await expect(resourcesAside.getByText("Emulator (4 services)")).toBeVisible();
      await expect(resourcesAside).not.toContainText(/Mockingbird/i);
      await expect(resourcesAside.getByText("Lark Goods Preview :3000")).toBeVisible();

      // Every resource row opens in a new browser tab (<a target="_blank">) — ZERO iframes!
      const resourceRows = resourcesAside.locator('ul[aria-label="Associated resources"] > li');
      const rowCount = await resourceRows.count();
      expect(rowCount).toBeGreaterThanOrEqual(3);
      const blankLinks = resourcesAside.locator(
        'ul[aria-label="Associated resources"] > li > a[target="_blank"]',
      );
      await expect(blankLinks).toHaveCount(rowCount);
      for (let i = 0; i < rowCount; i++) {
        const href = await blankLinks.nth(i).getAttribute("href");
        expect(href).toBeTruthy();
      }
      await expect(page.locator("iframe")).toHaveCount(0);

      // Right Resources sidebar `+` Add resource menu inserts @repo:, @file:, @emulator:, @url: and NEVER lists Model/Agent
      const addResourceBtn = resourcesAside.getByRole("button", { name: "Add resource" });
      await addResourceBtn.click();
      const addMenu = page.getByRole("menu", { name: /Add resource/i });
      await expect(addMenu).toBeVisible();
      await expect(addMenu.getByRole("menuitem", { name: /model|agent/i })).toHaveCount(0);

      await addMenu.getByRole("menuitem", { name: /@repo:/i }).click();
      await expect(composer).toHaveValue(/@repo:/);
      await composer.fill("");

      await addResourceBtn.click();
      await page.getByRole("menuitem", { name: /@file:/i }).click();
      await expect(composer).toHaveValue(/@file:/);
      await composer.fill("");

      await addResourceBtn.click();
      await page.getByRole("menuitem", { name: /@emulator:/i }).click();
      await expect(composer).toHaveValue(/@emulator:/);
      await composer.fill("");

      await addResourceBtn.click();
      await page.getByRole("menuitem", { name: /@url:/i }).click();
      await expect(composer).toHaveValue(/@url:/);
      await composer.fill("");
    } else {
      // -------- Mobile Symmetric Sidebars (390×844) --------
      // Both Threads and Resources MUST start closed on mobile (no drawer covering the screen)
      await expect(threadsAside).toBeHidden();
      await expect(resourcesAside).toBeHidden();

      // Opening Resources renders drawer anchored flush to the RIGHT edge of the 390px viewport
      await resourcesToggle.click();
      await expect(resourcesAside).toBeVisible();
      await expect
        .poll(async () => {
          const box = await resourcesAside.boundingBox();
          if (!box) return false;
          return box.x >= 40 && Math.abs(box.x + box.width - 390) <= 4;
        })
        .toBe(true);
      const mobileResourcesBox = (await resourcesAside.boundingBox())!;
      expect(mobileResourcesBox.x).toBeGreaterThanOrEqual(40);
      expect(Math.abs(mobileResourcesBox.x + mobileResourcesBox.width - 390)).toBeLessThanOrEqual(4);

      // Verify symmetric 3 sections (Attention expanded, Working/Settled collapsed) & destination-first links on mobile
      const mobileResNav = resourcesAside.getByRole("navigation", { name: "Resource sections" });
      await expect(
        mobileResNav.getByRole("region", { name: "Attention" }).getByRole("button", { name: /Attention/i }).first(),
      ).toHaveAttribute("aria-expanded", "true");
      await expect(
        mobileResNav.getByRole("region", { name: "Working" }).getByRole("button", { name: /Working/i }).first(),
      ).toHaveAttribute("aria-expanded", "false");
      const mobileResSettledToggle = mobileResNav
        .getByRole("region", { name: "Settled" })
        .getByRole("button", { name: /Settled/i })
        .first();
      await expect(mobileResSettledToggle).toHaveAttribute("aria-expanded", "false");
      await mobileResSettledToggle.click();

      await expect(resourcesAside).not.toContainText(/Mockingbird/i);
      await expect(resourcesAside.getByText("Emulator (4 services)")).toBeVisible();
      await expect(resourcesAside.getByText("Lark Goods Preview :3000")).toBeVisible();
      const mobileRows = resourcesAside.locator('ul[aria-label="Associated resources"] > li');
      const mobileRowCount = await mobileRows.count();
      expect(mobileRowCount).toBeGreaterThanOrEqual(2);
      await expect(
        resourcesAside.locator('ul[aria-label="Associated resources"] > li > a[target="_blank"]'),
      ).toHaveCount(mobileRowCount);
      await expect(page.locator("iframe")).toHaveCount(0);

      // Close Resources and open Threads -> drawer anchored flush to the LEFT edge of the viewport
      await resourcesAside.getByRole("button", { name: "Close resources pane" }).click();
      await expect(resourcesAside).toBeHidden();

      await threadsToggle.click();
      await expect(threadsAside).toBeVisible();
      await expect
        .poll(async () => {
          const box = await threadsAside.boundingBox();
          if (!box) return false;
          return box.x <= 4 && box.width >= 200;
        })
        .toBe(true);
      const mobileThreadsBox = (await threadsAside.boundingBox())!;
      expect(mobileThreadsBox.x).toBeLessThanOrEqual(4);

      const nav = threadsAside.getByRole("navigation", { name: "Thread sections" });
      await expect(
        nav.getByRole("region", { name: "Attention" }).getByRole("button", { name: /Attention/i }).first(),
      ).toHaveAttribute("aria-expanded", "true");
      await expect(
        nav.getByRole("region", { name: "Working" }).getByRole("button", { name: /Working/i }).first(),
      ).toHaveAttribute("aria-expanded", "false");
      await expect(
        nav.getByRole("region", { name: "Snoozed" }).getByRole("button", { name: /Snoozed/i }).first(),
      ).toHaveAttribute("aria-expanded", "false");
      await expect(
        nav.getByRole("region", { name: "Settled" }).getByRole("button", { name: /Settled/i }).first(),
      ).toHaveAttribute("aria-expanded", "false");

      await threadsAside.getByRole("button", { name: "Close threads pane" }).click();
      await expect(threadsAside).toBeHidden();
    }

    // No horizontal overflow on desktop or mobile
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    );
    expect(hasOverflow).toBe(false);
  });

  test("optimistic SQLite sync with @model/@effort directives, live Workers AI stream, Command Palette is:thread filter, and live webhook auto-settlement", async ({
    page,
    isMobile,
  }) => {
    await signInViaBlockingModal(page);

    const mainPane = page.locator('main[aria-label="Thread"]');
    const centerHeader = mainPane.locator("> header");
    const composer = page.getByLabel("Message composer");
    const threadsAside = page.locator('aside[aria-label="Threads"]');
    const resourcesAside = page.locator('aside[aria-label="Resources"]');
    const threadsToggle = centerHeader.getByRole("button", { name: "Toggle threads sidebar" });
    const resourcesToggle = centerHeader.getByRole("button", { name: "Toggle resources pane" });

    // Wait for initial SQLite snapshot hydration
    await expect(mainPane.locator("h1")).not.toHaveText("New thread", { timeout: 15_000 });

    // 1. Start a new thread with @model:deepseek-v4-flash @effort:high Check checkout
    if (isMobile) {
      await threadsToggle.click();
      await expect(threadsAside).toBeVisible();
    }
    await threadsAside.getByRole("button", { name: "New thread" }).click();
    await expect(mainPane.locator("h1")).toHaveText("New thread");
    await expect(mainPane.getByRole("heading", { name: "What are we working on?" })).toBeVisible();
    await expect(mainPane).not.toContainText(/What are we building|Starling will discover/i);

    const promptText = "@model:deepseek-v4-flash @effort:high Check checkout";
    await composer.fill(promptText);
    await page.getByRole("button", { name: "Send", exact: true }).click();

    // Thread title & user message appear immediately via local SQLite WASM optimistic mutation
    await expect(mainPane.locator("h1")).toHaveText("Check checkout");
    await expect(mainPane.getByText(promptText).first()).toBeVisible();

    // Workers AI response streams & completes cleanly
    await expect(
      mainPane.getByText(/Verified live 4-service Lark Goods checkout/i).first(),
    ).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible({
      timeout: 20_000,
    });

    // @model: and @effort: MUST NOT create stateful resources in the Resources pane
    if (isMobile) {
      await resourcesToggle.click();
      await expect(resourcesAside).toBeVisible();
    }
    const resNav2 = resourcesAside.getByRole("navigation", { name: "Resource sections" });
    const resSettled2 = resNav2.getByRole("region", { name: "Settled" });
    const resSettledToggle2 = resSettled2.getByRole("button", { name: /Settled/i }).first();
    if ((await resSettledToggle2.getAttribute("aria-expanded")) === "false") {
      await resSettledToggle2.click();
    }
    await expect(resSettled2.getByText("Emulator (4 services)")).toBeVisible();
    await expect(resSettled2.getByText("Lark Goods Preview :3000")).toBeVisible();
    await expect(resourcesAside).not.toContainText(/deepseek|model|effort|agent actions/i);
    await expect(page.locator("iframe")).toHaveCount(0);

    if (isMobile) {
      await resourcesAside.getByRole("button", { name: "Close resources pane" }).click();
      await expect(resourcesAside).toBeHidden();
    }

    // 2. Command Palette (⌘K) + `is:thread ` filters threads cleanly
    // The emulated iPhone user agent is a Mac-family platform, where the command modifier is ⌘ (Meta).
    await page.keyboard.press(isMobile ? "Meta+k" : "Control+k");
    const paletteInput = page.getByRole("textbox", { name: "Command palette search" });
    await expect(paletteInput).toBeVisible();
    await paletteInput.fill("is:thread Check checkout");
    const paletteResults = page.getByRole("listbox", { name: "Command palette results" });
    await expect(
      paletteResults.getByRole("option", { name: /Check checkout/i }).first(),
    ).toBeVisible();
    await expect(
      paletteResults.getByRole("option", { name: /Toggle Light\/Dark theme/i }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(paletteInput).toBeHidden();

    // 3. Live Webhook Auto-Settlement via /api/dev/simulate-webhook -> synced over WebSocket into SQLite WASM -> Settled!
    if (isMobile) {
      await threadsToggle.click();
      await expect(threadsAside).toBeVisible();
    }
    const nav = threadsAside.getByRole("navigation", { name: "Thread sections" });
    const attentionRegion = nav.getByRole("region", { name: "Attention" });
    await expect(attentionRegion.getByText("Check checkout").first()).toBeVisible();

    let targetThreadTitle = SEEDED_LARK_TITLE;
    let targetPrNumber = 1;

    const seededInAttention = attentionRegion.getByRole("button", {
      name: new RegExp(SEEDED_LARK_TITLE, "i"),
    });
    if ((await seededInAttention.count()) > 0) {
      await seededInAttention.first().click();
      await expect(mainPane.locator("h1")).toHaveText(SEEDED_LARK_TITLE);
    } else {
      // If an earlier project in the same shared E2E server already merged seeded PR #1,
      // attach a fresh blocking PR (#42) so this project still exercises live webhook auto-settlement end-to-end.
      targetThreadTitle = "Verify mobile webhook auto-settlement";
      targetPrNumber = 42;
      await threadsAside.getByRole("button", { name: "New thread" }).click();
      await composer.fill(`@pr:crvouga/lark-goods#${targetPrNumber} ${targetThreadTitle}`);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(mainPane.locator("h1")).toHaveText(targetThreadTitle);
      await expect(
        mainPane.getByText(/Click any resource in the right/i).first(),
      ).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible({
        timeout: 20_000,
      });
    }

    await expect(mainPane.getByRole("button", { name: "Reopen", exact: true })).toBeHidden();

    // Dispatch live signed `pr_merged` webhook(s) through `/api/dev/simulate-webhook`
    const dispatchMerge = (prNumber: number) =>
      page.evaluate(async (num) => {
        const res = await fetch("/api/dev/simulate-webhook", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: "pr_merged",
            owner: "crvouga",
            repo: "lark-goods",
            number: num,
          }),
        });
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      }, prNumber);

    const webhookRes = await dispatchMerge(targetPrNumber);
    expect(webhookRes.status).toBe(200);
    expect(webhookRes.body.ok).toBe(true);
    expect(Number(webhookRes.body.deliveredThreads ?? 0)).toBeGreaterThanOrEqual(1);

    // If the fallback thread also had blocking PR #1 attached by the agent's github_inspect tool,
    // verify partial completion keeps the thread open until PR #1 is merged too.
    if (targetPrNumber !== 1) {
      await expect(mainPane.getByRole("button", { name: "Reopen", exact: true })).toBeHidden();
      const pr1Res = await dispatchMerge(1);
      expect(pr1Res.status).toBe(200);
      expect(pr1Res.body.ok).toBe(true);
    }

    // WebSocket patch syncs into local SQLite WASM -> thread auto-settles live (shows Reopen button)
    await expect(mainPane.getByRole("button", { name: "Reopen", exact: true })).toBeVisible({
      timeout: 15_000,
    });

    // Thread moves cleanly out of Attention and into bottom-docked Settled section
    if (isMobile) {
      await threadsToggle.click();
      await expect(threadsAside).toBeVisible();
    }
    const settledRegion = nav.getByRole("region", { name: "Settled" });
    const settledToggle = settledRegion.getByRole("button", { name: /Settled/i }).first();
    if ((await settledToggle.getAttribute("aria-expanded")) === "false") {
      await settledToggle.click();
    }
    await expect(settledRegion.getByText(targetThreadTitle).first()).toBeVisible();
    await expect(attentionRegion.getByText(targetThreadTitle)).toHaveCount(0);
  });
});
