// Smoke for Goals > Following up in the real window: Track this on a reply makes one private row;
// the row opens to what, who, next, when, source and history; link, snooze and handle work; a
// handled row leaves the list and stays gone after a restart. Synthetic data only.
// Set FOLLOWING_SHOTS to a folder to save light and dark screenshots.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { _electron, expect } from "@playwright/test";
import { atHome, home } from "./welcome-helper.mjs";
import { openBoard } from "./spaces-helper.mjs";
import { readPersistedWorkspace, seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-following-"));
const shots = process.env.FOLLOWING_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const env = { ...process.env, BOTKINS_DATA_DIR: dir, BOTKINS_ENABLE_FOLLOWING: "1" };
seedApp(dir);
delete env.ELECTRON_RUN_AS_NODE;
const launch = () => _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });

let app = await launch();
await atHome(await home(app));
await app.close();
// The first launch moved the workspace into workspace.db; seed it as a file again, which the next launch takes in.
const data = join(dir, "data");
const file = join(data, "workspace.json");
const ws = readPersistedWorkspace(data);
for (const name of readdirSync(data)) if (name.startsWith("workspace.db") || name.startsWith("workspace.json.migrated")) rmSync(join(data, name));
const [pip] = ws.bots;
const now = Date.now();
const chatId = randomUUID(), runId = randomUUID();
ws.chats.unshift({ id: chatId, botId: pip.id, title: "Order questions", time: now, established: false,
  messages: [
    { role: "user", text: "Where is my refund for order A?", runId, time: now - 2000 },
    { role: "assistant", text: "The refund for order A was issued and should reach your card within five days.", runId, time: now - 1000 },
  ] });
ws.runs.unshift({ id: runId, chatId, title: "Refund", time: now, status: "Completed", detail: "" });
ws.board = [{ id: randomUUID(), botId: pip.id, kind: "goal", title: "Get my refunds back", body: "", links: [], status: "open", read: true, category: "finance", createdAt: now, updatedAt: now }];
writeFileSync(file, JSON.stringify(ws));

app = await launch();
let errors = [];
let query;
try {
  const page = await home(app);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 880));
  async function shoot(name) {
    if (!shots) return;
    for (const theme of ["light", "dark"]) {
      await page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), theme);
      await page.locator(`html[data-mode="${theme}"]`).waitFor();
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
    }
    await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));
  }

  // Track this from the reply's menu: one row, even when chosen twice.
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), chatId);
  const reply = page.locator(`#message-${chatId}-1`);
  await reply.waitFor();
  for (const said of ["Tracking in Goals › Following up", "Already in Goals › Following up"]) {
    await reply.click({ button: "right" });
    await page.getByRole("dialog", { name: "Message" }).getByRole("button", { name: "Track this" }).click();
    await expect(page.getByText(said).first()).toBeVisible();
  }
  const part = () => page.evaluate(async () => (await window.botkins.snapshot()).improvement);
  const tracked = await part();
  assert.equal(tracked.following.length, 1);
  const [{ matterId }] = tracked.following;

  // Goals > Following up: what, who, next and when on the row.
  await openBoard(page, "Goals");
  const section = page.locator(".following-up");
  await expect(section).toContainText("Following up");
  const row = section.getByRole("button", { name: /The refund for order A/ });
  await expect(row).toContainText(pip.name);
  await expect(row).toContainText("Check back on this");
  await expect(row).toContainText(/Tomorrow/);
  await shoot("following-list");

  // Open: source and history; link to the goal; snooze.
  await row.click();
  const detail = section.locator(".following-detail");
  await expect(detail).toContainText("Chat: Order questions");
  await expect(detail.getByRole("list", { name: "History" })).toContainText("You asked " + pip.name + " to track this");
  await detail.getByRole("combobox", { name: "Link to a goal" }).selectOption({ label: "Get my refunds back" });
  await expect(detail.getByRole("button", { name: /Get my refunds back/ })).toBeVisible();
  await expect(detail.getByRole("list", { name: "History" })).toContainText("Linked to Get my refunds back");
  await detail.getByRole("button", { name: "Snooze" }).click();
  await detail.getByRole("button", { name: "Next week" }).click();
  await expect(row).toContainText("Snoozed");
  await expect(section.getByRole("status")).toHaveText("Snoozed.");
  const snoozed = await part();
  assert.equal(snoozed.following[0].matterId, matterId);
  assert.equal(snoozed.following[0].state, "snoozed");
  await shoot("following-detail");

  // Stop asks first; Cancel keeps it.
  await detail.getByRole("button", { name: "Stop tracking" }).click();
  await expect(section.getByRole("alertdialog", { name: "Confirm stop tracking" })).toBeVisible();
  await section.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  assert.deepEqual(await part(), snoozed);

  // Mark handled: the row leaves the active list.
  const handle = detail.getByRole("button", { name: "Mark handled" });
  await handle.scrollIntoViewIfNeeded();
  assert.ok(await handle.evaluate((button) => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }), "The expanded row must not cover Mark handled");
  await handle.click();
  await expect(section.getByRole("status")).toHaveText("Marked handled.");
  await expect(section.getByRole("button", { name: /The refund for order A/ })).toHaveCount(0);
  await expect(section).toContainText("Nothing to follow up on");
  query = { version: 1, hostId: tracked.hostId, type: "matter", matterId };
  const history = await page.evaluate((query) => window.botkins.improvementRead(query), query);
  assert.deepEqual(history.events.map((event) => event.kind), ["tracked", "linked", "snoozed", "handled"]);
  const sourceRuns = await page.evaluate(async (id) => (await window.botkins.snapshot()).runs.filter((run) => run.chatId === id).map((run) => run.id), chatId);
  assert.deepEqual(sourceRuns, [runId], "Board actions must not start a chat continuation");
  await shoot("following-handled");
  // The goal carries nothing of the follow-up.
  const goal = (await page.evaluate(async () => (await window.botkins.snapshot()).board)).find((i) => i.kind === "goal");
  assert.equal(JSON.stringify(goal).includes("chat:"), false);
  assert.deepEqual(errors, []);
} finally {
  await app.close();
}

// Roll back with a real stored matter and the same local window API, outside Link.
delete env.BOTKINS_ENABLE_FOLLOWING;
app = await launch();
try {
  const page = await home(app);
  assert.equal(await page.evaluate(async () => (await window.botkins.snapshot()).improvement), undefined);
  assert.deepEqual(await page.evaluate((query) => window.botkins.improvementRead(query), query), { version: 1, status: "unsupported" });
} finally {
  await app.close();
}

// Restart: still handled, one matter, no check scheduled.
env.BOTKINS_ENABLE_FOLLOWING = "1";
app = await launch();
try {
  const page = await home(app);
  const after = await page.evaluate(async () => (await window.botkins.snapshot()).improvement);
  assert.deepEqual(after.following, []);
  await app.close();
  // The one private matter store, saved with the workspace: no following.json.
  const stored = readPersistedWorkspace(data).improvementMatters;
  assert.equal(stored.matters.length, 1);
  assert.equal(stored.matters[0].state, "handled");
  assert.equal(stored.matters[0].job.nextCheckAt, null);
  assert.deepEqual(stored.lifecycle.map((e) => e.kind).reverse(), ["tracked", "linked", "snoozed", "handled"]);
  assert.equal(readdirSync(data).includes("following.json"), false);
} finally {
  await app.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
console.log("following smoke passed");
