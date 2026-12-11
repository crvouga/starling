import { test, expect } from "@playwright/test";

test("swarm tasks open as children of their parent", async ({ browser, baseURL, isMobile }) => {
  test.skip(isMobile, "Desktop drag gestures");
  const proof = process.env.STARLING_PROOF_DIR;
  const viewport = { width: 1440, height: 900 };
  const context = await browser.newContext({ baseURL, viewport, recordVideo: proof ? { dir: proof, size: viewport } : undefined });
  const page = await context.newPage();
  const pause = async () => { if (proof) await page.waitForTimeout(850); };
  try {
    await page.request.post("/auth/local", { data: { login: "swarm-" + Date.now() } });
    await page.goto("/");
    const input = page.getByLabel("Message composer");
    const send = async (title: string) => {
      await input.fill(title);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByRole("log")).toContainText("Simulated reply: " + title);
    };
    await send("Prepare the quarterly review");
    await page.getByRole("button", { name: "Swarm", exact: true }).click();
    await page.getByLabel("Swarm name").fill("Board review");
    await page.getByLabel("Task 1 title").fill("Revenue outlook");
    await page.getByLabel("Task 1 instruction").fill("Summarize the revenue assumptions for the board.");
    await page.getByLabel("Task 2 title").fill("Hiring plan");
    await page.getByLabel("Task 2 instruction").fill("Draft questions about headcount and hiring dates.");
    await pause();
    if (proof) await page.screenshot({ path: proof + "/assign.png" });
    await page.getByRole("button", { name: /Launch swarm/ }).click();
    const child = page.getByLabel("Delegation", {exact:true}).getByRole("button", { name: /Hiring plan/ });
    await expect(child).toBeVisible();
    await pause();
    await page.getByLabel(/Collapse children of/).click();
    await pause();
    await page.getByLabel(/Expand children of/).click();
    await pause();
    await child.click();
    await expect(page.getByRole("log")).toContainText("Simulated reply: Draft questions");
    await pause();
    if (proof) await page.screenshot({ path: proof + "/child.png" });
    await page.getByTitle("Open parent thread").click();
    await expect(child).toBeVisible();
    await pause();
    if (proof) await page.screenshot({ path: proof + "/family.png" });
  } finally {
    await context.close();
    if (proof) await page.video()?.saveAs(proof + "/swarm.webm");
  }
});
