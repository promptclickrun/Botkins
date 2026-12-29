// The window without a side menu (src/app.tsx) in the production renderer with an isolated workspace.
// It opens every place from the menu and search, every kind of link and notification, and checks each
// time that no old menu is there, that the page has a heading and a way out, and that the way out
// ends at Home. Drafts, a message being sent and a running turn survive the trips. No live provider
// is used.
//
//   xvfb-run -a node test/shell-smoke.mjs
//   BOTKINS_SHELL_SHOTS=/tmp/shell xvfb-run -a node test/shell-smoke.mjs   also saves light and dark screenshots
import { _electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { home, openPlace, search } from "./welcome-helper.mjs";
import { openBotPart } from "./spaces-helper.mjs";
import { seedApp, Workspace } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-shell-"));
const shots = process.env.BOTKINS_SHELL_SHOTS;
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
seedApp(dir);
const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
const now = Date.now();
const team = [["gordie", "Gordie", "mallow", "Chief of staff"], ["glory", "Glory", "orbit", "Research"], ["proof", "Proof", "wisp", "Editor"]];
ws.settings.onboarded = true;
ws.settings.appearance = { ...ws.settings.appearance, homeScreen: "faces" };
ws.settings.aiSharing = "allow";
ws.bots = team.map(([id, name, head, role]) => ({ id, name, role, instructions: "Help.", face: "idle", look: { head, palette: "original" } }));
const chat = (id, botId, title, extra = {}) => ({ id, botId, title, time: now - 60_000, established: true, messages: [
  { role: "user", text: "About " + title + "." }, { role: "assistant", text: "Here is " + title + "." }], ...extra });
ws.chats = [
  chat("main-gordie", "gordie", "Main", { main: true }),
  chat("thread-ferry", "glory", "Ferry times"),
  chat("group-issue", "gordie", "Issue planning", { botIds: ["gordie", "proof"] }),
  chat("channel-notes", "gordie", "Fieldnotes", { botIds: ["gordie", "proof"], topicChannel: { purpose: "The weekly issue" } }),
];
ws.runs = [];
writeFileSync(file, JSON.stringify(ws));
// A space's app, for a link that names it.
let space;
{
  const seeded = new Workspace(join(dir, "data"), async () => { throw Error("The fixture uses no provider"); }, () => {}, () => ({ kind: "reject" }));
  seeded.panels.write("gordie", "main-gordie", { key: "issue-desk", title: "Issue desk", blocks: [{ type: "markdown", text: "Six stories are in." }] }, { id: "seed" });
  const panel = seeded.state.panels.find((p) => p.key === "issue-desk");
  space = { space: seeded.spaces.of(panel).id, panel: panel.id };
  // A message that names a task and a project, for the links in a chat.
  const project = seeded.projects.create({ name: "Harbor guide" });
  const task = seeded.tasks.save({ title: "Check the ferry table", botId: "glory", status: "later", projectId: project });
  seeded.state.chats.find((c) => c.id === "thread-ferry").messages[0].mentions = [
    { kind: "task", id: task, label: "Check the ferry table" }, { kind: "project", id: project, label: "Harbor guide" }];
  seeded.save();
  await seeded.close?.();
}

const app = await _electron.launch({ args: ["."], env });
const errors = [];
let page;
// Once the smoke publishes a state of its own, that state carries the theme too.
let published, seq = 1e9;
const publish = (snapshot) => app.evaluate(({ ipcMain, BrowserWindow }, snapshot) => {
  ipcMain.removeHandler("snapshot");
  ipcMain.handle("snapshot", () => snapshot);
  BrowserWindow.getAllWindows()[0].webContents.send("changed", snapshot);
}, (published = { ...snapshot, seq: ++seq }));
const look = (theme) => published
  ? publish({ ...published, settings: { ...published.settings, appearance: { ...published.settings.appearance, theme } } })
  : page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), theme);
const shot = async (name) => {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const theme of ["light", "dark"]) {
    await look(theme);
    await expect(page.locator(":root[data-mode='dark']")).toHaveCount(theme === "dark" ? 1 : 0);
    // The page's own entrance and the theme's change of colors are over; only endless motion still runs.
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getComputedTiming().endTime === Infinity));
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(shots, name + "-" + theme + ".png") });
  }
  await look("light");
};
const roster = () => page.locator(".face-home");
const composer = () => page.locator(".face-chat textarea").first();
const blur = () => page.evaluate(() => document.activeElement?.blur());
const send = (channel, ...args) => app.evaluate(({ BrowserWindow }, [channel, args]) => BrowserWindow.getAllWindows()[0].webContents.send(channel, ...args), [channel, args]);
const fire = (name, detail) => page.evaluate(([name, detail]) => window.dispatchEvent(new CustomEvent(name, { detail })), [name, detail]);
const checked = [];

/** What holds the menu: an open app fills the window as a dialog, else the shell. */
const front = async () => (await page.locator("dialog.space-opened[open]").count()) ? page.locator("dialog.space-opened[open]") : page.locator(".shell");
/** What is true wherever the person is: no part of the old shell, one page, its name, the menu. */
async function sound(what) {
  await expect(page.locator(".shell > aside, .sidecol, .botrow, .desk-switch, .inbox-scrim"), what + ": old shell").toHaveCount(0);
  await expect(page.getByRole("complementary", { name: "Side menu" })).toHaveCount(0);
  await expect(page.locator(".shell main h1, .shell main h2").first(), what + ": heading").toBeAttached();
  await expect((await front()).getByRole("button", { name: "Menu", exact: true }), what + ": menu").toBeVisible();
  // The page and optional chat sidebar together fill the window.
  const box = await page.locator(".shell > main").boundingBox();
  const width = await page.evaluate(() => innerWidth);
  const sidebar = page.locator(".shell > .bot-sidebar");
  const inset = await sidebar.isVisible() ? (await sidebar.boundingBox()).width : 0;
  assert.ok(box.x === inset && box.y === 0 && Math.abs(box.width + inset - width) < 1, what + ": " + JSON.stringify(box));
  assert.equal(await page.locator(".shell > main").evaluate((el) => getComputedStyle(el).borderLeftWidth), "0px", what);
  checked.push(what);
}
/** Home by Escape alone, one layer at a time. */
async function escapeHome(what, most = 5) {
  for (let i = 0; i < most && !(await roster().isVisible()); i++) {
    await blur();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(350);
  }
  await expect(roster(), what + ": Escape ends at Home").toBeVisible();
}
/** Home from the menu, in two presses, from anywhere. */
async function menuHome(what) {
  const sidebar = page.locator(".bot-sidebar");
  if (!await sidebar.isVisible()) await (await front()).getByRole("button", { name: "Menu", exact: true }).click();
  await sidebar.getByRole("button", { name: "Back to Home" }).click();
  await expect(roster(), what + ": the menu leads Home").toBeVisible();
}

try {
  page = await home(app);
  page.setDefaultTimeout(10000);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900));
  await roster().waitFor();
  await sound("Home");
  const made = await page.evaluate(async () => {
    const project = await window.botkins.createProject({ name: "Winter issue" });
    const projectChat = await window.botkins.projectChat?.(project);
    return { project, projectChat };
  });

  // The menu's places.
  for (const [row, title] of [["Bots", "Bots"], ["Channels", "Channels"], ["Flows", "Flows"], ["Marketplace", "Marketplace"]]) {
    await openPlace(page, row);
    await expect(page.getByRole("region", { name: title, exact: true })).toBeVisible();
    await sound("Menu › " + row);
    await shot("place-" + row.toLowerCase());
    await escapeHome(row);
  }
  await openPlace(page, "Settings");
  const settings = page.getByRole("navigation", { name: "Settings sections" });
  await expect(settings).toBeVisible();
  // Settings lies over the page it opened from, and Escape there closes only Settings.
  await page.locator(".settings-host").getByRole("button", { name: /Back|Close/ }).first().click();
  await expect(settings).toHaveCount(0);
  await expect(roster()).toBeVisible();
  await openPlace(page, "Channels");
  await fire("botkins-open-settings", "Computers");
  await expect(settings).toBeVisible();
  await blur();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  if (await settings.count()) await page.locator(".settings-host").getByRole("button", { name: /Back|Close/ }).first().click();
  await expect(page.getByRole("region", { name: "Channels", exact: true }), "Escape in Settings leaves the page behind it").toBeVisible();
  await escapeHome("Settings over Channels");

  // Places search opens: none is on the menu, each still has its page.
  for (const [name, title] of [["Channels", "Channels"], ["Tasks", "Work"], ["Spaces", "Spaces"], ["Wiki", "Wiki"], ["Activity", "Activity"], ["Usage", "Usage"]]) {
    await search(page, name);
    await expect(page.getByRole("region", { name: title, exact: true }).first()).toBeVisible();
    await sound("Search › " + name);
    await shot("search-" + name.toLowerCase());
    await menuHome(name);
  }

  // The person's own to-dos open over the page. The old Inbox isn't found.
  await search(page, "My to-dos");
  await expect(page.getByRole("dialog", { name: "My to-dos" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(roster()).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  await page.locator(".palette input").fill("Inbox");
  await expect(page.locator(".palette [role=option]", { has: page.getByText("Inbox", { exact: true }) })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Each kind of chat, from a notification, wears the Face header.
  for (const [id, title, main] of [["main-gordie", "Gordie", true], ["thread-ferry", "Ferry times"], ["group-issue", "Issue planning"], ["channel-notes", "Fieldnotes"]]) {
    await send("open-chat", id);
    await expect(page.locator(".face-chat .chathead.face-head")).toBeVisible();
    await expect(page.locator("#message-" + id + "-1")).toBeVisible();
    await expect(page.locator(".chathead h2")).toContainText(title);
    if (!main) await expect(page.locator(".face-head-name")).toHaveText(title);
    await sound("Notification › " + id);
    await shot("chat-" + id);
    await escapeHome(id);
  }
  // The channel wears its Lead's color.
  await send("open-chat", "channel-notes");
  await expect(page.locator(".face-head-avatar")).toHaveAccessibleName("Fieldnotes channel");
  const lead = await page.locator(".face-chat").evaluate((el) => el.style.getPropertyValue("--band"));
  await send("open-chat", "main-gordie");
  await expect(page.locator(".face-head-name")).toHaveCount(0);
  assert.equal(await page.locator(".face-chat").evaluate((el) => el.style.getPropertyValue("--band")), lead);
  await escapeHome("Main");

  // Links to a bot, the Wiki, a project's chat and a space, each to the item itself.
  await fire("botkins-open-bot", "glory");
  await expect(page.getByRole("region", { name: "Glory", exact: true })).toBeVisible();
  await sound("Link › bot");
  await shot("link-bot");
  // From the bot's page into its thread, and back through the page to Home.
  await page.getByRole("region", { name: "Glory", exact: true }).getByRole("button", { name: /Ferry times/ }).first().click();
  await expect(page.locator("#message-thread-ferry-1")).toBeVisible();
  await page.getByRole("button", { name: "Back to Glory" }).click();
  await expect(page.getByRole("region", { name: "Glory", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back to Home" }).click();
  await expect(roster()).toBeVisible();
  await fire("botkins-open-wiki");
  await expect(page.getByRole("region", { name: "Wiki", exact: true }).first()).toBeVisible();
  await sound("Link › Wiki");
  await menuHome("Wiki");
  if (made.projectChat) {
    await send("open-chat", made.projectChat);
    await expect(page.locator(".face-chat .chathead h2")).toContainText("Winter issue");
    await sound("Link › project chat");
    await shot("link-project-chat");
    await menuHome("Project chat");
  }
  {
    await send("open-space", space);
    // A space with one app opens that app over the whole window.
    await expect(page.getByRole("dialog", { name: "Issue desk" }).getByText("Six stories are in.")).toBeVisible();
    await sound("Link › space");
    await shot("link-space");
    await menuHome("Space");
  }

  // Links inside a chat: the task's own drawer and the project's own page, and Back returns to the chat.
  await send("open-chat", "thread-ferry");
  await page.locator(".mention-open", { hasText: "Check the ferry table" }).click();
  await expect(page.getByRole("region", { name: "Work", exact: true }).first()).toBeAttached();
  // The drawer holds the task's title in a field.
  await expect.poll(() => page.locator(".task-drawer :is(input, textarea)").evaluateAll((fields) => fields.map((f) => f.value))).toContain("Check the ferry table");
  checked.push("Link › task");
  // Escape closes the task first, and only then the page.
  await blur();
  await page.keyboard.press("Escape");
  await expect(page.locator(".task-drawer")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Work", exact: true }).first()).toBeVisible();
  await sound("Link › task, closed");
  // Work is a part of the bot's page, so Back unwinds through the bot to the chat.
  await page.getByRole("button", { name: "Back to Glory" }).click();
  await page.getByRole("button", { name: "Back to Ferry times" }).click();
  await expect(page.locator("#message-thread-ferry-1")).toBeVisible();
  await page.locator(".mention-open", { hasText: "Harbor guide" }).click();
  await expect(page.locator(".shell main").getByRole("heading", { name: "Harbor guide" }).first()).toBeVisible();
  await sound("Link › project");
  await shot("link-project");
  await page.getByRole("button", { name: "Back to Ferry times" }).click();
  await expect(page.locator("#message-thread-ferry-1")).toBeVisible();
  await escapeHome("Links in a chat");

  // Drafts stay with their chat across places, and a message on its way out isn't lost by leaving.
  await send("open-chat", "thread-ferry");
  await composer().fill("Half a thought");
  await send("open-chat", "channel-notes");
  await expect(composer()).toHaveValue("");
  await composer().fill("Another half");
  await menuHome("Drafts");
  await search(page, "Tasks");
  await menuHome("Drafts, from Tasks");
  await send("open-chat", "thread-ferry");
  await expect(composer()).toHaveValue("Half a thought");
  await send("open-chat", "channel-notes");
  await expect(composer()).toHaveValue("Another half");
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("send");
    ipcMain.handle("send", () => new Promise((_, reject) => { globalThis.__releaseSend = () => reject(new Error("Held by the smoke.")); }));
  });
  await composer().press("Enter");
  await expect(page.getByRole("article", { name: "Sending message" })).toBeVisible();
  await menuHome("Sending");
  await send("open-chat", "channel-notes");
  await expect(page.getByRole("article", { name: "Sending message" })).toBeVisible();
  await app.evaluate(() => globalThis.__releaseSend());
  await expect(composer(), "a refused message comes back to the box").toHaveValue("Another half");
  await menuHome("After sending");

  // New chat starts from search, since no menu has it.
  await search(page, "New chat");
  await expect(page.getByRole("dialog").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(roster()).toBeVisible();

  // A turn that is running, with a worker: leaving and coming back finds both still going.
  const fixture = await page.evaluate(() => window.botkins.snapshot());
  const time = Date.now();
  const run = { id: "run-ferry", chatId: "thread-ferry", title: "Ferry times", time, status: "Working", detail: "", steps: [] };
  const live = { ...fixture, runs: [run, ...fixture.runs], streams: { ...fixture.streams, "thread-ferry": "The first boat leaves at" },
    childWork: [{ id: "worker-1", kind: "subagent", label: "Timetable reader", runId: run.id, chatId: "thread-ferry", botId: "glory", started: time, status: "running", steps: 0 }] };
  await publish(live);
  await send("open-chat", "thread-ferry");
  await expect(page.locator(".face-chat")).toContainText("The first boat leaves at");
  await menuHome("Running turn");
  await publish({ ...live, streams: { "thread-ferry": "The first boat leaves at 7:40." } });
  await send("open-chat", "thread-ferry");
  await expect(page.locator(".face-chat")).toContainText("The first boat leaves at 7:40.");
  await menuHome("Running turn, again");
  // The worker's own chat, from Activity. Back goes to its parent chat, then to Activity, then Home.
  await openBotPart(page, "Glory", "Activity");
  await page.getByRole("tab", { name: "Agents" }).or(page.getByRole("button", { name: "Agents", exact: true })).first().click();
  await page.getByRole("region", { name: "Agents" }).getByRole("row", { name: /Timetable reader/ }).getByRole("button", { name: /^Open/ }).click();
  await expect(page.locator(".face-chat .worker-head h2")).toHaveText("Timetable reader");
  await sound("Worker");
  await shot("chat-worker");
  await page.locator(".worker-head").getByRole("button", { name: "Back to Ferry times" }).click();
  await expect(page.locator(".worker-head")).toHaveCount(0);
  await expect(page.locator("#message-thread-ferry-1")).toBeVisible();
  await page.getByRole("button", { name: "Back to Activity" }).click();
  await expect(page.locator(".face-page").and(page.getByRole("region", { name: "Activity", exact: true }))).toBeVisible();
  await escapeHome("Worker");

  // The computer in use stops answering: one line says so, over Home and over a chat, and leads to Settings.
  const studio = { id: "studio", name: "Studio Mac", state: "offline", capabilities: [] };
  await publish({ ...live, remote: { ...live.remote, using: studio, hosts: [studio] } });
  const line = page.locator(".host-banner");
  await expect(line).toContainText("Studio Mac");
  await shot("computer-offline");
  await publish({ ...live, bots: [], chats: [], runs: [], childWork: [], remote: { ...live.remote, using: studio, hosts: [studio] } });
  await expect(page.getByRole("heading", { name: "Studio Mac can't be reached" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Use this computer instead" })).toBeVisible();
  await sound("Computer that can't be reached");
  await shot("computer-unreachable");

  assert.deepEqual(errors, []);
  console.log("shell smoke: ok, " + checked.length + " places: " + checked.join(", "));
} catch (e) {
  if (page && shots) await page.screenshot({ path: join(shots, "failed.png") }).catch(() => {});
  throw e;
} finally {
  await app.close();
}
