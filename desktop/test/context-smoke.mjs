// Smoke for the bot avatar beside its name on each reply, and the chat header's context details popup in a
// project's workspace: a chat on its own page has its context in the bot's profile (src/face/face.css).
// Seeds a chat with context and usage data. Set CONTEXT_SHOTS to a folder to save screenshots.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { _electron, expect } from "@playwright/test";
import { atHome, home, openChat, openPlace } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";
import { openWork } from "./work-pane-helper.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-context-"));
const shots = process.env.CONTEXT_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
// A new workspace has no bots; this smoke starts with the three test bots (test/starter.mjs).
seedApp(dir);
delete env.ELECTRON_RUN_AS_NODE;
const launch = () => _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });

// Seed before first launch: the host imports the JSON workspace into SQLite on startup.
const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
ws.settings.onboarded = true;
ws.settings.aiSharing = "allow";
const bot = ws.bots[0];
const chatId = randomUUID(), r1 = randomUUID(), r2 = randomUUID(), now = Date.now();
ws.projects = [{ id: "p-context", name: "Context project", description: "", color: "teal", folders: [], todos: [], lastUsed: now, createdAt: now }];
ws.chats.unshift({
  id: chatId, botId: bot.id, projectId: "p-context", title: "Context check", time: now, established: false,
  context: { current: 48200, limit: 128000, system: 9100, tools: 21400, conversation: 16800, messages: 6, updatedAt: now,
    cache: { status: "warm", expiresAt: now + 3600000, ttlObserved: "1h", ttlRequestedMs: 3600000 } },
  messages: [
    { role: "user", text: "First question", runId: r1 },
    { role: "assistant", text: "First answer", runId: r1 },
    { role: "user", text: "Second question", runId: r2 },
    { role: "assistant", text: "Second answer\n\n| Item | Status |\n| --- | --- |\n| Layout | Ready |", runId: r2 },
  ],
});
ws.runs.unshift(
  { id: r2, chatId, title: "Second question", time: now, status: "Completed", detail: "", firstTokenMs: 2900, model: { provider: "copilot", model: "gpt-test" },
    usage: { input: 30000, output: 400, cacheRead: 22000, cacheWrite: 0, apiCost: 1, apiParts: { input: .6, output: .3, cacheRead: .1, cacheWrite: 0 }, model: "gpt-test" } },
  { id: r1, chatId, title: "First question", time: now - 60000, status: "Completed", detail: "", usage: { input: 20000, output: 300, cacheRead: 0, cost: 1, model: "gpt-test" } },
);
writeFileSync(file, JSON.stringify(ws));

const app = await launch();
try {
  await app.firstWindow();
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("models");
    ipcMain.handle("models", () => ["copilot", "claude"].map(provider => ({
      id: "gpt-test", name: "GPT Test", provider, available: true, efforts: ["low", "medium", "high"], contextWindow: 128000, maxOutput: 16000, vision: true,
    })));
  });
  const page = await home(app);
  const resize = (width, height) => app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height]);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await resize(1440, 900);
  await atHome(page);
  await openChat(app, chatId);
  // Each reply shows the bot's avatar beside its name.
  const replies = page.locator("article.assistant");
  await expect(replies).toHaveCount(2);
  for (let i = 0; i < 2; i++) {
    await expect(replies.nth(i).locator("b.speaker .bot-avatar").first()).toBeVisible();
    await expect(replies.nth(i).locator("b.speaker")).toContainText(bot.name);
  }
  // One centered column for messages and composer in a wide window. A table may use all of it.
  const wide = await page.evaluate(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const middle = r => r.left + r.width / 2;
    const chat = box(".chat-main"), column = box(".chat-column"), composer = box(".composewrap .composer-shell"), table = box(".md-table");
    return { ok: column.width < 800 && column.width > 700 && Math.abs(middle(column) - middle(chat)) <= 9 &&
      Math.abs(composer.left - column.left) < 2 && Math.abs(composer.width - column.width) < 18 && table.right <= column.right + 1,
      chat: chat.width, column: [column.left, column.width], composer: [composer.left, composer.width], table: table.width };
  });
  assert.ok(wide.ok, "the thread and composer are one centered column: " + JSON.stringify(wide));
  // The same thread from its channel, which has no conversation of its own yet.
  await openPlace(page, "Channels");
  await page.locator(".channel-row", { hasText: "Context project" }).click();
  await page.getByRole("tab", { name: "Chats", exact: true }).click();
  await page.getByRole("tabpanel", { name: "Chats" }).getByRole("button", { name: /Context check/ }).first().click();
  await expect(replies).toHaveCount(2);
  // Chat options says how full the window is, and opens the details popup with its makeup and token use.
  const options = page.locator(".chathead-tools").getByRole("button", { name: "Chat options" });
  const openContext = async () => {
    await options.click();
    await page.getByRole("menuitem", { name: "More", exact: true }).click();
    const row = page.getByRole("menuitem", { name: /^Context window/ });
    await expect(row).toContainText("38% used");
    await row.click();
  };
  await openContext();
  const popup = page.getByRole("dialog", { name: "Context window details" });
  await popup.waitFor();
  for (const text of ["48.2k / 128k", "System prompt", "9.1k", "Tool definitions", "21.4k", "Conversation", "16.8k", "79.8k free", "This chat", "2 turns", "Time to first token"])
    await expect(popup).toContainText(text);
  const layout = () => page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const chat = rect(".chat-main"), panel = rect(".context-details"), composer = rect(".composewrap");
    const action = rect(".cd-buttons button:last-child");
    return {
      width: chat.width, popup: panel.width, gap: composer.top - panel.bottom,
      fits: document.querySelector(".cd-body").scrollWidth <= document.querySelector(".cd-body").clientWidth,
      inside: panel.left >= chat.left && panel.right <= chat.right && panel.top >= rect(".chathead").bottom,
      reachable: !!document.elementFromPoint(action.x + action.width / 2, action.y + action.height / 2)?.closest(".cd-buttons"),
      columns: rect(".cd-budget-card").right < rect(".cd-cost").left,
    };
  });
  const full = await layout();
  console.log("Wide thread", full);
  assert.ok(full.popup >= 640 && full.columns && full.inside && full.reachable && full.gap >= 8);
  if (shots)
    for (const theme of ["light", "dark"]) {
      await page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), theme);
      await page.locator(`html[data-mode="${theme}"]`).waitFor();
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(shots, `context-${theme}.png`) });
    }
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);
  await expect(options).toBeFocused();
  await page.locator(".face-model").click();
  const picker = page.locator(".work-pane");
  await expect(picker.getByRole("listbox", { name: "Model", exact: true })).toBeVisible();
  assert.ok((await picker.boundingBox()).width >= 420);
  if (shots) await page.screenshot({ path: join(shots, "models.png") });
  await resize(800, 560);
  await expect.poll(() => picker.evaluate(el => el.offsetWidth < 800 && el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press("Escape");
  const input = page.getByRole("combobox", { name: "Message", exact: true });
  await input.fill("Draft line\n".repeat(12));
  // One column when the chat is narrow. With no side menu beside it, that is only in a narrow window.
  await resize(500, 560);
  await openContext();
  await expect(popup).toBeVisible();
  await expect.poll(layout).toMatchObject({ inside: true, reachable: true, columns: false, fits: true });
  const body = popup.getByRole("region", { name: "Context usage and cost" });
  await page.keyboard.press("PageDown");
  await expect.poll(() => body.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await popup.locator("summary").click();
  await expect(popup.locator(".cd-keys")).toBeVisible();
  await expect.poll(async () => (await layout()).gap).toBeGreaterThanOrEqual(8);
  if (shots) await page.screenshot({ path: join(shots, "short.png") });
  await resize(1440, 900);
  await expect.poll(layout).toMatchObject({ inside: true, reachable: true, columns: true });
  await popup.getByRole("button", { name: "Close context details" }).click();
  await openWork(page, "Artifacts");
  await openContext();
  await expect.poll(layout).toMatchObject({ inside: true, reachable: true });
  // The workspace's bars take part of the height, so this is as short a chat as 560px gives a page of its own.
  await resize(1440, 680);
  await expect.poll(() => page.evaluate(() => innerHeight)).toBeLessThanOrEqual(680);
  console.log("Short split pane", await layout());
  await expect.poll(async () => (await layout()).gap).toBeGreaterThanOrEqual(8);
  await expect.poll(layout).toMatchObject({ inside: true, reachable: true, fits: true });
  await expect(page.locator(".composer-actions")).toBeInViewport({ ratio: 1 });
  if (shots) await page.screenshot({ path: join(shots, "studio.png") });
  await page.keyboard.press("Escape");
  await expect(input).toHaveValue("Draft line\n".repeat(12));
  assert.deepEqual(errors, []);
  console.log("Reply avatars and the context details popup passed.");
} finally {
  await app.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
