// Real ChatView, synthetic snapshots: updates are kept out of a Main chat and opened from the pill
// under the face (src/ChatUpdates.tsx, shared/chatUpdates.ts). No provider, credentials or network.
import { build } from "vite";
import { chromium, expect } from "@playwright/test";
import { defaultSettings } from "../desktop/preferences.mjs";
import { openBot } from "./welcome-helper.mjs";
import { openWork } from "./work-pane-helper.mjs";

const shots = process.env.UPDATES_SHOTS;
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
    const at = (minutes) => now - (60 - minutes) * 60000;
    const messages = [
      { role: "user", text: "Ship the login fix", time: at(1) },
      { role: "assistant", text: "On it. I'll report when the task updates.", time: at(2) },
      { role: "user", text: "Tests passed on the branch.\nDetails follow.", time: at(10), from: { kind: "bot", botId: "two", name: "Alfie" } },
      { role: "assistant", text: "Review", time: at(20), taskResult: { taskId: "t1", title: "Fix login", workerName: "Proof", result: "Merged the fix.", status: "done", autoAccepted: true } },
      { role: "assistant", text: "Three meetings today.", time: at(30), fromRoutine: { id: "1", name: "Morning brief" } },
      { role: "assistant", text: "Deploy is ready", time: at(40), fromWorkflow: { workflowId: "w", workflowName: "Deploy", runId: "x", nodeId: "n" }, actionCard: { id: "a", title: "Approve the deploy", blocks: [], needsYou: true, state: "open" } },
    ];
    const chat = { id: chatId, botId: "one", main: true, title: "Main chat", time: at(40), messages };
    const bots = [{ id: "one", name: "Scout", role: "Planner", instructions: "Plan", pinned: true }, { id: "two", name: "Alfie", role: "Lead", instructions: "Lead" }];
    const state = { settings: { ...settings, onboarded: true, aiSharing: "allow" }, bots, chats: [chat], requests: [], sections: [], runs: [], childWork: [], streams: {}, intents: {}, panels: [], projects: [], tasks: [], skills: [], remote: { using: null, hosts: [], selection: 1 } };
    const subs = new Set();
    const send = () => { for (const f of subs) f(structuredClone(state)); };
    window.flags = [];
    window.arrive = () => { messages.push({ role: "user", text: "One more: the build is green.", time: at(50), from: { kind: "bot", botId: "two", name: "Alfie" } }); send(); };
    window.botkins = new Proxy({
      snapshot: async () => structuredClone(state), subscribe(cb) { subs.add(cb); return () => subs.delete(cb); },
      setChatFlags: async (id, flags) => { window.flags.push(flags); Object.assign(chat, flags); send(); },
      providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
      models: async () => [], installedFaces: async () => [], importableAgents: async () => [],
    }, { get: (o, k) => o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined) });
  }, defaultSettings);
  await page.goto("http://localhost/index.html");
  await openBot(page, "Scout");
  const column = page.locator(".chat-main .chat-column").last();
  // The person's words and the reply stay; what needs them stays; the rest is in the pill.
  await expect(column).toContainText("I'll report when the task updates.");
  await expect(column).toContainText("Approve the deploy");
  for (const tucked of ["Tests passed on the branch", "Merged the fix", "Three meetings today"]) await expect(column).not.toContainText(tucked);
  const pill = page.locator(".face-updates");
  await expect(pill).toHaveText("1 needs you · 3 updates");
  await expect(pill).toHaveAccessibleName("1 needs you, 3 updates from Morning brief, Proof and Alfie");
  if (shots) await page.screenshot({ path: shots + "/pill.png" });
  await pill.click();
  const panel = page.getByRole("dialog", { name: "Updates" });
  const rows = panel.locator(".update-row");
  await expect(rows).toHaveCount(4);
  await expect(rows.first()).toContainText("Needs you");
  await expect.poll(() => page.evaluate(() => window.flags.map((f) => Object.keys(f).join()))).toContain("updatesSeenAt");
  // One arrives while it is open: listed and seen.
  await page.evaluate(() => window.arrive());
  await expect(rows).toHaveCount(5);
  await rows.filter({ hasText: "Fix login" }).click();
  await expect(panel.locator(".update-card")).toContainText("Merged the fix");
  if (shots) await page.screenshot({ path: shots + "/panel.png" });
  // Escape closes the panel and nothing else; seen, the pill is gone and stays gone.
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(column).toContainText("Approve the deploy");
  await expect(pill).toHaveCount(0);
  if (shots) await page.screenshot({ path: shots + "/seen.png" });
  // Seen ones are found again in the chat's Activity, opening to the same card.
  await openWork(page, "Details and model");
  await openWork(page, "Activity");
  const activity = page.locator(".pane-updates");
  await expect(activity.locator(".update-row")).toHaveCount(4);
  await activity.locator(".update-row").filter({ hasText: "Three meetings" }).click();
  await expect(activity.locator(".update-card")).toContainText("Three meetings today.");
  if (shots) await page.screenshot({ path: shots + "/activity.png" });
  expect(errors).toEqual([]);
  console.log("updates-chatview: ok");
} finally {
  await browser.close();
}
