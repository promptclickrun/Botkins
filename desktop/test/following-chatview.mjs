// Real ChatView, synthetic snapshots: a long chat holds only its newest messages, and that part slides
// on with every message a bot adds while it works. Rows already shown keep their nodes, and a chat that
// follows the latest never runs backward. No provider, credentials or network.
import assert from "node:assert/strict";
import { build } from "vite";
import { chromium, expect } from "@playwright/test";
import { defaultSettings } from "../desktop/preferences.mjs";
import { openBot } from "./welcome-helper.mjs";

const { output } = await build({ configLoader: "runner", logLevel: "error", build: { write: false } });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" });
try {
  for (const animateReplies of [true, false]) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 860 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://localhost") return route.abort();
      const file = output.find((x) => "/" + x.fileName === url.pathname);
      if (!file) return route.fulfill({ status: 204 });
      return route.fulfill({ contentType: file.code ? "application/javascript" : file.fileName.endsWith(".css") ? "text/css" : "text/html", body: file.code ?? Buffer.from(file.source) });
    });
    await page.addInitScript(({ settings, animateReplies }) => {
      localStorage.setItem("botkins.chatDisplay", JSON.stringify({ animateReplies }));
      const TAIL = 60, chatId = "own-main", start = Date.now() - 86400000;
      const words = (n, of) => Array.from({ length: of }, (_, i) => ["garden", "plan", "roses", "water", "Monday", "beds", "soil"][(n * 5 + i * 3) % 7]).join(" ") + ".";
      const all = [], runs = [];
      // Short questions, and now and then a reply taller than the window.
      for (let n = 0; n < 50; n++) {
        const runId = "r" + n, time = start + n * 60000;
        all.push({ role: "user", text: "Question " + n, runId, time });
        if (n % 3 === 1) all.push({ role: "assistant", text: "Looking first.", interim: true, runId, time: time + 10 });
        all.push({ role: "assistant", text: Array.from({ length: n % 4 === 2 ? 9 : 1 }, (_, i) => words(n + i, 50)).join("\n\n"), runId, time: time + 5000 });
        runs.unshift({ id: runId, chatId, title: "Question " + n, time, finished: time + 5000, status: "Completed", detail: "", steps: [{ id: "s" + n, name: "read", label: "Read a file", status: "Done", started: time + 20, finished: time + 30 }] });
      }
      const chat = { id: chatId, botId: "one", main: true, title: "Main chat", time: start };
      const state = { settings: { ...settings, onboarded: true, aiSharing: "allow" }, bots: [{ id: "one", name: "Scout", role: "Planner", instructions: "Plan", pinned: true }], chats: [chat], requests: [], sections: [], runs, childWork: [], streams: {}, intents: {}, panels: [], projects: [], tasks: [], skills: [], remote: { using: null, hosts: [], selection: 1 } };
      const subs = new Set();
      const snapshot = () => {
        const from = Math.max(0, all.length - TAIL);
        Object.assign(chat, { messages: all.slice(from), loaded: { from, total: all.length } });
        return structuredClone(state);
      };
      const send = () => { const now = snapshot(); for (const f of subs) f(structuredClone(now)); };
      const run = { id: "now", chatId, title: "Work", status: "Working", detail: "", steps: [] };
      window.begin = () => {
        run.time = Date.now();
        all.push({ role: "user", text: "Look at every bed", runId: "now", time: run.time });
        runs.unshift(run);
        state.streams = { [chatId]: "" };
        send();
      };
      window.write = (text) => { state.streams = { [chatId]: text }; send(); };
      // What was streamed becomes an update, and a tool starts.
      window.land = (text, more) => {
        all.push({ role: "assistant", text, interim: true, runId: "now", time: Date.now(), ...more });
        state.streams = { [chatId]: "" };
        run.steps = [...run.steps.map((step) => ({ ...step, status: "Done", finished: Date.now() })), { id: "n" + run.steps.length, name: "bash", label: "Look at a bed", status: "Running", started: Date.now() + 1 }];
        send();
      };
      window.finish = (text) => {
        all.push({ role: "assistant", text, runId: "now", time: Date.now() });
        state.streams = {};
        Object.assign(run, { status: "Completed", finished: Date.now(), steps: run.steps.map((step) => ({ ...step, status: "Done", finished: Date.now() })) });
        send();
      };
      window.botkins = new Proxy({
        snapshot: async () => snapshot(), subscribe(cb) { subs.add(cb); return () => subs.delete(cb); },
        providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
        models: async () => [], installedFaces: async () => [], importableAgents: async () => [],
      }, { get: (o, k) => o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined) });
    }, { settings: defaultSettings, animateReplies });
    await page.goto("http://localhost/index.html");
    await openBot(page, "Scout");
    const atEnd = () => page.locator(".messages").evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 4);
    await expect(page.locator(".messages article").last()).toBeVisible();
    await expect.poll(atEnd).toBe(true);
    await page.evaluate(() => window.begin());
    await expect(page.locator("article.user").filter({ hasText: "Look at every bed" })).toBeVisible();
    await expect.poll(atEnd).toBe(true);

    // Every row by its place in the chat, and where the person's message is in each frame that was drawn.
    await page.evaluate(() => {
      const column = document.querySelector(".chat-column");
      const rows = () => new Map([...column.querySelectorAll("article[id^=message-]")].map((row) => [row.id, row]));
      let held = rows();
      window.redrawn = () => {
        const now = rows();
        const swapped = [...held].filter(([id, row]) => now.has(id) && now.get(id) !== row).map(([id]) => id);
        const kept = [...held.keys()].filter((id) => now.has(id)).length;
        held = now;
        return { swapped, kept };
      };
      window.backward = [];
      let last;
      const painted = new MessageChannel();
      painted.port1.onmessage = () => {
        const mine = [...column.querySelectorAll("article.user")].findLast((row) => row.textContent.includes("Look at every bed"));
        const top = mine?.getBoundingClientRect().top;
        if (last !== undefined && (top === undefined || top > last + 1)) window.backward.push([Math.round(last), top && Math.round(top)]);
        last = top;
      };
      const frame = () => { painted.port2.postMessage(0); window.watching = requestAnimationFrame(frame); };
      frame();
    });
    const same = async (what) => {
      const { swapped, kept } = await page.evaluate(() => window.redrawn());
      assert.ok(kept > 20, what + ": the rows are there (" + kept + ")");
      assert.deepEqual(swapped, [], what + ": rows already shown were drawn anew");
    };
    const card = { a2uiSurfaces: [{ surfaceId: "plan", catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json", components: [{ id: "root", component: "Text", text: "Water beds 1 to 3" }] }] };
    for (let n = 1; n <= 6; n++) {
      const text = "Update " + n + ". This bed needs a little more water than the one before it, so it is on the list for this evening.";
      for (const part of [40, 80, text.length]) {
        await page.evaluate((part) => window.write(part), text.slice(0, part));
        await page.waitForTimeout(60);
      }
      await page.evaluate(([text, more]) => window.land(text, more), [text, n === 3 ? card : {}]);
      await expect(page.locator("article.assistant").filter({ hasText: "Update " + n + "." })).toHaveCount(1);
      await page.waitForTimeout(250);
      await same("update " + n);
    }
    assert.deepEqual(await page.evaluate(() => (cancelAnimationFrame(window.watching), window.backward)), [], "the view ran backward while it followed the latest");
    await expect.poll(atEnd).toBe(true);
    // The turn folds its updates. Everything before it stays as it is.
    await page.evaluate(() => window.finish("Every bed is on the list."));
    await expect(page.locator("article.assistant").filter({ hasText: "Every bed is on the list." })).toHaveCount(1);
    await same("the end of the turn");
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("following-chatview: ok");
} finally {
  await browser.close();
}
