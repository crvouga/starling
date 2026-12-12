import { test, expect } from "@playwright/test";

test("threads, attached resources and models can be dragged into a draft and opened after sending", async ({ browser, baseURL, isMobile }) => {
  test.skip(isMobile, "Desktop drag gestures");
  const proof = process.env.STARLING_PROOF_DIR;
  const viewport = { width: 1440, height: 900 };
  const context = await browser.newContext({ baseURL, viewport, recordVideo: proof ? { dir: proof, size: viewport } : undefined });
  const page = await context.newPage();
  const pause = async () => { if (proof) await page.waitForTimeout(850); };
  try {
    await page.request.post("/auth/local", { data: { login: "drag-" + Date.now() } });
    await page.goto("/");
    const input = page.getByLabel("Message composer");
    const send = async (title: string) => {
      await input.fill(title);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByRole("log")).toContainText("Simulated reply: " + title);
    };
    await send("Review quarterly targets");
    await page.getByRole("button", { name: "New thread", exact: true }).click();
    await send("Prepare the board update");
    await page.getByLabel("Upload to resources").setInputFiles({ name: "Forecast.csv", mimeType: "text/csv", buffer: Buffer.from("Region,Revenue\nWest,24000\nEast,31000") });
    const file = page.getByRole("link", { name: /Forecast.csv/ });
    await expect(file).toBeVisible();
    await input.fill("Compare the forecast with these targets and draft a one-page brief.");
    await pause();
    await page.getByRole("button", { name: /Review quarterly targets/ }).dragTo(input);
    await expect(page.getByRole("button", { name: /^Remove @thread:/ })).toBeVisible();
    await pause();
    await file.dragTo(input);
    await expect(page.getByRole("button", { name: /^Remove @upload:/ })).toBeVisible();
    await pause();
    await page.getByRole("button", { name: "Choose model" }).click();
    await pause();
    await page.getByRole("button", { name: /Kimi K2/ }).dragTo(input);
    await expect(page.getByRole("button", { name: /^Remove @model:/ })).toBeVisible();
    await expect(input).toHaveValue("Compare the forecast with these targets and draft a one-page brief.");
    await page.mouse.move(900, 500);
    await pause();
    if (proof) await page.screenshot({ path: proof + "/context.png" });
    await page.reload();
    await expect(page.getByRole("button", {name: /^Remove @/})).toHaveCount(3);
    await expect(input).toHaveValue("Compare the forecast with these targets and draft a one-page brief.");
    await pause();
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const reference = page.getByRole("log").getByRole("button", { name: "Review quarterly targets" });
    await expect(reference).toBeVisible();
    await expect(page.getByRole("button", {name: /^Remove @/})).toHaveCount(0);
    await pause();
    await reference.click();
    await expect(page.getByRole("heading", { name: "Review quarterly targets" })).toBeVisible();
    await pause();
  } finally {
    await context.close();
    if (proof) await page.video()?.saveAs(proof + "/navigate.webm");
  }
});

test("drag a message into chat and find another thread’s file from the composer",async({page,isMobile})=>{
  test.skip(isMobile,"Pointer drag on desktop");
  await page.request.post("/auth/local",{data:{login:"refs-"+Date.now()}});
  await page.goto("/");
  const input=page.getByLabel("Message composer");
  const send=async(text:string)=>{
    await input.fill(text);
    await page.getByRole("button",{name:"Send",exact:true}).click();
    await expect(page.getByRole("log")).toContainText("Simulated reply");
  };
  await send("Launch budget");
  await page.getByLabel("Upload to resources").setInputFiles({name:"Estimates.csv",mimeType:"text/csv",buffer:Buffer.from("Cost\n42000")});
  await expect(page.getByRole("link",{name:/Estimates.csv/})).toBeVisible();
  await page.getByRole("button",{name:"New thread",exact:true}).click();
  await send("Review vendor proposals");
  await page.getByRole("button",{name:"Reference message"}).first().dragTo(input);
  await expect(page.getByRole("button",{name:/^Remove @ref:message/})).toBeVisible();
  await input.fill("Compare with @Estimates");
  await page.getByRole("option",{name:/Estimates.csv/}).click();
  await page.getByRole("button",{name:"Send",exact:true}).click();
  const log=page.getByRole("log");
  await expect(log.getByRole("button",{name:/Message · Review vendor/})).toBeVisible();
  await log.getByRole("button",{name:"Estimates.csv",exact:true}).click();
  await expect(page.getByRole("cell",{name:"42000"})).toBeVisible();
  await expect(page.getByRole("heading",{name:"Launch budget"})).toBeVisible();
});
