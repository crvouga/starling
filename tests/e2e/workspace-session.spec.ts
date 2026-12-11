import { expect, test, type Page } from "@playwright/test";

async function signIn(page: Page) {
  const login = `session-${Date.now()}`;
  await page.request.post("/auth/local", { data: { login } });
  const socket = page.waitForEvent("websocket", (ws) => ws.url().includes("/api/sync/user/ws"));
  await page.goto("/");
  await socket;
  return page.getByLabel("Message composer");
}

async function send(page: Page, text: string) {
  await page.getByLabel("Message composer").fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("log", { name: "Conversation" })).toContainText(`Simulated reply: ${text}`);
}

test("drafts and the selected conversation survive reload and browser navigation", async ({ page }) => {
  const composer = await signIn(page);
  await composer.fill("Unsent new thread");
  await page.reload();
  await expect(composer).toHaveValue("Unsent new thread");
  await send(page, "First task");
  await expect(page).toHaveURL(/thread=/);
  const first = page.url();
  await composer.fill("Unfinished follow-up");
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("First task");
  await expect(composer).toHaveValue("Unfinished follow-up");
  await page.goto("/?new=1");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("New thread");
  await expect(composer).toHaveValue("");
  await send(page, "Second task");
  const second = page.url();
  await page.goto(first);
  await expect(composer).toHaveValue("Unfinished follow-up");
  await page.goBack();
  await expect(page).toHaveURL(second);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Second task");
  await expect(composer).toHaveValue("");
});

test("offline messages remain queued and sync when the connection returns", async ({ page, context }) => {
  await signIn(page);
  await send(page, "Online task");
  await context.setOffline(true);
  await expect(page.getByRole("status").filter({ hasText: "Offline" })).toBeVisible();
  await page.getByLabel("Message composer").fill("Offline follow-up");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "waiting to sync" })).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByRole("log", { name: "Conversation" })).toContainText("Simulated reply: Offline follow-up", { timeout: 20_000 });
  await expect(page.getByRole("status").filter({ hasText: "waiting to sync" })).toHaveCount(0);
});

test("a failed startup offers a working reconnect action", async ({ page }) => {
  await page.route("**/api/me", (route) => route.abort());
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Couldn't connect to Starling" })).toBeVisible();
  await page.unroute("**/api/me");
  await page.getByRole("button", { name: "Reconnect", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sign in to continue" })).toBeVisible();
});


test("an unavailable thread link cannot send into a missing conversation", async ({ page }) => {
  await signIn(page);
  await page.goto("/?thread=does-not-exist&resource=missing");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Thread unavailable");
  await page.getByLabel("Message composer").fill("Keep this draft");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await page.goto("/?new=1");
  await send(page, "A valid new thread");
});
