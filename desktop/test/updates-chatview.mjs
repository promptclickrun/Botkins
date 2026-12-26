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
  const page = await browser.newPage({ viewport: { width: 1100, height: shots ? 1280 : 760 }, reducedMotion: "reduce" });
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
      { role: "assistant", text: "Three meetings today.\nMEDIA:/work/agenda.pdf\nMEDIA:/work/agenda.html", time: at(30), fromRoutine: { id: "1", name: "Morning brief" } },
      { role: "assistant", text: "The build is green.", time: at(35), fromWorkflow: { workflowId: "build", workflowName: "Build report", runId: "y", nodeId: "post" } },
      { role: "assistant", text: "Deploy is ready", time: at(40), fromWorkflow: { workflowId: "w", workflowName: "Deploy", runId: "x", nodeId: "n" }, actionCard: { id: "a", title: "Approve the deploy", blocks: [], needsYou: true, state: "open" } },
    ];
    const chat = { id: chatId, botId: "one", main: true, title: "Main chat", time: at(40), messages };
    const bots = [{ id: "one", name: "Scout", role: "Planner", instructions: "Plan", pinned: true }, { id: "two", name: "Alfie", role: "Lead", instructions: "Lead" }];
    const state = { settings: { ...settings, onboarded: true, aiSharing: "allow" }, bots, chats: [chat], requests: [], sections: [], runs: [], childWork: [], streams: {}, intents: {}, panels: [], projects: [], tasks: [], skills: [], remote: { using: null, hosts: [], selection: 1 } };
    const subs = new Set();
    const send = () => { for (const f of subs) f(structuredClone(state)); };
    window.flags = [];
    window.arrive = () => { messages.push({ role: "user", text: "One more: the build is green.", time: at(50), from: { kind: "bot", botId: "two", name: "Alfie" } }); send(); };
    window.quiet = () => {
      state.settings.notifications = { ...state.settings.notifications, routines: false };
      messages.push({ role: "assistant", text: "Two parcels arrive today.", time: at(52), fromRoutine: { id: "2", name: "Parcels" } },
        { role: "user", text: "Docs are up.", time: at(53), from: { kind: "bot", botId: "two", name: "Alfie" } },
        { role: "assistant", text: "Renew the domain?", time: at(54), proactiveRunId: "p", alert: { runId: "p", offer: "Renew it" } });
      send();
    };
    window.answer = () => { messages[messages.length - 1] = { ...messages.at(-1), alert: { runId: "p", offer: "Renew it", chosen: "later" } }; send(); };
    const files = ["agenda.pdf", "agenda.html"].map((name, i) => ({ id: name, name, path: "/work/" + name, kind: "file", mime: i ? "text/html" : "application/pdf", size: 1234, time: at(30), botId: "one", chatId, messageIndex: 4, source: "media" }));
    const resolve = (paths) => paths.map((path) => files.find((file) => file.path === path) ?? null);
    window.botkins = new Proxy({
      inspectChatPaths: async (paths) => resolve(paths),
      "artifacts.resolve": async ({ paths }) => ({ items: resolve(paths) }),
      "artifacts.thumbnail": async () => null,
      snapshot: async () => structuredClone(state), subscribe(cb) { subs.add(cb); return () => subs.delete(cb); },
      setChatFlags: async (id, flags) => { window.flags.push(flags); Object.assign(chat, flags); send(); },
      providers: async () => [{ id: "codex", default: true, enabled: true, connected: true, installed: true, name: "ChatGPT" }],
      models: async () => [], installedFaces: async () => [], importableAgents: async () => [],
    }, { get: (o, k) => o[k] ?? (k.startsWith("on") || k.startsWith("subscribe") ? () => () => {} : async () => undefined) });
  }, defaultSettings);
  await page.goto("http://localhost/index.html");
  await openBot(page, "Scout");
  const column = page.locator(".chat-main .chat-column").last();
  // A saved delivery sits between the reply and approval, with its original name and files.
  await expect(column).toContainText("I'll report when the task updates.");
  await expect(column).toContainText("Approve the deploy");
  for (const tucked of ["Tests passed on the branch", "Merged the fix"]) await expect(column).not.toContainText(tucked);
  const pill = page.locator(".face-updates");
  const brief = column.locator("article").filter({ hasText: "Three meetings today." });
  await expect(brief.locator(".speaker-name")).toHaveText("Morning brief");
  await expect(brief).toContainText("agenda.pdf");
  await expect(brief.locator(".page-card")).toHaveCount(1);
  await expect(column).toContainText(/I'll report.*Morning brief.*Build report.*The build is green.*Approve the deploy/s);
  await expect(pill).toHaveText("2 updates");
  await expect(pill).toHaveAccessibleName("2 updates from Proof and Alfie");
  if (shots) await page.screenshot({ path: shots + "/pill.png" });
  await pill.click();
  const panel = page.getByRole("dialog", { name: "Updates" });
  const rows = panel.locator(".update-row");
  await expect(rows).toHaveCount(2);
  await expect(panel).not.toContainText("Morning brief");
  await expect(panel).not.toContainText("Build report");
  await expect.poll(() => page.evaluate(() => window.flags.map((f) => Object.keys(f).join()))).toContain("updatesSeenAt");
  // One arrives while it is open: listed and seen.
  await page.evaluate(() => window.arrive());
  await expect(rows).toHaveCount(3);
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
  await expect(activity.locator(".update-row")).toHaveCount(3);
  await activity.locator(".update-row").filter({ hasText: "Fix login" }).click();
  await expect(activity.locator(".update-card")).toContainText("Merged the fix");
  if (shots) await page.screenshot({ path: shots + "/activity.png" });
  // Turning off notifications does not hide a new delivery. Only the answered alert goes under Earlier.
  await page.evaluate(() => { window.flags.length = 0; window.quiet(); });
  await expect(column).toContainText("Two parcels arrive today.");
  await expect(column).toContainText("Renew the domain?");
  await expect(pill).toHaveText("1 update");
  await page.evaluate(() => window.answer());
  await expect(column).not.toContainText("Renew the domain?");
  await expect(pill).toHaveText("1 update");
  if (shots) await page.screenshot({ path: shots + "/routines-off.png" });
  await pill.click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Docs are up");
  await expect(panel.locator("h4 + .update-list .update-row")).toHaveCount(1);
  if (shots) await page.screenshot({ path: shots + "/routines-off-panel.png" });
  expect(errors).toEqual([]);
  console.log("updates-chatview: ok");
} finally {
  await browser.close();
}
