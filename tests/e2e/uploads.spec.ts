import { expect, test, type Page } from "@playwright/test";

async function signInAs(page: Page, login: string) {
  const res = await page.request.post("/auth/local", { data: { login } });
  expect(res.ok()).toBe(true);
  const userSocket = page.waitForEvent("websocket", (ws) => ws.url().includes("/api/sync/user/ws"));
  await page.goto("/");
  await userSocket;
  await expect(page.getByLabel("Message composer")).toBeVisible();
}

test.describe("Files in the chat input (desktop)", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium", "one viewport is enough for drag and drop");
  });

  test("a dropped file is uploaded, referenced in the message, and listed as a described resource", async ({ page }, testInfo) => {
    await signInAs(page, `e2e-upload-${testInfo.project.name}`);
    const composer = page.getByLabel("Message composer");

    const transfer = await page.evaluateHandle(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(["hello from a dropped file"], "dropped notes.txt", { type: "text/plain" }));
      return dt;
    });
    await composer.dispatchEvent("dragenter", { dataTransfer: transfer });
    await expect(page.getByText("Drop files to attach them")).toBeVisible();
    await composer.dispatchEvent("drop", { dataTransfer: transfer });

    // Uploaded to the user's own prefix; the message now names it.
    await expect(composer).toHaveValue(/@upload:upl_[a-f0-9]{24}\/dropped_notes\.txt/, { timeout: 15_000 });
    await expect(page.getByLabel("File uploads")).toHaveCount(0);

    await composer.press("End");
    await composer.pressSequentially("read the attachment");
    await page.getByRole("button", { name: "Send", exact: true }).click();

    // The Resources pane says what the entity is, not just its name.
    const resources = page.getByRole("list", { name: "Associated resources" });
    await expect(resources.getByText("dropped_notes.txt")).toBeVisible({ timeout: 30_000 });
    await expect(resources.getByText("Uploaded file")).toBeVisible();
  });

  test("the paperclip picks files too, and a failed upload says why", async ({ page }, testInfo) => {
    await signInAs(page, `e2e-upload-pick-${testInfo.project.name}`);
    const picker = page.locator('input[type="file"]');
    await picker.setInputFiles({ name: "empty.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) });
    await expect(page.getByRole("alert").filter({ hasText: "empty.txt" })).toContainText(/empty/i);

    await picker.setInputFiles({ name: "ok.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await expect(page.getByLabel("Message composer")).toHaveValue(/@upload:upl_[a-f0-9]{24}\/ok\.csv/, { timeout: 15_000 });
  });
});
