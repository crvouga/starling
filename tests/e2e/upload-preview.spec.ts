import { expect, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";

test("uploaded files open in the viewer with worksheet switching, safe text, images, PDF and downloads", async ({ page, isMobile }) => {
  test.skip(isMobile, "Desktop exercises the shared preview components");
  const auth = await page.request.post("/auth/local", { data: { login: `preview-${Date.now()}` } });
  expect(auth.ok()).toBe(true);
  const workbook = zipSync({
    "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="First" r:id="a"/><sheet name="Second" r:id="b"/></sheets></workbook>'),
    "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="a" Target="worksheets/a.xml"/><Relationship Id="b" Target="worksheets/b.xml"/></Relationships>'),
    "xl/worksheets/a.xml": strToU8('<worksheet><row><c><v>1234</v></c></row></worksheet>'),
    "xl/worksheets/b.xml": strToU8('<worksheet><row><c><v>5678</v></c></row></worksheet>'),
  });
  await page.setContent('<p style="break-after: page">First page</p><p>Second page</p>');
  const files = [
    { name: "data.xlsx", buffer: Buffer.from(workbook) },
    { name: "table.csv", buffer: Buffer.from("Name,Value\n<img onerror=alert()>,42") },
    { name: "pixel.png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvqoAAAAABJRU5ErkJggg==", "base64") },
    { name: "document.pdf", buffer: await page.pdf() },
  ];
  const refs = [];
  for (const file of files) {
    const response = await page.request.post("/api/uploads?name=" + file.name, { data: file.buffer });
    expect(response.ok()).toBe(true);
    refs.push(`@upload:${(await response.json()).id}/${file.name}`);
  }
  await page.goto("/");
  await page.getByLabel("Message composer").fill(refs.join(" "));
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const resources = page.getByRole("log", { name: "Conversation" });
  const open = async (name: string) => {
    await resources.getByRole("link", { name }).first().click({ timeout: 10000 });
    return page.getByRole("region", { name, exact: true });
  };
  const excel = await open("data.xlsx");
  await expect(excel.getByRole("cell", { name: "1234" })).toBeVisible();
  await excel.getByRole("button", { name: "Second" }).click();
  await expect(excel.getByRole("cell", { name: "5678" })).toBeVisible();
  const download = page.waitForEvent("download");
  await excel.getByRole("link", { name: "Download" }).click();
  expect((await download).suggestedFilename()).toBe("data.xlsx");
  const csv = await open("table.csv");
  await expect(csv.getByRole("cell", { name: "<img onerror=alert()>" })).toBeVisible();
  await expect(csv.locator("img")).toHaveCount(0);
  const image = await open("pixel.png");
  await expect(image.locator("img")).toHaveJSProperty("naturalWidth", 1);
  const pdf = await open("document.pdf");
  await expect(pdf.locator("canvas")).toHaveAttribute("width", "1600");
  await pdf.getByRole("button", { name: "Next page" }).click();
  await expect(pdf.locator("canvas")).toHaveAttribute("aria-label", "Page 2");
  await expect(pdf.locator("canvas")).toHaveAttribute("width", "1600");
});
