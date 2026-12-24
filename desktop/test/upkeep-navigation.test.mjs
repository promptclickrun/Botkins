import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

async function profilePage(t) {
  const executablePath = findChromiumExecutable();
  if (!executablePath) {
    t.skip("Chromium not installed");
    return {};
  }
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
      b.onResolve({ filter: /^\.\/(Pages|BotProfileFiles|ProactiveSetup|AlertActions|Avatar)$/ }, ({ path }) => ({ path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: `
        export const useAsk = () => ({ ask: async (question) => { (window.asked ??= []).push(question); return window.answer; } }), ProfileFileEditor = () => null, BotAvatar = () => null, hasProactiveTeam = () => true;
        export default () => null;` }));
    } }],
    stdin: { loader: "tsx", resolveDir: fileURLToPath(new URL("../src", import.meta.url)), contents: `
      import { createRoot } from "react-dom/client";
      import BotLearning from "./BotLearning";
      import BotProactive from "./BotProactive";
      import ExperimentalSettings from "./ExperimentalSettings";
      const bot = { id: "pip", name: "Pip" };
      // An older computer can still send a budget hold and legacy limit fields: neither offers a limit.
      const line = { outcome: "held", reason: "verifier_unavailable", budgetReached: true, detailCode: "budget_reached", at: 1, runId: "r" };
      const entry = { enabled: true, setUp: true, people: { owner: { on: true } }, chatId: "c", log: [line], pings: 4, maxPerDay: 3, alertPolicy: "agent",
        activeHours: { enabled: true, from: "22:00", to: "06:00", days: [1, 5] },
        checkStatus: { zone: "UTC", paused: "active_hours", nextAt: Date.UTC(2027, 0, 1, 22) } };
      const state = { bots: [bot], runs: [], settings: {}, chats: [{ id: "c", title: "Routine" }], streams: {},
        proactive: { enabled: true, bots: { pip: entry } } };
      const root = createRoot(document.getElementById("app"));
      Object.assign(window.botkins, {
        setBotProactive: async (id, patch) => { window.patch = patch; },
        botLearning: async () => ({ on: true, hostOn: true, upkeep: true, upkeepSpendToday: .125, upkeepLimit: .75, upkeepDailyCap: .75, upkeepBudgetReached: true, pending: [], open: [], recent: [] }),
      });
      window.show = () => root.render(<><ExperimentalSettings bots={[bot]} settings={{}} state={state} />
        <BotProactive bot={bot} state={state}/></>);
      window.showPeople = () => root.render(<BotProactive bot={bot} state={{ ...state, team: { people: [{ id: "m1", name: "Sam" }] },
        proactive: { enabled: true, bots: { pip: { ...entry, people: { ...entry.people, m1: { on: true } } } } } }} />);
      window.learning = (settings = {}, remote) => root.render(<BotLearning bot={bot} state={{ ...state, settings, remote }} />);
      window.showHost = (id, member = false) => {
        const old = { id: "old", capabilities: ["proactive-agent-v2", "proactive-team-v1"] };
        const updated = { id: "updated", capabilities: [...old.capabilities, "proactive-active-hours-v1"] };
        const remote = id === "single" ? { using: old } : { unified: true, unifiedHosts: [old, updated], hosts: [{ ...updated, id: "paired" }] };
        const team = member ? { me: { memberId: "m1", name: "Member", role: { perms: { agents: ["view"] } } } } : undefined;
        const mine = { ...entry, alertPolicy: undefined, people: { m1: { on: true, notify: false } }, pings: 0, checkStatus: { zone: "UTC", paused: "off" } };
        const proactive = { enabled: !member, bots: { pip: member ? mine : entry } };
        root.render(<BotProactive key={id} bot={{ ...bot, hostId: id }} state={{ ...state, remote, team, proactive, chats: [] }} />);
      };
      window.show();` },
  });
  await page.addScriptTag({ content: outputFiles[0].text });
  return { page, errors };
}

test("Learn from chats uses the displayed policy revision, follows another device and falls back only on legacy hosts", async (t) => {
  const { page, errors } = await profilePage(t);
  if (!page) return;
  const { Workspace } = await import("./starter.mjs");
  const { fakeClient, tempDir } = await import("./fake-copilot.mjs");
  const dir = tempDir(t);
  const open = () => new Workspace(dir, fakeClient().client, () => {}, { learningPolicy: { enabled: true } });
  let ws = open();
  t.after(() => ws.close());
  ws.learningPolicy.set({ requestId: "setup", expectedRevision: 0, setup: "yes" });
  const writes = [];
  await page.exposeFunction("policy", () => ws.learningPolicy.view());
  await page.exposeFunction("save", (change, host) => {
    writes.push({ change, host });
    return ws.learningPolicy.set(change);
  });
  await page.evaluate(() => {
    Object.assign(window.botkins, {
      learningPolicy: window.policy, setLearningPolicy: window.save,
      setBotLearning: async (...args) => { window.legacy = args; return { ...await window.botkins.botLearning(), ...args[1] }; },
    });
    window.learning({ learningRevision: 1 });
  });
  const toggle = page.getByLabel("Learn from chats");
  await toggle.click();
  await page.waitForFunction(() => window.legacy || document.querySelector('[aria-label="Learn from chats"][aria-checked="false"]:not(:disabled)'));
  assert.equal(await page.evaluate(() => window.legacy), undefined);
  assert.equal(writes.length, 1);
  const [{ change, host }] = writes;
  assert.equal(host, "local");
  assert.ok(change.requestId);
  assert.deepEqual(change, { requestId: change.requestId, expectedRevision: 1, agent: { botId: "pip", on: false } });
  ws.close();
  ws = open();
  assert.equal(ws.learningPolicy.allows("pip"), false);
  assert.equal(ws.learningPolicy.allows("scout"), true);
  await toggle.click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Learn from chats"][aria-checked="true"]:not(:disabled)'));
  assert.notEqual(writes[1].change.requestId, change.requestId);
  assert.equal(writes[1].change.expectedRevision, 2);
  ws.close();
  ws = open();
  assert.equal(ws.learningPolicy.allows("pip"), true);
  ws.learningPolicy.set({ requestId: "phone", expectedRevision: 3, agent: { botId: "pip", on: false } });
  await page.evaluate(() => window.learning({ learningRevision: 4 }));
  await page.locator('[aria-label="Learn from chats"][aria-checked="false"]').waitFor();
  await page.evaluate(() => { window.botkins.setLearningPolicy = async () => { throw new Error("Couldn't save the change"); }; });
  await toggle.click();
  await page.getByRole("alert").filter({ hasText: "Couldn't save" }).waitFor();
  assert.equal(await toggle.isChecked(), false);
  await page.evaluate(() => {
    window.botkins.setLearningPolicy = window.save;
    window.learning({}, { using: { id: "paired", capabilities: ["self-improvement-v1", "learning-policy-v1"] } });
  });
  await page.getByRole("alert").waitFor({ state: "detached" });
  await toggle.click();
  await page.locator('[aria-label="Learn from chats"][aria-checked="true"]:not(:disabled)').waitFor();
  assert.equal(writes.at(-1).host, "paired", "a remote capability alone selects the policy path");
  assert.deepEqual(writes.at(-1).change.agent, { botId: "pip", on: true });
  await page.evaluate(() => window.learning({ learningRevision: 5 }, { using: { id: "paired", capabilities: ["self-improvement-v1"] } }));
  await page.getByLabel("Tell me in Feed").waitFor();
  await page.locator('[aria-label="Learn from chats"][aria-checked="true"]').waitFor();
  await toggle.click();
  await page.waitForFunction(() => !!window.legacy);
  assert.deepEqual(await page.evaluate(() => window.legacy), ["pip", { on: false }]);
  assert.deepEqual(errors, []);
});

test("retrying a failed Learn from chats opt-in cannot undo another device's newer opt-out", async (t) => {
  const { page, errors } = await profilePage(t);
  if (!page) return;
  const { Workspace } = await import("./starter.mjs");
  const { fakeClient, tempDir } = await import("./fake-copilot.mjs");
  const ws = new Workspace(tempDir(t), fakeClient().client, () => {}, { learningPolicy: { enabled: true } });
  t.after(() => ws.close());
  const policy = ws.learningPolicy;
  policy.set({ requestId: "setup", expectedRevision: 0, setup: "yes" });
  const phone = async (on) => {
    const expectedRevision = policy.view().revision;
    const result = policy.set({ requestId: `phone-${expectedRevision}`, expectedRevision, agent: { botId: "pip", on } });
    await page.evaluate((learningRevision) => window.learning({ learningRevision }), result.revision);
    await page.locator(`[aria-label="Learn from chats"][aria-checked="${on}"]:not(:disabled)`).waitFor();
  };
  const writes = [];
  await page.exposeFunction("policy", () => policy.view());
  await page.exposeFunction("save", (change) => {
    writes.push(change);
    if (writes.length === 1) throw new Error("Delivery failed");
    return policy.set(change);
  });
  await page.evaluate(() => Object.assign(window.botkins, { learningPolicy: window.policy, setLearningPolicy: window.save }));
  await phone(false);
  const toggle = page.getByLabel("Learn from chats");
  await toggle.click();
  const failure = page.getByRole("alert").filter({ hasText: "Delivery failed" });
  await failure.waitFor();
  assert.equal(writes[0].expectedRevision, 2);
  await phone(true);
  await phone(false);
  assert.equal(await failure.isVisible(), true);
  await toggle.click();
  await failure.waitFor({ state: "detached" });
  await page.locator('[aria-label="Learn from chats"]:not(:disabled)').waitFor();
  assert.deepEqual(writes[1], writes[0], "retry the original request ID and revision");
  assert.equal(policy.view().revision, 4);
  assert.equal(policy.allows("pip"), false);
  assert.equal(await toggle.isChecked(), false);
  await page.getByRole("alert").filter({ hasText: "Changed on another device" }).waitFor();
  await toggle.click();
  await page.locator('[aria-label="Learn from chats"][aria-checked="true"]:not(:disabled)').waitFor();
  assert.notEqual(writes[2].requestId, writes[0].requestId);
  assert.equal(writes[2].expectedRevision, 4);
  assert.equal(policy.allows("pip"), true);
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.deepEqual(errors, []);
});

test("Proactive shows the paused clock and edits opening days; upkeep reports today's spend without limit controls", async (t) => {
  const { page, errors } = await profilePage(t);
  if (!page) return;
  const panel = page.locator('section[aria-label="Proactive"]');
  await panel.getByText("Alerts today: 4", { exact: true }).waitFor();
  await panel.getByText(/Guidance for the bot/).waitFor();
  await panel.getByText(/Paused until .*22:00.*outside active hours/).waitFor();
  assert.equal(await panel.getByRole("button", { name: "Check now" }).isDisabled(), true);
  assert.equal(await panel.getByLabel("From", { exact: true }).inputValue(), "22:00");
  await panel.getByRole("button", { name: "Wed", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.patch), { activeHours: { enabled: true, from: "22:00", to: "06:00", days: [1, 3, 5] } });
  // A budget hold from an older computer reads as an ordinary held check, with no way to a limit.
  await page.getByText(/Check the upkeep model/).first().waitFor();
  assert.equal(await page.getByRole("button", { name: "Change upkeep limit" }).count(), 0);
  assert.equal(await page.getByText(/upkeep (limit|budget)/i).count(), 0);
  await page.evaluate(() => window.learning());
  const spend = page.locator(".switch-row", { hasText: "Spent today" });
  await spend.getByText("$0.125", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Background upkeep").isChecked(), true);
  assert.equal(await page.getByLabel("Daily upkeep limit").count(), 0);
  assert.equal(await page.locator("select").count(), 0, "no limit picker");
  assert.equal(await page.getByText(/limit|until midnight|reserved for alerts/i).count(), 0);
  await page.evaluate(() => window.show());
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

test("Proactive asks before it drops a person, or yourself, and says what is lost", async (t) => {
  const { page, errors } = await profilePage(t);
  if (!page) return;
  const panel = page.locator('section[aria-label="Proactive"]');
  await panel.getByText("Alerts today: 4", { exact: true }).waitFor();
  await page.evaluate(() => { window.patch = undefined; window.answer = false; window.showPeople(); });
  const theirs = panel.getByRole("combobox", { name: "Sam", exact: true });
  await theirs.selectOption("remove");
  await page.waitForFunction(() => window.asked?.length === 1);
  assert.deepEqual(await page.evaluate(() => window.asked[0]), {
    title: "Stop looking out for Sam?", body: "Their alerts stop, and what Pip learned for them is removed.", confirm: "Remove", danger: true,
  });
  assert.equal(await page.evaluate(() => window.patch), undefined, "Cancel changes nothing");
  await page.evaluate(() => { window.answer = true; });
  await theirs.selectOption("remove");
  await page.waitForFunction(() => window.patch);
  assert.deepEqual(await page.evaluate(() => window.patch), { people: { m1: null } });
  await page.evaluate(() => { window.patch = undefined; window.answer = false; window.showHost("updated", true); });
  await panel.getByRole("button", { name: "Stop looking out for me…" }).click();
  await page.waitForFunction(() => window.asked?.length === 3);
  assert.equal(await page.evaluate(() => window.asked[2].title), "Stop Pip looking out for you?");
  assert.equal(await page.evaluate(() => window.patch), undefined);
  assert.deepEqual(errors, []);
});
