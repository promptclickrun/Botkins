// Run the actual app, ChatView and DraftComposer against an offline workspace bridge.
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { build } from "vite";
import { defaultSettings } from "../desktop/preferences.mjs";
import { closeWork, openWork } from "./work-pane-helper.mjs";

const { output } = await build({ logLevel: "error", build: { write: false } });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const errors = [];
async function openInbox(unified, clock = false) {
  const page = await browser.newPage({ viewport: { width: 1230, height: 820 }, reducedMotion: "reduce" });
  if (clock) await page.clock.install();
  page.setDefaultTimeout(6000);
  page.on("pageerror", e => errors.push(e.stack?.slice(0, 400)));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text().slice(0, 180)); });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost") return route.abort();
    const file = output.find(f => "/" + f.fileName === url.pathname);
    if (!file) return route.fulfill({ status: 204 });
    const contentType = file.code ? "application/javascript" : file.fileName.endsWith(".css") ? "text/css" : "text/html";
    return route.fulfill({ contentType, body: file.code ?? Buffer.from(file.source) });
  });
  await page.addInitScript(({ settings, unified }) => {
    const bot = { id: "one", name: "Scout", role: "Planner", instructions: "Plan", pinned: true };
    const main = { id: "own-main", botId: bot.id, main: true, title: "Main chat", time: 1,
      messages: [{ role: "assistant", text: "In Main", time: 1 }] };
    const state = window.fixture = {
      settings: { ...settings, onboarded: true }, bots: [bot, { id: "two", name: "Fern", role: "Editor" }],
      chats: [{ ...main, main: false, id: "recent", time: 20, title: "Other chat", messages: [{ role: "assistant", text: "Not Main", time: 20 }] }, main],
      requests: [], sections: [], runs: [], streams: {}, intents: {}, panels: [], projects: [], tasks: [], skills: [],
      remote: { using: null, hosts: [], selection: 1 },
    };
    if (unified) {
      const local = { hostId: "local", hostName: "Home" };
      const studio = { hostId: "second", hostName: "Studio" };
      state.remote.unified = true;
      state.remote.unifiedHosts = [local, studio].map(h => ({ id: h.hostId, name: h.hostName, local: h === local,
        state: "online", capabilities: ["main-chat-v1"] }));
      state.bots = state.bots.map(b => ({ ...b, ...local }));
      state.chats = state.chats.map(c => ({ ...c, ...local }));
      state.bots.push({ ...bot, ...studio, id: "rh~second~one", name: "Reed" });
      state.chats.push({ ...main, ...studio, id: "rh~second~own-main", botId: "rh~second~one",
        messages: [{ role: "assistant", text: "Studio Main", time: 1 }] });
    }
    const events = window.calls = [];
    // The app and the chat's side pane subscribe independently, including across sheet closes.
    const subscribers = new Set();
    const notify = window.publish = () => { for (const cb of subscribers) cb(structuredClone(state)); };
    window.botkins = new Proxy({
      inboxTodos: async () => ({ bots: [], items: [], assignment: 'ready', reminders: true }),
      snapshot: async () => structuredClone(state), subscribe(cb) { subscribers.add(cb); return () => subscribers.delete(cb); },
      providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
      models: async () => [], installedFaces: async () => [],
      importableAgents: async target => target?.hostId ? [{ key: "agent", name: `From ${target.hostId}`, role: "Planner", providerName: "Local" }] : [],
      addBot: async input => {
        const id = input.hostId === "second" ? "rh~second~added" : "added";
        events.push(["createBot", input.name, input.hostId]);
        state.bots.push({ ...input, id });
        state.chats.push({ ...main, id: "added-main", botId: id, messages: [] });
        notify();
        return id;
      },
      mainChat: async id => { events.push(["main", id]); return state.chats.find(c => c.main && c.botId === id)?.id; },
      changeMainFork: async (id, action) => {
        const chat = state.chats.find(c => c.id === id);
        events.push(["canvas", id, action]);
        chat.canvasClear = action === "clear" ? { before: chat.messages.length, at: Date.now() } : null;
        notify();
        return id;
      },
      createChat: async id => { events.push(["new", id]); return "recent"; },
      createGroupChat: async ids => { events.push(["group", ...ids]); return "recent"; },
      viewing: async id => events.push(["view", id]),
      send: async (id, text) => {
        events.push(["send", id, text]);
        state.streams[id] = "Live answer ";
        state.runs = [{ id: id.startsWith("rh~") ? "rh~second~live" : "live", chatId: id, status: "Working", title: "Checking", time: Date.now(), detail: "" }];
        notify();
      },
    }, { get: (o, k) => o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined) });
  }, { settings: defaultSettings, unified });
  await page.goto("http://localhost/index.html");
  await expect(page).toHaveTitle("Botkins");
  await page.locator(".inbox").waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls.filter(([name]) => name === "main")), [], "opening Inbox should not create a chat");
  await page.evaluate(() => { window.fixture.settings.botTap = "new"; window.publish(); });
  return page;
}

async function afterCommand() {
  const page = await openInbox(false);
  await page.evaluate(() => {
    const command = { name: "reload-tools", command: "reload-tools", kind: "Command", source: "Botkins", description: "Reconnect tools" };
    window.botkins.catalog = async () => ({ choices: [command], servers: [], plugins: [] });
    window.botkins.send = async (id, text) => {
      if (text !== "/reload-tools") throw new Error(`Unexpected send: ${text}`);
      window.fixture.chats.find(c => c.id === id).messages.push({ role: "command", plain: true, text: "Tools reloaded", time: Date.now() });
      window.publish();
    };
  });
  await page.getByRole("button", { name: "Scout, Main chat", exact: true }).click();
  const input = page.getByRole("combobox", { name: "Message", exact: true });
  const ink = await input.evaluate(el => getComputedStyle(el).color);
  await input.fill("/rel");
  await page.getByRole("option", { name: /reload-tools/ }).click();
  await expect(page.locator(".composer-editor .prompt-tag")).toHaveText("/reload-tools");
  await input.press("Enter");
  await expect(page.getByText("Tools reloaded", { exact: true })).toBeVisible();
  await expect(page.locator('article[aria-label="Sending message"]')).toHaveCount(0);
  await expect(input).toHaveValue("");
  await input.pressSequentially("Ordinary text");
  await expect(input).toHaveValue("Ordinary text");
  await expect(page.locator(".composer-highlights, .composer-editor.has-inline-tags")).toHaveCount(0);
  await expect(input).toHaveCSS("color", ink);
  // A pick must not outlive its draft if the refreshed catalog no longer lists it.
  await page.evaluate(() => {
    window.botkins.catalog = async () => ({ choices: [], servers: [], plugins: [] });
    window.fixture.mcpServers = [];
    window.publish();
  });
  await input.fill("/reload-tools ");
  await expect(page.locator(".composer-editor .prompt-tag")).toHaveCount(0);
  await page.close();
}

async function exercise(mode) {
  const target = mode === "remote" ? "rh~second~own-main" : "own-main";
  const name = mode === "remote" ? "Reed" : "Scout";
  const page = await openInbox(mode !== "regular");
  const shot = async name => { if (process.env.INBOX_SHOTS) await page.screenshot({ path: `${process.env.INBOX_SHOTS}/${mode}-${name}.png` }); };
  const button = name => page.getByRole("button", { name, exact: true });
  const pin = button(`${name}, Main chat` + (mode === "regular" ? "" : mode === "remote" ? ", Studio" : ", Home"));
  if (mode === "regular") {
    await button("New").click();
    await page.getByRole("menuitem", { name: "To do" }).click();
    await page.getByRole("textbox", { name: "To-do" }).waitFor();
    await button("Cancel").click();
    await button("Show decisions only").click();
    await button("Show decisions only").click();
    await page.locator(".inbox-bot").first().waitFor();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  const start = await page.evaluate(() => window.calls.length);
  await pin.click();
  const sheet = page.getByRole("dialog", { name: "Main chat" });
  await expect(sheet).toContainText(mode === "remote" ? "Studio Main" : "In Main");
  await expect(sheet).not.toContainText("Not Main");
  await button("Chat options").click();
  const options = page.getByRole("menu", { name: "Chat options" });
  await expect(options.getByRole("menuitem").last()).toHaveAccessibleName("Reset context");
  await expect(options.getByRole("menuitem").first()).toBeFocused();
  assert.ok(await options.getByRole("menuitem").evaluateAll(rows => rows.every(row => row.getBoundingClientRect().height >= 44)));
  await shot("options");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(page.locator(".ask-dialog")).toContainText("You can’t undo this.");
  await page.keyboard.press("Escape");
  for (const label of ["Clear chat", "Archive"]) {
    await button("Chat options").click();
    await options.getByRole("menuitem", { name: label, exact: true }).click();
    await page.locator(".ask-dialog").getByRole("button", { name: "Cancel" }).click();
  }
  const grip = await button("Expand Main chat").boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height + 20, { steps: 4 });
  await page.mouse.up();
  await expect(sheet).toBeVisible();
  const composer = page.getByRole("combobox", { name: "Message", exact: true });
  await composer.fill("Hold this draft");
  await shot("sheet");
  await button("Close Main chat").click();
  await expect(pin).toBeFocused();
  await pin.click();
  await expect(composer).toHaveValue("Hold this draft");
  await expect(composer).toHaveCount(1);
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(id => window.fixture.streams[id], target)).toBe("Live answer ");
  await expect(sheet, `${mode} Main must render its live reply`).toContainText("Live answer");
  // No whitespace or end event is needed to see the latest fragment.
  await page.evaluate(id => { window.fixture.streams[id] += "continues unfinished"; window.publish(); }, target);
  await expect(sheet).toContainText("Live answer continues unfinished");
  await page.evaluate(id => { window.fixture.streams[id] += " /workspace/replies/streaming.txt"; window.publish(); }, target);
  await expect(sheet).toContainText("/workspace/replies/streaming.txt");
  await composer.fill("Next draft");
  const before = await composer.elementHandle();
  const handle = await button("Expand Main chat").boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2, handle.y - 90, { steps: 6 });
  await page.mouse.up();
  await expect(sheet).toHaveCount(0);
  await expect(composer).toHaveValue("Next draft");
  assert.equal(await before.evaluate(el => el.isConnected), true, "expanding must not remount the composer");
  await expect(page.locator(".conversation")).toHaveCount(1);
  await expect(page.locator(".conversation")).toContainText("Live answer continues");
  if (mode === "regular") {
    await openWork(page, "Artifacts");
    await button("Clear chat").click();
    await page.locator(".ask-dialog").getByRole("button", { name: "Clear chat" }).click();
    const messages = page.locator(".conversation .messages");
    await expect(messages).toContainText("Cleared ·");
    await expect(messages).not.toContainText("In Main");
    await expect(messages).toContainText("Live answer continues");
    await page.keyboard.press("Control+f");
    const find = page.getByRole("searchbox", { name: "Find in chat" });
    await find.fill("In Main");
    await expect(messages).toContainText("In Main");
    await find.press("Escape");
    await expect(messages).not.toContainText("In Main");
    await button("Show earlier messages").click();
    await expect(messages).toContainText("In Main");
    await expect(composer).toHaveValue("Next draft");
    await closeWork(page);
  }
  await page.locator(".team-inbox").click();
  await page.setViewportSize({ width: 760, height: 560 });
  await pin.click();
  await expect(composer).toHaveValue("Next draft");
  await shot("sheet-narrow");
  const narrow = await composer.elementHandle();
  await button("Expand Main chat").press("Enter");
  await expect(sheet).toHaveCount(0);
  await expect(composer).toHaveValue("Next draft");
  assert.ok(await narrow.evaluate(el => el.isConnected));
  await expect(page.locator(".conversation")).toContainText("Live answer continues");
  const calls = (await page.evaluate(() => window.calls)).slice(start);
  assert.deepEqual(calls.filter(([what]) => what === "send" || what === "new"), [["send", target, "Hold this draft"]]);
  assert.ok(calls.some(([what, id]) => what === "view" && id === target));
  await page.locator(".team-inbox").click();
  await pin.click();
  await button("Chat options").click();
  await expect(options.getByRole("menuitem", { name: "Reset context" })).toBeDisabled();
  await options.getByRole("menuitem", { name: "More" }).click();
  await page.getByText("Bot settings", { exact: true }).click();
  await expect(sheet).toHaveCount(0);
  const profile = page.locator(".bot-profile");
  await expect(profile.locator("h1"), `${mode} sheet must open the selected bot's profile`).toHaveText(name);
  await expect(page.locator(".inbox")).toHaveCount(0);
  await profile.locator(".profile-back").click();
  await expect(pin).toBeVisible();
  await expect(sheet).toHaveCount(0);
  if (mode !== "regular") return;
  await button("New").click();
  await page.getByRole("menuitem", { name: "Group chat" }).click();
  await page.getByRole("checkbox", { name: "Pick Scout" }).check();
  await expect(button("Start group chat")).toBeDisabled();
  await page.getByRole("checkbox", { name: "Pick Fern" }).check();
  await button("Start group chat").click();
  assert.deepEqual(await page.evaluate(() => window.calls.filter(([name]) => name === "group")), [["group", "one", "two"]]);
  await expect(button("Back to threads")).toBeVisible();
  await expect(page.locator(".conversation")).toContainText("Not Main");
  await shot("new-group-in-threads");
}

async function recommendation(source) {
  const unified = source === "unified";
  const feed = source === "feed";
  const page = await openInbox(unified);
  const prefix = unified ? "rh~second~" : "";
  const id = prefix + "follow-up";
  const name = unified ? "Reed, Main chat, Studio" : "Scout, Main chat";
  const action = unified ? "alternative" : "take";
  const label = unified ? "Plan a visit" : "Check hours";
  await page.evaluate(({ prefix, id, label, feed }) => {
    const state = window.fixture;
    const host = { id: "second", name: "Studio", state: "online", capabilities: ["main-chat-v1", "proactive-team-v1"] };
    if (prefix) Object.assign(state.remote.unifiedHosts[1], host);
    else if (!feed) state.remote = { hosts: [host], using: host, selection: 2 };
    const main = state.chats.find(c => c.id === prefix + "own-main");
    const alert = { runId: "notice", offer: "Check hours", alternative: "Plan a visit" };
    if (feed) {
      const space = { id: "feed", name: "Feed", builtin: "feed", can: "own", mine: true, access: "private",
        pinned: true, by: { id: "owner", name: "Home" }, count: 1, changed: 0, here: [], rev: 1, updatedAt: Date.now() };
      state.settings.sidebar = { hidden: [], collapsed: false };
      state.spaces = [space];
      window.botkins["spaces.read"] = async () => ({ space, panels: [], cards: [{ id: "note", botId: main.botId, kind: "feed",
        status: "open", title: "Library pickup", body: "Your hold is ready.", createdAt: Date.now(), read: true, alert }] });
    } else main.messages.push({ role: "assistant", text: "Library pickup\n\nYour hold is ready.", time: Date.now(), alert });
    const chat = { ...main, main: false, title: label, id, loaded: null, messages: [], time: Date.now() };
    // The computer answers when the test says so; the new work chat reaches the list before the answer.
    window.botkins.proactiveAct = async (...args) => {
      window.calls.push(["act", ...args]);
      await new Promise(resolve => { window.answer = resolve; });
      alert.chosen = "take";
      if (args[2] === "alternative") alert.selected = "alternative";
      state.chats.unshift(chat);
      state.runs.unshift({ id: prefix + "work", chatId: id, title: label, status: "Working", time: Date.now(), detail: "", steps: [] });
      state.streams[id] = "Checking opening times";
      window.publish();
      return { chatId: id };
    };
    window.publish();
  }, { prefix, id, label, feed });
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const pin = page.getByRole("button", { name, exact: true });
  const composer = page.getByRole("combobox", { name: "Message", exact: true });
  if (feed) {
    await page.locator('button[data-place="Spaces"]').click();
    await page.getByRole("navigation", { name: "Spaces" }).getByRole("button", { name: "Feed", exact: true }).click();
    await page.locator(".board-row").click();
  } else {
    await pin.click();
    await composer.fill("Original draft");
  }
  const card = page.locator(feed ? ".board-detail .proactive-card" : ".chat-main .proactive-card");
  await card.getByRole("button", { name: label, exact: true }).click();
  await expect.poll(() => page.evaluate(() => typeof window.answer)).toBe("function");
  // In Unified the person closes the chat while the computer works; the late answer must not pull them back.
  const sheet = page.getByRole("dialog", { name: "Main chat" });
  if (unified) await page.getByRole("button", { name: "Close Main chat" }).click();
  await page.evaluate(() => window.answer());
  await settle();
  await page.evaluate(() => window.publish());
  await settle();
  assert.deepEqual(errors, []);
  await expect(page.locator(".chathead").filter({ hasText: label })).toHaveCount(0);
  assert.equal(await page.evaluate(id => window.calls.filter(([op, to]) => op === "view" && to === id).length, id), 0, "the work chat is never opened");
  assert.deepEqual(await page.evaluate(() => window.calls.filter(([op]) => op !== "view")), [["act", prefix + "one", "notice", action]]);
  if (unified) {
    await expect(page.locator(".inbox")).toBeVisible();
    await expect(sheet).toHaveCount(0);
    await pin.click();
  }
  await expect(card.locator(".proactive-receipt")).toHaveText(label);
  if (!feed) {
    await expect(page.locator(".chathead")).toContainText("Main chat");
    await expect(composer).toHaveValue("Original draft");
    await expect(composer).toBeEditable();
  }
  await page.close();
}

async function firstOpen(unified) {
  const page = await openInbox(false, true);
  const prefix = unified ? "rh~studio~" : "";
  const id = prefix + "new-main";
  const pin = page.getByRole("button", { name: /^Lake, Main chat/ });
  const sheet = page.getByRole("dialog", { name: "Main chat" });
  await page.evaluate(({ prefix, id }) => {
    const state = window.fixture;
    const host = { id: "studio", name: "Studio", state: "online", capabilities: ["main-chat-v1"] };
    state.remote = { hosts: [host], using: prefix ? null : host, unified: !!prefix, unifiedHosts: prefix ? [host] : [], selection: 2 };
    const badge = prefix ? { hostId: host.id, hostName: host.name } : {};
    const bot = { ...state.bots[0], ...badge, id: prefix + "lake", name: "Lake" };
    state.bots.push(bot);
    const main = { ...badge, id, botId: bot.id, main: true, title: "Main chat", time: 10,
      messages: [{ role: "assistant", text: "Newly delivered Main", time: 10 }] };
    state.chats.push({ ...main, id: prefix + "latest", main: false, title: "Recent", time: 30, messages: [] });
    window.deliver = () => { state.chats.push(main); window.publish(); };
    window.resetMain = () => {
      state.chats = state.chats.filter(c => c.id !== id);
      window.calls.length = 0;
      window.publish();
    };
    window.botkins.mainChat = async botId => {
      window.calls.push(["main", botId]);
      if (window.early) window.deliver();
      if (window.failed) throw new Error("Could not open Main");
      return id;
    };
    window.resetMain();
  }, { prefix, id });
  const begin = async () => {
    await page.evaluate(() => window.resetMain());
    await pin.click();
    await expect.poll(() => page.evaluate(() => window.calls.filter(([op]) => op === "main"))).toEqual([["main", prefix + "lake"]]);
  };
  await begin();
  await pin.click(); // A repeated click while waiting must not create another Main.
  await page.evaluate(() => new Promise(resolve => setTimeout(() => { window.deliver(); resolve(); }, 300)));
  await expect(sheet, `${unified ? "Unified" : "selected"} remote must await its Main snapshot`).toContainText("Newly delivered Main");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.locator(".conversation")).toHaveCount(1);
  assert.deepEqual(await page.evaluate(() => window.calls.filter(([op]) => op !== "view")), [["main", prefix + "lake"]]);
  await page.getByRole("button", { name: "Close Main chat" }).click();

  // A late delivery must never take over a new page, profile, selection, or chosen conversation.
  for (const reason of ["navigation", "profile", "selection", "viewer", "access", "disconnect", "superseded"]) {
    await begin();
    if (reason === "navigation") await page.getByRole("button", { name: "Threads", exact: true }).click();
    if (reason === "profile") await page.evaluate(() => window.dispatchEvent(new CustomEvent("botkins-open-bot", { detail: "one" })));
    if (reason === "superseded") await page.getByRole("button", { name: /^Scout, Main chat/ }).click();
    await page.evaluate(reason => {
      const r = window.fixture.remote;
      if (reason === "selection") { r.selection++; window.publish(); }
      if (reason === "viewer") {
        window.fixture.profile = { profile: { profileId: "other" } };
        window.publish();
        delete window.fixture.profile;
      }
      if (reason === "access") {
        const bot = window.fixture.bots.find(b => b.name === "Lake");
        bot.hidden = true;
        window.publish();
        bot.hidden = false;
      }
      if (reason === "disconnect") {
        const host = r.using ?? r.unifiedHosts[0];
        host.state = "offline";
        window.publish();
        host.state = "online";
      }
      window.deliver();
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, reason);
    if (reason === "superseded") {
      await expect(sheet).toContainText("In Main");
      await page.getByRole("button", { name: "Close Main chat" }).click();
    } else await expect(sheet, reason).toHaveCount(0);
    if (reason === "profile") await page.locator(".profile-back").click();
    if (reason === "navigation") await page.locator(".team-inbox").click();
    await expect(pin).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    assert.ok(!await page.evaluate(id => window.calls.some(([op, to]) => op === "view" && to === id), id), reason);
  }

  await begin();
  await page.clock.fastForward(11000);
  await expect(page.getByRole("alert")).toContainText("Check the connection");
  await page.evaluate(() => window.deliver());
  await expect(sheet).toHaveCount(0);
  await page.evaluate(() => { window.failed = true; });
  await begin();
  await expect(page.getByRole("alert")).toContainText("Could not open Main");
  await page.evaluate(() => window.deliver());
  await expect(sheet).toHaveCount(0);
  // Retry: a push that precedes the RPC response must also resolve exactly once.
  await page.evaluate(() => { window.failed = false; window.early = true; });
  await begin();
  await expect(sheet).toContainText("Newly delivered Main");
  await expect(page.getByRole("alert")).toHaveCount(0);
  assert.equal(await page.evaluate(id => window.calls.filter(([op, to]) => op === "view" && to === id).length, id), 1);
  await page.getByRole("button", { name: "Close Main chat" }).click();
  await page.evaluate(() => {
    window.early = false;
    localStorage.setItem("botkins.chatDisplay", JSON.stringify({ inboxPinView: "full", botTap: "new" }));
    window.dispatchEvent(new Event("botkins.chatDisplay"));
  });
  await begin();
  await page.evaluate(() => window.deliver());
  // "Full chat" saved by an older version is ignored.
  await expect(sheet).toContainText("Newly delivered Main");
  assert.deepEqual(await page.evaluate(() => window.calls.filter(([op]) => op !== "view")), [["main", prefix + "lake"]]);
}

async function defaultProject() {
  const page = await openInbox(false);
  const seed = () => page.evaluate(() => {
    window.fixture.projects = [{ id: "garden", name: "Garden", todos: [] }, { id: "home", name: "Home", todos: [] }];
    window.botkins.startProjectChat = async (ids, project) => { window.calls.push(["project", ...ids, project]); return "recent"; };
    window.publish();
  });
  await seed();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Chat", exact: true }).click();
  await settings.getByLabel("Default project", { exact: true }).selectOption({ label: "Garden" });
  for (const override of ["home", "", undefined]) {
    await page.reload();
    await page.locator(".inbox").waitFor();
    await seed();
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.getByRole("menuitem", { name: "Chat", exact: true }).click();
    const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "New chat" }) });
    const picker = dialog.getByLabel("Project", { exact: true });
    await expect(picker).toHaveValue("garden");
    if (override !== undefined) await picker.selectOption(override);
    await dialog.getByRole("button", { name: /Scout/ }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("button", { name: "Back to threads" })).toBeVisible();
    assert.deepEqual(await page.evaluate(() => window.calls.filter(([op]) => op === "project" || op === "new")),
      [override === "" ? ["new", "one"] : ["project", "one", override ?? "garden"]]);
  }
  await page.close();
}

async function pinnedView() {
  const page = await openInbox(true);
  const pin = page.getByRole("button", { name: "Reed, Main chat, Studio" });
  const sheet = page.getByRole("dialog", { name: "Main chat" });
  const choose = async (before, after) => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("tab", { name: "Chat", exact: true }).click();
    const picker = settings.getByLabel("Chats in Inbox", { exact: true });
    await expect(picker.getByRole("option")).toHaveText(["Half chat", "Full chat"]);
    await expect(picker).toHaveValue(before);
    await picker.selectOption(after);
    await expect(picker).toHaveValue(after);
    if (process.env.INBOX_SHOTS) {
      await picker.scrollIntoViewIfNeeded();
      await settings.screenshot({ path: `${process.env.INBOX_SHOTS}/pin-${after}.png` });
    }
    await settings.getByRole("button", { name: "Close dialog" }).click();
  };
  const recent = page.locator(".inbox-resume").filter({ hasText: "Other chat" });
  const other = page.getByRole("dialog", { name: "Other chat" });
  const back = page.getByRole("button", { name: "Back to Inbox", exact: true });
  const conversation = page.locator(".conversation");
  const threads = page.getByRole("button", { name: "Back to threads", exact: true });
  const returnToInbox = () => page.locator(".team-inbox").click();
  await page.evaluate(() => {
    const chat = window.fixture.chats.find(c => c.id === "recent");
    chat.loaded = { from: 12, total: 14 };
    chat.messages.push({ role: "assistant", text: "Exact anchor", time: 21 });
    window.publish();
    const scroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (options) {
      if (options?.block === "center") window.centered = this.id;
      return scroll.call(this, options);
    };
  });
  const search = async query => {
    await page.getByRole("button", { name: "Search Inbox" }).click();
    await page.locator(".palette input").fill(query);
    await page.locator(".palette").getByText(query, { exact: true }).first().click();
  };
  await page.evaluate(() => { window.fixture.settings.botTap = "main"; window.publish(); });
  await search("Scout");
  await expect(sheet).toContainText("In Main");
  await sheet.getByRole("button", { name: "Close Main chat" }).click();
  await page.keyboard.press("Control+k");
  await page.locator(".palette input").fill("Other chat");
  await page.locator(".palette").getByText("Other chat", { exact: true }).first().click();
  await expect(threads).toBeVisible();
  await expect(other).toHaveCount(0);
  await expect(conversation).toContainText("Not Main");
  await conversation.getByRole("button", { name: "Chat options" }).click();
  const menu = page.getByRole("menu", { name: "Chat options" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /Clear chat|Reset context/ })).toHaveCount(0);
  await menu.getByRole("menuitem", { name: "Find in chat" }).click();
  await expect(page.getByRole("searchbox", { name: "Find in chat" })).toBeFocused();
  await page.keyboard.press("Escape");
  await returnToInbox();
  await recent.click();
  await expect(threads).toBeVisible();
  await expect(conversation).toContainText("Not Main");
  await returnToInbox();
  await search("Exact anchor");
  await expect(threads).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.centered)).toBe("message-recent-13");
  await returnToInbox();
  await choose("half", "full");
  await recent.click();
  await expect(page.locator(".conversation")).toContainText("Not Main");
  await expect(page.locator(".inbox")).toBeHidden();
  await expect(threads).toBeVisible();
  await returnToInbox();
  await page.evaluate(() => { window.centered = null; });
  await search("Exact anchor");
  await expect.poll(() => page.evaluate(() => window.centered)).toBe("message-recent-13");
  await expect(page.locator(".inbox")).toBeHidden();
  await expect(threads).toBeVisible();
  await returnToInbox();
  await page.reload();
  await pin.click();
  await expect(page.locator(".conversation")).toContainText("Studio Main");
  await expect(sheet).toHaveCount(0);
  await expect(page.locator(".inbox")).toBeHidden();
  await back.click();
  await expect(pin).toBeVisible();
  await choose("full", "half");
  await recent.click();
  await expect(threads).toBeVisible();
  const composer = conversation.getByRole("combobox", { name: "Message", exact: true });
  await composer.fill("Keep the thread draft");
  await returnToInbox();
  await recent.click();
  await expect(other).toHaveCount(0);
  await expect(conversation).toContainText("Not Main");
  await expect(composer).toHaveValue("Keep the thread draft");
  await returnToInbox();
  await pin.click();
  await expect(sheet).toContainText("Studio Main");
  assert.deepEqual(await page.evaluate(() => window.calls.filter(([what]) => what === "main" || what === "new")), []);
  await sheet.getByRole("button", { name: "Close Main chat" }).click();
  await page.keyboard.press("Control+k");
  await page.locator(".palette input").fill("Threads");
  await page.locator(".palette").getByText("Threads", { exact: true }).first().click();
  await expect(page.locator(".inbox")).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await page.locator(".palette input").fill("Other chat");
  await page.locator(".palette").getByText("Other chat", { exact: true }).first().click();
  await expect(page.getByRole("button", { name: "Back to threads" })).toBeVisible();
  await expect(other).toHaveCount(0);
  await page.close();
}

async function directory() {
  const page = await openInbox(true);
  const inbox = page.locator(".inbox");
  const list = page.getByRole("region", { name: "All bots", exact: true });
  const botMenu = page.getByRole("menuitem", { name: "New bot", exact: true });
  const form = page.locator(".botform");
  const target = form.locator("#botform-target-host");
  const submit = form.getByRole("button", { name: "Create bot", exact: true });
  const before = await page.evaluate(() => localStorage.getItem("botkins.startScreen.v1"));
  await page.setViewportSize({ width: 760, height: 580 });
  await expect(inbox.locator(".inbox-roster").getByText("Fern", { exact: true })).toHaveCount(0);
  await inbox.getByRole("button", { name: "All bots" }).click();
  for (const name of ["Scout", "Fern", "Reed"]) await expect(list).toContainText(name);
  await list.getByRole("button", { name: "New bot" }).click();
  await form.getByRole("button", { name: /^Start from/ }).click();
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const imports = page.getByRole("dialog", { name: "Import" });
  await imports.getByLabel("Computer").selectOption("second");
  await expect(imports.getByRole("button", { name: "From second" })).toBeVisible();
  await imports.getByRole("button", { name: "Cancel" }).click();
  await expect(target).toHaveValue("second");
  await form.locator('[name="name"]').fill("Piper");
  await form.locator('[name="role"]').fill("Writer");
  await form.locator('[name="instructions"]').fill("Draft headlines for review.");
  await expect(submit).toBeEnabled();
  await page.evaluate(() => { window.fixture.remote.unifiedHosts[1].state = "offline"; window.publish(); });
  await expect(submit).toBeDisabled();
  await page.evaluate(() => { window.fixture.remote.unifiedHosts[1].state = "online"; window.publish(); });
  await expect(target).toHaveValue("second");
  await expect(submit).toBeEnabled();
  page.once("dialog", prompt => prompt.accept());
  await form.getByRole("button", { name: "Cancel" }).click();
  await list.getByRole("button", { name: "Back to Inbox" }).click();
  await expect(inbox.locator(".inbox-bot")).toHaveCount(2);
  assert.equal(await page.evaluate(() => localStorage.getItem("botkins.startScreen.v1")), before);
  await inbox.getByRole("button", { name: "New", exact: true }).click();
  await botMenu.click();
  await target.selectOption("second");
  await form.locator('[name="name"]').fill("Piper");
  await form.locator('[name="role"]').fill("Writer");
  await form.locator('[name="instructions"]').fill("Draft headlines for review.");
  await submit.click();
  await expect.poll(() => page.evaluate(() => window.calls.filter(x => x[0] === "createBot"))).toEqual([["createBot", "Piper", "second"]]);
  await expect(form).toHaveCount(0);
  await page.close();

  const solo = await openInbox(false);
  await solo.evaluate(() => { window.fixture.bots.length = 1; window.publish(); });
  await expect(solo.locator('.inbox-roster[data-solo="true"]')).toBeVisible();
  await expect(solo.getByRole("button", { name: "All bots", exact: true })).toBeVisible();
  await solo.evaluate(() => {
    const m = window.fixture;
    m.team = { me: { memberId: "member", role: { name: "Viewer", perms: { agents: ["view"], chats: [] } } } };
    m.remote.using = { id: "shared", member: true, name: "Shared", state: "online", capabilities: [] };
    window.publish();
  });
  await expect(solo.locator(".inbox-bot")).toHaveCount(0);
  await solo.locator(".inbox").getByRole("button", { name: "All bots" }).click();
  await expect(solo.locator(".home-page")).toContainText("Scout");
  await expect(solo.getByRole("button", { name: "New bot", exact: true })).toHaveCount(0);
  await solo.getByRole("button", { name: "Back to Inbox" }).click();
  await solo.locator(".inbox").getByRole("button", { name: "New", exact: true }).click();
  await expect(solo.getByRole("menuitem", { name: "New bot" })).toHaveCount(0);
  await solo.keyboard.press("Escape");
  // Empty local workspaces show FirstBot; an empty paired workspace uses Inbox.
  await solo.evaluate(() => { const m = window.fixture; delete m.team; m.remote.using.member = false; m.bots = []; m.chats = []; window.publish(); });
  await solo.locator(".inbox").getByRole("button", { name: "New bot", exact: true }).click();
  await expect(solo.locator(".botform")).toBeVisible();
  await solo.close();
}

try {
  for (const source of ["selected", "unified", "feed"]) await recommendation(source);
  await afterCommand();
  await defaultProject();
  await pinnedView();
  await directory();
  const startup = await openInbox(false);
  for (const [choice, selector] of [["carousel", ".chathead"], ["list", ".home-page #home-bots-title"], ["inbox", ".inbox"], ["invalid", ".face-home"]]) {
    await startup.evaluate(value => localStorage.setItem("botkins.startScreen.v1", value), choice);
    await startup.reload();
    await startup.locator(selector).first().waitFor();
    if (choice === "carousel") await startup.locator(".botrow").waitFor();
    else await expect(startup.locator(".chathead")).toHaveCount(0);
  }
  // Work's Activity history and the Inbox queue have distinct counts and a one-click path back.
  await startup.locator(".inbox-activity").click();
  await expect(startup.getByRole("heading", { name: "Activity", exact: true, level: 1 })).toBeVisible();
  await startup.evaluate(() => {
    window.fixture.chats[0].inboxActions = [
      { kind: "question", key: "waiting", time: Date.now() }, { kind: "form", key: "draft", time: Date.now(), optional: true },
    ];
    window.publish();
  });
  await startup.getByRole("button", { name: "Inbox, 1 need you" }).click();
  const needs = startup.getByRole("region", { name: "Needs you" });
  await expect(needs.getByRole("heading")).toHaveText(/^Needs you\s*1$/);
  await expect(needs.getByRole("button", { name: "Respond", exact: true })).toBeVisible();
  await expect(startup.getByRole("button", { name: "Clear all 1" })).toBeVisible();
  await startup.evaluate(() => {
    const base = { botId: "one", chatId: "recent", title: "Notice", kind: "question", time: Date.now() };
    window.fixture.requests = [{ ...base, id: "ack", choices: ["OK"] }, { ...base, id: "detached", detached: true },
      { ...base, id: "old", time: base.time - 8 * 86400000 }];
    window.fixture.tasks = [{ id: "stale", status: "blocked", title: "Old task", updatedAt: base.time - 8 * 86400000 }];
    window.publish();
  });
  await startup.locator('button[data-place="All"]').click();
  const work = startup.locator('.all-tile[data-place="Work"] .all-line');
  await expect(work).toHaveText("1 needs you");
  await startup.evaluate(() => { window.fixture.chats[0].inboxActions = []; window.publish(); });
  await expect(work).toHaveText("Nothing waiting");
  await expect(startup.locator(".team-inbox")).toHaveAccessibleName("Inbox");
  // Let a real timer fire while the wall clock still says yesterday. No further focus or sync.
  const midnight = await startup.evaluate(() => new Date().setHours(24, 0, 0, 0));
  await startup.clock.setFixedTime(midnight - 200);
  await startup.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    window.fixture.requests = [{ id: "live", botId: "one", chatId: "recent", title: "Choose", kind: "question", time: Date.now() }];
    window.publish();
  });
  await expect(work).toHaveText("1 needs you");
  await startup.evaluate(() => new Promise(resolve => setTimeout(resolve, 250)));
  await startup.clock.setFixedTime(midnight);
  await expect(work).toHaveText("Nothing waiting");
  await expect(startup.locator(".team-inbox")).toHaveAccessibleName("Inbox");
  await startup.close();
  const runs = await Promise.allSettled([...["regular", "local", "remote"].map(exercise), firstOpen(false), firstOpen(true)]);
  const failures = runs.filter(r => r.status === "rejected").map(r => r.reason);
  if (errors.length) console.error(errors.slice(0, 5));
  if (failures.length) throw new AggregateError(failures, "Inbox shell failures");
  assert.deepEqual(errors, []);
  console.log("Inbox shell: proactive replies from Main and Feed, regular and Unified Main, live reply, draft, expansion, bot settings, delayed remote opens, cancellation and group creation passed");
} finally { await browser.close(); }
