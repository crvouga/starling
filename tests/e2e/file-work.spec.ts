import { expect, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";

test("working files keep edits when switching tabs and save copies to the same thread", async ({page, isMobile}) => {
  test.skip(isMobile, "Desktop workspace with multiple resource tabs");
  await page.request.post("/auth/local", {data: {login:"edit-" + Date.now()}});
  await page.goto("/");
  await page.getByLabel("Message composer").fill("Plan the board meeting");
  await page.getByRole("button",{name:"Send",exact:true}).click();
  await expect(page.getByRole("log")).toContainText("Simulated reply");
  const add = async (name:string) => {
    await page.getByRole("button",{name:"Add resource"}).click();
    await page.getByRole("menuitem",{name:"New file"}).click();
    await page.getByRole("textbox",{name:"New file"}).fill(name);
    await page.getByRole("button",{name:"Create",exact:true}).click();
    await expect(page.getByRole("tab",{name,selected:true})).toBeVisible();
  };
  const list = page.getByRole("tab",{name:"Resources", exact:true});
  await add("Minutes.md");
  await page.getByRole("button",{name:"Edit",exact:true}).click();
  const text = page.getByLabel("File contents");
  await text.fill("# Q4 minutes\n\n- Budget approved");
  await list.click();
  await add("Expenses.xlsx");
  await page.getByLabel("Formula bar").fill("3400");
  await page.getByLabel("Formula bar").press("Enter");
  await expect(page.getByRole("cell",{name:"3400"})).toBeVisible();
  await page.getByRole("button",{name:/Save (as|a) copy/}).click();
  await expect(page.getByText(/Saved Expenses-copy.xlsx/).first()).toBeVisible();
  await page.getByRole("tab",{name:"Minutes.md"}).click();
  await expect(text).toHaveValue(/Budget approved/);
  page.once("dialog", async dialog => { await dialog.dismiss(); });
  await page.getByRole("button",{name:"Close Minutes.md"}).click();
  await expect(text).toBeVisible();
  await page.getByRole("button",{name:"Save a copy"}).click();
  await expect(page.getByText(/Saved Minutes-copy.md/)).toBeVisible();
  await list.click();
  await page.reload();
  await page.getByRole("link",{name:/Minutes-copy.md/}).click();
  await expect(page.getByRole("heading",{name:"Q4 minutes"})).toBeVisible();
  await list.click();
  await page.getByRole("link",{name:/Expenses-copy.xlsx/}).click();
  await expect(page.getByRole("cell",{name:"3400"})).toBeVisible();
});

test("edit a Word document and recover the saved paragraph after reload", async ({page, isMobile}) => {
  await page.request.post("/auth/local", {data:{login:"word-" + Date.now()}});
  const buffer = zipSync({"word/document.xml":strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Initial plan</w:t></w:r></w:p></w:body></w:document>')});
  const upload = await page.request.post("/api/uploads?name=plan.docx", {data:Buffer.from(buffer)});
  await page.goto("/");
  await page.getByLabel("Message composer").fill("@upload:" + (await upload.json()).id + "/plan.docx");
  await page.getByRole("button",{name:"Send",exact:true}).click();
  await page.getByRole("log").getByRole("link",{name:"plan.docx"}).first().click();
  await page.getByRole("button",{name:"Edit text"}).click();
  await page.getByRole("button",{name:"Initial plan"}).click();
  await page.getByLabel("Selected text").fill("Revised plan");
  await page.getByRole("button",{name:"Save a copy"}).click();
  await expect(page.getByText("Copy saved")).toBeVisible();
  await page.getByRole("tab",{name:"Resources",exact:true}).click();
  await page.reload();
  await page.getByRole("link",{name:/plan-copy.docx/}).click();
  await expect(page.getByText("Revised plan")).toBeVisible();
  if (isMobile) await page.getByRole("button",{name:"Back to chat"}).click();
  await expect(page.getByLabel("Message composer")).toBeVisible();
});

test("extract a nested archive member and reopen it as a working file", async ({ page }) => {
  await page.request.post("/auth/local", { data: { login: "zip-" + Date.now() } });
  const archive = zipSync({
    "Finance/Budget.csv": strToU8("Region,Forecast\nWest,28000\n"),
    "Notes/Review.md": strToU8("# Review"),
  });
  const upload = await page.request.post("/api/uploads?name=Board.zip", { data: Buffer.from(archive) });
  await page.goto("/");
  await page.getByLabel("Message composer").fill("@upload:" + (await upload.json()).id + "/Board.zip");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("log").getByRole("link", { name: "Board.zip" }).first().click();
  await page.getByLabel("Find in archive").fill("budget");
  await expect(page.getByText("Notes/Review.md")).toHaveCount(0);
  await page.getByRole("button", { name: "Extract Finance/Budget.csv" }).click();
  await expect(page.getByText(/Saved Budget.csv/)).toBeVisible();
  await page.getByRole("tab", { name: "Resources", exact: true }).click();
  await page.getByRole("link", { name: /Budget.csv/ }).click();
  await expect(page.getByRole("cell", { name: "28000" })).toBeVisible();
});
