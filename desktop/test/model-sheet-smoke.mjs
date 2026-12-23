// The model and reasoning sheet (src/ModelPicker.tsx) in the production renderer with sample data: a chat's sheet
// from its header, its maker's mark, an old level the new model lacks, what Apply writes, and narrow and dark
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
  // Gemini through Copilot: Google's generic mark, never GitHub's.
  await expect(button.locator('.provider-icon[data-provider="copilot"]')).toHaveCount(0);
  await expect(button.locator('[data-maker="Google"]')).toHaveCount(1);
  await expect(button).toHaveAccessibleName(/Gemini 3 Pro.*made by Google/);

  const sheet = page.getByRole("dialog", { name: "Model" }); // under the model button
  await button.click();
  await expect(sheet.getByRole("heading", { name: "This chat" })).toBeVisible();
  await expect(sheet.locator(".mp-card")).toContainText("Global default");
  await expect(sheet.getByRole("option", { name: /Gemini 3 Pro/ })).toHaveAttribute("aria-selected", "true");
  assert.equal(await sheet.getByRole("button", { name: /^(Bot|Global) default$/ }).count(), 0, "one target per sheet");
  await expect(sheet).not.toContainText(/% of .* left/);
  // The title and the model's card sit at the top; the rest is for the list.
  assert.ok(await sheet.evaluate((el) => el.querySelector(".mp-card").getBoundingClientRect().top - el.getBoundingClientRect().top < 80));
  // Dark: the provider marks and the Fast switch stay readable on the sheet.
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "dark" } }));
  await page.locator('html[data-mode="dark"]').waitFor();
  await expect.poll(() => sheet.evaluate((el) => {
    const lum = (node, prop) => { const c = document.createElement("canvas").getContext("2d", { willReadFrequently: true }); c.fillStyle = getComputedStyle(node)[prop]; c.fillRect(0, 0, 1, 1);
      const [r, g, b] = [...c.getImageData(0, 0, 1, 1).data].map((v) => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
    const ratio = (a, b) => (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    const page = lum(el.querySelector(".model-picker"), "backgroundColor"), fast = el.querySelector(".ts-fast-btn");
    return Math.min(ratio(lum(el.querySelector(".mp-chip"), "color"), page), fast ? ratio(lum(fast, "color"), lum(fast, "backgroundColor")) : 21, ratio(lum(el.querySelector(".mp-name"), "color"), page));
  })).toBeGreaterThan(4.5);
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));
  await shoot("chat");

  // High isn't one of the new model's levels: it says so, offers only what there is, and waits.
  const apply = sheet.getByRole("button", { name: "Apply to this chat" });
  await sheet.getByRole("button", { name: "ChatGPT" }).click();
  await sheet.getByRole("option", { name: /GPT-5.5 mini/ }).click();
  await expect(sheet.getByRole("alert")).toHaveText("GPT-5.5 mini has no High reasoning. Choose Low or Medium.");
  const levels = sheet.getByRole("slider", { name: "Reasoning" });
  await expect(levels).toHaveAttribute("aria-valuemax", "1");
  await expect(apply).toBeDisabled();
  await expect(sheet).toContainText("Not applied yet");
  await shoot("level-gone");
  await levels.press("End");
  await expect(levels).toHaveAttribute("aria-valuetext", "Medium");
  await expect(sheet.getByRole("alert")).toHaveCount(0);
  assert.ok(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await resize(620, 720);
  await expect.poll(() => sheet.evaluate((el) => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth)).toBe(true);
  await shoot("narrow");
  await resize(1280, 860);
  await sheet.getByRole("button", { name: "Copilot", exact: true }).click();
  await sheet.getByRole("option", { name: /Claude Opus 5.5/ }).click();
  await levels.press("End");
  await expect(levels).toHaveAttribute("aria-valuetext", "High");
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
