// Run from desktop with node test/chat-goal-ui.mjs and CHROMIUM_PATH if needed.
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { build } from "vite";
import { defaultSettings } from "../desktop/preferences.mjs";

const { output } = await build({ configLoader: "runner", logLevel: "error", build: { write: false } });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" });
try {
  const page = await browser.newPage({ viewport: { width: 1230, height: 820 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost") return route.abort();
    const file = output.find(item => "/" + item.fileName === url.pathname);
    if (!file) return route.fulfill({ status: 204 });
    return route.fulfill({
      contentType: file.code ? "application/javascript" : file.fileName.endsWith(".css") ? "text/css" : "text/html",
      body: file.code ?? Buffer.from(file.source),
    });
  });
  await page.addInitScript(settings => {
    // This fixture works from Main and the side column, where the Inbox start screen opens; Face is the default.
    localStorage.setItem("botkins.startScreen.v1", "inbox");
    const chat = { id: "own-main", botId: "one", main: true, title: "Main chat", time: 1, messages: [], canGoal: true };
    const state = {
      settings: { ...settings, onboarded: true },
      bots: [{ id: "one", name: "Scout", role: "Planner", instructions: "Plan", pinned: true }], chats: [chat],
      requests: [], sections: [], runs: [], streams: {}, intents: {}, panels: [], projects: [], tasks: [], skills: [],
      remote: { using: null, hosts: [], selection: 1 },
    };
    const listeners = new Set();
    window.calls = [];
    window.sync = (patch, remote) => {
      Object.assign(chat, patch);
      if (remote) Object.assign(state.remote, remote);
      for (const listener of listeners) listener(structuredClone(state));
    };
    window.botkins = new Proxy({
      snapshot: async () => structuredClone(state),
      subscribe(cb) { listeners.add(cb); return () => listeners.delete(cb); },
      inboxTodos: async () => ({ bots: [], items: [], assignment: "ready", reminders: true }),
      providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
      models: async () => [], installedFaces: async () => [], importableAgents: async () => [], mainChat: async () => chat.id,
      catalog: async () => ({ choices: [], servers: [], plugins: [] }),
      changeChatGoal: async (id, change) => { window.calls.push([id, change]); },
      openLink: async url => { window.calls.push(["open", url]); },
      send: async (id, text) => { window.calls.push([id, text]); },
    }, { get: (o, k) => o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined) });
  }, defaultSettings);
  const button = name => page.getByRole("button", { name, exact: true });
  const sheet = page.locator(".goal-sheet");
  const input = page.getByRole("combobox", { name: "Message", exact: true });
  const calls = () => page.evaluate(() => window.calls);
  const link = "https://github.com/example/mobile/pull/142";
  const setGoal = (status, revision, extra = {}) => page.evaluate(chatGoal => window.sync({ chatGoal }), {
    status, revision, title: "Keep my place in chat", description: "Save the last message read.", id: "first", links: [link], ...extra,
  });
  await page.goto("http://localhost/index.html");
  await button("Scout, Main chat").click();
  await input.fill("/go");
  await page.getByRole("option", { name: /\/goal/ }).click();
  await expect(sheet.getByLabel("Title")).toBeFocused();
  await expect(sheet).toHaveCSS("animation-name", "none");
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  await input.fill("/goal");
  await input.press("Enter");
  await sheet.getByLabel("Title").fill("Keep my place in chat");
  await sheet.getByLabel("Description").fill("Save the last message read.");
  await sheet.getByPlaceholder("https://").fill("file:///invalid");
  await button("Start goal").click();
  await expect(sheet.getByRole("alert")).toBeVisible();
  await sheet.getByPlaceholder("https://").fill(link);
  await button("Add link").click();
  await expect(sheet.getByTitle(link)).toContainText("PR #142");
  await sheet.getByRole("button", { name: /^Remove / }).click();
  await button("Cancel").click();
  await button("Start goal").click();
  assert.deepEqual(await calls(), [["own-main", { action: "start", title: "Keep my place in chat", description: "Save the last message read.", links: [link] }]]);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await setGoal("active", "r1");
  await button("Manage goal: Active").click();
  const motion = await sheet.evaluate(el => {
    const animation = el.getAnimations()[0];
    animation.pause();
    const at = time => {
      animation.currentTime = time;
      return el.getBoundingClientRect().top;
    };
    const duration = animation.effect.getTiming().duration;
    return [at(0), at(duration / 2), at(duration)];
  });
  assert.ok(motion[0] > motion[1] && motion[1] > motion[2]);
  await page.keyboard.press("Escape");
  await expect(button("Manage goal: Active")).toBeFocused();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await button("Manage goal: Active").click();
  await sheet.getByTitle(link).click();
  assert.deepEqual((await calls()).at(-1), ["open", link]);
  await button("Pause goal").click();
  assert.deepEqual((await calls()).at(-1), ["own-main", { action: "pause", expected: "r1" }]);
  await setGoal("paused", "r2", {
    title: "a".repeat(350), description: "A long line. ".repeat(300), reason: "Waiting for a device.",
    links: Array.from({ length: 80 }, (_, i) => `https://example.org/${i}`),
  });
  await button("Chat options").click();
  await page.getByRole("menuitem", { name: "Manage goal" }).click();
  for (const [width, height, edit] of [[1230, 820], [320, 220], [260, 172], [260, 172, true]]) {
    await page.setViewportSize({ width, height });
    if (edit) await button("Edit goal").click();
    const geometry = await sheet.evaluate(el => {
      const body = el.querySelector(".goal-body");
      const bounds = node => node.getBoundingClientRect();
      const actions = () => [...el.querySelectorAll("header button, footer button")].map(button => {
        const { top, bottom, left, right } = bounds(button);
        return { top, visible: top >= 0 && bottom <= innerHeight && left >= 0 && right <= innerWidth &&
          button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) };
      });
      body.scrollTop = 0;
      const before = actions();
      body.scrollTop = body.scrollHeight;
      return { before, after: actions(), scroll: body.scrollTop, fits: body.scrollWidth <= body.clientWidth &&
        bounds(body).top >= bounds(el.querySelector("header")).bottom && bounds(body).bottom <= bounds(el.querySelector("footer")).top };
    });
    assert.deepEqual(geometry.before, geometry.after);
    assert.ok(geometry.fits && geometry.scroll > 0 && geometry.after.length >= 3 && geometry.after.every(b => b.visible), JSON.stringify(geometry));
    console.log(`${width}x${height}: body scrolled ${geometry.scroll}px, ${geometry.after.length} controls fixed and hittable`);
  }
  await page.setViewportSize({ width: 1230, height: 820 });
  await setGoal("paused", "r3");
  await expect(button("Save changes")).toBeDisabled();
  await button("Back to goal").click();
  await button("Stop").click();
  await expect(button("Stop goal")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(button("Stop goal")).toHaveCount(0);
  await button("Resume").click();
  assert.deepEqual((await calls()).at(-1), ["own-main", { action: "resume", expected: "r3" }]);
  await setGoal("complete", "r4");
  await input.fill("/goal clear");
  await input.press("Enter");
  await expect(button("Clear")).toBeVisible();
  assert.equal((await calls()).length, 4);
  await button("Clear").click();
  await button("Cancel").click();
  await button("New goal").click();
  await sheet.getByLabel("Title").fill("Next goal");
  await button("Start goal").click();
  assert.deepEqual((await calls()).at(-1), ["own-main", { action: "start", title: "Next goal", description: "", links: [], expected: "r4" }]);
  await input.fill("/goal Send the update");
  await input.press("Enter");
  await expect.poll(calls).toHaveLength(6);
  assert.deepEqual((await calls()).at(-1), ["own-main", "/goal Send the update"]);
  await page.evaluate(() => window.sync({ chatGoal: undefined, canGoal: undefined }));
  await expect(button("Manage goal: Completed")).toHaveCount(0);
  await button("Chat options").click();
  await expect(page.getByRole("menuitem", { name: /^(Start|Manage) goal$/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await input.fill("/goal Test");
  await input.press("Enter");
  await expect(page.getByText("Goals aren’t available in this chat.")).toBeVisible();
  assert.equal((await calls()).length, 6);
  await page.evaluate(() => window.sync({ canGoal: true }));
  await button("Chat options").click();
  await page.getByRole("menuitem", { name: "Start goal" }).click();
  await expect(sheet.getByLabel("Title")).toBeFocused();
  await page.evaluate(() => window.sync({}, { selection: 2 }));
  await expect(sheet).toHaveCount(0);
  assert.equal((await calls()).length, 6);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
