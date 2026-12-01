// Keyboard, focus and look checks for Settings › Channels (src/ChannelsSettings.tsx), run on the real
// screen with a fixture in a real Chromium. Not in `npm test`: CI has no Playwright browser.
//   node --test mocks/channels-listrow/focus.test.mjs        (from desktop/; MOCK_SHOTS=<dir> saves pictures)
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

const desktop = fileURLToPath(new URL("../..", import.meta.url));
let server, browser, page;

before(async () => {
  server = await createServer({
    configFile: desktop + "vite.config.mjs",
    root: fileURLToPath(new URL(".", import.meta.url)),
    server: { port: 0, host: "127.0.0.1", fs: { allow: [desktop] } },
    logLevel: "silent",
  });
  await server.listen();
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

const CONNECTED = "[aria-label='Connected channels'] .nav-row";

async function fresh(mode = "light") {
  await page?.close();
  page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(server.resolvedUrls.local[0] + "?mode=" + mode);
  await page.waitForSelector(CONNECTED);
  await page.waitForTimeout(100);
  assert.deepEqual(errors, []);
  assert.equal(await page.$(".set-error"), null, "the screen shows no error");
  await page.evaluate(() => {
    const b = document.createElement("button");
    b.id = "before";
    b.textContent = "before";
    document.querySelector("main").prepend(b);
  });
  await page.focus("#before");
}
const focused = () => page.evaluate(() => document.activeElement?.dataset.key ?? document.activeElement?.className);

test("the index is grouped rows with a count and a chevron, one focus target each, one tab stop per group", async () => {
  await fresh();
  const rows = await page.$$eval(CONNECTED, (els) =>
    els.map((el) => ({
      key: el.dataset.key,
      tabIndex: el.tabIndex,
      inside: el.querySelectorAll("a,button,input,select,textarea,[tabindex]").length,
      count: el.querySelector(".nav-row-count")?.firstChild?.textContent,
      chevron: !!el.querySelector(".nav-row-chevron[aria-hidden='true']"),
    })),
  );
  assert.deepEqual(rows.map((r) => r.key), ["slack-eng", "telegram-home", "discord-community", "imessage-mac"]);
  assert.deepEqual(rows.map((r) => r.count), ["12", "3", "0", "27"]);
  assert.deepEqual(rows.map((r) => r.tabIndex), [0, -1, -1, -1]);
  for (const r of rows) assert.ok(r.inside === 0 && r.chevron, r.key);
  assert.equal(await page.$("select, input:not([type=search])"), null, "no forms on the index: they are one level deeper");

  await page.keyboard.press("Tab");
  assert.equal(await focused(), "slack-eng");
  await page.keyboard.press("Tab");
  assert.equal(await focused(), "add", "Tab goes to the next group, not the next row");
});

test("arrows, Home, End and typeahead move the tab stop without wrapping", async () => {
  await fresh();
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowUp");
  assert.equal(await focused(), "slack-eng");
  await page.keyboard.press("End");
  assert.equal(await focused(), "imessage-mac");
  await page.keyboard.press("ArrowDown");
  assert.equal(await focused(), "imessage-mac");
  await page.keyboard.press("d");
  assert.equal(await focused(), "discord-community");
  assert.deepEqual(await page.$$eval(CONNECTED, (els) => els.map((el) => el.tabIndex)), [-1, -1, 0, -1]);
});

for (const how of ["Enter", "Space", "click"]) {
  test(`${how} opens a connection one level deeper; Back restores focus to its row`, async () => {
    await fresh();
    await page.keyboard.press("Tab");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    if (how === "click") await page.click("[data-key='discord-community']");
    else await page.keyboard.press(how);
    await page.waitForSelector(".nav-page");
    assert.equal(await page.$(CONNECTED), null);
    assert.equal(await page.textContent(".nav-page-title"), "Discord · Community");
    assert.equal(await focused(), "nav-page-title");
    assert.ok(await page.$("select"), "the connection's settings are on its page");

    await page.click(".nav-back");
    await page.waitForSelector(CONNECTED);
    assert.equal(await focused(), "discord-community");
    assert.deepEqual(await page.$$eval(CONNECTED, (els) => els.map((el) => el.tabIndex)), [-1, -1, 0, -1]);
  });
}

test("Escape and Back by keyboard return focus too, also from the Manage group", async () => {
  await fresh("dark");
  await page.keyboard.press("Tab");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".nav-page");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await focused(), "nav-back");
  await page.keyboard.press("Enter");
  await page.waitForSelector(CONNECTED);
  assert.equal(await focused(), "imessage-mac");

  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowDown");
  assert.equal(await focused(), "pairings");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".nav-page");
  await page.keyboard.press("Escape");
  await page.waitForSelector(CONNECTED);
  assert.equal(await focused(), "pairings");
});

test("real brand marks for Telegram, Discord and iMessage; Slack keeps its letter; Ink in light and dark", async () => {
  for (const [mode, ink] of [["light", "rgb(0, 0, 0)"], ["dark", "rgb(255, 255, 255)"]]) {
    await fresh(mode);
    const tiles = await page.$$eval(CONNECTED, (els) => els.map((el) => el.querySelector(".app-logo")?.classList.contains("app-brand-tile")));
    assert.deepEqual(tiles, [false, true, true, true]);
    assert.equal(await page.$eval(".nav-row-title", (el) => getComputedStyle(el).color), ink);
    const shots = process.env.MOCK_SHOTS;
    if (shots) {
      await page.evaluate(() => document.getElementById("before").remove());
      await page.keyboard.press("Tab");
      await page.keyboard.press("ArrowDown");
      await page.locator("main").screenshot({ path: `${shots}/channels-${mode}.png` });
      await page.keyboard.press("Enter");
      await page.locator("main").screenshot({ path: `${shots}/channels-${mode}-detail.png` });
    }
  }
});
