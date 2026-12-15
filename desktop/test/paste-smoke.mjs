// Pasting into the message box, in the window, against the real main process, in an isolated data
// folder. No turns. The planning of a paste is test/paste-attach.test.mjs; this shows it works in
// the window:
//
//   - a paste event that carries a small picture as a File with no path (what a screenshot or
//     "Copy image" gives) attaches a chip named "Pasted image ….png", and the main process keeps a
//     file of those bytes in the app's uploads folder (under this smoke's temporary data folder);
//   - plain text is left to the browser: the event is not taken, nothing is attached, and the text
//     is typed (the typing is a real paste of the system clipboard, put back afterwards);
//   - a paste while the message box is not focused (the keyboard is on the chat's body) attaches
//     too, and the box takes the focus;
//   - a paste with a dialog open attaches nothing and keeps nothing.
//
// Set PASTE_SHOTS to a folder for pictures.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-paste-"));
const env = { ...process.env, BOTKINS_DATA_DIR: join(dir, "app") };
delete env.ELECTRON_RUN_AS_NODE;
seedApp(join(dir, "app"));
{
  const file = join(dir, "app", "data", "workspace.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  const time = Date.now() - 60_000;
  data.chats.push({
    id: "paste", botId: "pip", title: "Paste chat", time, established: true,
    messages: [{ role: "user", text: "Ready for a picture?", time }, { role: "assistant", text: "Ready when you are.", time, botId: "pip" }],
  });
  writeFileSync(file, JSON.stringify(data));
}
// A real 1x1 PNG.
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG = Buffer.from(PNG_BASE64, "base64");

/** Every file kept in the window's own uploads folder ("this-computer"), anywhere under the smoke's folder. */
function kept() {
  const found = [];
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && path.includes(join("uploads", "this-computer", "")) && !path.endsWith(".partial")) found.push(path);
    }
  };
  walk(dir);
  return found;
}

const shots = process.env.PASTE_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const errors = [];
const app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });
// The system clipboard is borrowed for one check (real typed text); its text is put back at the end.
let clipboardBefore;
try {
  const page = await home(app);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1190, 860));
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), "paste");
  await expect(page.locator("article.assistant")).toContainText("Ready when you are.", { timeout: 30000 });
  const box = page.getByRole("combobox", { name: "Message" });
  const tiles = page.getByRole("list", { name: "Attachments" });
  const tile = tiles.getByRole("listitem");
  const shot = (name) => shots && page.screenshot({ path: join(shots, name + ".png") });

  /**
   * Dispatches a paste event on the element `selector` finds, carrying a DataTransfer built in the page:
   * a PNG as a File with no path (`png`), and/or plain text. Answers whether the page took the event
   * (called preventDefault on it).
   */
  const paste = (selector, { png = false, text = "" } = {}) =>
    page.evaluate(
      ({ selector, png, text, base64 }) => {
        const data = new DataTransfer();
        if (png) {
          const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
          data.items.add(new File([bytes], "image.png", { type: "image/png" }));
        }
        if (text) data.setData("text/plain", text);
        const target = document.querySelector(selector);
        if (!target) throw new Error("No element for " + selector);
        const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        return event.defaultPrevented;
      },
      { selector, png, text, base64: PNG_BASE64 },
    );
  const noWebFileHasAPath = await page.evaluate(() => window.botkins.pathForFile(new File([new Uint8Array([1])], "x.png", { type: "image/png" })));
  assert.equal(noWebFileHasAPath, "", "a File made in the page has no path on this computer");
  assert.deepEqual(kept(), [], "nothing is kept before a paste");

  // ---- A picture pasted into the message box.
  await box.focus();
  assert.equal(await paste('textarea[aria-label="Message"]', { png: true }), true, "the window takes a picture's paste");
  await tile.first().waitFor();
  await expect(tile).toHaveCount(1);
  const name = (await tile.first().locator(".composer-tile-name").textContent()).trim();
  assert.match(name, /^Pasted image \d{4}-\d{2}-\d{2} at \d{2}\.\d{2}\.\d{2}\.png$/, "the chip is named like a pasted image: " + name);
  await expect(tile.first().getByRole("button", { name: "Remove " + name })).toBeVisible();
  const first = kept();
  assert.equal(first.length, 1, "one file kept in the uploads folder: " + first.join(", "));
  assert.ok(first[0].endsWith(name), "the kept file carries the chip's name: " + first[0]);
  assert.ok(readFileSync(first[0]).equals(PNG), "the kept file holds exactly the pasted bytes");
  assert.equal(await tile.first().getAttribute("title"), first[0], "the chip points at the kept file");
  assert.equal(await box.inputValue(), "", "no text was typed for a picture");
  await shot("1-picture-attached");
  await tile.first().getByRole("button", { name: "Remove " + name }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
  await expect(tile).toHaveCount(0);

  // ---- Plain text: left to the browser. The event is not taken and nothing is attached.
  assert.equal(await paste('textarea[aria-label="Message"]', { text: "just words" }), false, "a text paste is left to the browser");
  await page.waitForTimeout(300);
  await expect(tile).toHaveCount(0);
  assert.equal(kept().length, 1, "no file kept for text");
  // A picture with text beside it (an app that also puts a rendered image of the text on the clipboard) is text too.
  assert.equal(await paste('textarea[aria-label="Message"]', { png: true, text: "words with a picture" }), false, "text with an in-memory picture beside it pastes as text");
  await expect(tile).toHaveCount(0);
  assert.equal(kept().length, 1, "no file kept for text with a picture beside it");
  // The browser types it: a real paste of the system clipboard.
  clipboardBefore = await app.evaluate(({ clipboard }) => clipboard.readText());
  await box.focus();
  await app.evaluate(({ clipboard, BrowserWindow }) => {
    clipboard.writeText("typed from the clipboard");
    BrowserWindow.getAllWindows()[0].webContents.paste();
  });
  await expect(box).toHaveValue("typed from the clipboard");
  await expect(tile).toHaveCount(0);
  await shot("2-text-typed");
  await box.fill("");

  // ---- Pasted while the message box is not focused: it attaches, and the box takes the focus.
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true, "the keyboard is on the page's body");
  assert.equal(await paste(".messages-wrap", { png: true }), true, "the window takes a loose paste of a picture");
  await tile.first().waitFor();
  await expect(tile).toHaveCount(1);
  assert.match((await tile.first().locator(".composer-tile-name").textContent()).trim(), /^Pasted image .*\.png$/);
  await expect(box).toBeFocused();
  assert.equal(kept().length, 2, "the loose paste kept its file too");
  await shot("3-loose-paste");
  await tile.first().getByRole("button", { name: /^Remove / }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
  await expect(tile).toHaveCount(0);
  // Loose text is not taken: the box is not given it.
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  assert.equal(await paste(".messages-wrap", { text: "loose words" }), false, "a loose text paste is left alone");
  await expect(tile).toHaveCount(0);

  // ---- A paste with a dialog open: nothing attaches and nothing is kept.
  const unfold = page.getByRole("button", { name: "Show side column", exact: true }).first();
  if (await unfold.isVisible().catch(() => false)) await unfold.click();
  const thread = page.locator(".rowwrap").filter({ hasText: "Paste chat" }).first();
  await expect(thread).toBeVisible({ timeout: 30000 });
  const at = await thread.boundingBox();
  await page.mouse.click(at.x + 12, at.y + at.height / 2, { button: "right" });
  const menu = page.getByRole("menu");
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: /^Delete/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  const before = kept().length;
  assert.equal(await paste("body", { png: true }), false, "a paste with a dialog open is not taken");
  await page.waitForTimeout(500);
  await expect(tile).toHaveCount(0);
  assert.equal(kept().length, before, "nothing was kept while the dialog was open");
  await shot("4-dialog-open");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "detached" });
  // With the dialog gone the same paste attaches again.
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  assert.equal(await paste("body", { png: true }), true, "the paste attaches once the dialog is closed");
  await tile.first().waitFor();

  assert.deepEqual(errors, []);
  console.log("Paste: a picture with no path attaches as \"Pasted image ….png\" and its bytes are kept in the uploads folder; text is left to the browser and typed, attaching nothing; a loose paste attaches and the message box takes the focus; with a dialog open nothing attaches or is kept.");
} finally {
  if (clipboardBefore !== undefined) await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), clipboardBefore).catch(() => {});
  await app.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
