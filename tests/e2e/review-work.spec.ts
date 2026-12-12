import { expect, test } from "@playwright/test";

test("review a published diagram and apply an approved, saved Sheet script twice", async ({browser,baseURL,isMobile})=>{
  test.skip(isMobile,"Combined desktop walkthrough");
  const proof=process.env.STARLING_PROOF_DIR;
  const viewport={width:1440,height:900};
  const context=await browser.newContext({baseURL,viewport,recordVideo:proof ? {dir:proof,size:viewport}:undefined});
  const page=await context.newPage();
  const button=(name:string)=>page.getByRole("button",{name,exact:true});
  const shot=async (name:string)=>{
    if (!proof) return;
    await page.waitForTimeout(1100);
    await page.screenshot({path:proof+"/"+name+".png"});
  };
  const send=async (text:string)=>{
    await page.getByLabel("Message composer").fill(text);
    await button("Send").click();
  };
  try {
    await page.request.post("/auth/local",{data:{login:"proof-"+Date.now()}});
    await page.goto("/");
    await send("Render a PNG diagram of how a file moves from sandbox to Resources to chat");
    const image=page.getByRole("log").locator("img[src^='/api/uploads/']").first();
    await expect.poll(async()=>image.evaluate((el:HTMLImageElement)=>el.naturalWidth)).toBe(1200);
    await shot("diagram");
    await page.reload();
    await expect(image).toBeVisible();
    await page.getByRole("log").getByRole("link",{name:/^file-journey.png/}).click();
    await expect(page.getByRole("region",{name:"file-journey.png"})).toBeVisible();
    await shot("diagram-file");
    await page.getByRole("tab",{name:"Resources",exact:true}).click();
    await button("Add resource").click();
    await page.getByRole("menuitem",{name:"Google Sheet"}).click();
    await shot("connect");
    await button("Attach Google Sheet").click();
    const sheet=page.locator('a[data-resource-id^="sheets:"]').first();
    await sheet.click();
    await button("Inspect range").click();
    const current=page.getByRole("table",{name:"Current values"});
    await expect(current).toContainText("24000");
    await shot("inspect");
    await send("Set West revenue to 28000 in the connected sheet");
    await expect(page.getByTestId("sheet-source")).toContainText("28000");
    await expect(current).toContainText("24000");
    await shot("approve");
    await button("Approve and run").click();
    await expect(current).toContainText("28000");
    await expect(page.getByRole("table",{name:"Before"})).toContainText("24000");
    await shot("verified");
    await page.reload();
    await button("Approve and rerun").click();
    await expect(page.getByText("run · Succeeded")).toHaveCount(2);
    await page.getByRole("heading",{name:"Verification history"}).evaluate(el => el.scrollIntoView({ block: "start" }));
    await shot("history");
    await button("Revoke access").click();
    await button("Confirm revoke").click();
    await expect(button("Approve and rerun")).toHaveCount(0);
    await expect(page.getByText("revoke · Succeeded")).toBeVisible();
    await shot("revoked");
  } finally {
    await context.close();
    if(proof) await page.video()?.saveAs(proof+"/review.webm");
  }
});
