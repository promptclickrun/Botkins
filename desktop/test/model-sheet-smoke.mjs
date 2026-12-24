// The model and reasoning sheet (src/ModelPicker.tsx) in the production renderer with sample data: a chat's sheet
// from its header, how it is laid out, the five thinking sliders, what Apply writes, and narrow and dark
// windows. settings-smoke covers the bot and global sheets. No live provider is used.
//
//   xvfb-run -a node test/model-sheet-smoke.mjs
//   BOTKINS_MODEL_SHOTS=<folder> xvfb-run -a node test/model-sheet-smoke.mjs   also saves screenshots
import { _electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-model-sheet-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
const shots = process.env.BOTKINS_MODEL_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
// Signed out, with no plan usage: a picture never shows anyone's real account.
const env = { ...process.env, BOTKINS_DATA_DIR: dir, BOTKINS_SIGNED_OUT: "1" };
delete env.ELECTRON_RUN_AS_NODE;
seedApp(dir);
const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
const now = Date.now();
ws.settings.onboarded = true;
ws.settings.aiSharing = "allow";
ws.settings.model = { model: "gemini-3-pro", provider: "copilot", reasoningEffort: "high" };
delete ws.settings.modelUnset;
ws.bots = [["gordie", "Gordie", "mallow", "Chief of staff"], ["glory", "Glory", "orbit", "Research"]].map(([id, name, head, role]) => (
  { id, name, role, instructions: "Help.", face: "idle", look: { head, palette: "original" } }));
const chatId = "00000000-0000-4000-8000-000000000001", runId = "00000000-0000-4000-8000-000000000002";
ws.chats = [{ id: chatId, botId: "gordie", title: "Main", main: true, time: now, established: true, messages: [
  { role: "user", runId, text: "Plan the launch week." },
  { role: "assistant", runId, text: "Monday is the preview, Wednesday the post, and Friday stays clear for replies." },
] }];
ws.runs = [{ id: runId, chatId, title: "Main", time: now, status: "Completed", detail: "" }];
writeFileSync(file, JSON.stringify(ws));

const catalog = [
  { id: "gemini-3-pro", name: "Gemini 3 Pro", provider: "copilot", providerName: "GitHub Copilot", efforts: ["low", "high"], defaultEffort: "low" },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "copilot", providerName: "GitHub Copilot", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { id: "gpt-5.5-mini", name: "GPT-5.5 mini", provider: "codex", providerName: "ChatGPT", efforts: ["low", "medium"], defaultEffort: "low" },
  { id: "deepseek-v4", name: "DeepSeek V4", provider: "codex", providerName: "ChatGPT", efforts: [] },
].map((m) => ({ available: true, contextWindow: 200000, ...m }));

const app = await _electron.launch({ args: [".", "--no-sandbox"], env });
const errors = [];
try {
  await app.firstWindow();
  await app.evaluate(({ ipcMain }, catalog) => {
    ipcMain.removeHandler("models");
    ipcMain.handle("models", () => catalog);
    ipcMain.removeHandler("providerUsage");
    ipcMain.handle("providerUsage", () => []);
  }, catalog);
  const page = await home(app);
  page.setDefaultTimeout(10000);
  page.on("pageerror", (e) => errors.push(e.message));
  const resize = (width, height) => app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height]);
  const shoot = async (name) => {
    if (!shots) return;
    for (const theme of ["light", "dark"]) {
      await page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), theme);
      await page.locator(`html[data-mode="${theme}"]`).waitFor();
      await page.waitForTimeout(450);
      await page.screenshot({ path: join(shots, `desktop-${name}-${theme}.png`) });
    }
    await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));
  };
  await resize(1280, 860);
  await page.reload();
  await page.locator(".face-home").waitFor();
  await page.locator(".face-band").first().click();
  const button = page.getByRole("button", { name: /^Model: / });
  await button.waitFor();
  await expect(button).toHaveAccessibleName(/Gemini 3 Pro/);
  const sheet = page.locator("dialog.model-dialog");
  const slider = sheet.getByRole("slider", { name: "Reasoning" });
  const apply = sheet.getByRole("button", { name: "Apply to this chat" });
  // Title, card, list and Apply stand one under the other, each as tall as what it holds, inside the window.
  const laidOut = async (what) => {
    const box = await sheet.evaluate((el) => {
      const r = (q) => { const b = el.querySelector(q)?.getBoundingClientRect(); return b && { top: b.top, bottom: b.bottom, height: b.height }; };
      const b = el.getBoundingClientRect();
      return { top: b.top, bottom: b.bottom, right: b.right, win: [innerWidth, innerHeight], title: r(".mp-top"), card: r(".mp-card"), main: r(".mp-main"), apply: r(".mp-apply"), wide: el.scrollWidth - el.clientWidth };
    });
    const ok = box.title.top - box.top < 30 && box.title.height < 70 && box.card.top - box.title.bottom < 30 && box.main.height >= 150 &&
      box.main.top >= box.card.bottom && (!box.apply || (box.apply.height < 70 && box.apply.bottom <= box.bottom + 1)) &&
      box.right <= box.win[0] && box.bottom <= box.win[1] && box.wide <= 0;
    assert.ok(ok, what + ": " + JSON.stringify(box));
  };
  await button.click();
  await expect(sheet.getByRole("heading", { name: "This chat" })).toBeVisible();
  await expect(sheet).toContainText("Global default");
  await expect(slider).toHaveAttribute("aria-valuetext", "High");
  await page.waitForTimeout(400);
  await laidOut("as it opens");
  await shoot("chat");

  // Each of the five sliders draws its own scene here, and is dragged and stepped the same way.
  const scenes = new Set();
  await sheet.getByRole("button", { name: "Copilot", exact: true }).click();
  await sheet.getByRole("option", { name: /Claude Opus 5.5/ }).click();
  for (const thinkingStyle of ["bands", "peek", "crew", "juggle", "melt"]) {
    await page.evaluate((thinkingStyle) => window.botkins.setPreferences({ appearance: { thinkingStyle } }), thinkingStyle);
    await page.waitForTimeout(400);
    scenes.add(await sheet.locator(".ts-scene").innerHTML());
    await slider.focus();
    await slider.press("Home");
    await expect(slider).toHaveAttribute("aria-valuetext", "Low");
    await slider.press("ArrowRight");
    await expect(slider).toHaveAttribute("aria-valuetext", "Medium");
    const track = await slider.boundingBox();
    await page.mouse.move(track.x + track.width / 2, track.y + track.height / 2);
    await page.mouse.down();
    await page.mouse.move(track.x + track.width - 8, track.y + track.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect(slider).toHaveAttribute("aria-valuetext", "High");
    await laidOut(thinkingStyle);
    await shoot("slider-" + thinkingStyle);
  }
  assert.equal(scenes.size, 5, "five different sliders");

  await resize(620, 640);
  await page.waitForTimeout(400);
  assert.ok(await sheet.evaluate((el) => { const b = el.getBoundingClientRect(); return b.right <= innerWidth && b.bottom <= innerHeight && el.scrollWidth <= el.clientWidth; }));
  await expect(apply).toBeInViewport();
  await shoot("narrow");
  await resize(1280, 860);
  // The model is checked with the host's own catalog, which has no provider here: save it as the host would.
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("setModel");
    ipcMain.handle("setModel", (_e, ...args) => { globalThis.modelWrites = [...(globalThis.modelWrites ?? []), args]; });
  });
  await apply.click();
  await expect(sheet).toHaveCount(0);
  const wrote = await app.evaluate(() => globalThis.modelWrites);
  assert.deepEqual(wrote, [["chat", chatId, { model: "claude-opus-5-5", provider: "copilot", reasoningEffort: "high" }]]);

  assert.deepEqual(errors, []);
  console.log("Model sheet smoke passed.");
} finally {
  await app.close();
}
