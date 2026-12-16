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
  const { path, identity } = fileDetails(file);
  const workspace = join(dir, "data", "workspace.json");
  const state = JSON.parse(readFileSync(workspace, "utf8"));
  const botId = state.bots[0].id;
  const chatId = "pdf-smoke";
  const time = Date.now();
  state.chats.push({ id: chatId, botId, title: "PDF", time, established: true, messages: [
    { role: "assistant", text: `MEDIA: ${file}`, botId, time },
    { role: "assistant", text: `Open ${file} to sign.`, botId, time },
  ] });
  writeFileSync(workspace, JSON.stringify(state));
  writeFileSync(join(dir, "data", "artifacts.json"), JSON.stringify([{ id: "form", chatId, botId, path, identity, time, source: "media", messageIndex: 0 }]));
  const env = { ...process.env, BOTKINS_DATA_DIR: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const executablePath = process.env.BOTKINS_BINARY;
  app = await _electron.launch({ args: executablePath ? [] : ["."], executablePath, env });
  const page = await home(app);
  await atHome(page);
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), chatId);
  page.setDefaultTimeout(12000);
  const editor = page.locator(".pdf-studio");
  const field = editor.frameLocator("iframe").getByRole("textbox", { name: "Name", exact: true });
  const close = editor.getByRole("button", { name: "Close form.pdf" });
  await page.locator(".chat-media-chip", { hasText: "form.pdf" }).click();
  await field.fill("Avery Moss");
  await expect(editor).toContainText("Unsaved changes");
  await page.getByRole("tab", { name: /^Artifacts/ }).click();
  await expect(editor).toBeHidden();
  await page.locator(".artifact-row", { hasText: "form.pdf" }).click();
  await expect(field).toHaveValue("Avery Moss");
  await close.click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await page.getByRole("link", { name: /form\.pdf/ }).click();
  await expect(field).toHaveValue("");
  await close.click();
  assert.deepEqual(readFileSync(file), pdfForm());
  console.log("PDF Studio: chat, tab switch, Artifacts, discard and path link passed.");
} finally {
  await app?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
