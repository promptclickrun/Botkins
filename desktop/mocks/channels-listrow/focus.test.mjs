// Keyboard and focus checks for the Channels group mock, in a real Chromium.
//   node --test mocks/channels-listrow/focus.test.mjs        (from desktop/)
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

async function fresh(mode = "light") {
  page?.close();
  page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(server.resolvedUrls.local[0] + "?mode=" + mode);
  await page.waitForSelector(".mock-lr-row");
  assert.deepEqual(errors, []);
  // A focusable thing before the list, so Tab enters it as a person would.
  await page.evaluate(() => {
    const b = document.createElement("button");
    b.id = "before";
    b.textContent = "before";
    document.querySelector("main").prepend(b);
  });
  await page.focus("#before");
}
const focused = () => page.evaluate(() => document.activeElement?.dataset.channel ?? document.activeElement?.tagName.toLowerCase());

test("each row is one focus target with a count and a chevron, and the group is one tab stop", async () => {
  await fresh();
  const rows = await page.$$eval(".mock-lr-row", (els) =>
    els.map((el) => ({
      tabIndex: el.tabIndex,
      focusablesInside: el.querySelectorAll("a,button,input,select,textarea,[tabindex]").length,
      count: el.querySelector(".mock-lr-count")?.firstChild?.textContent,
      chevron: !!el.querySelector(".mock-lr-chevron[aria-hidden='true']"),
      name: document.getElementById(el.getAttribute("aria-labelledby")).textContent,
    })),
  );
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.tabIndex), [0, -1, -1, -1]);
  for (const r of rows) {
    assert.equal(r.focusablesInside, 0);
    assert.match(r.count, /^\d+$/);
    assert.ok(r.chevron);
  }
  assert.equal(rows[0].name, "Slack · Engineering");

  await page.keyboard.press("Tab");
  assert.equal(await focused(), "slack-eng");
  await page.keyboard.press("Tab");
  assert.notEqual(await focused(), "telegram-home", "Tab leaves the list instead of walking its rows");
});

test("arrows, Home, End and typeahead move the single tab stop without wrapping", async () => {
  await fresh();
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowUp");
  assert.equal(await focused(), "slack-eng");
  await page.keyboard.press("ArrowDown");
  assert.equal(await focused(), "telegram-home");
  await page.keyboard.press("End");
  assert.equal(await focused(), "imessage-mac");
  await page.keyboard.press("ArrowDown");
  assert.equal(await focused(), "imessage-mac");
  await page.keyboard.press("Home");
  assert.equal(await focused(), "slack-eng");
  await page.keyboard.press("d");
  assert.equal(await focused(), "discord-community");
  const tabIndexes = await page.$$eval(".mock-lr-row", (els) => els.map((el) => el.tabIndex));
  assert.deepEqual(tabIndexes, [-1, -1, 0, -1]);
});

for (const how of ["Enter", "Space", "click"]) {
  test(`${how} opens details one level deeper; Back restores focus to the originating row`, async () => {
    await fresh();
    await page.keyboard.press("Tab");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    if (how === "click") await page.click("[data-channel='discord-community']");
    else await page.keyboard.press(how);

    await page.waitForSelector(".mock-lr-detail");
    assert.equal(await page.$(".mock-lr-row"), null, "the list is replaced, not expanded inline");
    assert.equal(await page.textContent(".mock-lr-title"), "Discord · Community");
    assert.equal(await page.evaluate(() => document.activeElement?.className), "mock-lr-title");

    await page.click(".mock-lr-back");
    await page.waitForSelector(".mock-lr-row");
    assert.equal(await focused(), "discord-community");
    const tabIndexes = await page.$$eval(".mock-lr-row", (els) => els.map((el) => el.tabIndex));
    assert.deepEqual(tabIndexes, [-1, -1, 0, -1]);
  });
}

test("Back by keyboard and Escape also return focus to the originating row", async () => {
  await fresh("dark");
  await page.keyboard.press("Tab");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".mock-lr-detail");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.className), "mock-lr-back");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".mock-lr-row");
  assert.equal(await focused(), "imessage-mac");

  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".mock-lr-detail");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".mock-lr-row");
  assert.equal(await focused(), "slack-eng");
});

test("draws with Ink tokens in light and dark", async () => {
  for (const [mode, ink] of [["light", "rgb(0, 0, 0)"], ["dark", "rgb(255, 255, 255)"]]) {
    await fresh(mode);
    const color = await page.$eval(".mock-lr-headline", (el) => getComputedStyle(el).color);
    assert.equal(color, ink);
    const shots = process.env.MOCK_SHOTS;
    if (shots) {
      await page.evaluate(() => document.getElementById("before").remove());
      await page.keyboard.press("Tab");
      await page.keyboard.press("ArrowDown");
      await page.locator("main").screenshot({ path: `${shots}/channels-listrow-${mode}.png` });
      await page.keyboard.press("Enter");
      await page.locator("main").screenshot({ path: `${shots}/channels-listrow-${mode}-detail.png` });
    }
  }
});
