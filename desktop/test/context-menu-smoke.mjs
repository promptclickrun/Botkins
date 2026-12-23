// Non-live smoke for right-click menus: a chat thread row in a bot's Threads and a bot's row on the Bots page
// each open their menu at the cursor, in a layer on the body over the page and its bar, flipped to
// stay inside the window near its right and bottom edges, with focus on the first item. Escape, a
// click outside and picking an item close it.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { _electron, expect } from "@playwright/test";
import { home, openPlace } from "./welcome-helper.mjs";
import { openBotPart } from "./spaces-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-context-menu-"));
seedApp(dir);
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
const long = { timeout: 120000 };

const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
ws.settings.onboarded = true;
ws.settings.aiSharing = "allow";
const now = Date.now();
for (let i = 1; i <= 3; i++) {
  ws.chats.push({ id: randomUUID(), botId: ws.bots[0].id, title: "Fence plan " + i, time: now - i * 60000, established: true, messages: [{ role: "user", text: "Plan " + i }, { role: "assistant", text: "Here is plan " + i + "." }] });
}
writeFileSync(file, JSON.stringify(ws));

const app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env, timeout: 300000 });
try {
  const page = await home(app);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1190, 830));

  const menu = page.locator(".context-menu[role=menu]");
  const view = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  // Where the menu is, in which layer, and whether it is the topmost thing at its own middle.
  const where = () => menu.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((animation) => animation.finished));
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(20, r.height / 2));
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, parent: el.parentElement === document.body, topmost: el.contains(top), focused: el.contains(document.activeElement) };
  });
  async function rightClick(row, at) {
    await row.scrollIntoViewIfNeeded();
    const box = await row.boundingBox();
    const x = at === "start" ? box.x + 12 : box.x + box.width - 4;
    const y = at === "start" ? box.y + box.height / 2 : box.y + box.height / 2;
    await page.mouse.click(x, y, { button: "right" });
    await expect(menu).toBeVisible();
    return { x, y };
  }
  function inWindow(spot, what) {
    assert.ok(spot.left >= 0 && spot.top >= 0 && spot.right <= view.width && spot.bottom <= view.height, what + " stays in the window: " + JSON.stringify(spot));
    assert.ok(spot.parent, what + " is on the body");
    assert.ok(spot.topmost, what + " is over everything at its place");
    assert.ok(spot.focused, what + " has the focus");
  }

  // ---- An agent row, on the Bots page.
  await openPlace(page, "Bots");
  const agent = page.getByRole("region", { name: "Bots", exact: true }).locator(".bots-row").filter({ hasText: ws.bots[1].name }).first();
  await expect(agent).toBeVisible(long);
  const agentAt = await rightClick(agent, "start");
  let spot = await where();
  inWindow(spot, "the agent menu");
  assert.ok(Math.abs(spot.left - agentAt.x) <= 1, "the agent menu opens at the cursor's x: " + JSON.stringify({ spot, agentAt }));
  // A click outside closes it.
  await page.mouse.click(view.width / 2, 20);
  await expect(menu).toHaveCount(0);

  // ---- Opened at the window's bottom-right corner, it flips to the cursor's left and above it.
  const corner = { x: view.width - 6, y: view.height - 6 };
  await agent.evaluate((row, at) => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, button: 2 })), corner);
  await expect(menu).toBeVisible();
  spot = await where();
  inWindow(spot, "the menu at the corner");
  assert.ok(Math.abs(spot.right - corner.x) <= 1, "it opens to the cursor's left: " + JSON.stringify({ spot, corner }));
  assert.ok(Math.abs(spot.bottom - corner.y) <= 1, "it opens above the cursor: " + JSON.stringify({ spot, corner }));
  // Arrow keys move in it, and picking an item closes it.
  await page.keyboard.press("ArrowDown");
  assert.ok(await menu.evaluate((el) => el.contains(document.activeElement)), "focus stays in the menu");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await rightClick(agent, "start");
  await menu.getByRole("menuitem", { name: "Bot page", exact: true }).click();
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole("region", { name: ws.bots[1].name, exact: true })).toBeVisible();

  // ---- A thread row, in its bot's Threads.
  await openBotPart(page, ws.bots[0].name, "Threads");
  const threads = page.locator(".rowwrap").filter({ hasText: "Fence plan" });
  await expect(threads.first()).toBeVisible(long);
  const thread = threads.filter({ hasText: "Fence plan 2" }).first();
  const at = await rightClick(thread, "start");
  spot = await where();
  inWindow(spot, "the thread menu");
  // Below the cursor, or above it when the row is too low in the window for the whole menu.
  assert.ok(Math.abs(spot.left - at.x) <= 1 && Math.min(Math.abs(spot.top - at.y), Math.abs(spot.bottom - at.y)) <= 1, "the thread menu opens at the cursor: " + JSON.stringify({ spot, at }));
  await expect(menu.getByRole("menuitem", { name: /Rename/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  // With the menu gone, a click on a row opens its chat.
  await threads.filter({ hasText: "Fence plan 1" }).locator(".chatrow").click();
  await expect(page.locator("article.assistant")).toContainText("Here is plan 1.", long);

  assert.deepEqual(errors, []);
  console.log("Right-click menus: at the cursor on thread and agent rows, on top of everything, flipped at the edges, keyboard-ready.");
} finally {
  await app.close();
}
