import { expect, test, type Page } from "@playwright/test";

async function signInAs(page: Page, login: string) {
  const res = await page.request.post("/auth/local", { data: { login } });
  expect(res.ok()).toBe(true);
  const userSocket = page.waitForEvent("websocket", (ws) => ws.url().includes("/api/sync/user/ws"));
  await page.goto("/");
  await userSocket;
  await expect(page.getByLabel("Message composer")).toBeVisible();
}

/** The corner usage button is a quick link to Settings → Usage (a drawer on mobile). */
async function openUsage(page: Page) {
  const threadsAside = page.locator('aside[aria-label="Threads"]');
  if (!(await threadsAside.isVisible())) {
    await page.locator('main[aria-label="Thread"] > header').getByRole("button", { name: "Toggle threads sidebar" }).click();
    await expect(threadsAside).toBeVisible();
  }
  const usage = threadsAside.getByTestId("usage-button");
  await expect(usage).toContainText(/This month.*\$[\d.]+ \/ \$[\d.]+/);
  await usage.click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings).toBeVisible();
  await expect(settings.getByRole("tab", { name: /Usage/ })).toHaveAttribute("aria-selected", "true");
  return settings;
}

async function send(page: Page, text: string) {
  await page.getByLabel("Message composer").fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

test.describe("Usage, Cost Metering & $10 Budget Enforcement", () => {
  test("meters usage from the corner usage button with zero overflow and updates across chat and /exec", async ({
    page,
    isMobile,
  }, testInfo) => {
    await signInAs(page, `e2e-usage-live-${testInfo.project.name}`);

    // Primary UI remains clean with no horizontal overflow or infrastructure jargon while closed.
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    );
    expect(hasOverflow).toBe(false);
    await expect(page.locator("body")).not.toContainText(
      /container|OpenSandbox|Durable Object|lease|fencing/i,
    );

    // Run a normal chat turn + a sandbox /exec turn to generate Workers AI, DO, Worker, and sandbox usage.
    const mainPane = page.locator('main[aria-label="Thread"]');
    const sendButton = page.getByRole("button", { name: "Send", exact: true });

    await send(page, "Audit billing costs");
    await expect(mainPane.getByText("Simulated reply: Audit billing costs").first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(sendButton).toBeVisible({ timeout: 20_000 });

    await send(page, "/exec echo metered-sandbox-check");
    await expect(mainPane.getByText(/metered-sandbox-check/).first()).toBeVisible({
      timeout: 30_000,
    });
    await expect(sendButton).toBeVisible({ timeout: 20_000 });

    if (!isMobile) {
      await mainPane.getByRole("button", {name:"Thread actions"}).click();
      const threadPill = page.getByRole("menuitem", {name:/Usage ·/});
      await expect(threadPill).toBeVisible({ timeout: 10_000 });
      await expect(threadPill).toContainText(/\$0\.\d+/);
      await expect(threadPill).toContainText(/tok/);
      await page.keyboard.press("Escape");
    }

    // The corner usage button opens Settings on its Usage tab.
    const drawer = await openUsage(page);

    const budgetCard = drawer.getByTestId("usage-budget-card");
    await expect(budgetCard).toContainText("Platform max: $10.00 / mo");
    await expect(budgetCard).toContainText("of $10.00 cap");

    const breakdown = drawer.getByTestId("usage-cloudflare-breakdown");
    await expect(breakdown).toContainText("Workers AI (Agents & Models)");
    await expect(breakdown).toContainText("Cloudflare Sandboxes");
    await expect(breakdown).toContainText("R2 Checkpoints & Storage");
    await expect(breakdown).toContainText("Durable Objects & SQLite");
    await expect(breakdown).toContainText("Cloudflare Workers");
    await expect(breakdown).toContainText("Own Machines ($0.00)");

    const modelsList = drawer.getByTestId("usage-models-list");
    await expect(modelsList).toContainText(/\d+ runs/);

    const sandboxesList = drawer.getByTestId("usage-sandboxes-list");
    await expect(sandboxesList).toContainText("Audit billing costs");

    const threadsList = drawer.getByTestId("usage-threads-list");
    await expect(threadsList).toContainText("Audit billing costs");

    await drawer.getByRole("button", { name: "Close settings" }).click();
    await expect(drawer).toBeHidden();
  });

  test("enforces the $10.00/mo ceiling and persists lower budget caps live", async ({
    page,
  }, testInfo) => {
    await signInAs(page, `e2e-usage-cap-${testInfo.project.name}`);

    const drawer = await openUsage(page);

    const budgetInput = drawer.getByTestId("usage-budget-cap-input");
    const saveBtn = drawer.getByRole("button", { name: "Save limits" });

    // Attempting to raise budget past the $10 max is rejected inline.
    await budgetInput.fill("25");
    await saveBtn.click();
    await expect(drawer).toContainText(/between \$1\.00 and \$10\.00/i);
    await expect(drawer.getByTestId("usage-budget-card")).toContainText("of $10.00 cap");

    // Lowering within [$1, $10] persists cleanly.
    await budgetInput.fill("5");
    await saveBtn.click();
    await expect(drawer).toContainText("Budget and concurrency limits saved.");
    await expect(drawer.getByTestId("usage-budget-card")).toContainText("of $5.00 cap");

    await drawer.getByRole("button", { name: "Close settings" }).click();
    await expect(drawer).toBeHidden();
    if (testInfo.project.name === "desktop-chromium") {
      await expect(page.getByTestId("usage-button")).toContainText("/ $5.00");
    }
  });
});
