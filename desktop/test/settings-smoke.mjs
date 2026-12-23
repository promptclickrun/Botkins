// Run from desktop with CHROMIUM_PATH and, optionally, SETTINGS_SHOTS. Only the host is a fixture.
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { build } from "vite";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";
import { routeUnifiedCall } from "../desktop/unified-hosts.mjs";

const entry = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import Settings from '/src/Settings';
  import BotProfile from '/src/BotProfile';
  import { ModelPickerState } from '/src/ModelPickerHost';
  import { ThinkingAppearance } from '/src/ThinkingSlider';
  import { applyAppearance } from '/src/appearance';
  import { HEADS } from '/src/botkins';
  import 'glisse/styles.css';
  import '/src/style.css';
  import '/src/glisse.css';
  import '/src/ui/liquid-glass/liquid-glass.css';
  import '/src/ui.css';
  import '/src/shell.css';
  import '/src/face/face.css';
  import '/src/desk/desktop.css';
  import '/src/face/face.css';
  const root = createRoot(document.querySelector('.settings-host'));
  window.data.bots.forEach((bot, i) => bot.look = { head: HEADS[i].id, palette: 'original' });
  window.render = () => {
    const state = structuredClone(window.data);
    applyAppearance(state.settings.appearance);
    if (window.voiceProfile) {
      root.render(React.createElement(BotProfile, {
        state, bot: state.bots[0], actions: {}, place: { detail: 'voice', n: 1 }
      }));
      return;
    }
    root.render(React.createElement(ModelPickerState.Provider, {value:state},
      React.createElement(ThinkingAppearance.Provider, {value:state.settings.appearance}, React.createElement(Settings, {
        state, initialTab:'Overview', initialBot:'b1', close:()=>root.unmount()
      }))));
  };
  window.render();`;
const { output } = await build({
  logLevel: "error",
  plugins: [{ name: "settings-test", enforce: "pre", load: id => id.endsWith("/src/app.tsx") ? entry : null,
    // The standalone entry must take the kit's browser path, just like the app bundle.
    transform: (code, id) => id === "\0virtual:botkins-kit" ? "const module = undefined;\n" + code : null }],
  build: { write: false, cssCodeSplit: false },
});
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1050, height: 780 } });
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on("pageerror", (e) => { errors.push(e.message); console.error(e.stack?.slice(0, 580)); });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost") return route.abort();
    if (url.pathname === "/icon.png") return route.fulfill({ path: "public/icon.png", contentType: "image/png" });
    if (url.pathname === "/settings") return route.fulfill({ contentType: "text/html", body: '<!doctype html><div role="dialog" aria-modal="true" class="settings-host"></div>' });
    const file = output.find(item => url.pathname.endsWith("/" + item.fileName.split("/").pop()));
    if (!file) return route.abort();
    return route.fulfill({ contentType: file.code ? "application/javascript" : "application/octet-stream", body: file.code ?? Buffer.from(file.source) });
  });
  await page.goto("http://localhost/settings");
  await page.exposeFunction("savePreferences", changeSettings);
  await page.exposeFunction("voiceHost", (name, args, settingsHost) => {
    const route = routeUnifiedCall(name, args, { settingsHost, availableHostIds: ["r"] });
    if (route.kind === "unavailable") throw new Error(route.error);
    return route.kind === "local" ? "local" : route.hostId;
  });
  await page.evaluate((settings) => {
    const model = { model: "gpt-5", provider: "codex", reasoningEffort: "medium" };
    const bots = ["Violet", "Juniper", "Fennel", "Amber", "Bay"].map((name, i) => ({ name, id: "b" + i, role: "Test bot", ...(i === 2 && { model: { ...model, reasoningEffort: "low" } }) }));
    const voice = { ready: true, live: { provider: null }, device: { tts: true, stt: false }, tts: { provider: "device", speed: 1 }, stt: { provider: "device" },
      providers: { openai: {}, gemini: {}, elevenlabs: {}, azure: {}, custom: {}, local: { models: [] }, codex: {} } };
    const data = window.data = { settings: { ...settings, model, modelUnset: false }, bots, channels: [], chats: [], projects: [], mcpServers: [], runs: [],
      remote: { localName: "Test computer", hosts: [] }, team: { name: "Test team", requests: [], members: [], roles: [], groups: [], invites: [] } };
    window.writes = [];
    window.botkins = {
      learningPolicy: async () => ({ v: 1, available: false }),
      subscribe: () => () => {}, snapshot: async () => structuredClone(data), installedFaces: async () => [],
      models: async () => [{ id: model.model, provider: "codex", providerName: "ChatGPT", name: "GPT-5", available: true, contextWindow: 400000, efforts: ["minimal", "low", "medium", "high"], defaultEffort: "medium" }],
      providers: async () => [{ id: "codex", name: "ChatGPT", default: true, connected: true, installed: true, enabled: true }],
      providerUsage: async options => { window.planHosts.push(options?.hostId); return []; },
      decisionModels: async () => [], routerStatus: async () => ({ enabled: false, pool: [], models: [], levels: ["lite", "balanced", "ultra"], ready: false, preferPlan: true }),
      setRouter: async () => { throw new Error("Unexpected Router edit"); },
      usage: async days => ({ days, byDay: [], byModel: [], byBot: [], totals: { turns: 12, input: 8000, output: 1600, cacheRead: 0, cost: 0, priced: 0 } }),
      setPreferences: async (patch) => { data.settings = await window.savePreferences(data.settings, patch); window.render(); },
      setModel: async (scope, id, value) => {
        window.writes.push([scope, id, value]);
        if (scope === "global") {
          const target = id && id.hostId === data.remote.settingsView?.host.id ? data.remote.settingsView : data;
          target.settings.model = value;
        } else if (scope === "bot") bots.find(b => b.id === id).model = value;
        window.render();
      },
      voiceSettings: async () => {
        if (!data.remote.unified) return voice;
        const host = await window.voiceHost("voiceSettings", [], data.remote.settingsHost);
        return { ...voice, tts: { provider: "openai", voice: host === "r" ? "nova" : "alloy", speed: 1 } };
      },
      speak: async (...args) => {
        window.sampleHost = await window.voiceHost("speak", args, data.remote.settingsHost);
        return { parts: [] };
      },
      voiceOptions: async () => ({ models: [], voices: [] }),
      permissionsOverview: async () => ({ bots: { count: bots.length, allProjects: true }, routines: { count: 0 }, spaces: { count: 0 }, recipients: { count: 0 }, codes: { count: 0 } }),
      "piPackages.list": async () => [],
      cacheInfo: async () => ({ bytes: 0, catalogs: 0 }), workspaceStats: async () => ({ bytes: 0, runsBytes: 0, chatCount: 0, runCount: 0, trimmedRuns: 0 }),
      workspacePrune: async ({ dryRun }) => { if (!dryRun) throw new Error("Unexpected prune"); return { dryRun, affectedCount: 0, savedBytes: 0 }; },
      appInfo: async () => ({ version: "test", platform: "linux" }), appUpdateStatus: async () => ({ status: "current" }), telemetryStatus: async () => null,
    };
    window.planHosts = [];
  }, changeSettings(defaultSettings, { appearance: { colorTheme: "bluebell", backdrop: "botkins", theme: "light" } }));
  await page.addStyleTag({ content: output.find(file => file.fileName.endsWith(".css")).source });
  await page.addScriptTag({ type: "module", url: "/" + output.find(file => file.isEntry).fileName });
  const search = page.getByRole("searchbox", { name: "Search settings" });
  const go = async (name) => {
    await page.keyboard.press("Control+k");
    await search.fill(name);
    await search.press("Enter");
    await page.getByRole("heading", { name: name, exact: true, level: 2 }).first().waitFor();
  };
  await page.locator(".set-row-link", { hasText: "Reasoning" }).first().waitFor();
  await page.getByText("Default for 4 bots").waitFor();
  await page.keyboard.press("Control+k");
  await search.fill("missing-123");
  await page.getByText("No settings found.").waitFor();
  await search.press("Escape");
  assert.equal(await search.inputValue(), "");
  const sheetShot = async (name) => {
    for (const theme of process.env.SETTINGS_SHOTS ? ["dark", "light"] : []) {
      await page.evaluate((theme) => { data.settings.appearance = { ...data.settings.appearance, theme }; window.render(); }, theme);
      await page.waitForFunction(mode => document.documentElement.dataset.mode === mode, theme);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(process.env.SETTINGS_SHOTS, `sheet-${name}-${theme}.png`), animations: "disabled" });
    }
  };
  // The global sheet: nothing is saved until Apply, which says how far it reaches.
  const beforeSheet = await page.evaluate(() => writes.length);
  await page.locator(".set-default").click();
  const defaults = page.getByRole("dialog", { name: "Default model" });
  await defaults.waitFor();
  await defaults.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  assert.ok(await defaults.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
  const reasoning = defaults.getByRole("slider", { name: "Reasoning" });
  assert.equal(await reasoning.getAttribute("aria-valuemax"), "3");
  await reasoning.press("Home");
  assert.equal(await reasoning.getAttribute("aria-valuetext"), "Minimal");
  await reasoning.press("End");
  assert.equal(await reasoning.getAttribute("aria-valuetext"), "High");
  assert.equal(await page.evaluate(() => writes.length), beforeSheet);
  await sheetShot("global");
  await defaults.getByRole("button", { name: "Apply everywhere" }).click();
  await defaults.waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => data.bots.map(b => b.model?.reasoningEffort ?? data.settings.model.reasoningEffort)), ["high", "high", "low", "high", "high"]);
  await go("Model defaults");
  await page.getByText("Fennel", { exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Fennel" });
  await picker.getByRole("slider", { name: "Reasoning" }).press("End");
  assert.equal(await page.evaluate(() => writes.length), beforeSheet + 1, "the override stays staged until Apply");
  await sheetShot("bot");
  await picker.getByRole("button", { name: "Apply to Fennel", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => writes.at(-1).slice(0, 2)), ["bot", "b2"]);
  assert.equal(await page.evaluate(() => data.bots[2].model.reasoningEffort), "high");
  await go("Quiet hours");
  await page.getByRole("switch", { name: "Silence notifications" }).click();
  await page.getByLabel("From", { exact: true }).fill("23:30");
  await page.waitForFunction(() => data.settings.notifications.quietHours.from === "23:30");
  assert.equal(await page.locator(".set-day span").count(), 2);
  await go("Overview");
  await page.getByRole("button", { name: "Undo" }).click();
  await page.waitForFunction(() => data.settings.notifications.quietHours.from === "22:00");
  await page.evaluate(() => { data.settings.notifications.quietHours.enabled = false; });
  await page.getByRole("button", { name: "Undo" }).click();
  await page.getByText(/Nothing was undone/).waitFor();
  await page.evaluate(() => { data.settings.notifications.quietHours.enabled = true; window.render(); });
  const overflow = [];
  for (const theme of ["Light", "Dark"]) {
    await go("Appearance");
    await page.getByRole("radio", { name: theme, exact: true }).click();
    await page.waitForFunction(mode => document.documentElement.dataset.mode === mode, theme.toLowerCase());
    for (const width of [1050, 760, 420]) {
      await page.setViewportSize({ width, height: width === 760 ? 560 : 780 });
      if (width === 420) {
        await page.getByRole("button", { name: "Settings menu" }).click();
        await page.getByRole("tab", { name: "Devices" }).click();
        await page.getByRole("heading", { name: "Devices", exact: true }).waitFor();
      }
      await page.keyboard.press("Control+k");
      await search.fill("thinking");
      await search.press("ArrowDown");
      if (process.env.SETTINGS_SHOTS) await page.screenshot({ path: join(process.env.SETTINGS_SHOTS, `${theme}-${width}-Search.png`) });
      await search.press("Enter");
      await page.getByRole("heading", { name: "Thinking style", level: 2 }).waitFor();
      const pages = ["Overview", "Models & thinking", "Model defaults", "Model providers", "Plans & limits", "Botkins Router", "Model pool", "Decision model", "Usage", "Appearance", "Thinking style", "Chat", "Voice", "Notifications", "Quiet hours", "Team & people", "Team", "Profile", "Apps & skills", "Permissions", "Approvals", "Bot access", "Devices", "Advanced", "Runtime", "Storage", "About", "Recent changes"];
      for (const name of pages) {
        await page.mouse.move(0, 0);
        await go(name);
        await page.waitForTimeout(name === "Storage" ? 180 : 65);
        const bad = await page.evaluate(() => Array.from(document.querySelectorAll(".set-page,.set-pane,.set-scroll,.set-card,.set-row,.set-nav-list,.set-topline")).filter(e => e.scrollWidth > e.clientWidth + 2).map(e => [e.className, e.innerText.slice(0, 35), e.scrollWidth - e.clientWidth]));
        if (bad.length) overflow.push([width, name, bad]);
        assert.equal(await page.locator("img").evaluateAll(images => images.filter(img => img.complete && img.src && !img.naturalWidth).length), 0, name);
        if (process.env.SETTINGS_SHOTS) await page.screenshot({ path: join(process.env.SETTINGS_SHOTS, `${theme}-${width}-${name}.png`), animations: "disabled" });
      }
      console.log(theme, width, pages.length, "views");
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(overflow, []);
  await page.setViewportSize({ width: 760, height: 560 });
  await go("Appearance");
  await page.getByRole("radio", { name: "Light", exact: true }).waitFor();
  const advanced = page.getByRole("tab", { name: "Advanced", exact: true });
  await advanced.scrollIntoViewIfNeeded();
  await advanced.click();
  await page.getByRole("button", { name: /^Runtime\b/ }).click();
  const harness = page.getByRole("radiogroup", { name: "What runs your bots" });
  assert.equal(await harness.getByRole("radio", { name: /^Botkins\b/ }).isChecked(), true);
  await harness.getByText("Other harnesses").click();
  await harness.getByRole("radio", { name: /^Provider default\b/ }).waitFor();
  await harness.getByRole("radio", { name: /^Copilot\b/ }).waitFor();
  await advanced.click();
  await page.getByRole("button", { name: /^Running\b/ }).click();
  await page.getByRole("switch", { name: "Keep running when the window is closed" }).waitFor();
  await page.getByRole("switch", { name: "Run at startup" }).waitFor();
  await page.setViewportSize({ width: 980, height: 705 });
  await page.evaluate(() => {
    const host = { id: "r", name: "Other computer", state: "online", capabilities: [] };
    const settings = { ...data.settings, notifications: { ...data.settings.notifications, replies: false } };
    data.modelPickerHosts = { r: { defaults: settings } };
    data.bots.push({ ...data.bots[0], name: "Other bot", hostId: "r", id: "rh~r~b0" });
    data.bots.push({ ...data.bots[2], name: "Hidden bot", hidden: true, hostId: "r", id: "rh~r~b2" });
    data.remote = { ...data.remote, unified: true, settingsHost: "r", settingsView: { host, settings }, unifiedHosts: [{ id: "local", name: "Local", local: true }, host] };
    window.render();
  });
  await page.waitForFunction(() => document.querySelector("#settings-target-host")?.value === "r");
  await go("Voice");
  await page.getByText("nova", { exact: true }).first().waitFor();
  await page.getByRole("button", { name: "Play a sample", exact: true }).click();
  await page.waitForFunction(() => window.sampleHost !== undefined);
  assert.equal(await page.evaluate(() => window.sampleHost), "r", "the selected computer must synthesize the displayed voice");
  await search.fill("Plans & limits");
  await page.getByText("No settings found.").waitFor();
  await search.press("Escape");
  await page.evaluate(() => {
    window.planHosts = [];
    data.remote.settingsView.host.capabilities.push("provider-usage-v1");
    window.render();
  });
  await go("Plans & limits");
  await page.waitForFunction(() => window.planHosts.length > 0);
  assert.deepEqual(await page.evaluate(() => [...new Set(window.planHosts)]), ["r"], "direct Plans must query only the selected computer");
  await go("Notifications");
  // With All bots chosen the bots are one row, and it opens to a switch for each.
  await page.getByRole("button", { name: /^Muted bots/ }).click();
  await page.getByText("Other bot", { exact: true }).waitFor();
  assert.equal(await page.getByText("Violet").count(), 0);
  assert.equal(await page.getByRole("switch", { name: /^Replies/ }).isChecked(), false);
  await go("Overview");
  await page.getByText("Default for 1 bot", { exact: true }).waitFor();
  await page.locator(".set-default").click();
  await reasoning.press("Home");
  await reasoning.press("ArrowRight");
  assert.equal(await reasoning.getAttribute("aria-valuetext"), "Low");
  await defaults.getByRole("button", { name: "Apply everywhere" }).click();
  await defaults.waitFor({ state: "detached" });
  await page.waitForFunction(() => data.remote.settingsView.settings.model.reasoningEffort === "low");
  assert.deepEqual(await page.evaluate(() => writes.at(-1)[1]), { hostId: "r" });
  assert.equal(await page.evaluate(() => data.settings.model.reasoningEffort), "high");
  for (const title of ["Team & people", "Model defaults"]) {
    await go(title);
    await page.getByText("Other bot", { exact: true }).waitFor();
    assert.equal(await page.getByText("Hidden bot").count(), 0);
  }
  await go("Notifications");
  await page.evaluate(() => {
    data.remote.settingsView.host.member = true;
    data.remote.settingsView.settings = {};
    window.render();
  });
  await page.getByRole("heading", { name: "Overview", exact: true, level: 2 }).waitFor();
  assert.equal(await page.getByRole("tab", { name: /Models|Voice|Notifications/ }).count(), 0);
  for (const title of ["Chat", "Appearance"]) {
    await go(title);
    assert.equal(await page.getByRole("switch", { name: /Show link previews|Read replies aloud/ }).count(), 0, title);
  }
  // Settings for screens that are gone are gone from the page and from search.
  assert.equal(await page.getByText(/Side menu|Start screen/).count(), 0);
  await search.fill("side menu");
  await page.getByText("No settings found.").waitFor();
  await search.press("Escape");
  await go("Thinking style");
  await search.fill("vault");
  await page.getByText("No settings found.").waitFor();

  // One bot, two ways to reach its Voice card. Only the host is simulated.
  await page.evaluate(() => {
    data.remote = { localName: "Test computer", hosts: [] };
    data.panels = [];
    data.bots[0].instructions = "Test bot";
    window.voiceWrites = [];
    const read = window.botkins.voiceSettings;
    window.botkins.voiceSettings = async () => ({ ...await read(), live: { provider: "azure", model: "shared" } });
    window.botkins.botVoiceContext = async () => null;
    window.botkins.voiceOptions = async (_kind, _provider, model) => ({
      models: [], voices: model === "my-voice-prod" ? [{ id: "marin", name: "Marin" }] : [],
    });
    window.botkins.updateBot = async (id, patch) => {
      window.voiceWrites.push([id, patch]);
      Object.assign(data.bots.find(bot => bot.id === id), patch);
      window.render();
    };
    window.render();
  });
  await page.locator("#settings-target-host").waitFor({ state: "detached" });
  await go("Voice");
  await page.getByRole("button", { name: /^Bot voices\b/ }).click();
  await page.getByRole("button", { name: /^Violet\b/ }).click();
  const card = page.locator(".bot-voice");
  const deployment = card.getByLabel("Deployment name");
  await deployment.fill("my-voice-prod");
  assert.deepEqual(await page.evaluate(() => window.voiceWrites), []);
  await deployment.press("Enter");
  await card.locator('option[value="marin"]').waitFor({ state: "attached" });
  const saved = ["b0", { voice: { live: { provider: "azure", model: "my-voice-prod" } } }];
  assert.deepEqual(await page.evaluate(() => window.voiceWrites), [saved]);
  await page.evaluate(() => { window.voiceProfile = true; window.render(); });
  await page.locator(".bot-profile summary", { hasText: /knows in voice/ }).click();
  await page.locator(".bot-profile .bot-voice-digest-section").waitFor();
  assert.equal(await deployment.inputValue(), "my-voice-prod");
  await deployment.fill("");
  await deployment.blur();
  await page.waitForFunction(() => window.voiceWrites.length > 1);
  assert.deepEqual(await page.evaluate(() => window.voiceWrites), [saved, ["b0", { voice: null }]]);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
