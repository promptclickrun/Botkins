// A face on Home opens that bot's continuing Main chat: not the thread visited last, across a restart, and
// not the chat a real routine delivery wrote to meanwhile. The result stays reachable in its own chat.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { _electron, expect } from "@playwright/test";
import { Workspace } from "./starter.mjs";
import { atHome, home, openBot, openPlace, search } from "./welcome-helper.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-last-chat-"));
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
const workspace = () => new Workspace(join(dir, "data"), async () => { throw Error("The fixture uses no provider"); }, () => {}, () => ({ kind: "reject" }));
let app;
async function launch() {
  const executablePath = process.env.BOTKINS_BINARY;
  app = await _electron.launch({ args: executablePath ? [] : ["."], executablePath, env });
  const page = await home(app);
  await atHome(page);
  return page;
}
try {
  let ws = workspace();
  const mainId = ws.mainChat("pip");
  const working = ws.createChat("pip", "My working chat");
  const inbox = ws.createChat("pip", "Routine inbox");
  ws.chat(mainId).messages.push({ role: "user", text: "This is where we talk." });
  ws.chat(working).messages.push({ role: "user", text: "Continue my draft here." });
  ws.chat(inbox).messages.push({ role: "user", text: "Send future reports here.", runId: "earlier-request" });
  ws.state.runs.unshift({ id: "earlier-request", chatId: inbox, title: "Report destination", time: Date.now(), status: "Completed", detail: "" });
  const routine = ws.panels.routines.create({ botId: "pip", name: "Daily status", prompt: "Check status", cadence: { kind: "daily", time: "09:00" }, deliver: { to: "chat", chatId: inbox } });
  ws.panels.routines.setEnabled(routine, null, false);
  ws.save();
  let page = await launch();
  const shows = (id) => expect(page.locator("#message-" + id + "-0")).toBeVisible();
  await openBot(page, "Pip");
  await shows(mainId);
  // The last thing seen before the restart is a thread.
  await search(page, "My working chat");
  await shows(working);
  await expect(page.getByText("Continue my draft here.", { exact: true }).first()).toBeVisible();
  await app.close();
  ws = workspace();
  const chat = ws.chat(routine);
  const run = { id: "fixture-run", chatId: routine, scheduleId: chat.schedules[0].id, trigger: "scheduled", time: Date.now(), title: "Daily status", status: "Completed", detail: "" };
  ws.state.runs.unshift(run);
  chat.messages.push({ role: "assistant", text: "Latest routine result.", runId: run.id });
  chat.time = run.time;
  ws.panels.routines.deliver(chat, run);
  assert.equal(ws.chat(inbox).messages.at(-1).text, "Latest routine result.");
  page = await launch();
  await openBot(page, "Pip");
  await shows(mainId);
  await expect(page.locator("#message-" + working + "-0")).toHaveCount(0);
  await expect(page.getByText("Latest routine result.", { exact: true })).toHaveCount(0);
  // The result is in its own chat, which search opens.
  await search(page, "Routine inbox");
  await shows(inbox);
  await expect(page.locator("#message-" + inbox + "-1")).toContainText("Latest routine result.");
  // Reading it there changes nothing about the face, and neither does archiving that chat.
  await openBot(page, "Pip");
  await shows(mainId);
  await page.evaluate((id) => window.botkins.setChatFlags(id, { archived: true }), inbox);
  await openBot(page, "Pip");
  await shows(mainId);
  await openPlace(page, "Flows");
  const main = page.locator("main");
  await main.getByRole("button", { name: "New flow", exact: true }).first().click();
  await main.getByRole("button", { name: /^On a schedule/ }).click();
  await expect(main.getByRole("radio", { name: "No output" })).toHaveAttribute("aria-checked", "true");
  await expect(main.getByText("With no output, it never publishes or notifies.")).toBeVisible();
  await main.getByLabel("Name", { exact: true }).fill("Quiet background check");
  await main.getByLabel("Instructions", { exact: true }).fill("Check for changes.");
  await main.getByRole("button", { name: "Create flow", exact: true }).click();
  await expect(main.getByRole("heading", { name: "Quiet background check" })).toBeVisible();
  const saved = await page.evaluate(async () => (await window.botkins.snapshot()).chats.flatMap(c => c.schedules ?? []).find(s => s.name === "Quiet background check"));
  assert.deepEqual(saved.deliver, { to: "none" });
  assert.equal(saved.notify, false);
  console.log("Passed: a face opened Main after a thread, a restart and a routine delivery, the result was in its own chat, and a routine saved with no output.");
} finally {
  await app?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
