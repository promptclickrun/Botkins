// Real ChatView, synthetic snapshots: what runs in the background of a chat, in the pill under the
// face and the panel it opens (src/BackgroundWork.tsx). No provider, credentials or network.
import { build } from "vite";
import { chromium, expect } from "@playwright/test";
import { defaultSettings } from "../desktop/preferences.mjs";
import { openBot } from "./welcome-helper.mjs";

const shots = process.env.BACKGROUND_SHOTS;
const { output } = await build({ configLoader: "runner", logLevel: "error", build: { write: false } });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium" });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, reducedMotion: "reduce" });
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
  await page.addInitScript((settings) => {
    const chatId = "own-main", now = Date.now();
    const at = (minutes) => now - minutes * 60000;
    const row = (more) => ({ chatId, runId: "r1", botId: "one", status: "running", stoppable: true, steps: 0, ...more });
    const serve = row({ id: "serve", kind: "command", label: "Rehearse the release", started: at(12), intent: "npm run release:rehearse -- --channel preview" });
    const test = row({ id: "test", kind: "command", label: "Run the host tests", started: at(4), intent: "cargo test --workspace" });
    const reader = row({ id: "reader", kind: "subagent", label: "Read the crash reports", started: at(2), steps: 6, latest: { id: "s", label: "Reading report 14 of 40" } });
    // None of these runs in the background of this chat.
    const others = [
      row({ id: "mate", kind: "teammate", label: "Alfie", workerBotId: "two", runId: "r0", started: at(3) }),
      { ...row({ id: "held", kind: "task", label: "Ship 0.18.6", started: at(300), finished: at(300) }), status: "stopped", state: "held", detail: "Waiting for “Release 0.18.5”", stoppable: false },
      { ...row({ id: "over", kind: "command", label: "Build", started: at(9), finished: at(8) }), status: "failed", detail: "Ended with exit code 1.", stoppable: false },
      { ...row({ id: "far", kind: "command", label: "Elsewhere", started: at(9) }), chatId: "another" },
    ];
    const messages = [
      { role: "user", text: "Rehearse the release and tell me when it's through.", time: at(13) },
      { role: "assistant", text: "It's running in the background. I'll report when it ends.", time: at(11), runId: "r1" },
    ];
    const chat = { id: chatId, botId: "one", main: true, title: "Main chat", time: at(11), messages };
    const bots = [{ id: "one", name: "Scout", role: "Planner", instructions: "Plan", pinned: true }, { id: "two", name: "Alfie", role: "Lead", instructions: "Lead" }];
    const run = { id: "r1", chatId, status: "Completed", time: at(13), finished: at(11), steps: [{ id: "serve", name: "shell", label: "Rehearse the release", status: "Done", started: at(12), finished: at(12), background: true, input: "{}" }] };
    const state = { settings: { ...settings, onboarded: true, aiSharing: "allow" }, bots, chats: [chat], requests: [], sections: [], runs: [run], childWork: [...others], streams: {}, intents: {}, panels: [], projects: [], tasks: [], skills: [], remote: { using: null, hosts: [], selection: 1 } };
    const subs = new Set();
    const send = () => { for (const f of subs) f(structuredClone(state)); };
    window.stopped = [];
    window.runs = (...ids) => { state.childWork = [...[serve, test, reader].filter((one) => ids.includes(one.id)), ...others]; send(); };
    window.fill = () => { messages.unshift(...Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: (i ? `Step ${i}. ` : "Here is the plan for the release. ") + "Check the notes, then go on. ".repeat(8), time: at(60 - i) }))); send(); };
    window.waits = () => { state.childWork = [{ ...reader, status: "waiting", detail: "Wants to run a command" }, serve, ...others]; send(); };
    window.tuck = () => { messages.push({ role: "user", text: "The build is green.", time: Date.now(), from: { kind: "bot", botId: "two", name: "Alfie" } }); send(); };
    window.botkins = new Proxy({
      snapshot: async () => structuredClone(state), subscribe(cb) { subs.add(cb); return () => subs.delete(cb); },
      stopHelper: async (chat, id) => {
        window.stopped.push([chat, id]);
        if (window.refuse) throw new Error("That command is still running. Try again in a moment.");
        state.childWork = state.childWork.filter((one) => one.id !== id); send();
      },
      providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
      models: async () => [], installedFaces: async () => [], importableAgents: async () => [],
    }, { get: (o, k) => o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined) });
  }, defaultSettings);
  await page.goto("http://localhost/index.html");
  await openBot(page, "Scout");
  const pill = page.locator(".face-background");
  await expect(page.locator(".chat-main")).toContainText("I'll report when it ends.");
  // The teammate, the waiting task, the failed command and another chat's are not in it.
  await expect(pill).toHaveCount(0);
  await page.evaluate(() => window.runs("serve"));
  await expect(pill).toHaveText("1 running in background");
  if (shots) await page.screenshot({ path: shots + "/desktop-pill.png" });
  await page.evaluate(() => window.runs("serve", "test", "reader"));
  await expect(pill).toHaveText("3 running in background");
  await pill.click();
  const panel = page.getByRole("dialog", { name: "In the background" });
  const rows = panel.locator(".background-row");
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText("Read the crash reports");
  await expect(rows.last()).toContainText(/Rehearse the release.*Working · 12m \d+s.*npm run release:rehearse/);
  if (shots) await page.screenshot({ path: shots + "/desktop-panel.png" });
  // Stop asks first. One that can't be stopped stays, and says so.
  await page.evaluate(() => { window.refuse = true; });
  const stop = panel.getByRole("button", { name: "Stop Run the host tests" });
  await stop.click();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(await page.evaluate(() => window.stopped)).toEqual([]);
  await stop.click();
  await page.getByRole("button", { name: "Stop process" }).click();
  await expect(panel.getByRole("alert")).toContainText("still running");
  await expect(rows).toHaveCount(3);
  await page.evaluate(() => { window.refuse = false; });
  await stop.click();
  await page.getByRole("button", { name: "Stop process" }).click();
  await expect(rows).toHaveCount(2);
  expect(await page.evaluate(() => window.stopped.at(-1))).toEqual(["own-main", "test"]);
  // One that waits for the person doesn't run. It is still in the panel.
  await page.evaluate(() => window.waits());
  await expect(pill).toHaveText("1 running in background");
  await expect(rows.first()).toContainText("Waiting on you");
  // Beside the updates, one panel at a time.
  await page.evaluate(() => { window.runs("serve"); window.tuck(); });
  await expect(page.locator(".face-pills > button")).toHaveCount(2);
  if (shots) await page.screenshot({ path: shots + "/desktop-both.png" });
  await page.locator(".face-updates").click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Updates" })).toBeVisible();
  await pill.click();
  await expect(panel).toBeVisible();
  // A narrow window keeps both inside it.
  await page.setViewportSize({ width: 420, height: 760 });
  await page.evaluate(() => window.tuck());
  const box = await page.locator(".face-pills").boundingBox();
  expect(box.x >= 0 && box.x + box.width <= 420).toBe(true);
  if (shots) await page.screenshot({ path: shots + "/desktop-narrow.png" });
  // The last one ends: the panel and the pill go.
  await page.evaluate(() => window.runs());
  await expect(panel).toHaveCount(0);
  await expect(pill).toHaveCount(0);

  // The room at the top follows the header with its pills. Only a chat at its top moves with it.
  await page.setViewportSize({ width: 1100, height: 760 });
  await page.evaluate(() => window.fill());
  const list = page.locator(".messages");
  const first = page.locator(".messages article").first();
  await expect(first).toContainText("Here is the plan");
  const look = () => page.evaluate(() => {
    const list = document.querySelector(".messages"), pills = document.querySelector(".face-pills");
    const rows = [...list.querySelectorAll("[data-mid]")].map((row) => [row.dataset.mid, Math.round(row.getBoundingClientRect().top)]);
    return { rows: Object.fromEntries(rows), top: rows[0][1], pills: pills?.getBoundingClientRect().bottom ?? 0, end: Math.round(list.scrollHeight - list.clientHeight - list.scrollTop), room: parseFloat(getComputedStyle(list).paddingTop) };
  });
  const settled = async () => { await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 60))))); return look(); };
  const go = async (top) => { await list.hover(); await list.dispatchEvent("wheel"); await list.evaluate((el, at) => { el.scrollTop = at; }, top); return settled(); };
  const both = () => page.evaluate(() => { window.runs("serve", "test"); });
  const pill1 = () => page.evaluate(() => { window.runs(); });
  for (const width of [1100, 420, 300]) {
    await page.setViewportSize({ width, height: 760 });
    // Beside a count of updates, the two wrap in the narrowest window.
    if (width === 300) await page.evaluate(() => window.tuck());
    await pill1();
    // At its top: the first message rests clear of the pills, on one line or two.
    await go(0);
    await both();
    await expect(pill).toHaveCount(1);
    const top = await settled();
    expect(top.top, `${width}: the first message is under the pills`).toBeGreaterThanOrEqual(top.pills + 8);
    if (shots) await page.screenshot({ path: `${shots}/desktop-top-${width}.png` });
    if (shots) {
      const old = await page.addStyleTag({ content: ".chat-main { --head-room: 96px !important; }" });
      await page.screenshot({ path: `${shots}/desktop-top-${width}-before.png` });
      await old.evaluate((node) => node.remove());
    }
    // Reading: the rows stay where they are when a pill comes and when it goes.
    const read = await go(300);
    await pill1();
    const gone = await settled();
    expect(gone.rows, `${width}: a reader's rows moved when a pill went`).toEqual(read.rows);
    await both();
    expect((await settled()).rows, `${width}: a reader's rows moved when a pill came`).toEqual(read.rows);
    // Following the latest: it stays at the end.
    await go(1e6);
    const rests = await look();
    expect(rests.end).toBeLessThanOrEqual(1);
    await pill1();
    const latest = await settled();
    expect([latest.end <= 1, latest.rows], `${width}: the newest moved`).toEqual([true, rests.rows]);
    if (width === 300) expect(rests.room, "two lines of pills need more room than one").toBeGreaterThan(130);
  }
  expect(errors).toEqual([]);
  console.log("background-chatview: ok");
} finally {
  await browser.close();
}
