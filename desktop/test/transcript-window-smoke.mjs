// Non-live smoke for a long chat's sliding window of rows (src/ChatView.tsx, src/transcriptViewport.ts).
// A chat of 600 messages is seeded; no model runs. Scrolling up loads older rows until the first
// message is drawn (the newest rows are let go on the way); a selection keeps its rows while the
// window slides back down; Scroll to latest message brings the newest rows back and lands at the
// end; a press at the top of the scroll timeline jumps to its first mark. Build the window first.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { atHome, home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-window-"));
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
seedApp(dir);
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const long = { timeout: 120000 };

const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
ws.settings.onboarded = true;
ws.settings.aiSharing = "allow";
const bot = ws.bots[0];
const chatId = "window-chat";
const now = Date.now();
const messages = [];
const runs = [];
for (let t = 0; t < 300; t++) {
  const runId = "window-run-" + t;
  const time = now - (300 - t) * 60_000;
  messages.push({ role: "user", text: `Question ${t + 1} about the garden beds?`, runId, time });
  messages.push({
    role: "assistant",
    runId,
    time: time + 30_000,
    text: `## Answer ${t + 1}\n\nThe north bed takes ferns and hostas; water them in the morning.\n\n` +
      (t % 4 === 0 ? "```ts\n" + Array.from({ length: 30 }, (_, i) => `plant(${i}, "fern");`).join("\n") + "\n```\n\n" : "") +
      "- Mulch in spring\n- Stake each row",
  });
  runs.unshift({ id: runId, chatId, title: `Question ${t + 1}`, time, finished: time + 30_000, status: "Completed", detail: "", steps: [] });
}
ws.chats.unshift({ id: chatId, botId: bot.id, title: "Window chat", time: now, established: true, messages });
ws.runs.unshift(...runs);
writeFileSync(file, JSON.stringify(ws));

const app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env, timeout: 300000 });
try {
  const page = await home(app);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1190, 830));
  await atHome(page);
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), chatId);
  const row = (index) => page.locator(`#message-${chatId}-${index}`);
  const gap = () => page.evaluate(() => { const el = document.querySelector(".messages"); return el.scrollHeight - el.scrollTop - el.clientHeight; });
  const latest = page.getByRole("button", { name: "Scroll to latest message", exact: true });
  await expect(row(599)).toBeAttached(long);
  await expect.poll(gap, long).toBeLessThan(4);

  // ---- Scrolling up loads older rows until the first message is drawn; the newest are let go.
  await expect.poll(async () => {
    await page.evaluate(() => { document.querySelector(".messages").scrollTop = 0; });
    return row(0).count();
  }, { timeout: 120000, intervals: [250] }).toBe(1);
  await expect(row(599)).toHaveCount(0);
  await expect(latest).toBeVisible(long);
  const mounted = await page.locator(".messages [data-mid]").count();
  assert.ok(mounted <= 480, "the window holds at most its cap: " + mounted);

  // ---- A selection keeps its rows while the window slides back down.
  await page.evaluate((id) => {
    const text = document.getElementById(`message-${id}-1`).querySelector(".md");
    window.getSelection().selectAllChildren(text);
  }, chatId);
  const selected = await page.evaluate(() => window.getSelection().toString());
  assert.match(selected, /Answer 1/);
  for (let i = 0; i < 6; i++) {
    await page.evaluate(() => { const el = document.querySelector(".messages"); el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(300);
  }
  await expect(row(1)).toBeAttached();
  assert.equal(await page.evaluate(() => window.getSelection().toString()), selected, "the selection is kept");
  await page.evaluate(() => window.getSelection().removeAllRanges());

  // ---- Scroll to latest message brings the newest rows back and lands at the end.
  await latest.click();
  await expect(row(599)).toBeAttached(long);
  await expect.poll(gap, long).toBeLessThan(4);
  await expect(latest).toBeHidden(long);

  // ---- A press at the top of the scroll timeline jumps to its first mark, an older row than the window holds.
  const rail = page.locator(".scroll-timeline-rail");
  // The timeline shows while the chat scrolls.
  const middle = await page.locator(".messages").evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await page.mouse.move(middle.x, middle.y);
  await page.mouse.wheel(0, -200);
  await expect(page.locator(".scroll-timeline.visible")).toBeAttached(long);
  const box = await rail.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + 4 }; });
  await page.mouse.move(box.x, box.y + 40);
  await page.mouse.move(box.x, box.y);
  await page.mouse.down();
  await page.mouse.up();
  const first = Number(/Question (\d+)/.exec(await rail.getAttribute("aria-valuetext"))?.[1]);
  assert.ok(first > 0 && first < 100, "the first mark is an early question: " + first);
  const target = row((first - 1) * 2);
  await expect(target).toBeAttached(long);
  await expect.poll(() => target.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const view = el.closest(".messages").getBoundingClientRect();
    return box.bottom > view.top && box.top < view.bottom;
  }), long).toBe(true);
  assert.deepEqual(errors, [], "no errors on the page");
  console.log("Window: older rows load to the first message, a selection keeps its rows, Scroll to latest message and the scroll timeline land where they should.");
} finally {
  await app.close().catch(() => {});
}
