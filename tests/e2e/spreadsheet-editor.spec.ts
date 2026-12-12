import { test, expect } from "@playwright/test";

test("edit, paste, undo and save a spreadsheet without overwriting its source", async ({ page, isMobile }) => {
  test.skip(isMobile, "Exercises desktop keyboard navigation");
  const auth = await page.request.post("/auth/local", { data: { login: `sheet-${Date.now()}` } });
  expect(auth.ok()).toBe(true);
  const source = "Name,Price\r\nApple,5\r\nPear,2\r\n";
  const upload = await page.request.post("/api/uploads?name=fruit.csv", { data: Buffer.from(source) });
  const { id } = await upload.json();
  await page.goto("/");
  await page.getByLabel("Message composer").fill(`@upload:${id}/fruit.csv`);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("log", { name: "Conversation" }).getByRole("link", { name: "fruit.csv" }).first().click();
  const editor = page.getByRole("region", { name: "fruit.csv", exact: true });
  const cell = (v: string) => editor.getByRole("cell", { name: v, exact: true });
  await cell("Apple").click();
  await page.keyboard.type("discard");
  await page.keyboard.press("Escape");
  await expect(cell("Apple")).toBeFocused();
  await page.keyboard.type("Orange");
  await page.keyboard.press("Enter");
  await expect(cell("Orange")).toBeVisible();
  await page.keyboard.press("Control+z");
  await expect(cell("Apple")).toBeVisible();
  await page.keyboard.press("Control+y");
  await expect(cell("Orange")).toBeVisible();
  await cell("5").dblclick();
  await editor.getByLabel("Edit B2").fill("7");
  await cell("Pear").click();
  await expect(cell("7")).toBeVisible();
  await cell("7").click();
  await page.keyboard.press("Shift+ArrowDown");
  await expect(editor.getByText("Sum 9")).toBeVisible();
  await editor.getByLabel("Sort view by B ascending").click();
  await expect(editor.locator("tbody tr").nth(1)).toContainText("Pear");
  await editor.getByText("Reset view").click();
  await cell("Orange").click();
  await cell("Orange").evaluate((el) => {
    const data = new DataTransfer();
    data.setData("text/plain", "Banana\t6\nMango\t3");
    el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData: data }));
  });
  await expect(cell("Mango")).toBeVisible();
  await editor.getByLabel("Filter rows").fill("Mango");
  await expect(cell("Banana")).toHaveCount(0);
  await editor.getByText("Reset view").click();
  await cell("6").click();
  await editor.getByLabel("Formula bar").fill("42");

  const response = page.waitForResponse((res) => res.url().includes("/api/uploads?name=fruit-copy.csv"));
  await editor.getByRole("button", { name: "Save as copy" }).click();
  const saved = await (await response).json();
  await expect(editor.getByRole("status")).toContainText("Saved");
  expect(await (await page.request.get("/api/uploads/" + saved.id)).text()).toBe(
    "Name,Price\r\nBanana,42\r\nMango,3\r\n",
  );
  expect(await (await page.request.get("/api/uploads/" + id)).text()).toBe(source);
});
