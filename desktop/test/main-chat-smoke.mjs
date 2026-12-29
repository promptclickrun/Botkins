// A bot's Main chat, project defaults and proactive answers in the Face window: the actual app, ChatView
// and DraftComposer against an offline workspace bridge, on one computer and on several.
//
//   CHROMIUM_PATH=/usr/bin/chromium node test/main-chat-smoke.mjs
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { build } from "vite";
import { defaultSettings } from "../desktop/preferences.mjs";
import { goHome, openBot, openBotPage, openPlace, search } from "./welcome-helper.mjs";
import { openBoard } from "./spaces-helper.mjs";

const { output } = await build({ logLevel: "error", build: { write: false } });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const errors = [];
async function openApp(unified, primary = false) {
  const page = await browser.newPage({ viewport: { width: 1230, height: 820 }, reducedMotion: "reduce" });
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
      settings: { ...settings, onboarded: true, aiSharing: "allow" }, bots: [bot, { id: "two", name: "Fern", role: "Editor" }],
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
      snapshot: async () => structuredClone(state), subscribe(cb) { subscribers.add(cb); return () => subscribers.delete(cb); },
      providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
      "artifacts.list": async () => ({ items: [], nextCursor: null }),
      models: async () => [], installedFaces: async () => [],
      importableAgents: async () => [],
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
  }, { settings: primary ? defaultSettings : { ...defaultSettings, appearance: { ...defaultSettings.appearance, homeScreen: "faces" } }, unified });
  await page.goto("http://localhost/index.html");
  await expect(page).toHaveTitle("Botkins");
  await page.locator(primary ? ".face-chat[data-home]" : ".face-home").waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls.filter(([name]) => name === "main")), [], "Home makes no chat");
  return page;
}

/** No preference: land on the primary's Main, never a more recent side thread. */
async function primaryLanding() {
  const page = await openApp(false, true);
  const feed = page.locator(".face-chat .messages");
  const caption = page.locator(".identity-caption");
  const header = page.locator(".main-identity");
  const input = page.getByRole("combobox", { name: "Message", exact: true });
  await expect(feed).toContainText("In Main");
  await expect(feed).not.toContainText("Not Main");
  await expect(caption).toHaveText("Scout · Planner");
  await expect(page.locator(".chat-with-list.face-chat")).toHaveCSS("background-image", "none");
  await expect(page.locator(".composer-call, .composer .face-call")).toHaveAccessibleName("Start voice call");
  await input.fill("A draft for Scout");
  await page.evaluate(() => {
    window.fixture.chats.find(chat => chat.main).messages = Array.from({length: 60}, (_, i) => ({
      time: i + 1, role: i % 2 ? "assistant" : "user", text: "Line " + i,
    }));
    window.publish();
  });
  await expect(feed).toContainText("Line 59");
  await expect.poll(() => feed.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await expect.poll(() => feed.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(10);
  const bounds = () => page.locator(".messages,.composer-glass").evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()));
  const initial = await bounds();
  await feed.hover();
  await page.mouse.wheel(0, -640);
  await expect(header).toHaveAttribute("data-compact", "true");
  assert.deepEqual(await bounds(), initial);
  await page.evaluate(() => {
    window.fixture.bots = window.fixture.bots.map(bot => bot.id === "one"
      ? { ...bot, role: "Chief of Staff and Director of Special Projects for the Executive Office" } : bot);
    window.publish();
  });
  await expect(caption).toContainText("Executive Office");
  for (const width of [320, 390, 480, 669, 681, 951, 1240]) {
    await page.setViewportSize({ width, height: 790 });
    await expect(input).toHaveValue("A draft for Scout");
    await expect(header).toHaveAttribute("data-compact", "true");
    assert.equal(await header.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const tools = el.parentElement.querySelector(".chathead-tools").getBoundingClientRect();
      return rect.x >= 0 && rect.right <= tools.x && tools.right <= innerWidth;
    }), true, "identity clears chat controls at " + width);
  }
  await page.locator(".to-latest").click();
  await expect(header).not.toHaveAttribute("data-compact", "true");
  await openPlace(page, "Settings");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", {name: "Chat", exact: true}).click();
  await settings.getByText("Show name and role", {exact: true}).first().click();
  await expect(caption).toHaveCount(0);
  await page.reload();
  await expect(header).toBeVisible();
  await expect(caption).toHaveCount(0);
  await page.close();
}

/** The same list in the split and the drawer. Editing uses the normal management page. */
async function sidebar() {
  const page = await openApp(false, true);
  const menu = page.locator(".bot-sidebar");
  const button = name => menu.getByRole("button", { name, exact: true });
  const item = name => page.getByRole("menuitem", { name, exact: true });
  const main = page.locator(".face-chat .messages");
  const bots = menu.locator(".bot-sidebar-bot .bot-sidebar-label");
  const threads = menu.locator(".bot-sidebar-thread .bot-sidebar-label");
  const seed = () => page.evaluate(() => {
    const { bots, chats } = window.fixture;
    bots.push({ id: "three", name: "Sam", role: "Writer", hidden: true });
    chats[0].time = Date.now();
    chats.push(
      { ...chats[0], id: "edit", title: "Review", botId: "two" },
      { ...chats[0], id: "hidden", title: "Private", botId: "three" },
      { ...chats[0], id: "topic", title: "Launch", botIds: ["one", "two"], members: {}, topicChannel: { purpose: "Plan" }, messages: [{ role: "assistant", text: "Ready to launch" }] },
    );
    window.botkins.setBotFlags = async (id, flags) => { Object.assign(bots.find(bot => bot.id === id), flags); window.publish(); };
    window.botkins.setChatFlags = async (id, flags) => { Object.assign(chats.find(chat => chat.id === id), flags); window.publish(); };
    window.publish();
  });
  await seed();
  await expect(bots).toHaveText(["Scout · Planner", "Fern · Editor"]);
  await expect(threads).toHaveCount(0);
  await openPlace(page, "Settings");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Chat", exact: true }).click();
  await settings.getByText("Show recent threads", { exact: true }).first().click();
  await page.reload();
  await page.locator(".face-chat[data-home]").waitFor();
  await seed();
  await expect(threads).toHaveText(["Other chat", "Review"]);
  await expect(menu.locator("h2")).toHaveText(["Pinned", "Bots", "Channels"]);
  await button("Collapse Bots").click();
  await expect(threads).toHaveText(["Other chat"]);
  await button("Expand Bots").click();
  await button("Hide recent threads for Scout · Planner").click();
  await expect(threads).toHaveText(["Review"]);
  await button("Show recent threads for Scout · Planner").click();
  await button("Other chat").click();
  await expect(main).toContainText("Not Main");
  await expect(button("Other chat")).toHaveAttribute("aria-current", "page");
  await button("Other chat").click({ button: "right" });
  await item("Archive").click();
  await expect(threads).toHaveText(["Review"]);
  await button("Collapse Channels").click();
  await expect(button("Launch")).toHaveCount(0);
  await button("Expand Channels").click();
  await button("Launch").click();
  await expect(main).toContainText("Ready to launch");
  await button("Launch").click({ button: "right" });
  await item("Pin").click();
  await expect(menu.locator(".bot-sidebar-channel [aria-label=Pinned]")).toHaveCount(1);

  await button("Collapse Bots").click();
  await page.setViewportSize({ width: 760, height: 630 });
  await page.locator(".chathead.face-head [aria-label=Menu]").click();
  await expect(button("Expand Bots")).toBeVisible();
  await button("Expand Bots").click();
  const fern = menu.locator(".bot-sidebar-bot").filter({ hasText: "Fern" });
  await fern.hover();
  await page.mouse.down();
  await item("Hide").waitFor();
  await page.mouse.up();
  await item("Hide").click();
  await expect(fern).toHaveCount(0);
  await expect(threads).toHaveCount(0);
  await button("Manage bots").click();
  await item("Hidden bots").click();
  await item("Show Fern · Editor").click();
  await expect(fern).toBeVisible();
  await expect(threads).toHaveText(["Review"]);
  await fern.click({ button: "right" });
  await item("Edit order").click();
  await expect(page.locator(".bots-list").getByRole("button", { name: "Show Sam" })).toBeVisible();
  await page.close();
}

async function afterCommand() {
  const page = await openApp(false);
  await page.evaluate(() => {
    const command = { name: "reload-tools", command: "reload-tools", kind: "Command", source: "Botkins", description: "Reconnect tools" };
    window.botkins.catalog = async () => ({ choices: [command], servers: [], plugins: [] });
    window.botkins.send = async (id, text) => {
      if (text !== "/reload-tools") throw new Error(`Unexpected send: ${text}`);
      window.fixture.chats.find(c => c.id === id).messages.push({ role: "command", plain: true, text: "Tools reloaded", time: Date.now() });
      window.publish();
    };
  });
  await openBot(page, "Scout");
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

const mainText = { regular: "In Main", local: "In Main", remote: "Studio Main" };

/** Main opens from the band with its own messages, answers live, and keeps its draft while the person is away. */
async function exercise(mode) {
  const target = mode === "remote" ? "rh~second~own-main" : "own-main";
  const name = mode === "remote" ? "Reed" : "Scout";
  const page = await openApp(mode !== "regular");
  const button = name => page.getByRole("button", { name, exact: true });
  const chat = page.locator(".face-chat");
  const messages = chat.locator(".messages");
  const composer = page.getByRole("combobox", { name: "Message", exact: true });
  await openBot(page, name);
  await expect(messages).toContainText(mainText[mode]);
  await expect(messages).not.toContainText("Not Main");
  await button("Chat options").click();
  const options = page.getByRole("menu", { name: "Chat options" });
  const tall = () => options.getByRole("menuitem").evaluateAll(rows => rows.every(row => row.getBoundingClientRect().height >= 44));
  const more = options.getByRole("menuitem", { name: "More", exact: true });
  await expect(options.getByRole("menuitem").first()).toBeFocused();
  assert.ok(await tall());
  await expect(options.getByRole("menuitem", { name: /^(Clear chat|Reset context)/ })).toHaveCount(0);
  // More is a second page of the same menu: Escape goes back to it, and Reset is its last row.
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(options.getByRole("menuitem", { name: "Back", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(options.getByRole("menuitem").last()).toHaveAccessibleName(/^Reset context/);
  assert.ok(await tall());
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(page.locator(".ask-dialog")).toContainText("You can’t undo this.");
  await page.keyboard.press("Escape");
  for (const label of ["Clear chat", "Archive"]) {
    await button("Chat options").click();
    if (label === "Clear chat") await more.click();
    await options.getByRole("menuitem", { name: new RegExp("^" + label) }).click();
    await page.locator(".ask-dialog").getByRole("button", { name: "Cancel" }).click();
  }
  await composer.fill("Hold this draft");
  await openBot(page, name);
  await expect(composer).toHaveValue("Hold this draft");
  await expect(composer).toHaveCount(1);
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(id => window.fixture.streams[id], target)).toBe("Live answer ");
  await expect(messages, `${mode} Main must render its live reply`).toContainText("Live answer");
  // No whitespace or end event is needed to see the latest fragment.
  await page.evaluate(id => { window.fixture.streams[id] += "continues unfinished"; window.publish(); }, target);
  await expect(messages).toContainText("Live answer continues unfinished");
  await page.evaluate(id => { window.fixture.streams[id] += " /workspace/replies/streaming.txt"; window.publish(); }, target);
  await expect(messages).toContainText("/workspace/replies/streaming.txt");
  await composer.fill("Next draft");
  if (mode === "regular") {
    await button("Chat options").click();
    await more.click();
    await options.getByRole("menuitem", { name: /^Clear chat/ }).click();
    await page.locator(".ask-dialog").getByRole("button", { name: "Clear chat" }).click();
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
  }
  // A narrow window, and back through Home, with the turn still running.
  await page.setViewportSize({ width: 760, height: 560 });
  await expect(page.locator(".bot-sidebar")).toHaveCount(0);
  await openBot(page, name);
  await expect(composer).toHaveValue("Next draft");
  await expect(messages).toContainText("Live answer continues");
  const calls = await page.evaluate(() => window.calls);
  assert.deepEqual(calls.filter(([what]) => what === "send" || what === "new"), [["send", target, "Hold this draft"]]);
  assert.ok(calls.some(([what, id]) => what === "view" && id === target));
  // The band's own bot has its page, on its own computer.
  await openBotPage(page, name);
  await expect(page.getByRole("region", { name, exact: true }).getByRole("heading", { level: 1 })).toHaveText(name);
  if (mode === "regular") {
    await goHome(page);
    await search(page, "New group chat");
    await page.getByRole("checkbox", { name: "Pick Scout" }).check();
    await expect(button("Start group chat")).toBeDisabled();
    await page.getByRole("checkbox", { name: "Pick Fern" }).check();
    await button("Start group chat").click();
    assert.deepEqual(await page.evaluate(() => window.calls.filter(([name]) => name === "group")), [["group", "one", "two"]]);
    await expect(messages).toContainText("Not Main");
  }
  await page.close();
}

async function recommendation(source) {
  const unified = source === "unified";
  const feed = source === "feed";
  const page = await openApp(unified);
  const prefix = unified ? "rh~second~" : "";
  const id = prefix + "follow-up";
  const name = unified ? "Reed" : "Scout";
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
      state.board = [{ id: "note", botId: main.botId, kind: "feed", status: "open", title: "Library pickup",
        body: "Your hold is ready.", links: [], createdAt: Date.now(), updatedAt: Date.now(), read: true, alert }];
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
  const composer = page.getByRole("combobox", { name: "Message", exact: true });
  if (feed) {
    await openBoard(page, "Feed", name);
    await page.locator(".board-row").click();
  } else {
    await openBot(page, name);
    await composer.fill("Original draft");
  }
  const card = page.locator(feed ? ".board-detail .proactive-card" : ".chat-main .proactive-card");
  await card.getByRole("button", { name: label, exact: true }).click();
  await expect.poll(() => page.evaluate(() => typeof window.answer)).toBe("function");
  // In Unified the person leaves the chat while the computer works; the late answer must not pull them back.
  if (unified) await goHome(page);
  await page.evaluate(() => window.answer());
  await settle();
  await page.evaluate(() => window.publish());
  await settle();
  assert.deepEqual(errors, []);
  await expect(page.locator(".chathead").filter({ hasText: label })).toHaveCount(0);
  assert.equal(await page.evaluate(id => window.calls.filter(([op, to]) => op === "view" && to === id).length, id), 0, "the work chat is never opened");
  assert.deepEqual(await page.evaluate(() => window.calls.filter(([op]) => op !== "view")), [["act", prefix + "one", "notice", action]]);
  if (unified) {
    await expect(page.locator(".face-home")).toBeVisible();
    await expect(page.locator(".face-chat")).toHaveCount(0);
    await openBot(page, name);
  }
  await expect(card.locator(".proactive-receipt")).toHaveText(label);
  if (!feed) {
    await expect(page.locator(".face-chat .messages")).toContainText("Library pickup");
    await expect(composer).toHaveValue("Original draft");
    await expect(composer).toBeEditable();
  }
  await page.close();
}

/** A Main chat this window hasn't heard of yet: it opens once, when it arrives, and not over another place. */
async function firstOpen(unified) {
  const page = await openApp(false);
  const prefix = unified ? "rh~studio~" : "";
  const id = prefix + "new-main";
  const chat = page.locator(".face-chat");
  const views = () => page.evaluate(id => window.calls.filter(([op, to]) => op === "view" && to === id).length, id);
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
    await goHome(page);
    await page.evaluate(() => window.resetMain());
    await page.locator(".face-band", { has: page.locator(".face-name", { hasText: /^Lake$/ }) }).click();
    await expect.poll(() => page.evaluate(() => window.calls.filter(([op]) => op === "main"))).toEqual([["main", prefix + "lake"]]);
  };
  await begin();
  await page.evaluate(() => window.deliver());
  await expect(chat).toContainText("Newly delivered Main");
  await expect(chat).not.toContainText("Recent");
  // A refusal says so and leaves the person on Home.
  await page.evaluate(() => { window.failed = true; });
  await begin();
  await expect(page.getByRole("alert")).toContainText("Could not open Main");
  await expect(page.locator(".face-home")).toBeVisible();
  await page.evaluate(() => window.deliver());
  await expect(chat).toHaveCount(0);
  // Retry: a push that precedes the answer must also open it exactly once.
  await page.evaluate(() => { window.failed = false; window.early = true; });
  await begin();
  await expect(chat).toContainText("Newly delivered Main");
  await expect(page.getByRole("alert")).toHaveCount(0);
  assert.equal(await views(), 1);
  await page.close();
}

async function defaultProject() {
  const page = await openApp(false);
  const seed = () => page.evaluate(() => {
    window.fixture.projects = [{ id: "garden", name: "Garden", todos: [] }, { id: "home", name: "Home", todos: [] }];
    window.botkins.startProjectChat = async (ids, project) => { window.calls.push(["project", ...ids, project]); return "recent"; };
    window.publish();
  });
  await seed();
  await openPlace(page, "Settings");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "Chat", exact: true }).click();
  await settings.getByLabel("Default project", { exact: true }).selectOption({ label: "Garden" });
  for (const override of ["home", "", undefined]) {
    await page.reload();
    await page.locator(".face-home").waitFor();
    await seed();
    await search(page, "New chat");
    const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "New chat" }) });
    const picker = dialog.getByLabel("Project", { exact: true });
    await expect(picker).toHaveValue("garden");
    if (override !== undefined) await picker.selectOption(override);
    await dialog.getByRole("button", { name: /Scout/ }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator(".face-chat .messages")).toContainText("Not Main");
    assert.deepEqual(await page.evaluate(() => window.calls.filter(([op]) => op === "project" || op === "new")),
      [override === "" ? ["new", "one"] : ["project", "one", override ?? "garden"]]);
  }
  await page.close();
}

try {
  await sidebar();
  await primaryLanding();
  for (const source of ["selected", "unified", "feed"]) await recommendation(source);
  await afterCommand();
  await defaultProject();
  const runs = await Promise.allSettled([...["regular", "local", "remote"].map(exercise), firstOpen(false), firstOpen(true)]);
  const failures = runs.filter(r => r.status === "rejected").map(r => r.reason);
  if (errors.length) console.error(errors.slice(0, 5));
  if (failures.length) throw new AggregateError(failures, "Main chat failures");
  assert.deepEqual(errors, []);
  console.log("main chat smoke: ok. Proactive replies from Main and Feed, regular and Unified Main, live reply, drafts, clearing, delayed opens, default project and group creation");
} finally { await browser.close(); }
