// Non-live smoke for following the reply after a send. A long chat is seeded and the window gets
// snapshots as a turn would send them (the echo, steps, the streaming reply, the end), so no model
// runs. Sending pins the view to the end, even from higher up; while pinned the view follows the
// reply and its tool steps (the turn's live segment is in the rail); scrolling up unpins it and new
// content no longer moves it; scrolling back to the end or sending again pins it again; the turn's
// quiet line appearing under the reply at the end does not unpin it.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { _electron, expect } from "@playwright/test";
import { atHome, home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-autoscroll-"));
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
seedApp(dir);
// The folder goes when the smoke ends, passed or not.
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
delete env.ELECTRON_RUN_AS_NODE;
const launch = () => _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env, timeout: 300000 });
const long = { timeout: 120000 };

let app;

// A chat long enough to scroll, in made-up words.
const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
ws.settings.onboarded = true;
ws.settings.aiSharing = "allow";
const bot = ws.bots[0];
const chatId = randomUUID(), now = Date.now();
const messages = [], runs = [];
for (let i = 1; i <= 14; i++) {
  const runId = randomUUID();
  messages.push({ role: "user", text: `Question ${i}: what should the garden club plant along the north fence this spring?`, runId });
  messages.push({
    role: "assistant",
    runId,
    text:
      `Answer ${i}. Shade-tolerant plants do well there: ferns, hostas and wild ginger. Water them in the morning, and add a layer of mulch to keep the soil cool.\n\n` +
      (i % 3 === 0 ? "A planting note:\n\n```text\nrow 1: ferns, 40 cm apart\nrow 2: hostas, 60 cm apart\n```\n\nKeep `row 2` clear of the path." : "Mark each row with a stake so the club can find it after the first frost."),
  });
  runs.unshift({ id: runId, chatId, title: `Question ${i}`, time: now - (15 - i) * 60000, status: "Completed", detail: "" });
}
ws.chats.unshift({ id: chatId, botId: bot.id, title: "Garden plan", time: now, established: false, messages });
ws.runs.unshift(...runs);
writeFileSync(file, JSON.stringify(ws));


let page;
const geometry = () => page.evaluate(() => { const el = document.querySelector(".messages"); return { top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }; });
const atEnd = async () => (await geometry()).gap < 4;
const button = () => page.getByRole("button", { name: "Scroll to latest message", exact: true });
app = await launch();
try {
  page = await home(app);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1190, 830));
  await atHome(page);
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), chatId);
  await expect(page.locator("article.assistant")).toHaveCount(14, long);
  await expect(page.locator('.messages')).toHaveCSS('overflow-anchor', 'none');
  await expect.poll(atEnd, long).toBe(true);
  // The window's own snapshot, held here: the test sends the turn's states and answers Send itself.
  const fixture = await page.evaluate(() => window.botkins.snapshot());
  await app.evaluate(({ ipcMain }, snapshot) => {
    // A restarted workspace may already number snapshots from the wall clock.
    globalThis.fixture = { ...snapshot, seq: (snapshot.seq ?? 0) + 1e9 };
    ipcMain.removeHandler("snapshot");
    ipcMain.handle("snapshot", () => globalThis.fixture);
    ipcMain.removeHandler("send");
    ipcMain.handle("send", (_event, chatId, text, options) => { globalThis.heldSend = { chatId, text, options }; });
  }, fixture);
  const publish = (change) => app.evaluate(({ BrowserWindow }, change) => {
    const f = globalThis.fixture;
    const chat = f.chats.find((c) => c.id === change.chatId);
    if (change.echo) chat.messages.push({ role: "user", text: globalThis.heldSend.text, clientMessageId: globalThis.heldSend.options.clientMessageId, time: Date.now(), runId: change.run.id });
    if (change.run) f.runs = [change.run, ...f.runs.filter((r) => r.id !== change.run.id)];
    if (change.stream !== undefined) f.streams = { ...f.streams, [change.chatId]: change.stream };
    if (change.reply) {
      chat.messages.push({ role: "assistant", text: change.reply, runId: change.run.id });
      f.streams = { ...f.streams };
      delete f.streams[change.chatId];
    }
    f.seq += 1;
    BrowserWindow.getAllWindows()[0].webContents.send("changed", f);
  }, change);
  const input = page.getByRole("combobox", { name: "Message", exact: true });
  const line = "Here is a long line of the reply that keeps growing as the bot writes more of it. ".repeat(5) + "\n\n";
  async function turn(title) {
    const t = Date.now();
    const run = { id: randomUUID(), chatId, title, time: t, status: "Working", detail: "", steps: [] };
    await input.click();
    await input.fill(title);
    await input.press("Enter");
    await publish({ chatId, echo: true, run });
    return { run, text: "", t };
  }
  async function grow(live, times = 1) {
    for (let i = 0; i < times; i++) {
      const n = live.run.steps.length;
      live.run.steps = [...live.run.steps, { id: "s" + n, name: "bash", label: "Step " + n, status: "Done", started: live.t + n, finished: live.t + n + 1, input: JSON.stringify({ command: "echo", description: "Step " + n }) }];
      live.text += line;
      await publish({ chatId, run: live.run, stream: live.text });
      await page.waitForTimeout(200);
    }
  }

  // ---- Scrolled up, then a send: the view goes to the end and pins there.
  await page.locator(".messages").evaluate((el) => el.scrollBy({ top: -900, behavior: "instant" }));
  await expect(button()).toBeVisible(long);
  const first = await turn("Plant list please");
  await expect.poll(atEnd, long).toBe(true);
  await expect(button()).toBeHidden(long);
  // While pinned, the reply and its steps keep the view at the end.
  await grow(first, 6);
  await expect(page.locator('article.assistant.live')).toHaveCount(1);
  await expect(page.locator('.live-work .ripple')).toHaveCount(1);
  await expect.poll(atEnd, long).toBe(true);
  await expect(button()).toBeHidden();

  // ---- Scrolling up unpins: new content no longer moves the view.
  await page.locator(".messages").evaluate((el) => el.scrollBy({ top: -700, behavior: "instant" }));
  await expect(button()).toBeVisible(long);
  await expect(page.locator('.messages')).toHaveCSS('overflow-anchor', 'auto');
  const before = (await geometry()).top;
  await grow(first, 4);
  await page.waitForTimeout(300);
  assert.equal((await geometry()).top, before, "the view did not move while the reply grew");
  // ---- Scrolling back to the end pins again, and the view follows once more.
  await page.locator(".messages").evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: "instant" }));
  await expect(button()).toBeHidden(long);
  await grow(first, 3);
  await expect.poll(atEnd, long).toBe(true);

  // ---- The turn ends: the line stays above the answer, and the view stays pinned.
  first.run.status = "Completed";
  first.run.finished = Date.now();
  await publish({ chatId, run: first.run, reply: first.text });
  await expect(page.locator(".work-story-line").last()).toBeVisible(long);
  await expect.poll(atEnd, long).toBe(true);
  await expect(button()).toBeHidden();

  // ---- Unpinned, then a second send: pinned again, and the new reply is followed.
  await page.locator(".messages").evaluate((el) => el.scrollBy({ top: -900, behavior: "instant" }));
  await expect(button()).toBeVisible(long);
  const second = await turn("And the shade list");
  await expect.poll(atEnd, long).toBe(true);
  await grow(second, 5);
  await expect.poll(atEnd, long).toBe(true);
  await expect(button()).toBeHidden();
  assert.deepEqual(errors, [], "no errors on the page");
  console.log("Autoscroll: a send pins to the end, the reply is followed, a scroll-up unpins, and the end or a new send pins again.");
} finally {
  await app.close().catch(() => {});
}
