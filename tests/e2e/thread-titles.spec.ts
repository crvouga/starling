import { expect, test } from "@playwright/test";

test("thread titles stay visible and regenerate from the header", async ({ page, isMobile }) => {
  const login = `titles-${Date.now()}`;
  await page.request.post("/auth/local", { data: { login } });
  const userSocket = page.waitForEvent("websocket", (ws) => ws.url().includes("/api/sync/user/ws"));
  await page.goto("/");
  await userSocket;
  const main = page.getByRole("main", { name: "Thread" });
  const title = main.getByRole("heading", { level: 1 });
  const actions = main.getByRole("button", { name: "Thread actions", exact: true });
  const send = page.getByRole("button", { name: "Send", exact: true });
  const name = "Fix login tests";
  await page.getByLabel("Message composer").fill(name);
  await send.click();
  await expect(title).toHaveText(name);
  await expect(title).toHaveAttribute("title", name);
  await expect(actions).toBeVisible();
  await expect(send).toBeVisible();

  // Hold the mutation response: the model may return the same title, so completion cannot
  // depend on detecting a change in the title text.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/sync/mutate", async (route) => {
    if (route.request().postDataJSON().name !== "regenerateThreadTitle") return route.continue();
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  await actions.click();
  await page.getByRole("menuitem", {name:/Regenerate title/}).click();
  await expect(title).toHaveAttribute("aria-busy","true");
  release();
  await expect(title).toHaveAttribute("aria-busy","false");
  await expect(title).toHaveText(name);
  await page.unroute("**/api/sync/mutate");

  if (!isMobile) {
    const threads = page.getByRole("complementary", { name: "Threads" });
    const row = threads.locator("[data-thread-id]").first();
    await expect(row.getByTitle(name)).toBeVisible();
    await row.click({ button: "right" });
    const response = page.waitForResponse((res) => res.url().endsWith("/api/sync/mutate") && res.request().postDataJSON().name === "regenerateThreadTitle");
    await page.getByRole("menuitem", { name: /Regenerate title/ }).click();
    expect((await response).ok()).toBe(true);
    await expect(title).toHaveAttribute("aria-busy","false");
  }

  await page.route("**/api/sync/mutate", async (route) => {
    if (route.request().postDataJSON().name !== "regenerateThreadTitle") return route.continue();
    await route.fulfill({ json: { deduplicated: false, patch: null, result: { error: "Title generation failed" } } });
  });
  await actions.click();
  await page.getByRole("menuitem", {name:/Regenerate title/}).click();
  await expect(page.getByRole("alert")).toContainText("Couldn't regenerate the title");
  await expect(title).toHaveAttribute("aria-busy","false");
  await expect(title).toHaveText(name);
});
