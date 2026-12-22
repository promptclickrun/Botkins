// Marketplace › Added (src/shared/addons.ts), the same words on both apps: installing for the chosen
// bots, a connection that failed, a sign-in that was interrupted, and removal.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ADDON_KINDS, addonsOf, appBotChanges, flowAddon, needsPerson, pluginAddon, serverAddon, whoGets } from "../src/shared/addons.ts";
import { flowTemplates } from "../src/shared/flowTemplates.ts";
import { marketCategories, resolveMarketView } from "../src/marketLogic.ts";

const bots = [{ id: "b1", name: "Violet", role: "Research" }, { id: "b2", name: "Bay" }, { id: "b3", name: "Moss", hidden: true }];
const oauth = (auth) => ({ id: "notes", name: "Notes", type: "http", url: "https://notes.example", enabled: true, auth: { type: "oauth", ...auth } });
const plugin = (extra) => ({ id: "p", name: "Release kit", enabled: true, bots: "all", status: "ready", contents: { skills: [1, 2], agents: [], commands: [], hooks: [1], mcpServers: [{ name: "x", serverId: "plugin-x" }] }, ...extra });

test("an installed item says what it adds and who gets it", () => {
  assert.equal(whoGets(bots, () => true), "All bots");
  assert.equal(whoGets(bots, () => false), "No bots");
  assert.equal(serverAddon(oauth({ signedIn: true }), [{ ...bots[0], mcpOff: ["notes"] }, bots[1]]).who, "Bay");
  const item = pluginAddon(plugin({ bots: ["b1"] }), bots);
  assert.deepEqual([item.adds, item.who, item.state, item.on], ["2 skills, 1 tool server and 1 hook", "Violet", "On", true]);
  assert.equal(pluginAddon(plugin({ bots: ["raw"] }), [{ id: "host:raw", rawId: "raw", name: "Violet" }, bots[1]]).who, "Violet", "also when several computers are in one view");
});

test("choosing an app's bots changes only the bots that differ, and keeps their other apps", () => {
  const list = [{ id: "h:b1", rawId: "b1", name: "Violet", mcpOff: ["other"] }, { id: "h:b2", rawId: "b2", name: "Bay", mcpOff: ["notes", "other"] }, { id: "h:b3", rawId: "b3", name: "Moss" }];
  assert.deepEqual(appBotChanges("notes", list, ["b2", "b3"]), [{ id: "h:b1", mcpOff: ["other", "notes"] }, { id: "h:b2", mcpOff: ["other"] }]);
  assert.deepEqual(appBotChanges("notes", list, "all"), [{ id: "h:b2", mcpOff: ["other"] }]);
  assert.deepEqual(appBotChanges("notes", list, ["b1", "b3"]), []);
});

test("a failed connection says why and offers to try again", () => {
  const item = serverAddon({ ...oauth(), auth: undefined }, bots, { error: "The server did not answer." });
  assert.deepEqual([item.state, item.tone, item.fix], ["Couldn't connect. The server did not answer.", "bad", { kind: "check", label: "Try again" }]);
  assert.equal(serverAddon({ ...oauth(), auth: undefined }, bots, { tools: 12 }).state, "Connected");
  const broken = pluginAddon(plugin({ status: "error", detail: "A file is missing.", repair: "update" }), bots);
  assert.deepEqual([broken.state, broken.fix.kind], ["A file is missing.", "update"]);
});

test("an interrupted sign-in can always be resumed", () => {
  const states = [
    [oauth({ signingIn: true }), undefined, "wait", "Open sign-in again"],
    [oauth({}), undefined, "warn", "Resume sign-in"],
    [oauth({}), { error: "The page was closed.", signIn: true }, "bad", "Resume sign-in"],
    [oauth({ signedIn: true, needsSignIn: true }), undefined, "warn", "Sign in again"],
  ];
  for (const [server, check, tone, label] of states) {
    const item = serverAddon(server, bots, check);
    assert.deepEqual([item.tone, item.fix.label, item.fix.serverId, needsPerson(item)], [tone, label, "notes", true]);
  }
  assert.equal(pluginAddon(plugin({ status: "needs-sign-in" }), bots).fix.serverId, "plugin-x");
  assert.equal(needsPerson(serverAddon(oauth({ signedIn: true }), bots)), false);
  assert.equal(needsPerson(serverAddon({ ...oauth({}), enabled: false }, bots)), false, "an item that is off asks for nothing");
});

test("the computer's signed-in state wins over an older failure here", () => {
  const failed = { error: "The page was closed.", signIn: true };
  const item = serverAddon(oauth({ signedIn: true }), bots, failed);
  assert.deepEqual([item.state, item.tone, item.fix, needsPerson(item)], ["Signed in", "ok", undefined, false]);
  assert.equal(serverAddon(oauth({ signedIn: true, needsSignIn: true }), bots, failed).tone, "bad", "a sign-in that ended still needs the person");
  assert.equal(pluginAddon(plugin(), bots, { checks: { "plugin-x": failed } }).state, "On");
});

test("a plugin's sign-in gives its reason, and resumes the tool that is not signed in", () => {
  const two = plugin({ status: "needs-sign-in", contents: { ...plugin().contents, mcpServers: [{ name: "x", serverId: "plugin-x" }, { name: "y", serverId: "plugin-y" }] } });
  const servers = [{ ...oauth({ signedIn: true }), id: "plugin-x" }, { ...oauth({}), id: "plugin-y" }];
  const item = addonsOf({ bots: [], servers, plugins: [two], checks: { "plugin-y": { error: "The page was closed.", signIn: true } } })[0];
  assert.deepEqual([item.state, item.fix.label, item.fix.serverId], ["Sign-in didn't finish. The page was closed.", "Resume sign-in", "plugin-y"]);
  const waiting = pluginAddon(two, bots, { servers: [servers[0], { ...oauth({ signingIn: true }), id: "plugin-y" }] });
  assert.deepEqual([waiting.tone, waiting.fix.kind, waiting.fix.serverId], ["wait", "waiting", "plugin-y"]);
});

test("a broken plugin that is off has no switch", () => {
  assert.equal(pluginAddon(plugin({ enabled: false, status: "error", repair: "update" }), bots).on, undefined);
  assert.equal(pluginAddon(plugin({ status: "error" }), bots).on, true);
});

test("a missing credential is named and its value never appears", () => {
  const item = serverAddon({ id: "s", name: "Issues", type: "stdio", command: "issues", enabled: true, needs: ["ISSUES_TOKEN"], env: { ISSUES_TOKEN: "do-not-show" } }, bots);
  assert.equal(item.state, "Needs ISSUES_TOKEN");
  assert.ok(!JSON.stringify(item).includes("do-not-show"));
});

test("removal says what goes, or why the item can't be removed here", () => {
  const items = addonsOf({
    bots, servers: [oauth({ signedIn: true }), { ...oauth({}), id: "plugin-x" }], plugins: [plugin()],
    flows: [{ id: "f", name: "Morning brief", enabled: true, nodes: [{ kind: "agent", config: { botId: "b1" } }] }, { id: "pipe", name: "Pipeline", mode: "pipeline", enabled: true, nodes: [] }],
  });
  assert.deepEqual(items.map((item) => item.key), ["bot:b2", "bot:b3", "bot:b1", "app:notes", "plugin:p", "flow:f"], "a plugin's own server and a pipeline are not listed twice");
  for (const item of items) assert.ok(!!item.remove !== !!item.keep, item.key + " says one or the other");
  assert.deepEqual(new Set(items.map((item) => item.kind)), new Set(ADDON_KINDS.map((kind) => kind.id)));
  const after = addonsOf({ bots, servers: [], plugins: [], flows: [] });
  assert.ok(after.every((item) => item.kind === "bot"), "an item the computer no longer keeps is gone from the list");
});

test("what needs the person comes first", () => {
  const items = addonsOf({ bots, servers: [oauth({})] });
  assert.equal(items[0].key, "app:notes");
});

test("a flow whose bot is gone asks for one; the ready-made flows run on the chosen bot", () => {
  const lost = flowAddon({ id: "f", name: "F", enabled: true, nodes: [{ kind: "agent", config: { botId: "gone" } }] }, bots);
  assert.deepEqual([lost.who, lost.state, needsPerson(lost)], ["Its bot was removed", "Choose a bot", true]);
  const templates = flowTemplates([bots[0]]);
  assert.ok(templates.length >= 3);
  // New flow and Marketplace offer this one list, and add a flow that needs a choice paused.
  assert.ok(templates.some((template) => template.setUp) && templates.some((template) => !template.setUp));
  for (const [file, rule] of [["Workflows.tsx", "enabled: !tpl.setUp"], ["MarketFlows.tsx", "enabled: !template.setUp"]]) {
    const source = readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
    assert.ok(source.includes('from "./shared/flowTemplates"') && source.includes(rule), file);
  }
  for (const template of templates) {
    const built = template.build();
    const ids = new Set(built.nodes.map((node) => node.id));
    assert.ok(built.edges.every((edge) => ids.has(edge.from) && ids.has(edge.to)), template.id + " is connected");
    for (const node of built.nodes) if ("botId" in node.config) assert.equal(node.config.botId, "b1", template.id);
    assert.ok(!built.nodes.some((node) => node.config.destination === "feed"), template.id + " does not post to the old Today feed");
    assert.ok(!/[—–]/.test(template.name + template.description + template.flow.join("")));
  }
});

test("Marketplace leads with what was added, then the things to add; Skills and Pi are gone", () => {
  const { primary, more } = marketCategories({ includeDiscover: true, canReadSkills: true, recipesAllowed: true, personalitiesAllowed: true, hooksAllowed: true, addedAllowed: true, flowsAllowed: true });
  assert.deepEqual(primary.map((tab) => tab.value), ["home", "added", "agents", "apps", "plugins", "flows"]);
  assert.deepEqual(more.map((tab) => tab.value), ["personalities", "hooks", "recipes"]);
  for (const view of ["added", "agents", "apps", "plugins", "flows", "personalities", "hooks", "recipes"]) assert.equal(resolveMarketView(view, true), view);
  // A saved or linked view that is gone opens the Marketplace itself.
  for (const view of ["skills", "pi"]) assert.deepEqual([resolveMarketView(view, true), resolveMarketView(view, false)], ["home", "agents"], view);
});
