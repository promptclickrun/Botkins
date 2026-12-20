// Learn as you go on the desktop renderer against a real host. The first-bot step (src/FirstBot.tsx) and
// Settings › Chat › Learning (src/LearningSettings.tsx) run in Chromium, and their learning calls go to a real
// Workspace in this process (desktop/learning-policy.mjs, desktop/hill-climber.mjs): the question shows once,
// Yes applies once, Show learning updates stays independent, and the history's Undo takes back only what was
// learned, keeping a later edit. Synthetic data only.
// Run from desktop with CHROMIUM_PATH and, optionally, LEARNING_SHOTS (a folder for screenshots).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { build } from "vite";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";
import { readProfile, writeProfile } from "../desktop/bot-profile-files.mjs";
import { Workspace, starterBots } from "./starter.mjs";
import { checkLearningTarget } from "../desktop/unified-hosts.mjs";
import { fakeClient } from "./fake-copilot.mjs";

const shots = process.env.LEARNING_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const root = mkdtempSync(join(tmpdir(), "botkins-learning-smoke-"));
const dir = join(root, "data");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots: starterBots, chats: [], runs: [], settings: { autoSummarize: 0 } }));
const ws = new Workspace(dir, fakeClient().client, () => {}, { learningPolicy: { enabled: true } });
ws.hillClimber.schedule = () => {};
const host = { calls: [] };
const real = {
  learningPolicy: () => ws.learningPolicy.view(),
  // As desktop/main.mjs: a learning write names its computer, and this one is "local".
  setLearningPolicy: (change, host) => (checkLearningTarget([change, host], "local"), ws.learningPolicy.set(change)),
  botLearning: (id) => ws.hillClimber.view(id),
  setBotLearning: (id, patch) => ws.hillClimber.set(id, patch),
};

const entry = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import Settings from '/src/Settings';
  import FirstBot from '/src/FirstBot';
  import { ModelPickerState } from '/src/ModelPickerHost';
  import { ThinkingAppearance } from '/src/ThinkingSlider';
  import { applyAppearance } from '/src/appearance';
  import 'glisse/styles.css';
  import '/src/style.css';
  import '/src/glisse.css';
  import '/src/ui/liquid-glass/liquid-glass.css';
  import '/src/ui.css';
  import '/src/redo.css';
  import '/src/desk/desktop.css';
  const root = createRoot(document.querySelector('.host'));
  window.render = () => {
    const state = structuredClone(window.data);
    applyAppearance(state.settings.appearance);
    if (window.screen === 'firstbot') {
      root.render(React.createElement(FirstBot, { learningRevision: state.settings.learningRevision, created: async () => { window.created = (window.created ?? 0) + 1; } }));
      return;
    }
    root.render(React.createElement(ModelPickerState.Provider, { value: state },
      React.createElement(ThinkingAppearance.Provider, { value: state.settings.appearance }, React.createElement(Settings, {
        state, initialTab: 'chats', initialBot: 'pip', close: () => root.unmount()
      }))));
  };
  window.render();`;
const { output } = await build({
  logLevel: "error",
  plugins: [{ name: "learning-test", enforce: "pre", load: (id) => (id.endsWith("/src/app.tsx") ? entry : null),
    transform: (code, id) => (id === "\0virtual:botkins-kit" ? "const module = undefined;\n" + code : null) }],
  build: { write: false, cssCodeSplit: false },
});

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const errors = [];
async function open(screen, theme = "light", width = 1050) {
  const page = await browser.newPage({ viewport: { width, height: 820 } });
  page.setDefaultTimeout(6000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost") return route.abort();
    if (url.pathname === "/page") return route.fulfill({ contentType: "text/html", body: '<!doctype html><div class="host settings-host firstrun-host"></div>' });
    const file = output.find((item) => "/" + item.fileName === url.pathname);
    if (!file) return route.abort();
    return route.fulfill({ contentType: file.code ? "application/javascript" : "application/octet-stream", body: file.code ?? Buffer.from(file.source) });
  });
  await page.goto("http://localhost/page");
  await page.exposeFunction("savePreferences", changeSettings);
  // The learning calls reach the real host in this process, as the Link would carry them.
  await page.exposeFunction("hostCall", async (name, args) => {
    host.calls.push(name);
    return JSON.parse(JSON.stringify(await real[name](...args)));
  });
  await page.evaluate(([settings, screen, bots]) => {
    window.screen = screen;
    const data = (window.data = { settings: { ...settings, selfImprovement: false, selfImprovementMaxChanges: 3, upkeep: true }, bots, channels: [], chats: [], projects: [], mcpServers: [], runs: [],
      remote: { localName: "Test computer", hosts: [] }, team: { name: "Test team", requests: [], members: [], roles: [], groups: [], invites: [] } });
    const call = (name) => (...args) => window.hostCall(name, args);
    window.botkins = {
      subscribe: () => () => {}, snapshot: async () => structuredClone(data), installedFaces: async () => [], importableAgents: async () => [], templates: async () => [],
      models: async () => [{ id: "gpt-5", provider: "codex", providerName: "ChatGPT", name: "GPT-5", available: true, efforts: [] }],
      providers: async () => [{ id: "codex", name: "ChatGPT", default: true, connected: true, installed: true, enabled: true }],
      providerUsage: async () => [], decisionModels: async () => [], routerStatus: async () => ({ enabled: false, pool: [], models: [], levels: [], ready: false }),
      usage: async (days) => ({ days, byDay: [], byModel: [], byBot: [], totals: { turns: 0, input: 0, output: 0, cacheRead: 0, cost: 0, priced: 0 } }),
      setPreferences: async (patch) => { data.settings = await window.savePreferences(data.settings, patch); window.render(); },
      voiceSettings: async () => ({ ready: true, live: {}, device: {}, tts: { provider: "device" }, stt: { provider: "device" }, providers: {} }),
      permissionsOverview: async () => ({ bots: { count: 1, allProjects: true }, routines: { count: 0 }, spaces: { count: 0 }, recipients: { count: 0 }, codes: { count: 0 } }),
      cacheInfo: async () => ({ bytes: 0 }), workspaceStats: async () => ({ bytes: 0 }), appInfo: async () => ({ version: "test", platform: "linux" }), appUpdateStatus: async () => ({ status: "current" }), telemetryStatus: async () => null,
      addBot: async () => { window.added = (window.added ?? 0) + 1; return 'new-bot'; },
      learningPolicy: call("learningPolicy"), setLearningPolicy: call("setLearningPolicy"), botLearning: call("botLearning"), setBotLearning: call("setBotLearning"),
    };
  }, [changeSettings(defaultSettings, { appearance: { colorTheme: "bluebell", backdrop: "botkins", theme } }), screen, ws.state.bots.map(({ id, name, role }) => ({ id, name, role }))]);
  await page.addStyleTag({ content: output.find((file) => file.fileName.endsWith(".css")).source });
  await page.addScriptTag({ type: "module", url: "/" + output.find((file) => file.isEntry).fileName });
  return page;
}
const shoot = async (page, name) => shots && page.screenshot({ path: join(shots, name + ".png") });

try {
  // ---- 1. Three setup screens open on one computer ----
  const pages = [await open("firstbot"), await open("firstbot", "dark"), await open("firstbot")];
  for (const p of pages) await p.getByRole("heading", { name: "Should your agents learn as you go?" }).waitFor();
  let [page, other, stale] = pages;
  await page.getByText("They can learn from your corrections and what works, then quietly improve after chats. This may use more of your AI plan.").waitFor();
  await page.locator(".firstrun-panel-head h2").evaluate((el) => el.scrollIntoView({ block: "start" }));
  assert.ok(await page.locator(".firstrun-panel-head h2").evaluate((el) => el.getBoundingClientRect().top >= 0), "the step title can be scrolled to");
  await page.locator(".learning-setup").evaluate((el) => el.scrollIntoView({ block: "center" }));
  await shoot(page, "desktop-firstbot-question-light");

  // Create while the skip can't be saved: nothing is made, and the person is told.
  await page.evaluate(() => {
    const real = window.botkins.setLearningPolicy;
    window.botkins.setLearningPolicy = async () => { window.botkins.setLearningPolicy = real; throw new Error("offline"); };
  });
  await page.getByRole("button", { name: /Chief of Staff/ }).click();
  await page.getByRole("button", { name: "Create bot" }).click();
  await page.getByText("Botkins couldn't save that you skipped this. Answer it, or try again.").waitFor();
  assert.equal(await page.evaluate(() => window.added ?? 0), 0, "no bot made after a failed skip");
  assert.equal(ws.learningPolicy.view().consent.state, "unset");

  // Not now, tapped twice: one answer, and the computer's decision shows.
  const no = page.getByRole("button", { name: "Not now, agents don't learn yet" });
  await no.evaluate((el) => { el.click(); el.click(); });
  await page.getByText("Learning is off. Turn it on in Settings › Learning.").waitFor();
  let view = ws.learningPolicy.view();
  assert.deepEqual([view.consent.state, view.consent.source, view.on, view.showUpdates], ["no", "setup", false, false]);
  assert.equal(ws.learningPolicy.record.receipts.filter((r) => r.kind === "setup").length, 1, "a double tap applies once");
  await page.locator(".learning-setup").evaluate((el) => el.scrollIntoView({ block: "center" }));
  await shoot(page, "desktop-firstbot-answered-light");
  // Create now goes ahead with nothing more to save.
  await page.getByRole("button", { name: "Create bot" }).click();
  await page.waitForFunction(() => window.created === 1);

  // The second screen: the owner-only marker moves (another device answered) and its question goes.
  // Its settings come from the computer's real snapshot (the marker the policy projected), never set by hand.
  await other.evaluate((settings) => { window.data.settings = { ...window.data.settings, learningRevision: settings.learningRevision }; window.render(); }, ws.snapshot().settings);
  await other.getByRole("heading", { name: "Should your agents learn as you go?" }).waitFor({ state: "detached" });

  // The third screen never saw the marker: its Yes doesn't override the No, and it says what the computer decided.
  await stale.getByRole("button", { name: /Yes, learn as we go/ }).click();
  await stale.getByText("Already answered on another device. Learning is off. Turn it on in Settings › Learning.").waitFor();
  await stale.locator(".learning-setup").evaluate((el) => el.scrollIntoView({ block: "center" }));
  await shoot(stale, "desktop-firstbot-answered-elsewhere-light");
  view = ws.learningPolicy.view();
  assert.deepEqual([view.consent.state, view.on], ["no", false], "no override");
  for (const p of pages) await p.close();
  // Settings turns learning on for the rest of this run.
  ws.learningPolicy.set({ requestId: "smoke-learn-on-0001", expectedRevision: ws.learningPolicy.view().revision, learn: true });

  // ---- 2. A learned change, then the person's own edit to the same file ----
  const before = readProfile(ws, "pip", "USER.md");
  ws.hillClimber.runRetro = async (id, plan) => {
    const tools = Object.fromEntries(ws.hillClimber.tools(ws.bot(id), null, null, null, { retro: plan, live: () => ws.hillClimber.running.has(id) }).map((t) => [t.name, t]));
    plan.job.usage = { input: 3400, output: 210, cacheRead: 900, cost: 0.0042 };
    tools.profile_write.handler({ file: "USER.md", text: before + "- Use metric units.\n" });
    tools.hill_log.handler({ target: "USER.md", change: "- Use metric units.", why: "You corrected units twice", evidence: "2 corrections in 2 chats", watch: "metric" });
  };
  const posted = [];
  const post = ws.board.post.bind(ws.board);
  ws.board.post = (botId, item) => (posted.push(item), post(botId, item));
  await ws.hillClimber.retro("pip", { mode: "full", reasons: ["test"], through: Date.now() });
  assert.deepEqual(posted, [], "quiet: no Feed item");
  const learned = readProfile(ws, "pip", "USER.md");
  writeProfile(ws, "pip", { file: "USER.md", text: learned + "- Call me Sam.\n", expectedText: learned });

  // ---- 3. Settings › Learning: two independent switches, history with details and Undo ----
  for (const theme of ["light", "dark"]) {
    page = await open("settings", theme);
    await page.getByRole("switch", { name: "Learn as you go" }).waitFor();
    assert.equal(await page.getByRole("switch", { name: "Learn as you go" }).getAttribute("aria-checked"), "true");
    assert.equal(await page.getByRole("switch", { name: "Show learning updates" }).getAttribute("aria-checked"), "false");
    assert.equal(await page.getByRole("switch", { name: "Bots learn from chats" }).count(), 0, "the earlier switch is replaced");
    await page.getByRole("button", { name: /Learning history/ }).click();
    await page.getByText("Use metric units.", { exact: true }).waitFor();
    await page.getByText("You corrected units twice").waitFor();
    await page.locator(".learning-history summary", { hasText: "Details" }).first().click();
    await page.getByText("2 corrections in 2 chats").waitFor();
    await page.getByText("3,610 tokens · 900 from cache · $0.0042").waitFor();
    await page.getByRole("switch", { name: "Learn as you go" }).evaluate((el) => el.closest(".set-group").scrollIntoView({ block: "start" }));
    await shoot(page, "desktop-settings-learning-" + theme);
    if (theme === "dark") break;
    // Show updates on, then off: learning stays on throughout.
    await page.getByRole("switch", { name: "Show learning updates" }).click();
    await page.waitForFunction(() => document.querySelector('[role=switch][aria-checked="true"]') !== null);
    await page.waitForTimeout(200);
    assert.deepEqual([ws.learningPolicy.view().showUpdates, ws.learningPolicy.view().on], [true, true]);
    await page.getByRole("switch", { name: "Show learning updates" }).click();
    await page.waitForTimeout(300);
    assert.deepEqual([ws.learningPolicy.view().showUpdates, ws.learningPolicy.view().on], [false, true]);
    // Undo, behind a confirm: the learned line goes, the person's later line stays.
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Undo", exact: true }).click();
    await page.getByText("Undone by you", { exact: false }).first().waitFor();
    assert.equal(readProfile(ws, "pip", "USER.md"), before + "- Call me Sam.\n");
    await shoot(page, "desktop-settings-undone-light");
    await page.close();
  }
  // Narrow window.
  page = await open("settings", "light", 420);
  await page.getByRole("switch", { name: "Learn as you go" }).waitFor();
  await page.getByRole("button", { name: /Learning history/ }).click();
  await page.getByText("Undone by you", { exact: false }).first().waitFor();
  assert.ok(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth + 1), "no sideways scroll at 420");
  await shoot(page, "desktop-settings-learning-420");
  await page.close();
  assert.deepEqual(errors, []);
  console.log("learning smoke passed: " + host.calls.length + " host calls");
} finally {
  await browser.close();
  ws.close();
  rmSync(root, { recursive: true, force: true });
}
