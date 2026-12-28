// Non-live smoke for the work pane beside a chat (docs/SIDE_PANE.md, src/SidePane.tsx, src/desk/workPane.ts):
// every kind of thing it opens, 719/720 and 499/500, what closing gives back, keyboard use, authors in
// a channel, one live chat throughout, and no animation in a hidden window.
// No model runs: the chats' panes are set in the main process's own state and the window is sent
// the snapshot, as it would be after a bot's tool call. The person's clicks go through the real
// sidePane() call, which is watched. Phone status is a made-up one, so phone access stays off.
// Set SIDEPANE_SHOTS to a folder to save screenshots.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { _electron, expect } from "@playwright/test";
import { home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-sidepane-"));
const shots = process.env.SIDEPANE_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
seedApp(dir);
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
delete env.ELECTRON_RUN_AS_NODE;
const launch = () => _electron.launch({ args: ["."], env, timeout: 300000 });
const long = { timeout: 120000 };

// Seed the transcripts before the first launch migrates the workspace to SQLite.
const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
ws.settings.onboarded = true;
ws.settings.appearance = { ...ws.settings.appearance, homeScreen: "faces" };
ws.settings.aiSharing = "allow";
const now = Date.now();
const chatOf = (botId, title, extra = {}) => {
  const id = randomUUID();
  const messages = [];
  for (let i = 1; i <= 6; i++) {
    const runId = randomUUID();
    messages.push({ role: "user", text: `Which seeds should the community garden order for bed ${i}?`, runId });
    messages.push({ role: "assistant", runId, text: `For bed ${i}: beans, chard and marigolds. They share water well and the marigolds keep pests away.` });
    ws.runs.unshift({ id: runId, chatId: id, title: `Bed ${i}`, time: now - (7 - i) * 60000, status: "Completed", detail: "" });
  }
  ws.chats.unshift({ id, botId, title, time: now, established: false, messages, pane: { panels: [], active: null }, ...extra });
  return id;
};
const main = chatOf("pip", "Main", { main: true });
const old = chatOf("scout", "Seed research");
const running = chatOf("patch", "Garden app");
const group = chatOf("pip", "Garden notes", { botIds: ["pip", "scout"], topicChannel: { purpose: "The spring issue" }, members: { pip: { seen: 0, established: false }, scout: { seen: 0, established: false } } });
const frame = randomUUID();
mkdirSync(join(dir, "data", "frames"), { recursive: true });
writeFileSync(
  join(dir, "data", "frames", frame + ".html"),
  `<!doctype html><html><body style="margin:0;padding:16px;font:14px system-ui;color:var(--ink);background:var(--surface);min-height:100vh;box-sizing:border-box">
<h3 style="margin:0 0 8px">Seed budget</h3><p id="note">Beans 12, chard 8, marigolds 5.</p>
<div style="display:flex;gap:6px;align-items:flex-end;height:120px">${[60, 40, 25].map((h) => `<i style="display:block;width:40px;height:${h * 1.6}px;background:var(--accent);border-radius:4px"></i>`).join("")}</div>
</body></html>`,
);
writeFileSync(join(dir, "data", "frames", frame + ".json"), "null");
const shared = randomUUID();
writeFileSync(join(dir, "data", "frames", shared + ".html"), `<!doctype html><html><head><style>
body{margin:0;padding:0 28px 28px;font:16px/1.5 system-ui;color:var(--ink);background:var(--canvas)}h1{font-size:44px;letter-spacing:-.05em;line-height:1;margin:16px 0}
.art{height:240px;border-radius:22px;background:linear-gradient(#8fc7d8,#f1e4c4 60%,#4d8a56 61%)}</style></head><body>
<h1 data-author="Pip">What the beds need in May</h1><div class="art" data-author="Scout" role="img" aria-label="The garden at dawn"></div>
<p id="lede" data-author="Pip">Start with the beans. They go in once the nights stay warm.</p><p id="facts" data-author="Scout">The last frost here falls around May 6.</p></body></html>`);
writeFileSync(join(dir, "data", "frames", shared + ".json"), "null");
ws.frames = [{ id: frame, owner: "chat:" + main, botId: "pip", createdAt: now }, { id: shared, owner: "chat:" + group, botId: "pip", createdAt: now }];
// Files in the bot's folder, as the chat names them.
const made = join(dir, "made");
mkdirSync(made);
writeFileSync(join(made, "beds.txt"), Array.from({ length: 200 }, (_, i) => "Bed " + (i + 1) + ": beans, chard, marigolds").join("\n"));
writeFileSync(join(made, "plan.html"), "<!doctype html><h1>Bed plan</h1><p>Six beds, two paths.</p>");
{
  const chat = ws.chats.find((c) => c.id === main);
  const runId = randomUUID();
  chat.messages.push({ role: "user", text: "Send me the files.", runId }, { role: "assistant", runId, text: "Here they are.\n\nMEDIA:" + join(made, "beds.txt") + "\n\nMEDIA:" + join(made, "plan.html") });
  ws.runs.unshift({ id: runId, chatId: main, title: "Files", time: now, status: "Completed", detail: "",
    steps: [{ id: "s1", name: "Read", detail: "beds.txt", status: "done", started: now - 4000, finished: now - 3000 }], reasoning: [{ id: "r1", started: now - 5000, text: "**Finding the bed list**" }],
    todos: [{ id: "a", title: "Order beans", status: "done" }, { id: "b", title: "Water bed two", status: "in_progress" }] });
  const { fileDetails } = await import("../desktop/artifact-files.mjs");
  writeFileSync(join(dir, "data", "artifacts.json"), JSON.stringify(["beds.txt", "plan.html"].map((name, i) => {
    const file = fileDetails(join(made, name));
    return { id: "made-" + i, botId: "pip", chatId: main, path: file.path, identity: file.identity, time: now, messageIndex: chat.messages.length - 1, source: "media" };
  })));
}
// An old ask, from a turn that ended long ago: seeing the chat must not open the pane.
const oldTable = { id: randomUUID(), kind: "table", title: "Old notes", botId: "scout", createdAt: now - 9e5, updatedAt: now - 9e5, columns: ["Seed", "Days"], rows: [["Kale", "55"]] };
ws.chats.find((c) => c.id === old).pane = { panels: [oldTable], active: oldTable.id, ask: { seq: 4, panelId: oldTable.id, runId: ws.runs.find((r) => r.chatId === old).id, botId: "scout", at: now - 9e5 } };
writeFileSync(file, JSON.stringify(ws));

const table = {
  id: randomUUID(),
  kind: "table",
  title: "Plant list",
  botId: "pip",
  createdAt: now,
  updatedAt: now,
  columns: ["Plant", "Bed", "Spacing", "Sow by", "Water", "Notes about this plant"],
  rows: Array.from({ length: 40 }, (_, i) => [["Beans", "Chard", "Marigold", "Squash"][i % 4], "Bed " + ((i % 6) + 1), 20 + (i % 3) * 10 + " cm", "May " + (i + 1), i % 2 ? "Morning" : "Evening", "Keep the soil moist until the first leaves show, then water twice a week."]),
};
const web = { id: randomUUID(), kind: "web", title: "Example site", botId: "pip", createdAt: now, updatedAt: now, url: "https://example.com/" };
const rich = { id: randomUUID(), kind: "rich_ui", title: "Seed budget", botId: "pip", createdAt: now, updatedAt: now, frame };
const screen = { id: randomUUID(), kind: "screen", title: "Screen", botId: "pip", createdAt: now, updatedAt: now };

const errors = [];
let page;
const turn = randomUUID();
const ask = (seq, panelId, more = {}) => ({ seq, panelId, runId: turn, botId: "pip", at: Date.now(), ...more });
// The chat's pane in the main process's state, sent to the window as after a bot's tool call.
const setPane = (chatId, pane) =>
  app.evaluate(async (_, { chatId, pane }) => {
    const chat = (await globalThis.__live()).chats.find((c) => c.id === chatId);
    // The snapshot copies a Main chat but shares its pane, so the pane is changed in place.
    for (const key of Object.keys(chat.pane)) delete chat.pane[key];
    Object.assign(chat.pane, pane);
    await globalThis.__push();
  }, { chatId, pane });
const push = () => app.evaluate(() => globalThis.__push());
const calls = () => app.evaluate(() => globalThis.__calls.map((c) => c.filter((x) => x !== undefined && x !== null)));
const clearCalls = () => app.evaluate(() => void (globalThis.__calls = []));
const realPane = (chatId) => app.evaluate(async (_, id) => (await globalThis.__live()).chats.find((c) => c.id === id).pane ?? null, chatId);
// Workspace.snapshot() clones the runs array, but (for ordinary runs) keeps each run object. Seed
// through that shared object so sidePane.act() sees the same active turn as the rendered snapshot.
const seedLiveRun = (run) =>
  app.evaluate(async (_, value) => {
    const live = await globalThis.__live();
    const target = live.runs.find((candidate) => candidate.chatId === value.chatId);
    if (!target) throw new Error("The smoke fixture could not find the chat's workspace run.");
    Object.assign(target, value);
  }, run);
const openChat = async (id) => {
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), id);
  await expect(page.locator(`article.assistant[id^="message-${id}-"]`)).toHaveCount(id === main ? 7 : 6);
};
const theme = async (mode) => {
  await page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), mode);
  await page.locator(`html[data-mode="${mode}"]`).waitFor(long);
};
async function shot(name) {
  if (!shots) return;
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(shots, name + ".png") });
}
async function bothThemes(name) {
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await shot(name + "-" + mode);
  }
  await theme("light");
}
const pane = () => page.locator(".work-pane");
const title = () => pane().locator(".work-name");
const toggle = () => page.locator(".chathead-work");
const editor = () => page.locator(".chat-main .composer textarea");
const button = (name) => page.getByRole("button", { name, exact: true });
const inPane = (name) => pane().getByRole("button", { name, exact: true });
const paneWidth = () => pane().evaluate((el) => Math.round(el.getBoundingClientRect().width));
const space = () => page.locator(".conversation").evaluate((el) => [el.clientWidth, el.clientHeight]);
/** Another thing in the pane, from the menu under its title. */
const choose = async (name) => {
  await title().click();
  await page.getByRole("menu", { name: "Open in this pane" }).getByRole("menuitemradio", { name: new RegExp("^" + name + "( · New)?$") }).click();
};
const more = async (name) => {
  await pane().getByRole("button", { name: /^Options for / }).click();
  await page.getByRole("menuitem", { name }).click();
};
const chatMenu = async (name) => {
  await button("Chat options").click();
  await page.getByRole("menuitem", { name, exact: true }).click();
};
const resize = (w, h) => app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), [w, h]);
/** Sizes the window until the conversation is exactly this big. */
const fit = async (w, h) => {
  const [cw, ch] = await space();
  const inner = await page.evaluate(() => [innerWidth, innerHeight]);
  await resize(inner[0] + w - cw, inner[1] + h - ch);
  await expect.poll(space).toEqual([w, h]);
};

const app = await launch();
try {
  page = await home(app);
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900));
  await page.reload();
  await page.locator(".face-home").waitFor(long);
  // Sample plans, never this computer's own.
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("providerUsage");
    ipcMain.handle("providerUsage", () => [["claude", "Claude", "Claude Max", 36], ["codex", "ChatGPT", "ChatGPT Pro", 62]].map(([provider, name, plan, used]) =>
      ({ provider, name, plan, account: "subscription", limits: [{ id: "weekly", label: "Weekly", primary: true, percentUsed: used, percentRemaining: 100 - used }] })));
  });
  // The main process's live state, the person's sidePane() calls watched, and made-up phone status.
  await app.evaluate(({ BrowserWindow, ipcMain }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const event = () => ({ senderFrame: win.webContents.mainFrame, sender: win.webContents });
    const snapshot = ipcMain._invokeHandlers.get("snapshot");
    globalThis.__live = () => snapshot(event());
    globalThis.__push = async () => win.webContents.send("changed", await globalThis.__live());
    const act = ipcMain._invokeHandlers.get("sidePane");
    globalThis.__calls = [];
    ipcMain.removeHandler("sidePane");
    ipcMain.handle("sidePane", (e, ...args) => {
      globalThis.__calls.push(args);
      return act(e, ...args);
    });
    globalThis.__phoneChanges = [];
    globalThis.__opened = [];
    const status = {
      enabled: true,
      listening: true,
      port: 47100,
      name: "Test Computer",
      addresses: [],
      devices: [],
      pairing: null,
      relay: { enabled: false, connected: false },
      nearby: "off",
      screen: { mode: "view", viewers: [], permissions: { system: true, screenRecording: false, accessibility: false } },
    };
    for (const name of ["phoneLink"]) {
      ipcMain.removeHandler(name);
      ipcMain.handle(name, () => status);
    }
    for (const name of ["setPhoneScreen", "requestScreenPermission", "setPhoneLink", "setPhoneRelay"]) {
      ipcMain.removeHandler(name);
      ipcMain.handle(name, (_e, ...args) => (globalThis.__phoneChanges.push([name, ...args]), status));
    }
    ipcMain.removeHandler("showEmojiPanel");
    ipcMain.handle("showEmojiPanel", () => { globalThis.__pickerOpened = true; });
    ipcMain.removeHandler("openLink");
    ipcMain.handle("openLink", (_e, url) => void globalThis.__opened.push(url));
  });

  // ---- Nothing to show, nothing drawn: no pane, and no button for one.
  await page.locator(".face-band", { has: page.locator(".face-name", { hasText: /^Pip$/ }) }).click();
  await expect(page.locator(".face-chat")).toBeVisible();
  await expect(page.locator(".face-flight")).toHaveCount(0);
  await expect(pane()).toHaveCount(0);
  await expect(toggle()).toHaveCount(0);
  // One chat and one composer: the same elements to the end, with the same draft and attachment.
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("chooseFiles");
    ipcMain.handle("chooseFiles", () => [{ path: "/tmp/notes.md", name: "notes.md" }]);
  });
  await editor().fill("Keep this draft");
  await button("Attach files").click();
  await page.getByRole("menuitem", { name: "Choose files" }).click();
  await expect(page.locator(".chat-main .composer-tiles")).toContainText("notes.md");
  await page.evaluate(() => { for (const at of [".chat-main .composer textarea", ".chat-main .messages"]) document.querySelector(at).__same = true; });
  const sameChat = async (when) => {
    assert.deepEqual(await page.evaluate(() => [".chat-main .composer textarea", ".chat-main .messages"].map((at) => [document.querySelectorAll(at).length, document.querySelector(at).__same])), [[1, true], [1, true]], "one live chat " + when);
    await expect(editor()).toHaveValue("Keep this draft");
    await expect(page.locator(".chat-main .composer-tiles")).toContainText("notes.md");
  };

  const message = page.locator("article.assistant").first();
  await message.click({ button: "right" });
  // The drawer: one click on a reaction sends it, and the drawer closes.
  const drawer = page.getByRole("dialog", { name: "Message" });
  await drawer.getByRole("button", { name: "React 👍", exact: true }).click();
  await expect(drawer).toHaveCount(0);
  await expect(message.locator(".message-reactions")).toHaveText("👍");
  // Any emoji: the system's picker types into the field, and the first emoji typed is sent.
  await message.click({ button: "right" });
  await expect(drawer.getByRole("button", { name: "React 👍", exact: true })).toHaveAttribute("aria-pressed", "true");
  await drawer.getByRole("button", { name: "More reactions" }).click();
  await drawer.getByRole("button", { name: "Open the emoji picker" }).click();
  await expect(drawer.getByRole("textbox", { name: "Any emoji" })).toBeFocused();
  assert.ok(await app.evaluate(() => globalThis.__pickerOpened));
  await drawer.getByRole("textbox", { name: "Any emoji" }).fill("👩🏽‍💻");
  await expect(drawer).toHaveCount(0);
  await expect(message.locator(".message-reactions")).toHaveText("👩🏽‍💻");

  // ---- A bot's new panel waits with a dot. The person opens it, and the app hears so.
  await clearCalls();
  await seedLiveRun({ id: turn, chatId: main, title: "Plan the beds", time: Date.now(), status: "Working", detail: "" });
  await setPane(main, { panels: [{ ...table, unseen: true }], active: table.id, ask: ask(1, table.id) });
  await expect(toggle().locator(".pane-dot")).toBeVisible(long);
  await expect(pane()).toHaveCount(0);
  await toggle().click();
  await expect(title()).toHaveText("Plant list", long);
  await expect.poll(calls).toContainEqual([main, "opened"]);
  await expect(toggle().locator(".pane-dot")).toHaveCount(0);
  await sameChat("beside a table");
  // Near 42 / 58, each side with its own column, and nothing of the chat under the pane.
  const [wide] = await space();
  assert.ok(Math.abs((await paneWidth()) / wide - 0.58) < 0.01, "42 / 58: " + (await paneWidth()) / wide);
  const layout = await page.evaluate(() => ({ compose: document.querySelector(".chat-main .composewrap").getBoundingClientRect().right, pane: document.querySelector(".work-pane").getBoundingClientRect().left }));
  assert.ok(layout.compose <= layout.pane + 1, "the composer stays left of the work: " + JSON.stringify(layout));
  await expect(page.locator(".pane-table th").first()).toHaveText("Plant");
  await expect(page.locator(".pane-table tbody tr")).toHaveCount(40);
  await expect(pane().locator(".work-by")).toContainText("Pip");
  await page.waitForTimeout(400);
  await bothThemes("01-table");

  // ---- The divider, by keyboard and by hand. What is remembered is the share.
  const divider = page.getByRole("separator", { name: "Resize chat and work" });
  const start = await paneWidth();
  await divider.press("ArrowLeft");
  await expect.poll(paneWidth).toBe(start + 16);
  await divider.press("Shift+ArrowRight");
  await expect.poll(paneWidth).toBe(start - 32);
  await divider.press("End");
  await expect.poll(async () => wide - (await paneWidth())).toBe(300);
  await expect(divider).toHaveAttribute("aria-valuetext", /^Chat \d+%, work \d+%$/);
  await divider.press("Home");
  await expect.poll(paneWidth).toBe(start);
  const grip = await divider.boundingBox();
  await page.mouse.move(grip.x + 6, grip.y + 300);
  await page.mouse.down();
  await page.mouse.move(grip.x + 126, grip.y + 300, { steps: 6 });
  await page.mouse.up();
  await expect.poll(paneWidth).toBe(start - 120);
  const share = (start - 120) / wide;
  await resize(1700, 900);
  await expect.poll(async () => Math.abs((await paneWidth()) / (await space())[0] - share)).toBeLessThan(0.005);
  await resize(1440, 860);
  await sameChat("after the divider");

  // ---- A detail lies over the item, and closing it gives the same item back: zoom, selection, scroll.
  await more("Phone width");
  await expect.poll(() => page.locator(".work-item").evaluate((el) => el.clientWidth)).toBe(390);
  const grid = page.locator(".pane-table");
  await grid.evaluate((el) => { el.scrollTop = 500; el.scrollLeft = 120; el.__same = true; });
  await grid.locator("td").nth(80).evaluate((el) => { const r = document.createRange(); r.selectNodeContents(el); getSelection().removeAllRanges(); getSelection().addRange(r); });
  const picked = await page.evaluate(() => getSelection().toString());
  assert.ok(picked);
  const intact = async (after) => {
    assert.deepEqual(await grid.evaluate((el) => [el.scrollTop, el.scrollLeft, el.__same, el.offsetWidth]), [500, 120, true, 390], "the table is as it was after " + after);
    assert.equal(await page.evaluate(() => getSelection().toString()), picked, "the selection is back after " + after);
  };
  await page.getByRole("button", { name: /profile/i }).first().click();
  await expect(title()).toHaveText("Bot profile");
  await expect(pane().locator(".face-profile-hero")).toContainText("Pip");
  await expect(page.locator(".face-profile-layer")).toHaveCount(0);
  await expect(title()).toBeFocused();
  await expect(grid).toBeHidden();
  await shot("02-profile-light");
  await inPane("Close Bot profile").click();
  await expect(title()).toHaveText("Plant list");
  await intact("the profile");
  await page.locator(".face-model").click();
  // The picker now opens under the model button and leaves the active pane in place.
  const model = page.getByRole("dialog", { name: "Model" });
  await expect(model.locator(".mp-card")).toBeVisible();
  await expect(title()).toHaveText("Plant list");
  await shot("03-model-light");
  await page.keyboard.press("Escape");
  await expect(title()).toHaveText("Plant list");
  await intact("the model sheet");
  for (const [name, inside] of [["Chat details", ".chat-side"], ["Plan", ".chat-side-todos"], ["Activity", ".inspector"]]) {
    await choose(name);
    await expect(pane().locator(inside)).toBeVisible();
    await shot("04-" + name.toLowerCase().replace(" ", "-") + "-light");
    await inPane("Close " + name).click();
    await expect(title()).toHaveText("Plant list");
  }
  assert.deepEqual(await grid.evaluate((el) => [el.scrollTop, el.scrollLeft, el.__same]), [500, 120, true]);
  await more("Desktop width");
  await sameChat("after details");

  // ---- Keyboard: F6 between the chat and its work; Escape closes the innermost thing and leaves the chat last.
  await editor().focus();
  await page.keyboard.press("F6");
  await expect(title()).toBeFocused();
  await page.keyboard.press("F6");
  await expect(editor()).toBeFocused();
  await page.keyboard.press("F6");
  await choose("Plan");
  await page.keyboard.press("Escape");
  await expect(title()).toHaveText("Plant list");
  await clearCalls();
  await page.keyboard.press("Escape");
  await expect(pane()).toHaveCount(0);
  await expect(editor()).toBeFocused();
  await expect(page.locator(".face-chat")).toBeVisible();
  await expect.poll(calls).toEqual([[main, "closed"]]);
  // Which turn it was closed in is checked in sidepane.test.mjs: a Main chat's snapshot copies its runs.
  assert.ok((await realPane(main)).closed.at, "the app knows the person closed it");
  await push();
  await page.waitForTimeout(500);
  await expect(pane()).toHaveCount(0);

  // ---- A website: the viewer's partition and nothing that loosens it; it stays loaded behind another item.
  await toggle().click();
  await setPane(main, { panels: [table, web], active: web.id, ask: ask(2, web.id) });
  await expect(title()).toHaveText("Example site");
  const viewer = pane().locator("webview");
  await expect(viewer).toHaveCount(1, long);
  const attributes = await viewer.evaluate((el) => Object.fromEntries([...el.attributes].map((a) => [a.name, a.value])));
  assert.equal(attributes.partition, "side-pane-web");
  assert.equal(attributes.src, "https://example.com/");
  for (const name of ["allowpopups", "preload", "nodeintegration", "nodeintegrationinsubframes", "webpreferences", "disablewebsecurity", "plugins"]) assert.ok(!(name in attributes), "no " + name + " on the viewer");
  await expect(page.getByLabel("Address", { exact: true })).toHaveText("https://example.com/");
  const bar = page.getByRole("toolbar", { name: "Website" });
  for (const name of ["Back", "Forward", "Reload", "Open in browser"]) await expect(bar.getByRole("button", { name, exact: true })).toBeVisible();
  await bar.getByRole("button", { name: "Open in browser", exact: true }).click();
  await expect.poll(() => app.evaluate(() => globalThis.__opened.at(-1))).toMatch(/^https:\/\/example\.com\//);
  await viewer.evaluate((el) => void (el.__same = true));
  await clearCalls();
  await choose("Plant list");
  await expect(title()).toHaveText("Plant list");
  await expect.poll(calls).toEqual([[main, "select", table.id]]);
  await expect.poll(async () => (await realPane(main)).active).toBe(table.id);
  await choose("Example site");
  assert.equal(await viewer.evaluate((el) => el.__same), true, "the website was not loaded again");
  await shot("05-website-light");

  // ---- A hidden window runs nothing here: a page that never finishes loading has the pane's one loop.
  const slow = createServer(() => {});
  await new Promise((done) => slow.listen(0, "127.0.0.1", done));
  const loading = { ...web, id: randomUUID(), title: "Slow site", url: "http://127.0.0.1:" + slow.address().port + "/" };
  await setPane(main, { panels: [table, loading], active: loading.id, ask: ask(3, loading.id) });
  await expect(title()).toHaveText("Slow site");
  await expect(pane().locator(".pane-loading-line")).toHaveCount(1, long);
  const running_ = () => page.evaluate(() => document.querySelector(".work-pane").getAnimations({ subtree: true }).filter((a) => a.playState === "running").map((a) => a.animationName ?? "transition"));
  await expect.poll(running_).toContain("pane-loading");
  await choose("Activity");
  await expect(title()).toHaveText("Activity");
  await inPane("Close Activity").click();
  // The page's own signal: a virtual display never reports a hidden window.
  const visibility = (value) => page.evaluate((value) => {
    if (value) for (const [key, now] of [["visibilityState", value], ["hidden", true]]) Object.defineProperty(document, key, { configurable: true, value: now });
    else { delete document.visibilityState; delete document.hidden; }
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);
  await visibility("hidden");
  await expect.poll(running_).toEqual([]);
  await visibility();
  await expect.poll(running_, long).toContain("pane-loading");
  await setPane(main, { panels: [table], active: table.id, ask: ask(3, loading.id) });
  await expect(title()).toHaveText("Plant list");
  slow.closeAllConnections();
  slow.close();

  // ---- The Screen panel: the choice and rows of Settings, and showing it changes nothing.
  await setPane(main, { panels: [table, screen], active: table.id, ask: ask(3, table.id) });
  await choose("Screen");
  const paneScreen = pane().locator(".pane-screen");
  await expect(paneScreen.getByRole("radiogroup", { name: "Screen" })).toBeVisible(long);
  await expect(paneScreen.getByRole("radio", { name: "View only" })).toHaveAttribute("aria-checked", "true");
  assert.deepEqual(await app.evaluate(() => globalThis.__phoneChanges), [], "showing the Screen panel changed no setting");
  await shot("06-screen-light");
  // A simulator, the bot's computer, its files and what the chat made.
  const device = { id: randomUUID(), kind: "device", title: "Simulator", botId: "pip", createdAt: now, updatedAt: now, platform: "ios" };
  await setPane(main, { panels: [table, screen, device], active: screen.id, ask: ask(3, screen.id) });
  await choose("Simulator");
  await expect(pane().locator(".sim-panel")).toBeVisible();
  await shot("07-simulator-light");
  await choose("Chat details");
  await pane().getByRole("button", { name: /Computer control/ }).click();
  await expect(title()).toHaveText("Computer");
  await expect(pane().locator(".computer-here")).toBeVisible();
  await shot("08-computer-light");
  await choose("Files");
  await expect(pane().getByRole("region", { name: "Files" })).toBeVisible();
  await shot("09-files-light");
  await choose("Artifacts");
  const row = pane().locator(".artifact-row").filter({ hasText: "beds.txt" });
  await expect(row).toBeVisible(long);
  await shot("10-artifacts-light");
  await row.click();
  await expect(title()).toHaveText("beds.txt");
  await expect(pane().locator(".work-detail .artifact-text, .work-detail .code-view")).toContainText("Bed 1");
  await page.keyboard.press("Escape");
  await expect(title()).toHaveText("Artifacts");
  await expect(row).toBeVisible();
  // A file pressed in the chat is the item itself; an HTML file shows its page.
  await page.locator(".chat-main .page-card-open").filter({ hasText: "plan" }).click();
  await expect(title()).toHaveText("plan");
  await expect(page.frameLocator(".work-item iframe").locator("h1")).toHaveText("Bed plan", long);
  await expect(pane().locator(".work-by")).toHaveCount(0);
  // With the bot list beside the chat, the page can use its compact size menu.
  const sizes = pane().getByRole("group", { name: "Page size" });
  const sizeMenu = pane().getByRole("button", { name: /^Page size: / });
  await expect(sizes.or(sizeMenu)).toBeVisible();
  if (await sizeMenu.isVisible()) {
    await sizeMenu.click();
    await expect(page.getByRole("menu", { name: "Page size" })).toBeVisible();
    await page.keyboard.press("Escape");
  }
  await shot("11-file-light");
  await sameChat("beside every kind of work");

  // ---- A rich UI fills the pane in its sandbox. A card's answer goes to the draft.
  await setPane(main, { panels: [table, screen, rich], active: rich.id, ask: ask(4, rich.id, { byPerson: true }) });
  await expect(title()).toHaveText("Seed budget");
  const iframe = pane().locator(".pane-rich iframe");
  await expect(iframe).toHaveAttribute("sandbox", "allow-scripts", long);
  await expect(iframe).toHaveAttribute("src", "botkins-app://frame-" + frame + "/");
  await expect(pane().locator(".html-frame.loading")).toHaveCount(0, long);
  const fill = await page.evaluate(() => [".pane-rich iframe", ".work-item"].map((at) => document.querySelector(at).getBoundingClientRect().height));
  assert.ok(Math.abs(fill[0] - fill[1]) < 2, "the page fills the pane: " + fill);
  await bothThemes("12-rich-ui");
  const page_ = page.frameLocator(".work-pane .pane-rich iframe");
  await page_.locator("#note").evaluate((el) => (el.dataset.kept = "yes"));
  await page.locator(".face-model").click();
  await expect(model).toBeVisible();
  await expect(title()).toHaveText("Seed budget");
  await page.keyboard.press("Escape");
  await expect(model).toBeHidden();
  await expect(page_.locator("#note")).toHaveAttribute("data-kept", "yes");

  // ---- Small windows. Beside the chat at 720 by 500; a sheet one narrower; a page of its own one shorter.
  const layouts = async () => ({ at: await pane().getAttribute("data-layout"), panes: await pane().count(), dividers: await page.locator(".work-divider").count(), inert: await page.locator(".chat-main").evaluate((el) => el.inert) });
  const split = { at: "split", panes: 1, dividers: 1, inert: false };
  // Release the sidebar's width before measuring exact chat breakpoints across the dock threshold.
  await page.getByTitle("Hide sidebar", { exact: true }).click();
  await expect(page.locator(".bot-sidebar")).toHaveCount(0);
  await sameChat("after hiding the sidebar");
  await fit(1000, 700);
  // The chat's ResizeObserver lays out the pane after the window reports its new width.
  const restoredShare = () => expect.poll(async () => Math.abs((await paneWidth()) / 1000 - share)).toBeLessThan(0.01);
  await restoredShare();
  for (let round = 0; round < 2; round++) {
    await fit(720, 500);
    await expect.poll(layouts).toEqual(split);
    await fit(719, 500);
    await expect.poll(layouts).toEqual({ ...split, at: "sheet", dividers: 0, inert: true });
    await fit(720, 499);
    await expect.poll(layouts).toEqual({ ...split, at: "page", dividers: 0, inert: true });
  }
  await expect(page_.locator("#note")).toHaveAttribute("data-kept", "yes");
  await expect(page.getByRole("dialog", { name: "Seed budget" })).toHaveCount(1);
  await page.waitForTimeout(400);
  // It settles: nothing changes size or place on its own at the edge.
  await fit(720, 500);
  await expect.poll(layouts).toEqual(split);
  const moves = await page.evaluate(async () => {
    const seen = new Set();
    for (let i = 0; i < 20; i++) { seen.add(document.querySelector(".work-pane").dataset.layout); await new Promise(requestAnimationFrame); }
    return [...seen];
  });
  assert.deepEqual(moves, ["split"]);
  await bothThemes("13-window-720x500");
  await fit(700, 640);
  await bothThemes("14-sheet");
  await fit(480, 460);
  await shot("15-page-light");
  // Back in a large window it is beside the chat again, at the same share, with the same page.
  await fit(1000, 700);
  await expect.poll(layouts).toEqual(split);
  await restoredShare();
  await expect(page_.locator("#note")).toHaveAttribute("data-kept", "yes");
  await sameChat("after every size");
  // Closed while small, it stays closed when there is room again.
  await fit(700, 640);
  await page.locator(".work-scrim").click({ position: { x: 5, y: 300 } });
  await expect(pane()).toHaveCount(0);
  await fit(1000, 700);
  await push();
  await page.waitForTimeout(400);
  await expect(pane()).toHaveCount(0);
  await toggle().click();
  await expect(title()).toHaveText("Seed budget");

  // ---- Its options: kept in front, full screen, removed. The last one gone takes the pane with it.
  await clearCalls();
  await more("Keep in front");
  await expect.poll(calls).toEqual([[main, "pin", rich.id]]);
  await more(/^Full screen/);
  await expect(page.locator(".pane-opened")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".pane-opened")).toHaveCount(0);
  await expect(title()).toHaveText("Seed budget");
  await setPane(main, { panels: [table], active: table.id, ask: ask(5, table.id) });
  await expect(title()).toHaveText("Plant list");
  await more("Remove from this chat…");
  await page.getByRole("dialog", { name: "Remove “Plant list”?" }).getByRole("button", { name: "Remove", exact: true }).click();
  await expect(pane()).toHaveCount(0);
  // A bot closes the pane; its panels stay for the button.
  await setPane(main, { panels: [table], active: table.id, ask: ask(6, table.id, { byPerson: true }) });
  await expect(title()).toHaveText("Plant list");
  await setPane(main, { panels: [table], active: table.id, ask: ask(7, null, { close: true }) });
  await expect(pane()).toHaveCount(0);
  await expect(toggle()).toBeVisible();
  await sameChat("to the end");

  // ---- A chat with an old ask opens as a chat.
  await resize(1440, 860);
  await openChat(old);
  await page.waitForTimeout(500);
  await expect(pane()).toHaveCount(0);
  await openChat(running);
  await expect(pane()).toHaveCount(0);

  // ---- A channel's work has authors. Pointing previews one, a press pins; only "Write to" touches the draft.
  await openChat(group);
  const story = { ...rich, id: randomUUID(), title: "Spring issue", frame: shared };
  await setPane(group, { panels: [story], active: story.id, ask: { seq: 1, panelId: story.id, runId: turn, botId: "pip", at: Date.now() } });
  await toggle().click();
  const doc = page.frameLocator(".work-pane .pane-rich iframe");
  const by = pane().locator(".work-author");
  // Several moves, as a hand makes: the browser can give the one that crosses into a frame to the window alone.
  const point = async (part) => {
    const box = await doc.locator(part).boundingBox();
    await page.mouse.move(box.x + 40, box.y + box.height / 2);
    await page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 5 });
  };
  await expect(doc.locator("#facts[tabindex='0']")).toBeVisible(long);
  await expect(by).toContainText("Pip");
  await expect(by).toContainText("Lead");
  await editor().fill("Shorter, please");
  const to = await editor().getAttribute("placeholder");
  await point("#facts");
  await expect(by).toContainText("Scout");
  await expect(doc.locator("#facts")).toHaveAttribute("style", /outline: .*2px/);
  await expect(by).toHaveAttribute("aria-pressed", "false");
  await expect(editor()).toHaveValue("Shorter, please");
  assert.equal(await editor().getAttribute("placeholder"), to, "pointing at a part changes nothing about who the message goes to");
  await doc.locator("#facts").click();
  await expect(by).toHaveAttribute("aria-pressed", "true");
  await point("#lede");
  await expect(by).toContainText("Pip");
  await page.mouse.move(5, 5);
  await expect(by).toContainText("Scout");
  await expect(editor()).toHaveValue("Shorter, please");
  await page.waitForTimeout(300);
  await bothThemes("16-channel-author");
  await inPane("Write to Scout").click();
  await expect(editor()).toHaveValue("Shorter, please\n\n@Scout ");
  // By keyboard: focus previews, Enter pins, Escape lets go before it closes anything.
  await doc.locator("#lede").focus();
  await expect(by).toContainText("Pip");
  await page.keyboard.press("Enter");
  await expect(by).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(by).toHaveAttribute("aria-pressed", "false");
  await expect(pane()).toBeVisible();

  assert.deepEqual(errors, [], "no errors on the page");
  console.log("work pane smoke: ok." + (shots ? " Screenshots in " + shots : ""));
} finally {
  const pid = app.process().pid;
  await app.close().catch(() => {});
  try {
    process.kill(pid, 0);
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}
