// PROACTIVE_PREFERENCES.md and TOOLS.md (Continuity 1): the profile allowlist and its checks, the default file, moving
// the old rules string into it with nothing lost, the hard silence before delivery, standing rules against one-time
// dismissals, and the Hill Climber's routing.
import test from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { starterBots, Workspace } from "./starter.mjs";
import { stubVerifier } from "./fixtures/proactive-verdicts.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { botProfileView, profileContext, profileFiles, readProfile, setBotProfileFile, writeProfile } from "../desktop/bot-profile-files.mjs";
import { buildPersonalContext } from "../desktop/continuity-context.mjs";
import { DEFAULT_PREFERENCES, learnRule, mergeTellMe, neverItems, sectionText, SECTIONS, setSection, silenceAnswer, termMatch } from "../desktop/proactive-preferences.mjs";
import { BUDGET, crossFileDuplicate, proactiveRule, unattendedWrite } from "../desktop/hill-climber.mjs";
import { STARTERS } from "../desktop/starters.mjs";

const FILE = "PROACTIVE_PREFERENCES.md";

/** A workspace whose model is a fake: `seen.prompts` are what it was asked, `seen.reply` what it answers. */
function setup(t, { before } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-prefs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  before?.(dir);
  const seen = { prompts: [], reply: "[SILENT]" };
  const handlers = new Set();
  const session = {
    on: (h) => (handlers.add(h), () => handlers.delete(h)),
    disconnect: async () => {},
    abort: async () => {},
    send: async ({ prompt }) => {
      seen.prompts.push(prompt);
      const answer = typeof seen.reply === "function" ? await seen.reply(prompt) : seen.reply;
      const id = "m" + seen.prompts.length;
      for (const h of handlers) h({ type: "user.message", id, data: { messageId: id } });
      for (const h of handlers) h({ type: "assistant.message", data: { originatingMessageId: id, content: answer } });
      for (const h of handlers) h({ type: "session.idle", data: { mode: "interactive" } });
      return id;
    },
  };
  const client = async () => ({ createSession: async () => session, resumeSession: async () => session, deleteSession: async () => {} });
  const ws = new Workspace(dir, client, () => {}, { team: () => null });
  stubVerifier(ws);
  return { ws, seen, dir };
}
const packet = (prompt) => JSON.parse(prompt.split("\n\n").at(-2));
const proposal = (title) => (prompt) => JSON.stringify({ candidates: [{ title, refs: [packet(prompt)[0]?.id], method: "alert", why: "This affects the next step.", next: "Check the details today." }] });
const on = (ws, botId, patch = {}) => ws.proactive.setBot(botId, { enabled: true, setUp: true, people: { owner: { on: true } }, sweepHours: 0, ...patch });
const tick = (ws, botId) => {
  const { chat, entry } = ws.proactive.routine(botId, "owner");
  return dispatch(ws, chat, entry, "scheduled");
};
const failedRun = (ws, id, title) => ws.state.runs.unshift({ id, chatId: ws.createChat("patch"), scheduleId: 9, status: "Needs you", title, time: Date.now(), finished: Date.now() });
const botDir = (ws, id) => join(ws.dir, "files", id);

test("the profile allowlist holds the two new files, each with the same checks", (t) => {
  const { ws } = setup(t);
  assert.deepEqual(profileFiles, ["AGENTS.md", "USER.md", "IDENTITY.md", "TOOLS.md", FILE]);
  writeProfile(ws, "pip", { file: "TOOLS.md", previous: "", text: "- The kitchen speaker is called Pantry." });
  assert.equal(readProfile(ws, "pip", "TOOLS.md"), "- The kitchen speaker is called Pantry.");
  writeProfile(ws, "pip", { file: "TOOLS.md", previous: "stale", text: "- The kitchen speaker is called Oven." });
  assert.equal(readProfile(ws, "pip", "TOOLS.md"), "- The kitchen speaker is called Oven.");
  assert.throws(() => readProfile(ws, "pip", "SECRETS.md"), /Choose a bot profile file/, "an unlisted name");
  assert.throws(() => writeProfile(ws, "pip", { file: "../AGENTS.md", previous: "", text: "x" }), /Choose a bot profile file/);
  assert.throws(() => writeProfile(ws, "pip", { file: FILE, previous: readProfile(ws, "pip", FILE), text: "x".repeat(64 * 1024 + 1) }), /64 KiB/, "the size cap");

  const dir = botDir(ws, "pip");
  writeFileSync(join(dir, "elsewhere.md"), "outside");
  rmSync(join(dir, "TOOLS.md"));
  symlinkSync(join(dir, "elsewhere.md"), join(dir, "TOOLS.md"));
  assert.throws(() => readProfile(ws, "pip", "TOOLS.md"), /regular profile file/, "a symlink is refused");
  rmSync(join(dir, "TOOLS.md"));
  linkSync(join(dir, "elsewhere.md"), join(dir, "TOOLS.md"));
  assert.throws(() => readProfile(ws, "pip", "TOOLS.md"), /regular profile file/, "a hard link is refused");
  assert.throws(() => writeProfile(ws, "pip", { file: "TOOLS.md", text: "x" }), /regular profile file/);
  rmSync(join(dir, "TOOLS.md"));
  writeFileSync(join(dir, FILE), "x".repeat(64 * 1024 + 1));
  assert.throws(() => readProfile(ws, "pip", FILE), /64 KiB/, "an oversized file is refused");
  assert.throws(() => writeProfile(ws, "pip", { file: FILE, text: "x" }), /64 KiB/);
});

test("normal turns carry TOOLS.md and PROACTIVE_PREFERENCES.md as live parts; an app's save names the text it replaces", (t) => {
  const { ws } = setup(t);
  writeProfile(ws, "pip", { file: "TOOLS.md", previous: "", text: "- The hallway camera is Porch." });
  writeProfile(ws, "pip", { file: FILE, previous: readProfile(ws, "pip", FILE), text: setSection(DEFAULT_PREFERENCES, "Never tell me about", "- Newsletters") });
  // Continuity 5 (§5.3): TOOLS.md and PROACTIVE_PREFERENCES.md live in cache-warm live parts, not profileContext().
  const context = profileContext(ws, "pip");
  assert.doesNotMatch(context, /TOOLS\.md/);
  assert.doesNotMatch(context, /PROACTIVE_PREFERENCES\.md/);
  const live = buildPersonalContext(ws, ws.bot("pip"), { ownerOnly: true });
  assert.match(live.parts.tools ?? "", /Porch/);
  assert.match(live.parts.preferences ?? "", /Newsletters/);
  assert.equal(buildPersonalContext(ws, ws.bot("pip"), { ownerOnly: true, continuityParts: "off" }).parts.preferences, "");

  const view = botProfileView(ws, "pip");
  assert.deepEqual(view.files.map((f) => f.file), profileFiles);
  assert.ok(view.files.every((f) => f.purpose));
  const tools = view.files.find((f) => f.file === "TOOLS.md");
  writeProfile(ws, "pip", { file: "TOOLS.md", previous: tools.text, text: "- Someone else's edit." });
  assert.throws(() => setBotProfileFile(ws, "pip", "TOOLS.md", tools.text, "- Mine."), /changed since you opened it/, "a stale save is refused in plain words");
  assert.equal(readProfile(ws, "pip", "TOOLS.md"), "- Someone else's edit.", "and the other edit is kept");
  assert.equal(setBotProfileFile(ws, "pip", "TOOLS.md", "- Someone else's edit.", "- Mine.").text, "- Mine.");
});

test("a new bot starts with the default file: its sections in order, under 40 lines", (t) => {
  const { ws } = setup(t);
  const id = ws.addBot({ name: "Wren", role: "Helper", instructions: "Help." });
  const text = readProfile(ws, id, FILE);
  assert.equal(text, DEFAULT_PREFERENCES);
  assert.ok(text.split("\n").length <= 40);
  const headings = [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, SECTIONS);
  assert.deepEqual(SECTIONS, ["Tell me about", "Never tell me about", "Verification bar for alerts", "Validate pending records before surfacing", "No repeat confirmations", "When", "How"]);
});

test("the old rules string moves under Tell me about word for word, once, and merges into a file that has text", (t) => {
  const rules = "Anything from my manager, the same day.\n  Bills over $200 — and *only* those.";
  const own = DEFAULT_PREFERENCES.replace("## When\n", "## When\n- Weekdays only.\n");
  const { ws } = setup(t, {
    before: (dir) => {
      mkdirSync(join(dir, "files", "pip"), { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "files", "pip", FILE), own);
      const bot = (instructions, on) => ({ enabled: on, setUp: on, every: 30, sweepHours: 3, maxPerDay: 6, deliver: "chat", watch: ["runs"], instructions, people: on ? { owner: { on: true } } : {} });
      writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots: starterBots, chats: [], runs: [], settings: { autoSummarize: 0, proactive: { enabled: true, bots: { pip: bot(rules, true), scout: bot("Be brief.", false) } } } }));
    },
  });
  const after = readProfile(ws, "pip", FILE);
  assert.ok(after.includes(rules), "the string survives byte for byte");
  assert.equal(sectionText(after, "Tell me about"), rules.trim());
  for (const section of ["Never tell me about", "Verification bar for alerts", "When", "How"]) assert.equal(sectionText(after, section), sectionText(own, section), section + " is unchanged");
  assert.equal(ws.proactive.config("pip").instructions, "", "the string is emptied once the file holds it");
  assert.equal(sectionText(readProfile(ws, "scout", FILE), "Tell me about"), "Be brief.", "a bot with no file gets the default with its rules");
  assert.equal(mergeTellMe(after, rules), after, "a second run changes nothing");
  ws.proactive.movePreferences();
  assert.equal(readProfile(ws, "pip", FILE), after);
});

test("startup removes the factory evidence restriction, not personal verification rules or silences", (t) => {
  const old = DEFAULT_PREFERENCES.replace("## Verification bar for alerts\n", "## Verification bar for alerts\n- Alert only on facts checked at their source (the calendar, the inbox, the account), never on a guess or an earlier reply.\n- Say where each fact came from.\n");
  const own = setSection(DEFAULT_PREFERENCES, "Never tell me about", "- Storm photos");
  const customized = setSection(own, "Verification bar for alerts", "- Ask for two witnesses for meteor sightings.");
  const { ws } = setup(t, { before(dir) {
    for (const [id, data] of [["pip", setSection(old, "Never tell me about", "- Storm photos")], ["scout", customized]]) {
      mkdirSync(join(dir, "files", id), { recursive: true });
      writeFileSync(join(dir, "files", id, FILE), data);
    }
  } });
  assert.equal(readProfile(ws, "pip", FILE), own);
  assert.equal(readProfile(ws, "scout", FILE), customized);
});

test("an older phone that sends `instructions` writes Tell me about, and reads it back as the field", (t) => {
  const { ws } = setup(t);
  const before = readProfile(ws, "pip", FILE);
  ws.proactive.setBot("pip", { instructions: "Only bills over $200." });
  const after = readProfile(ws, "pip", FILE);
  assert.equal(sectionText(after, "Tell me about"), "Only bills over $200.");
  assert.equal(sectionText(after, "How"), sectionText(before || DEFAULT_PREFERENCES, "How"), "the rest of the file is kept");
  assert.equal(ws.proactive.view("pip").instructions, "Only bills over $200.");
  assert.equal(ws.proactive.config("pip").instructions, "", "nothing is kept beside the file");
  ws.proactive.setBot("pip", { every: 60 });
  assert.equal(readProfile(ws, "pip", FILE), after, "a patch without the field leaves the file alone");
});

test("every check is given the file, and an alert on the never list is dropped, logged and keeps the day's count", async (t) => {
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip", { maxPerDay: 3 });
  writeProfile(ws, "pip", { file: FILE, previous: readProfile(ws, "pip", FILE), text: setSection(DEFAULT_PREFERENCES, "Never tell me about", "- Bills routine\n- the weather") });
  failedRun(ws, "bad", "Bills");
  seen.reply = proposal("Your Bills routine is failing.");
  await tick(ws, "pip");
  assert.match(seen.prompts[0], /<proactive_preferences>[\s\S]*Bills routine[\s\S]*<\/proactive_preferences>/, "the check's prompt carries the file");
  assert.equal(seen.prompts.length, 1, "a term match needs no model");
  const gate = ws.state.proactive.bots.pip.people.owner;
  assert.equal(gate.log[0].outcome, "silenced");
  assert.equal(gate.log[0].stage, "term");
  assert.equal(gate.log[0].matched, "Bills routine");
  assert.equal(gate.pings ?? 0, 0, "it uses none of the day's alerts");
  assert.ok(Object.keys(gate.seen).length > 0, "its signals count as handled");
  assert.ok(!ws.state.chats.some((c) => c.botId === "pip" && c.messages?.some((m) => m.role === "assistant" && /Bills routine is failing/.test(m.text ?? ""))), "nothing was delivered");
  await tick(ws, "pip");
  assert.equal(seen.prompts.length, 1, "it doesn't wake the check again on every tick");
});

test("the model check drops a near miss, and an error or an unreadable answer drops it too", async (t) => {
  const items = ["newsletters"];
  const alert = { title: "The Weekly Digest arrived", why: "It has three new essays.", next: "Read it tonight." };
  assert.equal(termMatch(items, alert), null, "no term match: the model decides");
  assert.equal(termMatch(["bills"], { title: "Your BILLS are due" }), "bills", "case-insensitive");
  assert.equal(termMatch(["bill"], { title: "Billing changed" }), null, "at word boundaries");
  assert.equal(termMatch(["bills"], { title: "New mail", alternative: { label: "Review bills" } }), "bills");
  assert.deepEqual(silenceAnswer("Yes 1", items), { silence: true, item: "newsletters" });
  assert.deepEqual(silenceAnswer("no.", items), { silence: false });
  assert.equal(silenceAnswer("I think so", items), null);

  const { ws } = setup(t);
  writeProfile(ws, "pip", { file: FILE, previous: readProfile(ws, "pip", FILE), text: setSection(DEFAULT_PREFERENCES, "Never tell me about", "- newsletters") });
  ws.proactive.askSilence = async () => "yes 1";
  assert.deepEqual(await ws.proactive.silence("pip", alert), { stage: "model", item: "newsletters" });
  ws.proactive.askSilence = async () => "no";
  assert.equal(await ws.proactive.silence("pip", alert), null);
  ws.proactive.askSilence = async () => "maybe";
  assert.equal((await ws.proactive.silence("pip", alert)).stage, "error", "an unreadable answer fails closed");
  ws.proactive.askSilence = async () => { throw new Error("offline"); };
  assert.deepEqual(await ws.proactive.silence("pip", alert), { stage: "error", error: "offline" }, "an error fails closed");
  let asked = 0;
  ws.proactive.askSilence = async () => (asked++, "no");
  writeProfile(ws, "pip", { file: FILE, previous: readProfile(ws, "pip", FILE), text: DEFAULT_PREFERENCES });
  assert.deepEqual(neverItems(readProfile(ws, "pip", FILE)), []);
  assert.equal(await ws.proactive.silence("pip", alert), null);
  assert.equal(asked, 0, "an empty never list makes no model call");
});

test("the final never-list check is metered as verification and stops at the upkeep cap", async t => {
  const { ws } = setup(t);
  on(ws, "pip");
  delete ws.upkeep.runPassModel;
  ws.state.settings.upkeepModel = { provider: "claude", model: "claude-haiku-4.5" };
  ws.state.settings.upkeepLimit = .01;
  const sessions = [];
  ws.runnerFor = async () => ({ provider: { async openSession(options) {
    sessions.push(options);
    return { async send() { return { text: "no", usage: { model: "claude-haiku-4.5", inputTokens: 20000, outputTokens: 500 } }; }, async close() {} };
  } } });
  writeProfile(ws, "pip", { file: FILE, previous: readProfile(ws, "pip", FILE), text: setSection(DEFAULT_PREFERENCES, "Never tell me about", "- newsletters") });
  const draft = { title: "Private report needs attention", why: "Report is late.", next: "Review." };
  assert.equal(await ws.proactive.silence("pip", draft), null);
  assert.equal(ws.upkeep.isOverCap("pip"), true);
  assert.ok(await ws.proactive.silence("pip", draft), "an exhausted budget cannot approve a candidate");
  assert.equal(sessions.length, 1);
  assert.deepEqual(sessions[0].tools, []);
  assert.deepEqual(sessions[0].mcpServers, {});
  const records = ws.state.runs.filter(run => run.upkeep === "proactive-verification");
  assert.equal(records.length, 1);
  assert.doesNotMatch(JSON.stringify(records), /Private report|newsletters/);
});

test("a budget hold in the last rule check preserves the signal for a fresh decision", async t => {
  const { ws, seen } = setup(t);
  on(ws, "pip", { watch: ["runs"] });
  writeProfile(ws, "pip", { file: FILE, previous: readProfile(ws, "pip", FILE), text: setSection(DEFAULT_PREFERENCES, "Never tell me about", "- newsletters") });
  failedRun(ws, "report", "Report");
  seen.reply = proposal("Report failed.");
  ws.proactive.askSilence = async () => { throw Object.assign(new Error(), { code: "UPKEEP_CAP_REACHED" }); };
  await tick(ws, "pip");
  const gate = ws.proactive.gate("pip");
  assert.equal(gate.log[0].budgetReached, true);
  assert.equal(gate.log[0].outcome, "held");
  assert.equal(gate.seen["run:report"], undefined);
  assert.equal(ws.proactiveTraces("pip", {})[0].candidates[0].status, "held");
  ws.proactive.askSilence = async () => "no";
  await tick(ws, "pip");
  assert.equal(gate.log[0].outcome, "alerted");
});

test("a changed file while a check runs defers it, as a rules change did", async (t) => {
  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip");
  failedRun(ws, "bad", "Bills");
  seen.reply = (prompt) => {
    writeProfile(ws, "pip", { file: FILE, previous: readProfile(ws, "pip", FILE), text: setSection(DEFAULT_PREFERENCES, "How", "- One line only.") });
    return proposal("Bills routine is failing.")(prompt);
  };
  await tick(ws, "pip");
  const gate = ws.state.proactive.bots.pip.people.owner;
  assert.notEqual(gate.log[0].outcome, "alerted", "the check was deferred, not delivered");
  assert.equal(gate.pings ?? 0, 0);
});

test("standing rules change the file; a one-time dismissal never does", async (t) => {
  let text = DEFAULT_PREFERENCES;
  ({ text } = learnRule(text, "always", "the weekly newsletter"));
  assert.match(sectionText(text, "Tell me about"), /- the weekly newsletter/);
  const never = learnRule(text, "never", "Newsletter");
  assert.match(sectionText(never.text, "Never tell me about"), /- Newsletter/);
  assert.deepEqual(never.removed, ["the weekly newsletter"], "the conflicting entry leaves the other section");
  assert.doesNotMatch(sectionText(never.text, "Tell me about"), /newsletter/i);
  assert.equal(learnRule(never.text, "never", "newsletter").added, false, "said twice, kept once");

  const { ws, seen } = setup(t);
  ws.setPreferences({ proactive: { enabled: true } });
  on(ws, "pip");
  writeProfile(ws, "pip", { file: FILE, previous: "", text: DEFAULT_PREFERENCES });
  failedRun(ws, "bad", "Reports");
  seen.reply = proposal("Your Reports routine is failing.");
  await tick(ws, "pip");
  const before = readFileSync(join(botDir(ws, "pip"), FILE));
  const alert = ws.proactive.alerts("pip")[0];
  assert.ok(alert, "an alert was delivered");
  ws.proactive.feedback("pip", alert.runId, "owner", "down");
  ws.proactive.act("pip", alert.runId, "later");
  const chat = ws.state.chats.find((c) => c.messages?.some((m) => m.proactiveRunId === alert.runId));
  const index = chat.messages.findIndex((m) => m.proactiveRunId === alert.runId);
  ws.reactToMessage(chat.id, index, chat.messages[index].time, "👎");
  assert.deepEqual(readFileSync(join(botDir(ws, "pip"), FILE)), before, "the file is byte-identical after a thumbs-down, Not now and a reaction");

  const result = ws.proactive.learn("pip", "never", "Reports routine");
  assert.equal(result.added, true);
  assert.deepEqual(neverItems(readProfile(ws, "pip", FILE)), ["Reports routine"]);
});

test("the Hill Climber routes a proactive rule to PROACTIVE_PREFERENCES.md and budgets both new files", () => {
  assert.equal(BUDGET["TOOLS.md"], 40);
  assert.equal(BUDGET[FILE], 60);
  assert.equal(proactiveRule("Stop telling me about newsletters."), true);
  assert.equal(proactiveRule("Never notify me about failed backups"), true);
  assert.equal(proactiveRule("Run the tests before you commit."), false);
  const refused = unattendedWrite("AGENTS.md", "- Be brief.", "- Be brief.\n- Don't tell me about newsletters.", ["- Don't tell me about newsletters."]);
  assert.match(refused, /PROACTIVE_PREFERENCES\.md/, "a proactive rule in AGENTS.md is refused with a pointer");
  assert.equal(unattendedWrite("AGENTS.md", "- Be brief.", "- Be brief.\n- Run tests first.", ["- Run tests first."]), null);
  const into = setSection(DEFAULT_PREFERENCES, "Never tell me about", "- newsletters");
  assert.equal(unattendedWrite(FILE, DEFAULT_PREFERENCES, into, ["- newsletters"]), null, "the right file takes it");
  assert.equal(unattendedWrite("TOOLS.md", "", "- The porch camera is Front.", ["- The porch camera is Front."]), null);
  assert.equal(crossFileDuplicate(FILE, ["- newsletters"], { "AGENTS.md": "- Newsletters", memory: "" })?.file, "AGENTS.md", "duplicates across the new files are caught");
  assert.equal(crossFileDuplicate("AGENTS.md", ["- Kitchen is Pantry"], { "TOOLS.md": "- kitchen is pantry" })?.file, "TOOLS.md");
});

test("personal starters carry the discretion rules, and name no way to reach the person and no tool", () => {
  for (const starter of STARTERS.filter((s) => ["chief-of-staff", "trip-planner", "inbox-helper", "home-manager", "money-manager"].includes(s.id))) {
    assert.match(starter.instructions, /Share only what the task needs/, starter.id);
    assert.match(starter.instructions, /say in plain words what you did/, starter.id);
    assert.match(starter.instructions, /check it against what is true now before you act/, starter.id);
  }
  const discretion = STARTERS.find((s) => s.id === "chief-of-staff").instructions.split(". ").slice(-3).join(". ");
  assert.doesNotMatch(discretion, /email|text me|call me|phone|slack|imessage|_\w+\(|tool/i);
});
