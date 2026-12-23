// Routines, Work, Usage and notification settings through the UI, with isolated app data.
// BOTKINS_LIVE=1 also checks a real routine run and a bot creating a routine with its tool.
// BOTKINS_QA_DIR=<dir> saves light and dark screenshots there.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { openApp, openBotPart } from "./spaces-helper.mjs";
import { atHome, home, openBotPage, openPlace, search } from "./welcome-helper.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-routines-ui-"));
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
const live = process.env.BOTKINS_LIVE === "1";
const qa = process.env.BOTKINS_QA_DIR;

// Synthetic history so Activity counts and Usage have something to show.
const DAY = 86400000,
  now = Date.now();
const bots = [
  ["pip", "Pip", "Everyday helper", "pip"],
  ["scout", "Scout", "Research partner", "sprig"],
  ["patch", "Patch", "Coding companion", "muse"],
].map(([id, name, role, head]) => ({
  id,
  name,
  role,
  instructions: "Help the user.",
  face: "idle",
  sources: [],
  look: { head, palette: "original" },
}));
const chats = [
  { id: "seed-pip", botId: "pip", title: "Weekly plan", time: now - DAY, messages: [], established: false },
  { id: "seed-scout", botId: "scout", title: "Market notes", time: now - 2 * DAY, messages: [], established: false },
  {
    id: "seed-every",
    botId: "patch",
    title: "Build watch",
    time: now - DAY,
    messages: [{ role: "user", text: "Check the build" }],
    established: false,
    lastScheduleId: 1,
    schedules: [{ id: 1, prompt: "Check the nightly build", nextAt: now + 3 * 3600000, intervalMs: 6 * 3600000, recurring: true }],
  },
];
const models = ["gpt-5.4", "claude-sonnet-5", "gpt-5.4-mini"];
const runs = [];
for (let i = 0; i < 40; i++) {
  const chat = chats[i % 2];
  runs.push({
    id: "seed-run-" + i,
    chatId: chat.id,
    title: i % 2 ? "Summarize the market notes" : "Plan the week",
    time: now - Math.floor(i * 0.7) * DAY - (i % 5) * 3600000 - 60000,
    status: "Completed",
    detail: "",
    usage: { input: 3000 + ((i * 7919) % 9000), output: 400 + ((i * 104729) % 1600), model: models[i % 3], cost: i % 4 ? undefined : 0.02 * (i % 7) },
  });
}
// Patch has a plain reminder and one finished turn.
runs.push({ id: "seed-build", chatId: "seed-every", title: "Check the build", time: now - DAY, status: "Completed", detail: "" });
runs.push({ id: "seed-failed", chatId: "seed-scout", title: "Scheduled · Morning scan", time: now - 3600000, status: "Interrupted", trigger: "scheduled", scheduleId: 9, detail: "Botkins closed before this reply finished." });
runs.sort((a, b) => b.time - a.time);
mkdirSync(join(dir, "data"), { recursive: true });
const panels = [
  {
    id: "seed-panel",
    key: "reading",
    botId: "pip",
    chatId: "seed-pip",
    title: "Reading list",
    blocks: [{ type: "list", items: ["Designing Data-Intensive Applications"] }],
    hidden: false,
    size: "wide",
    revision: 1,
    updatedAt: now - DAY,
    routine: { cron: "0 9 * * 1-5", timezone: "UTC", prompt: "Refresh the list.", enabled: true, nextAt: now + 5 * 3600000 },
  },
];
writeFileSync(join(dir, "data", "workspace.json"), JSON.stringify({ bots, chats, runs, panels }));

let app, page;
const errors = [];
const button = (name) => page.getByRole("button", { name, exact: true });
const main = () => page.locator("main");
async function openFlows() {
  await openPlace(page, "Flows");
  await page.getByRole("heading", { name: "Flows", exact: true, level: 1 }).waitFor();
}
async function newSchedule() {
  await main().getByRole("button", { name: "New flow", exact: true }).first().click();
  await main().getByRole("button", { name: /^On a schedule/ }).click();
  await page.getByRole("heading", { name: "New schedule" }).waitFor();
}
const snap = () => page.evaluate(() => window.botkins.snapshot());
const routines = async () => (await snap()).chats.flatMap((c) => (c.schedules ?? []).filter((s) => s.routine).map((s) => ({ ...s, chatId: c.id, botId: c.botId })));
const wait = (fn, timeout = 30000) => expect.poll(fn, { timeout, intervals: [100, 250, 500] });
async function shot(name) {
  if (!qa) return;
  mkdirSync(qa, { recursive: true });
  for (const mode of ["light", "dark"]) {
    await page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), mode);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.mode)).toBe(mode);
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(qa, name + "-" + mode + ".png") });
  }
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "system" } }));
}

try {
  app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });
  page = await home(app);
  page.on("pageerror", (e) => errors.push(e.message));
  await atHome(page);

  // A bot's Activity has what comes next, counts of its own runs on the chips, and the failed scheduled run under Needs you.
  await openBotPart(page, "Patch", "Activity");
  await expect(main().getByRole("region", { name: "Upcoming" }).getByText("Check the nightly build")).toBeVisible();
  await expect(main().getByRole("button", { name: /^All\s*1$/ })).toBeVisible();
  // Search opens the primary bot's.
  await search(page, "Activity");
  await page.getByRole("heading", { name: "Activity", exact: true, level: 1 }).waitFor();
  await expect(main().getByRole("button", { name: /^All\s*20$/ })).toBeVisible();
  await expect(main().getByRole("button", { name: "Needs you", exact: true })).toBeVisible();
  await openBotPart(page, "Scout", "Activity");
  await expect(main().getByRole("button", { name: /^All\s*21$/ })).toBeVisible();
  await expect(main().getByRole("button", { name: /^Needs you\s*1$/ })).toBeVisible();
  await expect(main().getByRole("button", { name: /^Completed\s*20$/ })).toBeVisible();
  await main().getByRole("button", { name: /^Needs you/ }).click();
  await expect(main().getByRole("button", { name: /Scheduled · Morning scan/ })).toBeVisible();
  await main().getByRole("button", { name: /^All/ }).click();

  // A row opens its run beside the list, and the list stays. The rows are one Tab stop: the arrows move,
  // and the open run follows the row; Esc goes back to the list on the row that was open.
  const runPane = () => main().getByRole("complementary", { name: /^Run: / });
  const rowsOf = () => main().locator("[data-run]");
  await rowsOf().first().click();
  await expect(runPane()).toBeVisible();
  await expect(rowsOf().first()).toBeVisible();
  await expect(main().locator(".activity-split")).toHaveAttribute("data-showing", "both");
  const firstTitle = (await rowsOf().first().locator(".row-title").textContent()).trim();
  await expect(runPane().getByRole("heading", { level: 2 })).toHaveText(firstTitle);
  await expect(main().locator("[data-run][tabindex='0']")).toHaveCount(1);
  await rowsOf().first().focus();
  await page.keyboard.press("ArrowDown");
  const second = rowsOf().nth(1);
  await expect(second).toBeFocused();
  await expect(runPane().getByRole("heading", { level: 2 })).toHaveText((await second.locator(".row-title").textContent()).trim());
  await page.keyboard.press("Enter");
  await expect(runPane().getByRole("heading", { level: 2 })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(second).toBeFocused();
  await expect(runPane()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(runPane()).toHaveCount(0);
  // A narrow page: the run takes the page, and Back returns to the list on the same row. The window
  // can't be made that narrow under every display, so the page is held narrow instead (the split follows
  // the page's own width, not the window's).
  const narrowStyle = await page.addStyleTag({ content: ".activity-split { width: 480px !important; max-width: 480px !important; }" });
  await second.focus();
  await page.keyboard.press("Enter");
  await expect(main().locator(".activity-split")).toHaveAttribute("data-showing", "run");
  await expect(rowsOf().first()).toBeHidden();
  await expect(runPane().getByRole("heading", { level: 2 })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(main().locator(".activity-split")).toHaveAttribute("data-showing", "list");
  await expect(second).toBeFocused();
  await narrowStyle.evaluate((el) => el.remove());
  await rowsOf().first().click();
  await runPane().getByRole("button", { name: "Close run", exact: true }).click();
  await expect(runPane()).toHaveCount(0);

  // Flows: create a schedule through the editor.
  await shot("activity");
  await openFlows();
  await expect(main().getByRole("region", { name: "On autopilot" }).getByText("Check the nightly build")).toBeVisible();
  await newSchedule();
  await main().getByRole("combobox", { name: /^Bot/ }).selectOption("scout");
  await main().getByLabel("Name", { exact: true }).fill("Smoke check");
  await main().getByLabel("Instructions", { exact: true }).fill("Reply with the single word ready.");
  await main().getByRole("radio", { name: "Weekly" }).click();
  for (const d of ["Mon", "Wed"]) {
    const day = main().getByRole("button", { name: d, exact: true });
    if ((await day.getAttribute("aria-pressed")) !== "true") await day.click();
  }
  await main().getByLabel("Time", { exact: true }).fill("08:45");
  await expect(main().getByRole("status").filter({ hasText: "Next run" })).toBeVisible();
  // New desktop routines default to no output; choose a goal explicitly for this smoke run.
  await expect(main().getByRole("radio", { name: "No output" })).toHaveAttribute("aria-checked", "true");
  await expect(main().getByText("With no output, it never publishes or notifies.")).toBeVisible();
  await shot("routine-editor");
  await button("Create flow").click();
  await page.getByRole("heading", { name: "Smoke check" }).waitFor();
  let [r] = await routines();
  assert.deepEqual(r.deliver, { to: "none" });
  assert.equal(r.notify, false);

  // A saved no-output routine can still be changed to a destination later.
  await button("Edit").click();
  await main().getByRole("radio", { name: "Goals" }).click();
  await main().getByRole("combobox", { name: /^Category/ }).selectOption("health");
  await button("Save flow").click();
  await page.getByRole("heading", { name: "Smoke check" }).waitFor();
  [r] = await routines();
  assert.equal(r.botId, "scout");
  assert.equal(r.cadence.kind, "weekly");
  assert.ok(r.cadence.days.includes(1) && r.cadence.days.includes(3));
  assert.match(r.cron, /^45 8 \* \* /);
  assert.deepEqual(r.deliver, { to: "goal", category: "health" });
  await expect(main().locator(".flow-facts").getByText("Goals", { exact: true })).toBeVisible();
  const id = r.chatId;

  // Pause and resume from the detail view.
  await button("Pause").click();
  await wait(async () => (await routines())[0].enabled).toBe(false);
  await button("Resume").click();
  await wait(async () => (await routines())[0].enabled).toBe(true);

  // Edit the cadence.
  await button("Edit").click();
  await main().getByRole("radio", { name: "Daily" }).click();
  await main().getByLabel("Time", { exact: true }).fill("07:30");
  // Back to the routine's own chat: nothing is saved for the default.
  await expect(main().getByRole("radio", { name: "Goals" })).toHaveAttribute("aria-checked", "true");
  await main().getByRole("radio", { name: "Its own chat" }).click();
  await button("Save flow").click();
  await page.getByRole("heading", { name: "Smoke check" }).waitFor();
  await wait(async () => (await routines())[0].cron).toBe("30 7 * * *");
  assert.equal("deliver" in (await routines())[0], false);
  await expect(main().locator(".flow-who").getByText(/Daily at 7:30/)).toBeVisible();

  // More routines for the list: a paused one and a one-time one.
  const other = await page.evaluate(() =>
    window.botkins.createRoutine({ botId: "pip", name: "Inbox review", prompt: "Remind me to review my inbox.", cadence: { kind: "weekdays", time: "09:00" } }),
  );
  const d = new Date(Date.now() + 3 * DAY);
  const date = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  await page.evaluate((date) => window.botkins.createRoutine({ botId: "patch", name: "Renew certificate", prompt: "Remind me to renew the TLS certificate.", cadence: { kind: "once", date, time: "16:00" } }), date);
  await page.evaluate((id) => window.botkins.createRoutine({ botId: "scout", name: "Weekly digest", prompt: "Summarize this week's research.", cadence: { kind: "weekly", time: "17:00", days: [5] } }).then((x) => window.botkins.setRoutineEnabled(x, false)), id);

  await button("Back to Flows").click();
  const upNext = main().getByRole("region", { name: "On autopilot" });
  await expect(upNext.getByText("Smoke check")).toBeVisible();
  await expect(main().getByRole("region", { name: "Paused" }).getByText("Weekly digest")).toBeVisible();
  // The row toggle pauses and resumes.
  await main().getByRole("switch", { name: /^Inbox review is/ }).click();
  await wait(async () => (await routines()).find((x) => x.chatId === other).enabled).toBe(false);
  // The row moves to Paused once the page has the change; click it there, not in its old place.
  await expect(main().getByRole("region", { name: "Paused" }).getByRole("switch", { name: /^Inbox review is/ })).not.toBeChecked();
  await main().getByRole("switch", { name: /^Inbox review is/ }).click();
  await wait(async () => (await routines()).find((x) => x.chatId === other).enabled).toBe(true);
  await expect(upNext.getByText("Refresh Reading list")).toBeVisible();
  await shot("routines-list");
  // The narrowest window Botkins allows.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560));
  await page.waitForTimeout(300);
  await shot("routines-list-narrow");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1190, 830));

  // Run now: the run lands in the routine chat with its scheduleId.
  await upNext.getByRole("button", { name: /Smoke check/ }).click();
  await button("Run now").click();
  await wait(async () => (await snap()).runs.find((x) => x.chatId === id)?.scheduleId).toBe(1);
  if (live) {
    await wait(async () => (await snap()).runs.find((x) => x.chatId === id).status, 180000).not.toBe("Working");
    const s = await snap();
    const run = s.runs.find((x) => x.chatId === id);
    assert.equal(run.status, "Completed", run.detail);
    assert.ok(s.chats.find((c) => c.id === id).messages.some((m) => m.role === "assistant" && m.runId === run.id));
    assert.equal(s.chats.find((c) => c.id === id).title, "Routine · Smoke check");
  } else {
    await page.evaluate((id) => window.botkins.stop(id), id);
    await wait(async () => (await snap()).runs.find((x) => x.chatId === id).status, 60000).not.toBe("Working");
  }
  await expect(main().getByRole("listbox", { name: "Runs" }).getByRole("option")).toHaveCount(1);
  await shot("routine-detail");

  // Delete with confirmation.
  await main().getByRole("button", { name: "Delete flow" }).click();
  await page.getByRole("dialog", { name: "Delete Smoke check?" }).getByRole("button", { name: "Delete flow" }).click();
  await wait(async () => (await routines()).some((x) => x.chatId === id)).toBe(false);
  await page.getByRole("heading", { name: "Flows", exact: true, level: 1 }).waitFor();

  // Edit bot lists the bot's flows and opens one.
  await openBotPage(page, "Pip");
  await main().getByRole("button", { name: "Edit bot", exact: true }).click();
  await page.getByRole("region", { name: "Edit bot", exact: true }).getByRole("button", { name: /^Flows/ }).click();
  const card = main().locator(".bot-routines");
  await card.getByRole("button", { name: /Inbox review/ }).click();
  await page.getByRole("heading", { name: "Inbox review", level: 1 }).waitFor();
  await expect(main().locator(".flow-who").getByText(/Weekdays at 9:00/)).toBeVisible();
  // It was opened from the bot page, so Back goes there and not to the list.
  await page.getByRole("button", { name: "Back to Edit bot", exact: true }).click();
  await page.locator('.shell[data-page="Profile"]').waitFor();

  await search(page, "Usage");
  await page.getByRole("heading", { name: "Usage", exact: true }).waitFor();
  // Each model and each bot has its row in the full report.
  await main().getByRole("button", { name: /^Full report/ }).click();
  const part = (name) => main().getByRole("tabpanel", { name, exact: true }).getByRole("table");
  await main().getByRole("tab", { name: "Models", exact: true }).click();
  await expect(part("Models").getByText("GPT-5.4", { exact: true })).toBeVisible();
  // A model is shown by a name people read, never by its id.
  await expect(part("Models").getByText("claude-sonnet-5")).toHaveCount(0);
  await expect(part("Models").getByText("Claude Sonnet 5", { exact: true })).toBeVisible();
  await main().getByRole("tab", { name: "Bots", exact: true }).click();
  await main().getByRole("button", { name: "7 days" }).click();
  await expect(part("Bots").getByText("Pip", { exact: true })).toBeVisible();
  await main().getByRole("button", { name: "30 days" }).click();
  await shot("usage");

  // The panel routine form uses the same cadence picker and still writes cron.
  await openApp(page, "Reading list");
  const reading = page.getByRole("dialog", { name: "Reading list", exact: true });
  await reading.getByRole("button", { name: "Manage Reading list" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Edit routine" }).click();
  await expect(page.getByRole("dialog").getByRole("radio", { name: "Weekdays" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("dialog").getByRole("radio", { name: "Once" })).toHaveCount(0);
  await page.getByRole("dialog").getByRole("radio", { name: "Daily" }).click();
  await page.getByRole("dialog").getByLabel("Time", { exact: true }).fill("10:15");
  await shot("panel-routine");
  await page.getByRole("dialog").getByRole("button", { name: "Save routine" }).click();
  await wait(async () => (await snap()).panels[0].routine.cron).toBe("15 10 * * *");
  await expect(page.getByRole("button", { name: "Save routine" })).toHaveCount(0);
  await reading.getByRole("button", { name: "Back to Spaces" }).click();
  await expect(page.getByRole("dialog")).toBeHidden();

  // A script routine with a follow-up action: the script runs with no model, as the run's first step.
  await openFlows();
  await newSchedule();
  await main().getByLabel("Name", { exact: true }).fill("Disk check");
  await main().getByText("More options", { exact: true }).click();
  await main().getByRole("radiogroup", { name: "What runs" }).getByRole("radio", { name: "Script" }).click();
  await main().getByRole("textbox", { name: /^Script/ }).fill("echo SMOKE-SCRIPT");
  await main().getByRole("switch", { name: /Follow-up action/ }).check();
  await main().getByLabel("Instructions", { exact: true }).fill("Tell me what the script said.");
  await expect(main().getByRole("listbox", { name: "Model" }).or(main().getByText("No provider connected.", { exact: true }))).toBeVisible();
  await shot("routine-script-editor");
  await button("Create flow").click();
  await page.getByRole("heading", { name: "Disk check", level: 1 }).waitFor();
  const scripted = (await routines()).find((x) => x.name === "Disk check");
  assert.deepEqual([scripted.script, scripted.followUp, scripted.prompt], ["echo SMOKE-SCRIPT", true, "Tell me what the script said."]);
  await expect(main().getByRole("heading", { name: "Then", exact: true })).toBeVisible();
  await button("Run now").click();
  await wait(async () => (await snap()).runs.find((x) => x.chatId === scripted.chatId)?.steps?.[0]?.status).toBe("Done");
  assert.match((await snap()).runs.find((x) => x.chatId === scripted.chatId).steps[0].output, /SMOKE-SCRIPT/);
  await page.evaluate((id) => window.botkins.stop(id), scripted.chatId);
  await wait(async () => (await snap()).runs.find((x) => x.chatId === scripted.chatId).status, 60000).not.toBe("Working");
  await shot("routine-script-detail");

  // Notifications settings persist and validate. Model defaults, under Models & thinking, holds the routines model.
  await openPlace(page, "Settings");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "Models & thinking" }).click();
  await dialog.getByRole("button", { name: /^Model defaults/ }).click();
  await expect(dialog.getByText("Routines model", { exact: true })).toBeVisible();
  await shot("settings-general");
  await dialog.getByRole("tab", { name: "Notifications", exact: true }).click();
  await dialog.getByLabel(/^Replies/).uncheck();
  await wait(async () => (await snap()).settings.notifications.replies).toBe(false);
  await dialog.getByRole("button", { name: /^Quiet hours/ }).click();
  await dialog.getByLabel(/^Silence notifications/).check();
  await dialog.getByLabel("From", { exact: true }).fill("21:30");
  await wait(async () => (await snap()).settings.notifications.quietHours).toEqual({ enabled: true, from: "21:30", to: "07:00" });
  await shot("settings-notifications");
  await dialog.getByRole("tab", { name: "Usage", exact: true }).click();
  // The full report opens on the tab it was left on, Bots.
  await dialog.getByRole("button", { name: /^Full report/ }).click();
  await dialog.getByRole("tablist", { name: "Usage" }).getByRole("tab", { name: "Overview", exact: true }).click();
  await expect(dialog.getByRole("region", { name: "Tokens by day" })).toBeVisible();
  await shot("settings-usage");
  await page.getByRole("button", { name: "Close dialog" }).click();

  if (live) {
    await search(page, "New chat");
    await page.getByRole("dialog").getByRole("button", { name: /Pip/ }).click();
    const entry = page.getByRole("combobox", { name: "Message", exact: true });
    await entry.fill("Remind me every weekday at 9 to review my inbox.");
    await button("Send message").click();
    await wait(async () => (await routines()).some((x) => x.botId === "pip" && x.cadence?.kind === "weekdays" && x.cadence.time === "09:00" && x.chatId !== other), 180000).toBe(true);
    const s = await snap();
    const turn = s.runs[0];
    await wait(async () => (await snap()).runs.find((x) => x.id === turn.id).status, 180000).not.toBe("Working");
  }

  // Open chat leaves for the run's chat, and Back returns to the bot's Activity with that run still open.
  await openBotPart(page, "Scout", "Activity");
  await rowsOf().nth(1).click();
  const opened = (await runPane().getByRole("heading", { level: 2 }).textContent()).trim();
  await runPane().getByRole("button", { name: "Open chat", exact: true }).click();
  await expect(main().locator(".activity-split")).toHaveCount(0);
  await page.getByRole("button", { name: "Back to Activity", exact: true }).click();
  await expect(runPane().getByRole("heading", { level: 2 })).toHaveText(opened);

  assert.deepEqual(errors, []);
  console.log(
    live
      ? "Routines UI, a real routine run and a bot-created routine passed."
      : "Routines create, pause, resume, edit, run now and delete; Activity counts and Upcoming; Usage; notification settings passed.",
  );
} finally {
  await app?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
