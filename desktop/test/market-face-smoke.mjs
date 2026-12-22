// Marketplace in Face, in a real browser. Run from desktop with CHROMIUM_PATH and, optionally,
// MARKET_SHOTS. Only the host is a fixture: an install for one bot, a connection that fails, a
// sign-in that is interrupted and resumed, and removal. Light and dark, wide and narrow.
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";
import { build } from "vite";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";

const entry = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import MarketPage from '/src/MarketPage';
  import { FaceFrame } from '/src/face/FacePage';
  import { applyAppearance } from '/src/appearance';
  import 'glisse/styles.css';
  import '/src/style.css';
  import '/src/glisse.css';
  import '/src/ui/liquid-glass/liquid-glass.css';
  import '/src/ui.css';
  import '/src/desk/desktop.css';
  import '/src/face/face.css';
  const root = createRoot(document.querySelector('#root'));
  const frame = { menu: () => {}, home: () => { window.wentHome = true; } };
  window.render = () => {
    const state = structuredClone(window.data);
    applyAppearance(state.settings.appearance);
    root.render(React.createElement(FaceFrame.Provider, { value: frame }, React.createElement(MarketPage, { state, bots: state.bots, createBot: () => {} })));
  };
  window.render();`;
const { output } = await build({
  logLevel: "error",
  plugins: [{ name: "market-test", enforce: "pre", load: (id) => (id.endsWith("/src/app.tsx") ? entry : null),
    transform: (code, id) => (id === "\0virtual:botkins-kit" ? "const module = undefined;\n" + code : null) }],
  build: { write: false, cssCodeSplit: false },
});
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1180, height: 860 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (e) => { errors.push(e.message); console.error(e.stack?.slice(0, 600)); });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost") return route.abort();
    if (url.pathname === "/market") return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root" class="face-shell" style="height:100vh"></div>' });
    const file = output.find((item) => url.pathname.endsWith("/" + item.fileName.split("/").pop()));
    if (!file) return route.abort();
    return route.fulfill({ contentType: file.code ? "application/javascript" : "application/octet-stream", body: file.code ?? Buffer.from(file.source) });
  });
  await page.goto("http://localhost/market");
  await page.evaluate((settings) => {
    const contents = (extra) => ({ skills: [], agents: [], commands: [], hooks: [], mcpServers: [], ...extra });
    const data = window.data = {
      settings, channels: [], chats: [], projects: [], runs: [], panels: [], skills: { disabled: [], folders: [] },
      bots: [{ id: "violet", name: "Violet", role: "Research" }, { id: "bay", name: "Bay", role: "Writing", mcpOff: ["notes"] }, { id: "moss", name: "Moss", role: "Operations" }],
      mcpServers: [
        { id: "notes", name: "Team Notes", type: "http", url: "https://notes.example/mcp", enabled: true, auth: { type: "oauth", signedIn: false } },
        { id: "issues", name: "Issue Tracker", type: "http", url: "https://issues.example/mcp", enabled: true },
        { id: "files", name: "File Search", type: "stdio", command: "files", enabled: false },
      ],
      plugins: [{ id: "release-kit", name: "Release Kit", description: "Checklists and commands for a release.", version: "1.2.0", enabled: true, bots: ["violet"], status: "ready", marketplace: "samples", contents: contents({ skills: [{ name: "notes" }, { name: "check" }], hooks: [{ event: "Stop" }] }) }],
      workflows: [{ id: "brief", name: "Morning brief", description: "Posts a short brief every weekday.", enabled: true, nodes: [{ id: "a", kind: "agent", label: "Write", config: { botId: "violet" } }], edges: [] }],
      remote: { localName: "Studio", hosts: [] },
    };
    window.calls = [];
    const server = (id) => data.mcpServers.find((item) => item.id === id);
    const known = {
      subscribe: () => () => {}, snapshot: async () => structuredClone(data), installedFaces: async () => [],
      "plugins.marketplaces": async () => [], "plugins.browse": async () => ({ plugins: [], total: 0 }), "plugins.refresh": async () => [],
      signInMcpServer: (id) => { window.calls.push(["sign-in", id]); server(id).auth.signingIn = true; window.render(); return new Promise((done, fail) => { window.finish = (error) => { server(id).auth.signingIn = false; if (!error) server(id).auth.signedIn = true; window.render(); if (error) fail(new Error(error)); else done(true); }; }); },
      cancelMcpSignIn: async (id) => { window.calls.push(["cancel", id]); window.finish("The sign-in was stopped."); return true; },
      testMcpServer: async (id) => { window.calls.push(["test", id]); if (!window.reachable) throw new Error("The server did not answer."); return { status: "connected", tools: Array(12).fill({ name: "t" }) }; },
      setMcpServerEnabled: async (id, on) => { window.calls.push(["enable", id, on]); server(id).enabled = on; window.render(); },
      removeMcpServer: async (id) => { window.calls.push(["remove", id]); data.mcpServers = data.mcpServers.filter((item) => item.id !== id); window.render(); },
      setBotIntegrations: async (id, patch) => { window.calls.push(["bot", id, patch]); Object.assign(data.bots.find((bot) => bot.id === id), patch); window.render(); },
      workflowCreate: async (flow) => { window.calls.push(["flow", flow.name, flow.enabled, flow.nodes.find((node) => node.config.botId)?.config.botId]); const made = { ...flow, id: "f" + data.workflows.length }; data.workflows = [...data.workflows, made]; window.render(); return made; },
    };
    // Catalogs this fixture does not hold are empty, as on a computer that is offline.
    window.botkins = new Proxy(known, { get: (all, name) => all[name] ?? (typeof name === "string" && /^on[A-Z]/.test(name) ? () => () => {} : async () => { throw new Error("Not in this fixture"); }), has: () => true });
    window.addEventListener("botkins-open-flow", (e) => window.calls.push(["open-flow", e.detail]));
  }, changeSettings(defaultSettings, { appearance: { theme: "light" } }));
  await page.addStyleTag({ content: output.find((file) => file.fileName.endsWith(".css")).source });
  await page.addScriptTag({ type: "module", url: "/" + output.find((file) => file.isEntry).fileName });
  const shots = process.env.MARKET_SHOTS;
  const shot = async (name) => { if (shots) { await page.mouse.move(0, 0); await page.waitForTimeout(120); await page.screenshot({ path: join(shots, name + ".png"), animations: "disabled", timeout: 30000 }); } };
  const calls = () => page.evaluate(() => window.calls.splice(0));
  const tab = (name) => page.getByRole("tab", { name, exact: true }).or(page.getByRole("radio", { name, exact: true })).or(page.getByRole("button", { name, exact: true })).first();
  const line = (name) => page.locator(".addon", { has: page.locator("strong", { hasText: name }) });

  await page.getByRole("heading", { name: "Marketplace", level: 1 }).waitFor();
  await tab("Added").click();
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  for (const gone of ["Skills", "Pi packages"]) assert.equal(await page.getByText(gone, { exact: true }).count(), 0, gone);
  await shot("added-light");

  // A sign-in that never finished: resume it, stop it half-way, resume it again, finish.
  const notes = line("Team Notes");
  await notes.getByText("Sign-in isn't finished").first().waitFor();
  await notes.getByRole("button", { name: "Resume sign-in: Team Notes" }).click();
  await notes.getByText("Waiting for you to sign in").first().waitFor();
  await page.evaluate(() => window.finish("The page was closed."));
  await notes.getByText("Sign-in didn't finish. The page was closed.").first().waitFor();
  await shot("sign-in-stopped-light");
  await notes.getByRole("button", { name: "Resume sign-in: Team Notes" }).click();
  await notes.getByRole("button", { name: "Open sign-in again: Team Notes" }).click();
  await notes.getByText("Waiting for you to sign in").first().waitFor();
  await page.evaluate(() => window.finish());
  await notes.getByText("Signed in").first().waitFor();
  assert.deepEqual(await calls(), [["sign-in", "notes"], ["sign-in", "notes"], ["cancel", "notes"], ["sign-in", "notes"]]);

  // A connection that fails says why, and works on another try.
  const issues = line("Issue Tracker");
  await issues.locator(".addon-main").click();
  await issues.getByRole("button", { name: "Check connection" }).click();
  await issues.getByText("Couldn't connect. The server did not answer.").first().waitFor();
  await shot("connection-failed-light");
  await page.evaluate(() => { window.reachable = true; });
  await issues.getByRole("button", { name: "Try again: Issue Tracker" }).click();
  await issues.getByText("Connected", { exact: true }).first().waitFor();
  assert.equal(await issues.getByText("12 tools").count(), 1);
  await calls();

  // Who gets it, with the bot's own switch.
  await issues.getByRole("button", { name: "Choose bots" }).click();
  const chooser = page.getByRole("dialog", { name: "Who gets Issue Tracker" });
  await chooser.waitFor();
  await shot("choose-bots-light");
  await chooser.getByRole("button", { name: "Cancel" }).click();
  assert.deepEqual(await calls(), []);
  await issues.getByRole("button", { name: "Choose bots" }).click();
  // Everyone has it, so the bots are listed once "All bots" is off.
  await expect(chooser.getByRole("checkbox", { name: /^All bots/ })).toBeChecked();
  await chooser.getByRole("checkbox", { name: /^All bots/ }).uncheck();
  await chooser.getByRole("checkbox", { name: "Violet", exact: true }).check();
  await chooser.getByRole("checkbox", { name: "Bay", exact: true }).check();
  await expect(chooser.getByRole("checkbox", { name: "Moss", exact: true })).not.toBeChecked();
  await chooser.getByRole("button", { name: "Save" }).click();
  await issues.getByText("Violet and Bay").first().waitFor();
  assert.deepEqual(await calls(), [["bot", "moss", { mcpOff: ["issues"] }]]);

  // Removal asks first, then the item is gone.
  await issues.getByRole("button", { name: "Remove", exact: true }).click();
  const ask = page.getByRole("dialog", { name: "Remove Issue Tracker?" });
  await ask.getByText(/saved sign-in and keys are deleted/).waitFor();
  await ask.getByRole("button", { name: "Cancel" }).click();
  assert.deepEqual(await calls(), []);
  await issues.getByRole("button", { name: "Remove", exact: true }).click();
  await ask.getByRole("button", { name: "Remove" }).click();
  await issues.waitFor({ state: "detached" });
  assert.deepEqual(await calls(), [["remove", "issues"]]);

  // A change made somewhere else, as in chat, reads the same here.
  await line("File Search").getByText("Off", { exact: true }).first().waitFor();
  await page.evaluate(() => { data.mcpServers.find((item) => item.id === "files").enabled = true; data.bots[1].mcpOff = ["files"]; window.render(); });
  await line("File Search").getByText("On", { exact: true }).first().waitFor();
  await line("File Search").getByText("Violet and Moss").first().waitFor();

  // A ready-made flow for the chosen bot. One that needs a choice starts paused.
  await tab("Flows").click();
  await page.getByLabel("Who runs it").selectOption("bay");
  await page.getByRole("button", { name: "Add Scheduled check" }).click();
  await page.getByText("Added, paused. Choose the schedule to start it.").waitFor();
  await shot("flows-light");
  assert.deepEqual((await calls()).map(([kind, , on, bot]) => [kind, on, bot]), [["flow", false, "bay"]]);
  await page.getByRole("button", { name: "Open flow" }).click();
  assert.equal((await calls())[0][0], "open-flow");

  for (const width of [1180, 420]) {
    await page.setViewportSize({ width, height: 860 });
    for (const theme of ["light", "dark"]) {
      await page.evaluate((theme) => { data.settings.appearance.theme = theme; window.render(); }, theme);
      for (const name of ["Added", "Flows"]) {
        const tabs = await page.locator(".plugin-top-nav").evaluate((nav) => new Set([...nav.children].map((e) => Math.round((e.getBoundingClientRect().top + e.getBoundingClientRect().bottom) / 8))).size);
        assert.equal(tabs, 1, "More stays on the tabs' line at " + width);
        await tab(name).click();
        await page.waitForTimeout(150);
        const wide = await page.evaluate(() => [...document.querySelectorAll(".face-page-scroll,.addon,.flow-card,.set-card")].filter((e) => e.scrollWidth > e.clientWidth + 2).map((e) => e.className));
        assert.deepEqual(wide, [], `${name} fits ${width}`);
        await shot(`${name.toLowerCase()}-${theme}-${width}`);
      }
    }
  }
  assert.deepEqual(errors, []);
  console.log("market face smoke: ok");
} finally {
  await browser.close();
}
