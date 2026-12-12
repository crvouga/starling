import { expect, test, type Page } from "@playwright/test";

const PR = "octo/app#7";

async function signInAs(page: Page, login: string) {
  const res = await page.request.post("/auth/local", { data: { login } });
  expect(res.ok()).toBe(true);
  const userSocket = page.waitForEvent("websocket", (ws) => ws.url().includes("/api/sync/user/ws"));
  await page.goto("/");
  await userSocket;
  await expect(page.getByLabel("Message composer")).toBeVisible();
}

async function send(page: Page, text: string) {
  await page.getByLabel("Message composer").fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

/** A thread with a Workspace (a page the viewer can frame) and a pull request (a site it cannot). */
async function threadWithResources(page: Page, login: string) {
  await signInAs(page, login);
  const main = page.locator('main[aria-label="Thread"]');
  await send(page, "/exec echo viewer-resource");
  await expect(main.getByText(/viewer-resource/).first()).toBeVisible({ timeout: 30_000 });
  await send(page, `/pr ${PR}`);
  await expect(main.getByText(/Command finished/).nth(1)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible({ timeout: 20_000 });
}

function views(page: Page) {
  const sidebar = page.getByRole("complementary", { name: "Resources" });
  const workspace = page.getByRole("region", { name: "Workspace", exact: true });
  return {
    sidebar, workspace,
    tabs: sidebar.getByRole("tablist", { name: "Resource tabs" }).getByRole("tab"),
    link: (name: RegExp) => sidebar.getByRole("link", { name }).first(),
    showing: (name: string | RegExp) => expect(workspace.getByRole("tab", { selected: true })).toHaveAccessibleName(name),
    thread: () => page.getByRole("button", {name:"Back to chat"}).click(),
  };
}

test("resources open beside the thread on desktop and fill the workspace on mobile", async ({ page, context, isMobile }, testInfo) => {
  await threadWithResources(page, `browser-${Date.now()}`);
  const { sidebar, workspace, tabs, link, showing, thread } = views(page);
  if (isMobile) await page.getByRole("button", { name: "Toggle resources pane" }).click();
  await expect(sidebar.getByRole("tab")).toHaveCount(0);

  await link(/Workspace/).click();
  await showing("Workspace");
  await expect(tabs).toHaveCount(2);
  await expect(page.getByRole("main").getByRole("tablist")).toHaveCount(0);
  const main = page.getByRole("main", { name: "Thread" });
  if (isMobile) await expect(main).toBeHidden();
  else {
    await expect(main.getByLabel("Message composer")).toBeVisible();
    const bounds = (await main.boundingBox())!;
    expect((await page.locator("#workspace-resource-view").boundingBox())!.x).toBeGreaterThanOrEqual(bounds.x + bounds.width);
    await page.getByRole("button", { name: "Expand resource" }).click();
    await expect(main).toBeHidden();
    await page.getByRole("button", { name: "Show thread alongside" }).click();
    await expect(main).toBeVisible();
  }
  const frame = page.frameLocator('iframe[title="Workspace"]');
  await expect(frame.getByText("Recent commands", { exact: false })).toBeVisible();
  await expect(page.locator('iframe[title="Workspace"]')).toHaveAttribute("sandbox", /allow-same-origin/);
  await expect(sidebar).toBeVisible();
  await expect(page).toHaveURL(/resource=/);
  const resourceUrl = page.url();
  await page.screenshot({ path: testInfo.outputPath("workspace-view.png") });
  await page.reload();
  await showing("Workspace");
  await expect(frame.getByText("Recent commands", { exact: false })).toBeVisible();
  if (isMobile) await thread();
  else await workspace.getByRole("tab", { name: "Resources", exact: true }).click();
  await expect(page.getByLabel("Message composer")).toBeVisible();
  await expect(page).not.toHaveURL(/resource=/);
  await page.goBack();
  await expect(page).toHaveURL(resourceUrl);
  await showing("Workspace");
  await page.goForward();
  if (isMobile) {
    await expect(page.getByLabel("Message composer")).toBeVisible();
    await page.goBack();
    await workspace.getByRole("tab", { name: "Resources", exact: true }).click();
  }
  await showing("Resources");
  const index = workspace.getByRole("region", { name: "All resources" });
  await index.getByRole("searchbox", { name: "Find a resource" }).fill("octo/app");
  await expect(index.getByRole("link")).toHaveCount(1);
  await index.getByRole("link", { name: /octo\/app#7/ }).click({ modifiers: ["ControlOrMeta"] });
  await showing("Resources");
  await expect(tabs).toHaveCount(3);
  expect(context.pages()).toHaveLength(1);
  await workspace.getByRole("tab", { name: PR, exact: true }).click();
  await showing(PR);
  await expect(workspace.getByRole("heading", { name: PR })).toBeVisible();
  await workspace.getByRole("button", { name: `Close ${PR}`, exact: true }).click();
  await expect(tabs).toHaveCount(2);
  if (!isMobile) {
    await page.keyboard.press("Alt+Shift+t");
    await showing(PR);
    await expect(tabs).toHaveCount(3);
    await page.keyboard.press("Alt+w");
    await expect(tabs).toHaveCount(2);
  }
  await workspace.getByRole("button", { name: "Close Workspace", exact: true }).click();
  if (isMobile) await thread();
  await expect(page.getByRole("tab", {name:"Thread", exact:true})).toHaveCount(0);
  await expect(page.getByLabel("Message composer")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("resource actions send work into the conversation and views have visible navigation", async ({ page, isMobile }) => {
  await threadWithResources(page, `actions-${Date.now()}`);
  const { sidebar, workspace, link, showing, thread } = views(page);
  if (isMobile) await page.getByRole("button", { name: "Toggle resources pane" }).click();
  await link(/octo\/app#7/).click();
  const quick = workspace.getByRole("group", { name: "Quick actions" });
  for (const name of ["Merge", "Resolve", "Babysit", "Stack PR…", "View on GitHub"]) await expect(quick.getByRole("button", { name, exact: true })).toBeVisible();
  // A sync acknowledgement can arrive while the user is pressing another tab.
  let acknowledge!: () => void;
  const acknowledgement = new Promise<void>((resolve) => { acknowledge = resolve; });
  await page.route("**/api/sync/mutate", async (route) => {
    if (route.request().postDataJSON()?.name === "sendMessage") await acknowledgement;
    await route.continue();
  });
  await quick.getByRole("button", { name: "Babysit", exact: true }).click();
  if (!isMobile) await showing(PR);
  await expect(page.getByRole("main", { name: "Thread" }).getByText(/until it is merged/).first()).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "waiting to sync" })).toBeVisible();
  if (isMobile) await page.goBack();
  const prTab = workspace.getByRole("tab", { name: PR, exact: true });
  await prTab.hover();
  const beforeAck = (await prTab.boundingBox())!;
  await page.mouse.down();
  acknowledge();
  await expect(page.getByRole("status").filter({ hasText: "waiting to sync" })).toHaveCount(0);
  expect((await prTab.boundingBox())!.y).toBeCloseTo(beforeAck.y, 0);
  await page.mouse.up();
  await showing(PR);
  await quick.getByRole("button", { name: "Stack PR…", exact: true }).click();
  await expect(page.getByLabel("Message composer")).toHaveValue(/^Stack a new pull request/);
  await expect(page.getByLabel("Message composer")).toBeFocused();
  await page.getByLabel("Message composer").fill("");
  if (isMobile) await page.goBack();
  await workspace.getByRole("button", {name:"Actions for " + PR}).click();
  await expect(page.getByRole("menuitem", { name: /Reload view/ })).toBeEnabled();
  await expect(page.getByRole("menuitem", { name: /Open in browser tab/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await workspace.getByRole("tab", {name:"Resources", exact:true}).click();
  await link(/Workspace/).click();
  await showing("Workspace");
  await workspace.getByRole("tab", {name:PR, exact:true}).click();
  await showing(PR);
  if (isMobile) await thread();
  else await workspace.getByRole("tab", {name:"Resources", exact:true}).click();
  if (!isMobile) {
    await sidebar.getByRole("button", { name: "Actions for octo/app#7", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: /^Resolve/ })).toBeVisible();
    await page.keyboard.press("Escape");
  }
});


test("an attached file opens its actual text as a safe workspace view", async ({ page, isMobile }) => {
  await signInAs(page, `file-view-${Date.now()}`);
  await send(page, "/exec printf '<h1>File body</h1>' > note.txt");
  await expect(page.getByRole("log", { name: "Conversation" })).toContainText("Command finished");
  await send(page, "@file:note.txt");
  await expect(page.getByRole("log", { name: "Conversation" })).toContainText("Simulated reply:");
  if (isMobile) await page.getByRole("button", { name: "Toggle resources pane" }).click();
  await page.getByRole("complementary", { name: "Resources" }).getByRole("link", { name: /note.txt/ }).click();
  const frame = page.frameLocator('iframe[title="note.txt"]');
  await expect(frame.getByText("<h1>File body</h1>", { exact: true })).toBeVisible();
  await expect(frame.getByRole("heading", { name: "File body", exact: true })).toHaveCount(0);
});

test("attach and reuse resources without starting a run or losing the draft", async ({ page, isMobile }) => {
  test.skip(isMobile, "Desktop split workspace");
  await signInAs(page, `references-${Date.now()}`);
  await send(page, "Quarterly planning");
  const log = page.getByRole("log", { name: "Conversation" });
  await expect(log).toContainText("Simulated reply");
  const composer = page.getByLabel("Message composer");
  await composer.fill("Compare these");
  const pane = page.getByRole("complementary", { name: "Resources" });
  const add = pane.getByRole("button", { name: "Add resource" });
  await add.click();
  await page.getByRole("menuitem", { name: /Other resource/ }).click();
  await pane.getByRole("textbox", { name: "Other resource" }).fill("Board meeting");
  await pane.getByRole("button", { name: "Attach", exact: true }).click();
  await expect(pane.getByRole("link", { name: /Board meeting/ })).toBeVisible();
  await add.click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: /Upload files/ }).click();
  await (await chooser).setFiles({ name: "orders.csv", mimeType: "text/csv", buffer: Buffer.from("order,total\nA,321") });
  await expect(pane.getByRole("link", { name: /orders.csv/ })).toBeVisible();
  await page.reload();
  await expect(pane.getByRole("link", { name: /Board meeting/ })).toBeVisible();
  await expect(composer).toHaveValue("Compare these");
  await expect(log).not.toContainText("orders.csv");
  await pane.getByRole("link", { name: /Board meeting/ }).click();
  const quick = pane.getByRole("group", { name: "Quick actions" });
  await expect(quick.locator("[data-a2ui-surface]").getByRole("button", { name: "Add to message" })).toBeVisible();
  await expect(pane.locator("iframe")).toHaveCount(0);
  await pane.getByRole("tab", { name: "Resources", exact: true }).click();
  await pane.getByRole("link", { name: /orders.csv/ }).click();
  await expect(page.getByRole("cell", { name: "321" })).toBeVisible();
  await page.getByRole("button", { name: "Actions for orders.csv" }).click();
  await page.getByRole("menuitem", { name: /Add to message/ }).click();
  await expect(composer).toHaveValue(/^Compare these\s+@upload:upl_\w+\/orders.csv /);
  const search = page.getByRole("searchbox", { name: "Find a thread" });
  await search.fill("not present");
  await expect(page.getByText("No matching threads.")).toBeVisible();
  await search.fill("planning");
  await expect(page.getByRole("region", { name: "Thread matches" }).getByRole("button", { name: /Quarterly planning/ })).toBeVisible();
});
