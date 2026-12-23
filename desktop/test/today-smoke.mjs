// Uses real local Copilot sessions and temporary sample sources. Set BOTKINS_LIVE=1 for model turns.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { home, openBot, openPlace, search } from "./welcome-helper.mjs";
import { openApp, openSpaces } from "./spaces-helper.mjs";
import { createSources } from "./fixtures/sources.mjs";
import { readPersistedWorkspace, seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-today-"));
const fixtures = createSources(dir);
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
// A new workspace has no bots; this smoke starts with the three test bots (test/starter.mjs).
seedApp(dir);
delete env.ELECTRON_RUN_AS_NODE;
const launch = () =>
  _electron.launch({
    args: process.env.BOTKINS_BINARY ? [] : ["."],
    executablePath: process.env.BOTKINS_BINARY,
    env,
  });
let app = await launch(),
  page = await home(app);
const snapshot = () => page.evaluate(() => window.botkins.snapshot());
const button = (name) => page.getByRole("button", { name, exact: true });
const entry = () =>
  page.getByRole("combobox", { name: "Message", exact: true });
const watch = (fn) =>
  expect.poll(fn, { timeout: 150000, intervals: [200, 500, 1000] });
const readDisk = () => readPersistedWorkspace(join(dir, "data"));
async function pick(command) {
  // Typed in full, a command closes the list: it is already chosen.
  await entry().fill("/" + command.slice(0, -1));
  await expect(
    page.getByRole("option", { selected: true }).first(),
  ).toContainText(command.replace(/^tool:/, ""), { timeout: 45000 });
  await entry().press("Tab");
  await expect(entry()).toHaveValue("/" + command + " ");
}
async function finishTurn(before) {
  await watch(async () => {
    const s = await snapshot();
    return s.runs.length > before && s.runs[0].status !== "Working";
  }).toBe(true);
  const s = await snapshot();
  assert.equal(s.runs[0].status, "Completed", s.runs[0].detail);
  return s;
}
async function submit(command, suffix) {
  await pick(command);
  if (suffix)
    await entry()
      .press("End")
      .then(() => entry().pressSequentially(suffix));
  const before = (await snapshot()).runs.length;
  await button("Send message").click();
  return finishTurn(before);
}
/** A Settings page that is a row on another: its entry in the side list, then its row. */
async function settings(entry, name) {
  await openPlace(page, "Settings");
  const d = page.getByRole("dialog", { name: "Settings", exact: true });
  await d.getByRole("tab", { name: entry, exact: true }).click();
  await d.getByRole("button", { name: new RegExp("^" + name) }).click();
}
try {
  await openBot(page, "Pip");
  await entry().fill("/");
  await page
    .getByRole("option", { name: /^today-panel / })
    .waitFor({ timeout: 45000 });
  await entry().press("Escape");
  assert.equal(await page.getByRole("listbox").count(), 0);
  // Panels are in a bot's Spaces: none yet, and a way to make one.
  await openSpaces(page);
  await page.locator(".all-spaces").getByText("No spaces yet", { exact: true }).waitFor();
  await button("New space").waitFor();
  await openPlace(page, "Bots");
  await button("New bot").click();
  await page.getByLabel("Name", { exact: true }).fill("Almanac");
  await page.getByLabel("Role", { exact: true }).fill("Panel editor");
  await page
    .getByLabel("Instructions", { exact: true })
    .fill("Maintain accurate panels. Use the tools the user requests.");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Create bot", exact: true })
    .click();
  // Skills, a plugin and an MCP server are added once for every bot (Settings › Skills and › MCP servers).
  // The operating-system folder picker is replaced with a fixed choice; the main process still reads the real folders.
  for (const [kind, path] of [["folder", fixtures.skills], ["plugin", fixtures.plugin]]) {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, path);
    assert.equal((await page.evaluate(() => window.botkins.addSkillFolder({ bots: "all" }))).kind, kind);
  }
  assert.deepEqual(
    (await page.evaluate((json) => window.botkins.importMcpServers(json, { bots: "all" }), readFileSync(fixtures.mcp, "utf8"))).added,
    ["botkins-sample"],
  );
  // A bot's Capabilities are a row of Edit bot: "Capabilities" opens Almanac's page at them.
  const almanac = (await snapshot()).bots.find((b) => b.name === "Almanac");
  await page.evaluate((botId) => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: { tab: "Capabilities", botId } })), almanac.id);
  await page.getByRole("region", { name: "Capabilities", exact: true }).getByText("What Almanac can use", { exact: true }).waitFor();
  await button("Inspect capabilities").click();
  await page
    .getByRole("heading", { name: "Available to Almanac" })
    .waitFor({ timeout: 45000 });
  await page.getByText(/^MCP servers \(/).click();
  await page
    .getByText("botkins-sample · connected", { exact: true })
    .waitFor();
  await search(page, "New chat");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Almanac/ })
    .click();
  await page
    .locator(".chathead")
    .getByRole("heading", { name: "Almanac" })
    .waitFor();
  await pick("sample-skill");
  await settings("Devices", "Storage");
  await button("Clear cache").click();
  await page
    .getByRole("dialog", { name: "Clear cache on this computer?" })
    .getByRole("button", { name: "Clear cache", exact: true })
    .click();
  await page.getByText("Cache cleared.", { exact: true }).waitFor();
  assert.equal(
    (await page.evaluate(() => window.botkins.cacheInfo())).catalogs,
    0,
  );
  await button("Close dialog").click();
  console.log(
    "Home, Today, bot creation, configured sources, live discovery, slash selection and cache clearing passed.",
  );

  if (process.env.BOTKINS_LIVE === "1") {
    let s = await submit("sample-skill", "");
    assert.equal(s.runs[0].skill, "sample-skill");
    assert.ok(
      s.chats[0].messages.at(-1).text.includes(fixtures.skillProof),
      "Expected fixture " +
        fixtures.skillProof +
        " in " +
        JSON.stringify(s.chats[0].messages.at(-1)).slice(0, 250),
    );
    s = await submit("sample-pack:plugin-sample", "");
    assert.equal(s.runs[0].skill, "sample-pack:plugin-sample");
    assert.ok(
      s.chats[0].messages.at(-1).text.includes(fixtures.pluginProof),
      s.chats[0].messages.at(-1).text.slice(0, 180),
    );
    // The tool is called from a new chat. In the chat above, the fixture skills (which say "reply
    // with only this identifier, do not use tools") are still loaded in the open session, and a
    // model may follow them instead of calling a tool.
    await search(page, "New chat");
    await page.getByRole("dialog").getByRole("button", { name: /Almanac/ }).click();
    await expect.poll(async () => (await snapshot()).chats[0].messages.length).toBe(0);
    // The new chat's own composer replaces the previous chat's; type only once it is there.
    await page.getByText("botkins-sample-read_sample").first().waitFor({ state: "detached" }).catch(() => {});
    await expect(entry()).toHaveValue("");
    await page.waitForTimeout(500);
    // Only the synthetic read-only fixture may receive approval in this test.
    const approval = page
      .getByRole("region", { name: "Approval request" })
      .filter({ hasText: "botkins-sample" })
      .filter({ hasText: "read_sample" });
    const approve = approval
      .getByRole("button", { name: "Allow once", exact: true })
      .click({ timeout: 45000 })
      .catch(() => {});
    s = await submit(
      "tool:botkins-sample-read_sample",
      "Return the sample identifier verbatim.",
    );
    void approve;
    assert.ok(
      readFileSync(fixtures.receipt, "utf8").includes(fixtures.toolProof),
    );
    assert.ok(s.chats[0].messages.at(-1).text.includes(fixtures.toolProof));
    console.log(
      "Verified separate filesystem skill, plugin skill and MCP tool invocation through slash selections.",
    );

    await openSpaces(page);
    await button("New space").click();
    const sheet = page.getByRole("dialog", { name: "New space", exact: true });
    // It starts from App; this request says all it needs itself.
    await sheet.getByRole("button", { name: "App", exact: true }).click();
    await sheet
      .getByRole("combobox", { name: "Bot", exact: true })
      .selectOption({ label: "Almanac" });
    await sheet
      .getByLabel("What should it show?")
      .fill(
        'Create a panel with key "sample-count", title "Sample count", a metric labeled Samples with value 3, and a table with the columns Name and Count and the rows Alpha, 1 and Beta, 2. Do not ask me anything. Set a routine with today_routine using cron "* * * * *" in UTC. Its exact refresh instructions are: Set the metric value to 4 using today_publish; keep the title and the table. Use no outside sources.',
      );
    const before = s.runs.length;
    await sheet.getByRole("button", { name: "Create", exact: true }).click();
    s = await finishTurn(before);
    assert.equal(s.panels.length, 1);
    const p = s.panels[0];
    assert.equal(p.routine?.cron, "* * * * *");
    assert.equal(p.routine.enabled, true);
    assert.equal(p.blocks.find((b) => b.type === "metric").value, "3");
    const panel = () => page.getByRole("dialog", { name: "Sample count", exact: true });
    await openApp(page, "Sample count");
    await panel().getByRole("table").waitFor();
    const hiddenAt = Date.now();
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].close(),
    );
    assert.equal(
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].isVisible(),
      ),
      false,
    );
    await watch(() =>
      readDisk().runs.some(
        (r) =>
          r.trigger === "scheduled" &&
          r.time >= hiddenAt &&
          r.status === "Completed",
      ),
    ).toBe(true);
    assert.equal(
      readDisk().panels[0].blocks.find((b) => b.type === "metric").value,
      "4",
    );
    await app.evaluate(({ app }) => app.emit("activate"));
    await button("Manage Sample count").click();
    await button("Pause routine").click();
    await button("Resume routine").waitFor();
    await button("Close dialog").click();
    const updated = (await snapshot()).panels[0];
    await app.close();
    app = await launch();
    page = await home(app);
    await openApp(page, "Sample count");
    await panel().getByRole("table").waitFor();
    const restored = (await snapshot()).panels[0];
    assert.equal(restored.id, p.id);
    assert.equal(restored.revision, updated.revision);
    assert.equal(restored.routine.enabled, false);
    assert.equal(restored.lastCheck.status, "Updated");
    await search(page, "Activity");
    await page
      .getByRole("button", { name: /Update Sample count.*Scheduled/ })
      .first()
      .click();
    // The run opens beside the list, with the way to its chat.
    await page.locator(".run-detail").getByRole("button", { name: "Open chat", exact: true }).click();
    await expect(page.locator(".chathead-title")).toContainText("Almanac");
    console.log(
      "Real bot published a rich panel, set a cron job and refreshed it with the window closed. Pausing, restart persistence and Activity routing passed.",
    );
  }
} finally {
  await app.close();
  // Conversations' Copilot state lives in the test's data folder and goes with it.
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
