import { test, expect } from "@playwright/test";

test("ordinary child threads use the same composer and report back", async ({ browser, baseURL, isMobile }) => {
  test.skip(isMobile, "Desktop drag gestures");
  const proof = process.env.STARLING_PROOF_DIR;
  const viewport = { width: 1440, height: 900 };
  const context = await browser.newContext({ baseURL, viewport, recordVideo: proof ? { dir: proof, size: viewport } : undefined });
  const page = await context.newPage();
  const pause = async () => { if (proof) await page.waitForTimeout(850); };
  try {
    await page.request.post("/auth/local", { data: { login: "family-" + Date.now() } });
    await page.goto("/");
    const input = page.getByLabel("Message composer");
    const send = async (title: string) => {
      await input.fill(title);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByRole("log")).toContainText("Simulated reply: " + title);
    };
    await send("Prepare the quarterly review");
    const sidebar = page.getByRole("complementary", { name: "Threads" });
    for (const title of ["Review revenue assumptions", "Check hiring dates"]) {
      await page.getByRole("button", {name:"Thread actions", exact:true}).click();
      await pause();
      await page.getByRole("menuitem", {name:"New child thread"}).click();
      await expect(page.getByTitle("Open parent thread")).toBeVisible();
      await send(title);
      await pause();
      await page.getByTitle("Open parent thread").click();
      await expect(page.getByRole("heading", {name:"Prepare the quarterly review"})).toBeVisible();
    }
    const child = sidebar.getByRole("button",{name:/Check hiring dates/});
    await expect(child).toBeVisible();
    await page.getByLabel(/Collapse children of/).click();
    await pause();
    await expect(child).toBeHidden();
    await page.getByLabel(/Expand children of/).click();
    await pause();
    await child.click();
    await expect(page.getByRole("log")).toContainText("Simulated reply: Check hiring dates");
    await pause();
    if (proof) await page.screenshot({ path: proof + "/child.png" });
    await page.getByTitle("Open parent thread").click();
    await expect(child).toBeVisible();
    await pause();
    if (proof) await page.screenshot({ path: proof + "/simplified.png" });
  } finally {
    await context.close();
    if (proof) await page.video()?.saveAs(proof + "/simplified.webm");
  }
});
