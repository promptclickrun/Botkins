// Open a PDF through real chat and Artifacts routes in a disposable Electron profile.
import { _electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileDetails } from "../desktop/artifact-files.mjs";
import { pdfForm } from "./pdf-form.mjs";
import { seedApp } from "./starter.mjs";
import { home, atHome } from "./welcome-helper.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-pdf-ui-"));
let app;
try {
  seedApp(dir);
  const file = join(dir, "form.pdf");
  writeFileSync(file, pdfForm());
  const other = join(dir, "second.pdf");
  writeFileSync(other, pdfForm());
  const workspace = join(dir, "data", "workspace.json");
  const state = JSON.parse(readFileSync(workspace, "utf8"));
  const botId = state.bots[0].id;
  const chatId = "pdf-smoke";
  const time = Date.now();
  state.chats.push({ id: "other-chat", botId, title: "Other chat", time, established: true,
    messages: [{ role: "assistant", text: "A different thread", botId, time }] });
  state.chats.push({ id: chatId, botId, title: "PDF", time, established: true, messages: [
    { role: "assistant", text: `MEDIA: ${file}`, botId, time },
    { role: "assistant", text: `Open ${file} to sign.`, botId, time },
    { role: "assistant", text: `MEDIA: ${other}`, botId, time },
  ] });
  writeFileSync(workspace, JSON.stringify(state));
  writeFileSync(join(dir, "data", "artifacts.json"), JSON.stringify([file, other].map((path, i) => ({
    ...fileDetails(path), id: `form-${i}`, chatId, botId, time, source: "media", messageIndex: i * 2,
  }))));
  const env = { ...process.env, BOTKINS_DATA_DIR: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const executablePath = process.env.BOTKINS_BINARY;
  app = await _electron.launch({ args: executablePath ? [] : ["."], executablePath, env });
  const page = await home(app);
  await atHome(page);
  const copy = join(dir, "signed.pdf");
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    dialog.showMessageBoxSync = () => 1; // Let teardown close a dirty window after an assertion failure.
  }, copy);
  const openChat = id => app.evaluate(({ BrowserWindow }, chat) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", chat), id);
  await openChat(chatId);
  page.setDefaultTimeout(12000);
  const editor = page.locator(".pdf-studio");
  const field = editor.frameLocator("iframe").getByRole("textbox", { name: "Name", exact: true });
  const close = editor.getByRole("button", { name: "Close form.pdf" });
  const link = page.getByRole("link", { name: /form\.pdf/ });
  const choose = async (title, action) => {
    const sheet = page.getByRole("dialog", { name: title, exact: true });
    await sheet.getByRole("button", { name: action }).click();
    await expect(sheet).toBeHidden();
  };
  const messageCount = () => page.evaluate(async id => (await window.botkins.snapshot()).chats.find(c => c.id === id).messages.length, chatId);
  await page.locator(".chat-media-chip", { hasText: "form.pdf" }).click();
  await field.fill("Avery Moss");
  await expect(editor).toContainText("Unsaved changes");
  await page.getByRole("tab", { name: /^Artifacts/ }).click();
  await expect(editor).toBeHidden();
  await page.locator(".artifact-row", { hasText: "form.pdf" }).click();
  await expect(field).toHaveValue("Avery Moss");
  await page.locator(".chat-media-chip", { hasText: "second.pdf" }).click();
  await choose("Discard changes?", "Keep editing");
  await expect(field).toHaveValue("Avery Moss");
  await editor.getByRole("button", { name: "Share" }).click();
  await choose("Share a copy", /Add to draft/);
  await expect(editor).toContainText("Added to the draft. Nothing was sent.");
  await expect(page.getByRole("button", { name: "Remove form-signed.pdf" })).toHaveCount(1);
  assert.equal(await messageCount(), 3);
  await close.click();
  await choose("Discard changes?", "Discard changes");
  await expect(editor).toHaveCount(0);
  await link.click();
  await expect(field).toHaveValue("");
  assert.deepEqual(readFileSync(file), pdfForm());
  await field.fill("New draft");
  await expect(editor).toContainText("Unsaved changes");
  const newer = pdfForm().toString().replace("(Name)", "(City)");
  writeFileSync(file, newer);
  await link.click();
  await choose("A newer PDF is available", "Save a copy");
  await expect(editor.frameLocator("iframe").getByRole("textbox", { name: "City" })).toBeVisible();
  assert.equal(readFileSync(file, "utf8"), newer);
  assert.notDeepEqual(readFileSync(copy), pdfForm());
  assert.equal(await messageCount(), 3, "PDF dialogs do not continue the chat");
  await close.click();
  await openChat("other-chat");
  await expect(page.getByText("A different thread", { exact: true })).toBeVisible();
  await openChat(chatId);
  await expect(link).toBeVisible();
  await page.getByRole("button", { name: "Open Studio", exact: true }).click();
  await expect(page.locator("aside.side-pane")).toBeVisible();
  await expect(editor).toHaveCount(0);
  await link.click();
  const city = editor.frameLocator("iframe").getByRole("textbox", { name: "City" });
  await city.fill("Paris");
  await expect(editor).toContainText("Unsaved changes");
  const quitVisible = await app.evaluate(({ app, BrowserWindow, dialog }) => {
    const original = dialog.showMessageBoxSync;
    let visible = false;
    BrowserWindow.getAllWindows()[0].hide();
    dialog.showMessageBoxSync = win => { visible = win.isVisible(); return 0; };
    try { app.quit(); } finally { dialog.showMessageBoxSync = original; }
    return visible;
  });
  assert.equal(quitVisible, true, "the discard prompt must have a visible parent when quitting from the tray");
  await expect(city).toHaveValue("Paris");
  await editor.locator("iframe").evaluate(frame => { frame.src = frame.src; });
  await editor.getByRole("button", { name: "Try again" }).click();
  await expect(city).toHaveValue("");
  await expect(editor).not.toContainText("Unsaved changes");
  await close.click();
  await expect(editor).toHaveCount(0);
  console.log("PDF Studio: chat, tabs, draft, discard, save before reload, zero continuations, chat switch, tray quit and crash recovery passed.");
} finally {
  await app?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
