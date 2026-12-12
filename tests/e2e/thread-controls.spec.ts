import { expect, test } from "@playwright/test";

test("header controls snooze, wake, settle and reopen the active thread", async ({ page }) => {
  const response = await page.request.post("/auth/local", { data: { login: `controls-${Date.now()}` } });
  expect(response.ok()).toBe(true);
  await page.goto("/");
  await page.getByLabel("Message composer").fill("Review changes");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const log = page.getByRole("log", { name: "Conversation" });
  await expect(log).toContainText("Simulated reply: Review changes");

  const header = page.locator('main[aria-label="Thread"] > header');
  const snooze = header.getByRole("button", { name: "Snooze" });
  await snooze.click();
  const preset = page.getByRole("menuitem", { name: "For 1 hour" });
  await expect(preset).toBeVisible();
  await log.dispatchEvent("scroll");
  await preset.click();
  await header.getByRole("button", { name: "Wake thread" }).click();
  await expect(snooze).toBeVisible();

  await header.getByRole("button", { name: "Settle thread" }).click();
  const dialog = page.getByRole("dialog", { name: "Settle with open obligations" });
  await dialog.getByRole("button", { name: "Settle", exact: true }).click();
  await header.getByRole("button", { name: "Reopen" }).click();
  await expect(snooze).toBeVisible();
});
