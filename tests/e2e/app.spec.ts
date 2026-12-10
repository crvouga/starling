import { expect, test, type Page } from "@playwright/test";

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
  // The composer is usable before the local replica finishes starting; wait for the user socket
  // (opened only once the replica is ready) so the first send is not racing initialization.
  const userSocket = page.waitForEvent("websocket", (ws) => ws.url().includes("/api/sync/user/ws"));
  await loginBtn.click();
  await expect(loginDialog).toBeHidden();
  await userSocket;

  await expect(page.getByLabel("Message composer")).toBeVisible();
}

const PR = "acme/shop#42";

/**
 * Signs in as a user of this test's own (the dev server keeps all state in memory and is shared by
 * every test), then waits for the user socket so the first send is not racing replica startup.
 */
async function signInAs(page: Page, login: string) {
  const res = await page.request.post("/auth/local", { data: { login } });
  expect(res.ok()).toBe(true);
  const userSocket = page.waitForEvent("websocket", (ws) => ws.url().includes("/api/sync/user/ws"));
  await page.goto("/");
  await userSocket;
  await expect(page.getByLabel("Message composer")).toBeVisible();
}

/** Sends a message from the composer and waits for the (simulated) agent run to finish. */
async function send(page: Page, text: string) {
  await page.getByLabel("Message composer").fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

test.describe("Starling Thread-First IDE (Canonical Desktop 1440×900 & Mobile 390×844)", () => {
  test("starts empty (no seeded data), lays out Threads | Thread | Resources, and keeps infrastructure out of the primary UI", async ({
    page,
    isMobile,
  }) => {
    await signInViaBlockingModal(page);

    const mainPane = page.locator('main[aria-label="Thread"]');
    const centerHeader = mainPane.locator("> header");
    const threadsAside = page.locator('aside[aria-label="Threads"]');
    const resourcesAside = page.locator('aside[aria-label="Resources"]');

    // A fresh user has no threads: nothing is downloaded or seeded, the composer is ready.
    await expect(mainPane.locator("h1")).toHaveText("New thread");
    await expect(mainPane.getByRole("heading", { name: "What are we working on?" })).toBeVisible();

    // No top bar, no status bar and no product branding in the workspace chrome.
    await expect(page.locator('header[aria-label="Workspace"]')).toHaveCount(0);
    await expect(page.getByText("Starling", { exact: true })).toHaveCount(0);

    // Thread header: Threads toggle left, Resources toggle right; header, timeline, composer only.
    const threadsToggle = centerHeader.getByRole("button", { name: "Toggle threads sidebar" });
    const resourcesToggle = centerHeader.getByRole("button", { name: "Toggle resources pane" });
    await expect(threadsToggle).toBeVisible();
    await expect(resourcesToggle).toBeVisible();
    expect((await threadsToggle.boundingBox())!.x).toBeLessThan((await resourcesToggle.boundingBox())!.x);
    await expect(mainPane.locator("> *")).toHaveCount(3);

    // No legacy composer pickers, no embedded viewers, and no infrastructure vocabulary.
    await expect(page.getByRole("button", { name: "Attach resource" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Select model" })).toHaveCount(0);
    await expect(page.locator("iframe")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(/container|OpenSandbox|Durable Object|lease|fencing/i);

    if (!isMobile) {
      await expect(threadsAside).toBeVisible();
      await expect(resourcesAside).toBeVisible();
      const threadsBox = (await threadsAside.boundingBox())!;
      const centerBox = (await centerHeader.boundingBox())!;
      const resourcesBox = (await resourcesAside.boundingBox())!;
      expect(Math.abs(threadsBox.y - centerBox.y)).toBeLessThanOrEqual(2);
      expect(Math.abs(threadsBox.y - resourcesBox.y)).toBeLessThanOrEqual(2);
      await expect(resourcesAside.getByText(/Agent Actions/i)).toHaveCount(0);

      // Account, usage, settings and theme are icon buttons in the Threads pane's bottom-left corner.
      const threadsBox2 = (await threadsAside.boundingBox())!;
      for (const name of ["Account", "Usage and budget", "Settings", /Switch to (dark|light) mode/]) {
        const btn = threadsAside.getByRole("button", { name });
        await expect(btn).toBeVisible();
        const box = (await btn.boundingBox())!;
        expect(box.y).toBeGreaterThan(threadsBox2.y + threadsBox2.height - 80);
      }

      // Resources: Attention and Settled only.
      const resourceSections = resourcesAside.getByRole("navigation", { name: "Resource sections" });
      await expect(resourceSections.getByRole("region", { name: "Working" })).toHaveCount(0);
      await expect(resourceSections.getByRole("region", { name: "Snoozed" })).toHaveCount(0);
      await expect(resourceSections.getByRole("region", { name: "Settled" })).toHaveCount(1);
    } else {
      // Both panes start closed on mobile and open as drawers from their own edge.
      await expect(threadsAside).toBeHidden();
      await expect(resourcesAside).toBeHidden();
      await resourcesToggle.click();
      await expect(resourcesAside).toBeVisible();
      await expect
        .poll(async () => {
          const box = await resourcesAside.boundingBox();
          return box ? box.x >= 40 && Math.abs(box.x + box.width - 390) <= 4 : false;
        })
        .toBe(true);
      await resourcesAside.getByRole("button", { name: "Close resources pane" }).click();
      await expect(resourcesAside).toBeHidden();
      await threadsToggle.click();
      await expect(threadsAside).toBeVisible();
      await expect.poll(async () => ((await threadsAside.boundingBox())?.x ?? 99) <= 4).toBe(true);
      await threadsAside.getByRole("button", { name: "Close threads pane" }).click();
      await expect(threadsAside).toBeHidden();
    }

    const hasOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    expect(hasOverflow).toBe(false);
  });

  test("optimistic sync, simulated agent reply, lazy sandbox, command palette, and live webhook auto-settlement", async ({
    page,
    isMobile,
  }, testInfo) => {
    await signInAs(page, `e2e-${testInfo.project.name}`);

    const mainPane = page.locator('main[aria-label="Thread"]');
    const centerHeader = mainPane.locator("> header");
    const threadsAside = page.locator('aside[aria-label="Threads"]');
    const resourcesAside = page.locator('aside[aria-label="Resources"]');
    const threadsToggle = centerHeader.getByRole("button", { name: "Toggle threads sidebar" });
    const resourcesToggle = centerHeader.getByRole("button", { name: "Toggle resources pane" });
    const sendButton = page.getByRole("button", { name: "Send", exact: true });

    // 1. A reasoning-only thread: optimistic message, streamed reply, and NO sandbox resource.
    const reasoning = "Check checkout";
    await send(page, reasoning);
    await expect(mainPane.locator("h1")).toHaveText(reasoning);
    await expect(mainPane.getByText(reasoning).first()).toBeVisible();
    await expect(mainPane.getByText(`Simulated reply: ${reasoning}`).first()).toBeVisible({ timeout: 20_000 });
    await expect(sendButton).toBeVisible({ timeout: 20_000 });

    if (isMobile) {
      await resourcesToggle.click();
      await expect(resourcesAside).toBeVisible();
    }
    await expect(resourcesAside.getByText("Workspace")).toHaveCount(0);
    if (isMobile) await resourcesAside.getByRole("button", { name: "Close resources pane" }).click();

    // 2. A thread that runs a command lazily gets its sandbox, shown as a normal resource.
    if (isMobile) {
      await threadsToggle.click();
      await expect(threadsAside).toBeVisible();
    }
    await threadsAside.getByRole("button", { name: "New thread" }).click();
    await expect(mainPane.locator("h1")).toHaveText("New thread");
    await send(page, "/exec echo hello-from-the-sandbox");
    await expect(mainPane.getByText(/hello-from-the-sandbox/).first()).toBeVisible({ timeout: 30_000 });
    await expect(sendButton).toBeVisible({ timeout: 20_000 });
    if (isMobile) {
      await resourcesToggle.click();
      await expect(resourcesAside).toBeVisible();
    }
    // The sandbox appears as an ordinary "Workspace" resource and, while associated, stays in Attention.
    const resAttention = resourcesAside
      .getByRole("navigation", { name: "Resource sections" })
      .getByRole("region", { name: "Attention" });
    await expect(resAttention.getByText("Workspace")).toBeVisible();
    await expect(page.locator("iframe")).toHaveCount(0);
    if (isMobile) await resourcesAside.getByRole("button", { name: "Close resources pane" }).click();

    // 3. Command palette (`P`, a bare key: browser shortcuts like ⌘K stay with the browser) + `is:thread `
    // filters threads cleanly. Bare keys only fire outside text fields.
    // Bare keys are off while a dialog (e.g. the closing Resources drawer on mobile) is open.
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("p");
    const paletteInput = page.getByRole("textbox", { name: "Command palette search" });
    await expect(paletteInput).toBeVisible();
    await paletteInput.fill("is:thread Check checkout");
    const results = page.getByRole("listbox", { name: "Command palette results" });
    await expect(results.getByRole("option", { name: /Check checkout/i }).first()).toBeVisible();
    await expect(results.getByRole("option", { name: /Toggle Light\/Dark theme/i })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(paletteInput).toBeHidden();

    // 4. A thread blocked on a PR auto-settles when the merge webhook arrives over the sync socket.
    if (isMobile) {
      await threadsToggle.click();
      await expect(threadsAside).toBeVisible();
    }
    await threadsAside.getByRole("button", { name: "New thread" }).click();
    const title = `/pr ${PR}`;
    await send(page, title);
    await expect(mainPane.locator("h1")).toHaveText(title);
    await expect(sendButton).toBeVisible({ timeout: 20_000 });
    await expect(mainPane.getByRole("button", { name: "Reopen", exact: true })).toBeHidden();

    const merged = await page.evaluate(async () => {
      const res = await fetch("/api/dev/simulate-webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "pr_merged", owner: "acme", repo: "shop", number: 42 }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    });
    expect(merged.status).toBe(200);
    expect(merged.body.ok).toBe(true);
    expect(Number(merged.body.deliveredThreads ?? 0)).toBeGreaterThanOrEqual(1);

    await expect(mainPane.getByRole("button", { name: "Reopen", exact: true })).toBeVisible({ timeout: 15_000 });

    if (isMobile) {
      await threadsToggle.click();
      await expect(threadsAside).toBeVisible();
    }
    const nav = threadsAside.getByRole("navigation", { name: "Thread sections" });
    const settledRegion = nav.getByRole("region", { name: "Settled" });
    const settledToggle = settledRegion.getByRole("button", { name: /Settled/i }).first();
    if ((await settledToggle.getAttribute("aria-expanded")) === "false") await settledToggle.click();
    await expect(settledRegion.getByText(title).first()).toBeVisible();
    await expect(nav.getByRole("region", { name: "Attention" }).getByText(title)).toHaveCount(0);
  });
});
