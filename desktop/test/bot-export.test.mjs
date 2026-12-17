// A bot as a portable agent file (desktop/bot-export.mjs): what goes out, what never does, and that
// a file goes back in as a new bot with the same setup.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { AGENT_FORMAT, AGENT_VERSION, agentSlug, exportAgent, freeName, importAgent, parseAgentFile, previewAgent, scrubValue } from "../desktop/bot-export.mjs";
import { readProfile, writeProfile } from "../desktop/bot-profile-files.mjs";

const skill = { name: "field-notes", description: "Keep field notes.", instructions: "Record the date and findings." };
const SECRET = "hunter2-very-secret-value-9f8e7d";
const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-agent-export-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Workspace(join(dir, "data"), async () => ({}), () => {});
  return { dir, ws };
}

/** A bot with everything a bot can carry, including credentials attached in every way the app allows. */
function richBot(ws) {
  const bot = ws.state.bots[1];
  bot.summary = "Finds sources";
  bot.bubbleColor = "#336699";
  bot.teamwork = false;
  bot.bundle = { skills: [skill] };
  ws.integrations.installBotSkills(bot);
  // An MCP server whose key is in the vault, and one the bot leaves out.
  const ref = ws.vault.put(SECRET, { label: "Research API", kind: "mcp", owner: "mcp:srv-research" });
  ws.state.mcpServers = [
    { id: "srv-research", name: "Research", enabled: true, command: "/opt/tools/research-mcp", env: { API_KEY: ref }, headers: { Authorization: ref } },
    { id: "srv-mail", name: "Mail", enabled: true, url: "https://mail.example/mcp" },
  ];
  bot.mcpOff = ["srv-mail"];
  bot.mcpExposure = { "srv-research": "deferred" };
  ws.state.projects = [{ id: "p1", name: "Atlas", path: join(homedir(), "code", "atlas") }, { id: "p2", name: "Hidden", path: "/srv/hidden" }];
  bot.access = { all: false, projects: ["p1"] };
  bot.catalogSkills = [{ catalog: "demo", name: "summarize", version: "1.2.0", commit: "abc", files: ["SKILL.md"] }];
  bot.skillsOff = ["pdf"];
  bot.sources = [{ id: "s", kind: "mcp", path: "/Users/me/secret/mcp.json" }];
  bot.origin = { provider: "copilot", file: "/home/me/.copilot/agents/scout.md" };
  bot.model = { model: "gpt-test", provider: "copilot", reasoningEffort: "high" };
  bot.fastMode = "fast";
  // Credential grants, device pairing and connection ids live elsewhere; put look-alikes on the bot too.
  bot.composioConnectionId = "ca_conn_123456";
  ws.setBotToolPolicy(bot.id, "browser", "off", { scope: "family" });
  ws.setBotToolPolicy(bot.id, "wiki_read", "always", { scope: "tool" });
  writeProfile(ws, bot.id, { file: "IDENTITY.md", previous: "", text: "I am Scout.\n" });
  writeProfile(ws, bot.id, { file: "PERSONALITY.md", text: "Keep it simple.\n".repeat(4500) + "Ask once." });
  writeProfile(ws, bot.id, { file: "AGENTS.md", previous: "", text: "Read files under " + ws.dir + "/files first. Token for CI: " + TOKEN + "\n" });
  writeProfile(ws, bot.id, { file: "USER.md", previous: "", text: "The owner is Sam. Lives at /home/sam.\n" });
  writeProfile(ws, bot.id, { file: "TOOLS.md", previous: "", text: "- The kitchen speaker is Pantry.\n" });
  writeProfile(ws, bot.id, { file: "PROACTIVE_PREFERENCES.md", previous: "", text: "## Never tell me about\n- Newsletters\n" });
  ws.memory.write(bot.id, "- Sam likes short answers.\n");
  const routine = ws.panels.routines.create({ botId: bot.id, name: "Morning brief", prompt: "Summarize the news.", cadence: { kind: "daily", time: "08:00" }, timezone: "Europe/Paris", deliver: { to: "feed" } });
  ws.panels.routines.create({ botId: bot.id, name: "Disk check", prompt: "Tell me if it is full.", cadence: { kind: "weekly", time: "07:15", days: [1, 4] }, script: "df -h /srv", followUp: true });
  ws.save();
  return { bot, routine };
}

const exported = (ws, botId, options) => {
  const file = exportAgent(ws, botId, options);
  return { ...file, data: JSON.parse(file.text) };
};

test("an export holds the bot's setup in the versioned agent format, around a template file", (t) => {
  const { ws } = setup(t);
  const { bot } = richBot(ws);
  const { data, file, warnings } = exported(ws, bot.id, { now: Date.UTC(2026, 11, 4) });
  assert.equal(file, "scout.botkins-agent.json");
  assert.equal(data.format, AGENT_FORMAT);
  assert.equal(data.version, AGENT_VERSION);
  assert.equal(data.exportedAt, "2026-12-04T00:00:00.000Z");
  assert.equal(data.template.format, "botkins.bot-template");
  assert.equal(data.template.version, 2);
  assert.deepEqual(data.template.bundle, { skills: [skill] });
  assert.deepEqual([data.template.name, data.template.role, data.template.summary], [bot.name, bot.role, "Finds sources"]);
  const { agent } = data;
  assert.deepEqual(agent.model, { model: "gpt-test", provider: "copilot", reasoningEffort: "high" });
  assert.equal(agent.fastMode, "fast");
  assert.equal(typeof agent.harness, "string");
  assert.equal(agent.teamwork, false);
  assert.deepEqual(Object.keys(agent.profile).sort(), ["AGENTS.md", "IDENTITY.md", "PERSONALITY.md", "PROACTIVE_PREFERENCES.md", "TOOLS.md", "USER.md"]);
  assert.equal(agent.userProfileDescribesOwner, true);
  assert.deepEqual(agent.tools, { families: { browser: "off" }, tools: { wiki_read: "always" }, skillsOff: ["pdf"] });
  assert.deepEqual(agent.catalogSkills, [{ catalog: "demo", name: "summarize", version: "1.2.0" }]);
  assert.deepEqual(agent.mcpServers, ["Research"]);
  assert.deepEqual(agent.mcpExposure, { Research: "deferred" });
  assert.deepEqual(agent.projects, { names: ["Atlas"] });
  assert.equal(agent.memory, undefined, "memory only with --include-memory");
  assert.equal(agent.routines, undefined, "routines only with --include-routines");
  assert.ok(warnings.some((line) => /USER\.md is in the file/.test(line)));
});

test("an export of a bot with credentials attached holds no secret and no path of this computer", (t) => {
  const { ws } = setup(t);
  const { bot } = richBot(ws);
  const { text, warnings } = exportAgent(ws, bot.id, { memory: true, routines: true, scripts: true });
  for (const banned of [SECRET, TOKEN, "vault:", "ca_conn_123456", "srv-research", "srv-mail", "composio", "connectionId", "credential", "/opt/", "/srv", "/home/", "/Users/", homedir(), ws.dir, '"origin"', '"sources"', '"deviceId"', "pairing", '"messages"', '"access"'])
    assert.equal(text.includes(banned), false, "the export has " + banned);
  assert.doesNotMatch(text, /\b(?:sk|ghp|xox[bp])[-_][A-Za-z0-9]{10,}/);
  assert.ok(warnings.some((line) => /Removed paths of this computer from: .*profile\.AGENTS\.md/.test(line)), warnings.join("\n"));
  assert.ok(warnings.some((line) => /Removed text that looks like a key or token from: profile\.AGENTS\.md/.test(line)), warnings.join("\n"));
});

test("an export stops when a value kept in the vault is in the bot's own words", (t) => {
  const { ws } = setup(t);
  const { bot } = richBot(ws);
  ws.memory.write(bot.id, "- The research key is " + SECRET + "\n");
  assert.doesNotThrow(() => exportAgent(ws, bot.id), "memory is left out by default");
  assert.throws(() => exportAgent(ws, bot.id, { memory: true }), /holds the value of the saved credential "Research API"/);
});

test("each export option adds only its own part", (t) => {
  const { ws } = setup(t);
  const { bot } = richBot(ws);
  const memory = exported(ws, bot.id, { memory: true }).data.agent;
  assert.equal(memory.memory, "- Sam likes short answers.\n");
  assert.equal(memory.routines, undefined);

  const routines = exported(ws, bot.id, { routines: true });
  assert.deepEqual(routines.data.agent.routines, [{ name: "Morning brief", instructions: "Summarize the news.", cadence: { kind: "daily", time: "08:00" }, timezone: "Europe/Paris", deliver: { to: "feed" } }]);
  assert.ok(routines.warnings.some((line) => /Left out 1 routine with a script: add --include-scripts/.test(line)));

  const scripts = exported(ws, bot.id, { routines: true, scripts: true });
  const disk = scripts.data.agent.routines.find((routine) => routine.name === "Disk check");
  assert.equal(disk.script, "df -h <path removed>", "a script keeps no host path");
  assert.equal(disk.followUp, true);
  assert.ok(scripts.warnings.some((line) => /runs on the computer that imports it, outside any sandbox/.test(line)));
  ws.panels.routines.list(bot.id).find(({ entry }) => entry.name === "Disk check").entry.scriptInput = { credentialId: "local-only", url: "https://service.example/" };
  const restricted = exported(ws, bot.id, { routines: true, scripts: true });
  assert.doesNotMatch(JSON.stringify(restricted.data), /Disk check|local-only/);
  assert.ok(restricted.warnings.some(line => /saved API key/.test(line)));
  assert.throws(() => exportAgent(ws, bot.id, { scripts: true }), /add --include-routines too/);

  const noUser = exported(ws, bot.id, { userProfile: false });
  assert.deepEqual(Object.keys(noUser.data.agent.profile).sort(), ["AGENTS.md", "IDENTITY.md", "PERSONALITY.md", "PROACTIVE_PREFERENCES.md", "TOOLS.md"]);
  assert.equal(noUser.data.agent.userProfileDescribesOwner, undefined);

  const json = exported(ws, bot.id, { format: "json" });
  assert.equal(json.file, "scout.json");
  assert.equal(json.data.format, "botkins.bot-template");
  assert.equal(json.data.agent, undefined);
});

test("an export goes back in as a new bot with the same setup, its routines paused", async (t) => {
  const { ws } = setup(t);
  const { bot } = richBot(ws);
  const before = ws.state.bots.length;
  const { text, data } = exported(ws, bot.id, { memory: true, routines: true, scripts: true });
  assert.equal(previewAgent(ws, text).name, "Scout 2");
  assert.equal(ws.state.bots.length, before);
  await assert.rejects(importAgent(ws, text), /routines with scripts/);
  assert.equal(ws.state.bots.length, before, "a refused import leaves nothing");

  const made = await importAgent(ws, text, { scripts: true });
  assert.equal(ws.state.bots.length, before + 1);
  assert.equal(made.name, "Scout 2", "a name that is taken gets a number");
  assert.equal(made.renamed, true);
  const copy = ws.bot(made.id);
  assert.notEqual(copy.id, bot.id);
  assert.equal(ws.bot(bot.id).name, "Scout", "the bot that was there is untouched");
  // Compare: a fresh export of the copy is the same as the first, but for the name, the time, the model this
  // test account doesn't offer, and the marketplace skills (references, reported for the person to install).
  const again = exported(ws, copy.id, { memory: true, routines: true, scripts: true }).data;
  const strip = (doc) => ({ ...doc, exportedAt: undefined, template: { ...doc.template, name: undefined }, agent: { ...doc.agent, model: undefined, fastMode: undefined, catalogSkills: undefined } });
  assert.deepEqual(strip(again), strip(data));
  for (const file of Object.keys(data.agent.profile)) assert.equal(readProfile(ws, copy.id, file), data.agent.profile[file]);
  assert.ok(readProfile(ws, copy.id, "PERSONALITY.md").endsWith("Ask once."));
  assert.equal(ws.memory.read(copy.id), data.agent.memory);
  const routines = ws.state.chats.filter((chat) => chat.botId === copy.id).flatMap((chat) => chat.schedules ?? []).filter((entry) => entry.routine);
  assert.deepEqual(routines.map((entry) => [entry.name, entry.enabled]).sort(), [["Disk check", false], ["Morning brief", false]]);
  assert.deepEqual(made.report.unmapped, { mcpServers: [], projects: [], catalogSkills: ["summarize@1.2.0 (demo)"] });
  assert.ok(made.report.skipped.some((line) => line.startsWith("model gpt-test")), "a model this account lacks is reported, not fatal");
});

test("reviewed imports preserve large skill exclusions and cannot widen a selected local connector", async t => {
  const { ws } = setup(t);
  const { bot } = richBot(ws);
  const restricted = ws.integrations.saveServer({ name: "Team", url: "https://example.test/mcp", bots: [bot.id] });
  bot.skillsOff = Array.from({ length: 501 }, (_, i) => "skill-" + i);
  const { text } = exportAgent(ws, bot.id);
  const copy = ws.bot((await importAgent(ws, text)).id);
  assert.deepEqual(copy.skillsOff, bot.skillsOff);
  assert.ok(copy.mcpOff.includes(restricted));
  assert.ok(!copy.mcpOff.includes("srv-research"));
});

test("an import reports what doesn't map, and takes a plain template file", async (t) => {
  const { ws } = setup(t);
  const { bot } = richBot(ws);
  const { text } = exportAgent(ws, bot.id);
  ws.state.mcpServers = [];
  ws.state.projects = [];
  const preview = previewAgent(ws, text, { name: "Fresh" });
  assert.equal(preview.name, "Fresh");
  assert.deepEqual(preview.unmapped.mcpServers, ["Research"]);
  assert.deepEqual(preview.unmapped.projects, ["Atlas"]);
  const made = await importAgent(ws, text, { name: "Fresh" });
  assert.deepEqual(ws.bot(made.id).access, { all: false, projects: [] });

  const plain = exportAgent(ws, bot.id, { format: "json" }).text;
  const fromTemplate = await importAgent(ws, plain);
  assert.equal(ws.bot(fromTemplate.id).role, bot.role);
});

test("a file that isn't a valid agent is refused before anything is made", (t) => {
  const { ws } = setup(t);
  const { bot } = richBot(ws);
  const good = JSON.parse(exportAgent(ws, bot.id).text);
  const bad = (change) => JSON.stringify(change(structuredClone(good)));
  for (const [text, pattern] of [
    ["", /empty/],
    ["{nope", /isn't a Botkins agent/],
    [bad((d) => ((d.version = AGENT_VERSION + 1), d)), /newer Botkins/],
    [bad((d) => ((d.extra = 1), d)), /unknown field: extra/],
    [bad((d) => ((d.agent.credentials = ["x"]), d)), /unknown field: credentials/],
    [bad((d) => ((d.agent.profile["SECRETS.md"] = "x"), d)), /unknown field: SECRETS\.md/],
    [bad((d) => ((d.agent.tools.families.browser = "yes"), d)), /always, deferred or off/],
    [bad((d) => ((d.template.bundle.skills[0].name = "../x"), d)), /portable names/],
    [bad((d) => ((d.template.bundle.routines = [{ name: "r", instructions: "i", cadence: { kind: "daily", time: "08:00" } }]), d)), /agent\.routines/],
    [bad((d) => ((d.agent.routines = [{ name: "r", instructions: "i", cadence: { kind: "daily", time: "08:00" }, deliver: { to: "chat", chatId: "c" } }]), d)), /unknown field: chatId/],
  ]) assert.throws(() => parseAgentFile(text), pattern, text.slice(0, 60));
});

test("names and scrubbing", (t) => {
  const { ws } = setup(t);
  assert.equal(agentSlug("Sir Böt / Kins!"), "sir-bot-kins");
  assert.equal(agentSlug("***"), "bot");
  assert.equal(freeName(ws, "Nobody"), "Nobody");
  assert.equal(freeName(ws, "pip"), "pip 2");
  const notes = [];
  assert.equal(scrubValue("see C:\\Users\\sam\\x and ~/notes", { notes, at: "a" }), "see <path removed> and <path removed>");
  assert.equal(scrubValue("key sk-ant-abcdefghijklmnopqrstuv", { notes, at: "b" }), "key <secret removed>");
  assert.equal(scrubValue("https://example.com/home/page", { notes }), "https://example.com/home/page", "a URL path is not a host path");
  assert.deepEqual(notes.map((note) => note.kind), ["path", "secret"]);
});
