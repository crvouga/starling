import { expect, test } from "@playwright/test";

test.describe("Starling Thread-First IDE (Full Mockingbird Localhost Emulator — Desktop & Mobile)", () => {
  test("sign in, verify docked sidebar & resize handles, attach Mockingbird GitHub repo, inspect live Preview & Mockingbird Services + Dashboard, snooze/wake, and inspect Settings", async ({
    page,
    isMobile,
  }) => {
    await page.goto("/");

    // Sign in via Localhost dev mode (auto-connects Mockingbird GitHub & OpenAI emulators)
    const loginBtn = page.getByRole("button", { name: /Continue in Localhost Dev Mode/i });
    await expect(loginBtn).toBeVisible();
    await loginBtn.click();

    // Verify composer is immediately visible and global top bar stays pure (no sidebar toggle)
    const composer = page.getByLabel("Message composer");
    await expect(composer).toBeVisible();
    const topBar = page.locator('header[aria-label="Workspace"]');
    await expect(topBar.getByRole("button", { name: /threads/i })).toHaveCount(0);

    // Verify symmetric desktop 3-pane default: Threads left + Resources right BOTH open & aligned on same header level
    if (!isMobile) {
      const threadsAside = page.getByRole("complementary", { name: "Threads" });
      const resourcesAside = page.getByRole("complementary", { name: "Resources" });
      await expect(threadsAside).toBeVisible();
      await expect(resourcesAside).toBeVisible();
      await expect(threadsAside.getByText("Threads", { exact: true }).first()).toBeVisible();
      await expect(resourcesAside.getByText("Resources", { exact: true }).first()).toBeVisible();

      const threadsBox = (await threadsAside.boundingBox())!;
      const resourcesBox = (await resourcesAside.boundingBox())!;
      expect(Math.abs(threadsBox.y - resourcesBox.y)).toBeLessThanOrEqual(2);

      // Collapse & expand Threads sidebar via the center Thread header toggle (mirroring Resources)
      const mainHeaderToggle = page
        .getByRole("main", { name: "Thread" })
        .getByRole("button", { name: "Toggle threads sidebar" });
      await mainHeaderToggle.click();
      await expect(threadsAside).toBeHidden();
      await mainHeaderToggle.click();
      await expect(threadsAside).toBeVisible();

      // Verify Resources header `+` Add resource menu inserts `@agent:` and pops open inline autocomplete
      await resourcesAside.getByRole("button", { name: "Add resource" }).click();
      await page.getByRole("menuitem", { name: /Agent/i }).click();
      await expect(composer).toHaveValue(/@agent:/);
      await expect(
        page.getByRole("listbox", { name: "Resource mention suggestions" }),
      ).toBeVisible();
      await composer.fill("");
    }

    // Verify flat 4-section Threads sidebar: Attention (blue) expanded at top; Working, Snoozed & Settled neutral & collapsed at bottom
    if (isMobile) {
      await page.getByRole("button", { name: "Toggle threads sidebar" }).click();
    }
    const nav = page.getByRole("navigation", { name: "Thread sections" });
    const attentionRegion = nav.getByRole("region", { name: "Attention" });
    const workingRegion = nav.getByRole("region", { name: "Working" });
    const snoozedRegion = nav.getByRole("region", { name: "Snoozed" });
    const settledRegion = nav.getByRole("region", { name: "Settled" });
    await expect(attentionRegion).toBeVisible();
    await expect(workingRegion).toBeVisible();
    await expect(snoozedRegion).toBeVisible();
    await expect(settledRegion).toBeVisible();

    // Attention starts expanded; Working, Snoozed, and Settled start collapsed by default and expand cleanly on click
    await expect(attentionRegion.getByRole("button", { name: /Attention/i }).first()).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    const workingToggle = workingRegion.getByRole("button", { name: /Working/i }).first();
    const snoozedToggle = snoozedRegion.getByRole("button", { name: /Snoozed/i }).first();
    const settledToggle = settledRegion.getByRole("button", { name: /Settled/i }).first();
    await expect(workingToggle).toHaveAttribute("aria-expanded", "false");
    await expect(snoozedToggle).toHaveAttribute("aria-expanded", "false");
    await expect(settledToggle).toHaveAttribute("aria-expanded", "false");

    await snoozedToggle.click();
    await expect(snoozedToggle).toHaveAttribute("aria-expanded", "true");
    await expect(snoozedRegion.getByText(/Nothing snoozed/i)).toBeVisible();
    await snoozedToggle.click();
    await expect(snoozedToggle).toHaveAttribute("aria-expanded", "false");

    await settledToggle.click();
    await expect(settledToggle).toHaveAttribute("aria-expanded", "true");
    await settledToggle.click();
    await expect(settledToggle).toHaveAttribute("aria-expanded", "false");

    // Start on a clean new thread for this run
    await page.getByRole("button", { name: "New thread" }).click();

    if (!isMobile) {
      // Desktop: verify left sidebar resize handle changes width via pointer drag & keyboard
      const leftHandle = page.getByRole("separator", { name: "Resize threads sidebar" });
      await expect(leftHandle).toBeVisible();
      const threadsAside = page.getByRole("complementary", { name: "Threads" });
      const initialLeftWidth = (await threadsAside.boundingBox())!.width;

      const handleBox = (await leftHandle.boundingBox())!;
      await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(
        handleBox.x + handleBox.width / 2 + 48,
        handleBox.y + handleBox.height / 2,
        { steps: 4 },
      );
      await page.mouse.up();

      const draggedLeftWidth = (await threadsAside.boundingBox())!.width;
      expect(draggedLeftWidth).toBeGreaterThan(initialLeftWidth + 20);

      // Keyboard resize back narrower
      await leftHandle.focus();
      await page.keyboard.press("ArrowLeft");
      const keyLeftWidth = (await threadsAside.boundingBox())!.width;
      expect(keyLeftWidth).toBeLessThan(draggedLeftWidth);
    }

    // Verify ultra-minimal composer: NO agent selector, NO effort picker, and NO attach/file picker
    await expect(page.getByRole("button", { name: "Attach resource" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Select model" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Select reasoning effort" })).toHaveCount(0);

    // Reference agent, effort, repository, and file inline via typed @mentions (with autocomplete)
    await composer.click();
    await composer.fill("@agent:cod");
    const mentionList = page.getByRole("listbox", { name: "Resource mention suggestions" });
    await expect(mentionList).toBeVisible();
    await mentionList.getByRole("option", { name: /@agent:codex/i }).first().click();

    await composer.fill(
      "@agent:codex @effort:high @repo:crvouga/lark-goods @file:package.json Verify Lark Goods checkout across Postgres, S3, Stripe, and Resend",
    );
    await page.getByRole("button", { name: "Send", exact: true }).click();

    // Wait for live WebSocket streamed assistant response & inline resource chips (Agent, Repo, File, Preview)
    await expect(page.getByText(/Verified live 4-service checkout/i).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Codex \(gpt-5\.3-codex\)/i }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /crvouga\/lark-goods/i }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /package\.json/i }).first()).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Lark Goods Preview :3000/i }).first(),
    ).toBeVisible();

    // Open contextual Preview Viewer in Resources pane & verify isolated origin on port 18798
    await page.getByRole("button", { name: /Lark Goods Preview :3000/i }).first().click();
    const resourcesPane = page.getByRole("complementary", { name: "Resources" });
    await expect(resourcesPane).toBeVisible();

    const previewFrame = resourcesPane.locator('iframe[title*="Lark Goods Preview"]');
    await expect(previewFrame).toBeVisible();
    const src = await previewFrame.getAttribute("src");
    expect(src).toContain("http://127.0.0.1:18798/preview/");
    expect(src).toContain("ticket=");

    // Verify Lark Goods storefront HTML actually renders inside the isolated preview iframe
    const frameLocator = page.frameLocator('iframe[title*="Lark Goods Preview"]');
    await expect(frameLocator.getByText("Ceramic Pour-Over Mug")).toBeVisible();

    if (!isMobile) {
      // Desktop: verify right resources sidebar resize handle changes width cleanly
      const rightHandle = page.getByRole("separator", { name: "Resize resources sidebar" });
      await expect(rightHandle).toBeVisible();
      const initialRightWidth = (await resourcesPane.boundingBox())!.width;

      const rBox = (await rightHandle.boundingBox())!;
      await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(rBox.x + rBox.width / 2 - 56, rBox.y + rBox.height / 2, { steps: 4 });
      await page.mouse.up();

      const draggedRightWidth = (await resourcesPane.boundingBox())!.width;
      expect(draggedRightWidth).toBeGreaterThan(initialRightWidth + 20);
    }

    // Switch back to Resources list and open Mockingbird Services Viewer
    await resourcesPane.getByRole("button", { name: "Back to resources" }).click();
    await resourcesPane.getByRole("button", { name: /Mockingbird \(4 services\)/i }).first().click();

    await expect(resourcesPane.getByText("postgres").first()).toBeVisible();
    await expect(resourcesPane.getByText("aws").first()).toBeVisible();
    await expect(resourcesPane.getByText("stripe").first()).toBeVisible();
    await expect(resourcesPane.getByText("resend").first()).toBeVisible();

    // Verify live Mockingbird Dashboard link works and serves live dashboard HTML
    const dashboardLink = resourcesPane.getByRole("link", { name: /Dashboard/i });
    await expect(dashboardLink).toBeVisible();
    const dashHref = await dashboardLink.getAttribute("href");
    expect(dashHref).toContain("/mockingbird-dashboard/");
    const dashRes = await page.request.get(dashHref!);
    expect(dashRes.status()).toBe(200);
    expect(await dashRes.text()).toContain("Starling Mockingbird");

    // Close Resources pane
    await resourcesPane.getByRole("button", { name: "Close resources pane" }).click();

    // Verify no horizontal overflow on mobile or desktop
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    );
    expect(hasOverflow).toBe(false);

    // Snooze thread, verify it moves to Snoozed section, and wake it cleanly
    await page.getByRole("button", { name: "Snooze thread" }).click();
    await page.getByRole("menuitem", { name: "For 1 hour" }).click();
    await expect(page.getByRole("button", { name: "Wake" })).toBeVisible();
    await page.getByRole("button", { name: "Wake" }).click();
    await expect(page.getByRole("button", { name: "Wake" })).toBeHidden();

    // Verify Command Palette (⌘K) thread search with `is:attention ` from the global top bar
    await page.getByRole("button", { name: "Open command palette" }).click();
    const paletteInput = page.getByRole("textbox", { name: "Command palette search" });
    await expect(paletteInput).toBeVisible();
    await paletteInput.fill("is:attention Lark Goods");
    const paletteResults = page.getByRole("listbox", { name: "Command palette results" });
    await expect(
      paletteResults.getByRole("option", { name: /Verify Lark Goods checkout/i }).first(),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(paletteInput).toBeHidden();

    // Open Settings & Usage modal from the global top bar and verify Mockingbird GitHub + Mockingbird OpenAI + SIWC gate
    await page.getByRole("button", { name: "Settings and usage" }).click();
    await expect(page.getByText("Settings & Usage")).toBeVisible();
    await expect(page.getByText(/Connected \(crvouga\)/i)).toBeVisible();
    await expect(page.getByText(/OpenAI \(Mockingbird\)/i)).toBeVisible();
    await expect(page.getByText(/Sign in with ChatGPT/i).first()).toBeVisible();
    await page.getByRole("button", { name: "Done" }).click();
  });

  test("approval workflow, real Mockingbird GitHub PR inspection, and live signed webhook auto-settlement", async ({
    page,
    isMobile,
  }) => {
    await page.goto("/");
    const loginBtn = page.getByRole("button", { name: /Continue in Localhost Dev Mode/i });
    await expect(loginBtn).toBeVisible();
    await loginBtn.click();

    const composer = page.getByLabel("Message composer");
    await expect(composer).toBeVisible();

    if (isMobile) {
      await page.getByRole("button", { name: "Toggle threads sidebar" }).click();
    }
    await page.getByRole("button", { name: "New thread" }).click();

    // Trigger PR association & approval card backed by Mockingbird GitHub + OpenAI
    await composer.fill("Prepare PR and request approval before pushing checkout tax fix");
    await page.getByRole("button", { name: "Send", exact: true }).click();

    // Wait for inline Approval card inside main thread pane and approve it
    const mainPane = page.getByRole("main", { name: "Thread" });
    await expect(mainPane.getByText(/Push branch fix\/checkout-tax/i).first()).toBeVisible();
    await mainPane.getByRole("button", { name: "Approve", exact: true }).first().click();
    await expect(mainPane.getByText(/executed cleanly/i).first()).toBeVisible();

    // Open the real Mockingbird GitHub PR in the Resources pane
    await mainPane.getByRole("button", { name: /crvouga\/lark-goods#/i }).first().click();
    const resourcesPane = page.getByRole("complementary", { name: "Resources" });
    await expect(resourcesPane).toBeVisible();

    // Simulate CI Fail -> CI Pass -> Merge PR using real HMAC-SHA256 signed webhooks through /webhooks/github
    await resourcesPane.getByRole("button", { name: /Simulate CI Fail/i }).click();
    await expect(resourcesPane.getByText(/Dispatched signed check_run webhook/i)).toBeVisible();
    await expect(resourcesPane.getByText("failure", { exact: true }).first()).toBeVisible();

    await resourcesPane.getByRole("button", { name: /Simulate CI Pass/i }).click();
    await expect(resourcesPane.getByText("failure", { exact: true })).toHaveCount(0);
    await expect(resourcesPane.getByText("success", { exact: true }).first()).toBeVisible();

    await resourcesPane.getByRole("button", { name: /Merge PR/i }).click();
    await expect(resourcesPane.getByText(/Dispatched signed pull_request webhook/i)).toBeVisible();
    await expect(resourcesPane.getByText("merged", { exact: true }).first()).toBeVisible();

    // Close resources pane on mobile so main thread header is unobstructed
    if (isMobile) {
      await resourcesPane.getByRole("button", { name: "Close resources pane" }).click();
    }

    // Thread should AUTO-SETTLE live over WebSocket once PR is merged and checks are resolved!
    await expect(mainPane.getByRole("button", { name: "Reopen", exact: true })).toBeVisible();

    // Verify thread appears under the bottom-docked Settled section when expanded
    if (isMobile) {
      await page.getByRole("button", { name: "Toggle threads sidebar" }).click();
    }
    const nav = page.getByRole("navigation", { name: "Thread sections" });
    const settledRegion = nav.getByRole("region", { name: "Settled" });
    const settledToggle = settledRegion.getByRole("button", { name: /Settled/i }).first();
    if ((await settledToggle.getAttribute("aria-expanded")) === "false") {
      await settledToggle.click();
    }
    await expect(settledRegion.getByText(/Prepare PR and request approval/i).first()).toBeVisible();
  });
});
