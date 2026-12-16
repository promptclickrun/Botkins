import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

test("Proactive shows the paused clock, edits opening days and links to the owner's daily upkeep limit", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium not installed");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route("**/*", (route) => route.abort());
  await page.setContent('<main id="app"></main>');
  // The preload bridge exists before the profile modules capture it.
  await page.evaluate(() => { window.botkins = {}; });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const { outputFiles } = await build({
    write: false, bundle: true, jsx: "automatic", loader: { ".css": "empty" },
    plugins: [{ name: "unrelated-panels", setup(b) {
      b.onResolve({ filter: /^\.\/(Pages|BotProfileFiles|ProactiveSetup|AlertActions)$/ }, ({ path }) => ({ path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: `
        export const useAsk = () => ({}), ProfileFileEditor = () => null, hasProactiveTeam = () => true;
        export default () => null;` }));
    } }],
    stdin: { loader: "tsx", resolveDir: fileURLToPath(new URL("../src", import.meta.url)), contents: `
      import { createRoot } from "react-dom/client";
      import BotLearning from "./BotLearning";
      import BotProactive from "./BotProactive";
      import ExperimentalSettings from "./ExperimentalSettings";
      const bot = { id: "pip", name: "Pip" };
      const line = { outcome: "held", reason: "verifier_unavailable", budgetReached: true, at: 1, runId: "r" };
      const entry = { enabled: true, setUp: true, people: { owner: { on: true } }, chatId: "c", log: [line], pings: 3, maxPerDay: 3,
        activeHours: { enabled: true, from: "22:00", to: "06:00", days: [1, 5] },
        checkStatus: { zone: "UTC", paused: "active_hours", nextAt: Date.UTC(2027, 0, 1, 22) } };
      const state = { bots: [bot], runs: [], settings: {}, chats: [{ id: "c", title: "Routine" }], streams: {},
        proactive: { enabled: true, bots: { pip: entry } } };
      const root = createRoot(document.getElementById("app"));
      Object.assign(window.botkins, {
        setBotProactive: async (id, patch) => { window.patch = patch; },
        botLearning: async () => {
          await new Promise(resolve => setTimeout(resolve, 25));
          return { on: true, hostOn: true, upkeep: true, upkeepLimit: .75, upkeepDailyCap: .75, pending: [], open: [], recent: [] };
        },
        setBotLearning: async () => { throw new Error("Offline"); },
      });
      window.addEventListener("botkins-open-bot", ({detail}) => {
        window.target = detail;
        root.render(<BotLearning bot={bot} state={state} focusUpkeepLimit={1} />);
      });
      window.show = (member, budget = true) => {
        bot.hostMember = member;
        line.budgetReached = budget;
        root.render(<><ExperimentalSettings bots={[bot]} settings={{}} state={state} />
          <BotProactive bot={bot} state={state}/></>);
      };
      window.showHost = (id, member = false) => {
        const old = { id: "old", capabilities: ["proactive-agent-v2", "proactive-team-v1"] };
        const updated = { id: "updated", capabilities: [...old.capabilities, "proactive-active-hours-v1"] };
        const remote = id === "single" ? { using: old } : { unified: true, unifiedHosts: [old, updated], hosts: [{ ...updated, id: "paired" }] };
        const team = member ? { me: { memberId: "m1", name: "Member", role: { perms: { agents: ["view"] } } } } : undefined;
        const mine = { ...entry, people: { m1: { on: true, notify: false } }, pings: 0, checkStatus: { zone: "UTC", paused: "off" } };
        const proactive = { enabled: !member, bots: { pip: member ? mine : entry } };
        root.render(<BotProactive key={id} bot={{ ...bot, hostId: id }} state={{ ...state, remote, team, proactive, chats: [] }} />);
      };
      window.show(false);` },
  });
  await page.addScriptTag({ content: outputFiles[0].text });
  const panel = page.locator('section[aria-labelledby="bot-proactive-title"]');
  await panel.getByText("Alerts today: 3 of 3", { exact: true }).waitFor();
  await panel.getByText(/Paused until .*22:00.*outside active hours/).waitFor();
  assert.equal(await panel.getByRole("button", { name: "Check now" }).isDisabled(), true);
  assert.equal(await panel.getByLabel("From", { exact: true }).inputValue(), "22:00");
  await panel.getByRole("button", { name: "Wed", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.patch), { activeHours: { enabled: true, from: "22:00", to: "06:00", days: [1, 3, 5] } });
  const links = page.getByRole("button", { name: "Change upkeep limit" });
  const picker = page.getByLabel("Daily upkeep limit");
  for (const i of [0, 1]) {
    await links.nth(1).waitFor();
    await links.nth(i).click();
    await picker.waitFor();
    assert.deepEqual(await page.evaluate(() => window.target), { botId: "pip", detail: "learning", focus: "upkeepLimit" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Daily upkeep limit");
    await picker.selectOption("1");
    await page.getByRole("alert").waitFor();
    assert.equal(await picker.inputValue(), "0.75");
    await page.evaluate(() => window.show(false));
  }
  await links.nth(1).waitFor();
  await page.evaluate(() => window.show(true));
  await links.first().waitFor({ state: "detached" });
  await page.evaluate(() => window.show(false, false));
  await page.getByText(/Check the upkeep model/).first().waitFor();
  assert.equal(await links.count(), 0);
  for (const [id, supported] of [["old", false], ["updated", true], ["unknown", false], ["paired", true], ["single", false], ["local", true]]) {
    await page.evaluate(id => window.showHost(id), id);
    await panel.getByLabel("From", { exact: true }).waitFor({ state: supported ? "visible" : "detached" });
    assert.equal(await panel.getByText(/Paused until/).count(), Number(supported), id);
  }
  await page.evaluate(() => window.showHost("updated", true));
  await panel.getByText("Alerts today: 0 of 3", { exact: true }).waitFor();
  await panel.getByText("Paused (turned off)", { exact: true }).waitFor();
  assert.equal(await panel.getByLabel("From", { exact: true }).count(), 0, "no management controls for a viewer");
  assert.equal(await panel.getByRole("button", { name: "Check now" }).count(), 0, "no routine access");
  assert.deepEqual(errors, []);
});
