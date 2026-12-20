// Hill Climber (desktop/hill-climber.mjs): each bot's self-improvement on every harness. It records signals
// from the turn event, gates with no model, and runs a silent retro held to the unattended rules.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { PROFILE_ROUTING, readProfile, setBotProfileFile, writeProfile } from "../desktop/bot-profile-files.mjs";
import { fakeClient, tempDir, tick } from "./fake-copilot.mjs";
import { classify, crossFileDuplicate, errorClass, judge, learnedSkillText, patternKey, scrub, unattendedWrite } from "../desktop/hill-climber.mjs";

const DAY = 86_400_000;

function setup(t) {
  const ws = new Workspace(join(tempDir(t), "data"), fakeClient().client, () => {});
  const hc = ws.hillClimber;
  // No gate timers or model runs: each test calls the gate and the retro itself.
  hc.schedule = () => {};
  hc.runRetro = async () => {};
  return { ws, hc };
}

/** A finished turn as any harness leaves it: the person's message, then a run with normalized steps. */
function turn(ws, { bot = "pip", chat: chatId = "chat-1", text = "hello", steps = [], status = "Completed", detail = "", message = {}, run: extra = {}, flags = {}, proactiveCheck } = {}) {
  let chat = ws.state.chats.find((c) => c.id === chatId);
  if (!chat) {
    chat = { id: chatId, botId: bot, title: "t", time: 0, messages: [], ...flags };
    ws.state.chats.push(chat);
  }
  const run = { id: "run-" + Math.random().toString(36).slice(2), chatId, status, detail, steps, model: { model: "sonnet", provider: "claude", harness: "claude" }, ...extra };
  chat.messages.push({ role: "user", text, runId: run.id, time: Date.now(), ...message });
  ws.events.emit("turn", { chat, run, ...(proactiveCheck && { proactiveCheck }) });
  return run;
}
const signals = (hc, bot = "pip") => hc.signals(bot);

test("new and returning bots can run the owner's measured loop with Proactivity off", async t => {
  const { ws, hc } = setup(t);
  t.after(() => ws.stop());
  ws.setPreferences({ proactive: { enabled: false } });
  const added = ws.addBot({ name: "Wren", role: "Helper", instructions: "Help." });
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  for (const id of ["pip", added]) {
    const bot = ws.bot(id);
    for (const name of ["hill-climb-retro", "hill-climb-curate"]) {
      const skill = ws.integrations.skills().find(s => s.name === name);
      assert.equal(skill?.origin, "built-in");
      assert.ok(!ws.integrations.skillsFor(bot).disabled.includes(name));
    }
    const chat = ws.chat(ws.createChat(id));
    const sample = (failed = false) => turn(ws, { bot: id, chat: chat.id, text: failed ? "No, I told you to use metric units." : "Convert the units." });
    const task = { stopped: false };
    ws.active.set(chat.id, task);
    const tools = new Map(ws.sessionTools(bot, chat, sample(true), task).map(tool => [tool.name, tool]));
    const call = async (name, args = {}) => JSON.parse(await tools.get(name).handler(args));
    assert.equal((await call("hill_settings")).id, id);
    assert.ok((await call("hill_pending")).patterns.length);
    assert.match(JSON.stringify(await call("hill_digest", { chatId: chat.id })), /metric/);
    for (let i = 1; i < 30; i++) sample();
    const file = "AGENTS.md";
    const original = readProfile(ws, id, file);
    for (const [index, expected] of ["revert", "keep"].entries()) {
      t.mock.timers.tick(DAY);
      const rule = index ? "Convert lengths to metres before rounding." : "Label length units.";
      const text = original + "\n" + rule;
      writeProfile(ws, id, { file, previous: original, text });
      const change = await call("hill_log", { target: file, change: rule, why: "Unit corrections", watch: "metric", undo: "Remove the added rule" });
      assert.equal((await call("hill_score")).changes[0].verdict, "wait");
      t.mock.timers.tick(DAY);
      for (let i = 0; i < 30; i++) sample(!index && i < 4);
      t.mock.timers.tick(DAY);
      const [score] = (await call("hill_score")).changes;
      assert.equal(score.verdict, expected, JSON.stringify(score));
      if (score.verdict === "revert") writeProfile(ws, id, { file, previous: text, text: original });
      assert.equal(readProfile(ws, id, file), index ? text : original);
      await call("hill_verdict", { id: change.id, verdict: index ? "kept" : "reverted" });
    }
    await call("hill_reviewed");
    assert.deepEqual((await call("hill_score")).changes, []);
    assert.equal(ws.state.settings.proactive.enabled, false);
    ws.active.delete(chat.id);
  }
});

for (const [disabled, hostOn, on] of [["computer", false, true], ["bot", true, false], ["both", false, false]]) {
  test(`private owner tools and skills remain usable with Proactivity off and automatic learning off for ${disabled}`, async (t) => {
    const { ws, hc } = setup(t);
    t.after(() => ws.stop());
    // An existing rule would wake the gate if the manual tools re-enabled it.
    turn(ws, { text: "From now on, always give times in Central." });
    assert.equal(hc.gate("pip")?.mode, "quick");
    ws.setPreferences({ proactive: { enabled: false }, selfImprovement: hostOn });
    const added = ws.addBot({ name: "Wren", role: "Helper", instructions: "Help." });
    const schedule = t.mock.method(hc, "schedule");
    for (const id of ["pip", added]) {
      if (!on) hc.set(id, { on: false });
      const bot = ws.bot(id);
      for (const name of ["hill-climb-retro", "hill-climb-curate"]) {
        assert.equal(ws.integrations.skills().find(s => s.name === name)?.origin, "built-in");
        assert.ok(!ws.integrations.skillsFor(bot).disabled.includes(name) && readSkill(ws, id, name), name);
      }
      const chat = ws.chat(ws.createChat(id));
      const task = { stopped: false };
      ws.active.set(chat.id, task);
      const before = signals(hc, id);
      const turns = hc.state(id).turns;
      const profile = readProfile(ws, id, "AGENTS.md");
      const run = turn(ws, { bot: id, chat: chat.id, text: "No, use metric units.",
        steps: [{ name: "convert", status: "Failed", output: "Missing unit" }] });
      const hill = ws.sessionTools(bot, chat, run, task).filter(tool => tool.name.startsWith("hill_"));
      assert.equal(hill.length, 7, id);
      const tools = new Map(hill.map(tool => [tool.name, tool]));
      const call = async (name, args = {}) => JSON.parse(await tools.get(name).handler(args));
      const settings = await call("hill_settings");
      assert.deepEqual([settings.id, settings.hostOn, settings.on], [id, hostOn, on]);
      assert.equal((await call("hill_pending")).patterns.length, id === "pip" ? 1 : 0);
      assert.match((await call("hill_digest", { chatId: chat.id })).digest, /metric units/);
      const change = await call("hill_log", { target: "AGENTS.md", change: "Label the units", why: "Manual review" });
      assert.equal((await call("hill_score")).changes[0].id, change.id);
      await call("hill_verdict", { id: change.id, verdict: "reverted" });
      assert.deepEqual((await call("hill_score")).changes, []);
      assert.equal(hc.gate(id), null);
      await call("hill_reviewed");
      assert.deepEqual((await call("hill_pending")).patterns, []);
      assert.deepEqual(await call("hill_settings"), settings);
      ws.active.delete(chat.id);
      turn(ws, { bot: id, chat: chat.id, text: "From now on, always use metric units." });
      assert.deepEqual(signals(hc, id), before);
      assert.deepEqual(hc.state(id).turns, turns);
      assert.equal(ws.state.settings.proactive.enabled, false);
      assert.equal(readProfile(ws, id, "AGENTS.md"), profile);
      assert.deepEqual(ws.board.list(id, "feed"), []);
    }
    assert.equal(schedule.mock.callCount(), 0);
  });
}

test("a private on-demand trial measures and restores a bad edit before keeping a better one without passive learning", async t => {
  const { ws, hc } = setup(t);
  t.after(() => ws.stop());
  ws.setPreferences({ selfImprovement: false, proactive: { enabled: false } });
  hc.set("pip", { on: false });
  const chat = ws.chat(ws.createChat("pip"));
  const task = { stopped: false };
  ws.active.set(chat.id, task);
  const run = turn(ws, { chat: chat.id, text: "Shorten the unit rules to 25 bytes, keeping both units." });
  for (const unattended of [{ proactive: true }, { scheduleId: "job" }, { taskId: "test" }, { upkeep: true }]) {
    assert.deepEqual(hc.tools(ws.bot("pip"), chat, { ...run, ...unattended }, task), []);
  }
  assert.deepEqual(hc.tools(ws.bot("pip"), chat, run, { ...task, author: { memberId: "member" } }), []);
  assert.deepEqual(hc.tools(ws.bot("pip"), chat, run, task, { retro: { job: {} }, live: () => true }), []);
  const tools = new Map(ws.sessionTools(ws.bot("pip"), chat, run, task).map(tool => [tool.name, tool]));
  const call = async (name, args) => JSON.parse(await tools.get(name).handler(args));
  const file = "AGENTS.md";
  const read = () => readProfile(ws, "pip", file);
  const edit = text => writeProfile(ws, "pip", { file, previous: read(), text });
  const measure = () => ({ bytes: Buffer.byteLength(read()), units: ["kg", "cm"].filter(unit => read().includes(unit)).length });
  edit("Use kg for mass. Always use cm for length.");
  const original = read();
  const baseline = measure();
  assert.ok(baseline.bytes > 25);
  for (const text of ["Use kg.", "Use kg and cm."]) {
    assert.equal(read(), original);
    edit(text);
    const { id } = await call("hill_log", { target: file, change: text, why: JSON.stringify(baseline), undo: original });
    const [score] = (await call("hill_score")).changes;
    assert.equal(score.verdict, "wait");
    const result = measure();
    const keep = result.bytes <= 25 && result.units === baseline.units;
    if (!keep) edit(original);
    await call("hill_verdict", { id, verdict: keep ? "kept" : "reverted", note: JSON.stringify({ baseline, result }) });
    if (keep) break;
  }
  assert.deepEqual(hc.ledger("pip").map(c => c.verdict), ["reverted", "kept"]);
  assert.deepEqual(measure(), { bytes: 14, units: 2 });
  assert.equal(await hc.retro("pip", { mode: "full", reasons: ["queued before switch-off"] }), null);
  assert.equal(hc.state("pip").lastRetro, undefined);
  assert.equal(hc.timers.size, 0);
  assert.equal(hc.enabled("pip"), false);
  assert.deepEqual(signals(hc), []);
  assert.deepEqual(ws.state.board, []);
  ws.active.delete(chat.id);
  await assert.rejects(call("hill_pending"), /no longer active/);
});

test("a claude-harness turn records the owner's correction and a failed tool, scrubbed, with pattern keys", (t) => {
  const { ws, hc } = setup(t);
  turn(ws, {
    text: "No, I told you to use Central time. My token=ghp_abcdefghijklmnopqrstuvwxyz123456",
    steps: [
      { name: "gmail_send", status: "Failed", output: "401 Unauthorized for /users/42/messages (request 9f8e7d6c5b4a)" },
      { name: "read_file", status: "Done", output: "ok" },
    ],
  });
  const [said, failed] = signals(hc);
  assert.equal(said.kind, "correction");
  assert.doesNotMatch(said.text, /ghp_/, "a credential never reaches disk");
  assert.equal(failed.kind, "tool_failure");
  assert.equal(failed.tool, "gmail_send");
  assert.equal(failed.key, "tool:gmail_send:unauthorized-for-path-request-id");
  assert.equal(statSync(join(ws.dir, "hill-climber", "pip", "signals.jsonl")).mode & 0o777, 0o600);
  assert.deepEqual(Object.values(hc.state("pip").turns), [1], "the owner's turn is counted, with no text");
});

test("bot-written turns teach nothing, a member's words teach nothing, and the bot's own retro records nothing", (t) => {
  const { ws, hc } = setup(t);
  const rule = "From now on always use Central time";
  const fail = [{ name: "web_fetch", status: "Failed", output: "403 Forbidden" }];
  turn(ws, { chat: "helper", text: rule, flags: { helper: true }, steps: fail });
  turn(ws, { chat: "routine", text: rule, run: { scheduleId: "s1" } });
  turn(ws, { chat: "panel", text: rule, run: { panelId: "p1" } });
  turn(ws, { chat: "proactive", text: rule, run: { proactive: true }, proactiveCheck: { person: "owner" } });
  turn(ws, { chat: "task", text: rule, run: { taskId: "t1" } });
  turn(ws, { chat: "temp", text: rule, flags: { temporary: true }, steps: fail });
  turn(ws, { chat: "team", text: rule, message: { from: { kind: "bot", botId: "scout" } } });
  turn(ws, { chat: "member", text: rule, message: { author: { memberId: "m_1", name: "Sam" } } });
  turn(ws, { chat: "own", text: rule, run: { hillClimber: true }, steps: fail });
  assert.deepEqual(signals(hc).filter((s) => s.kind !== "tool_failure"), [], "no correction or rule from any of them");
  assert.equal(hc.state("pip").turns, undefined, "none counts as the owner's turn");
  // A routine's tool failure still counts; a helper's, a temporary chat's and its own retro's do not.
  turn(ws, { chat: "routine", text: "check", run: { scheduleId: "s1" }, steps: fail });
  assert.deepEqual(signals(hc).map((s) => s.chat), ["routine"]);
});

test("self-improvement off, for the bot or the computer, records nothing", (t) => {
  const { ws, hc } = setup(t);
  hc.set("pip", { on: false });
  turn(ws, { text: "No, wrong again" });
  ws.state.settings.selfImprovement = false;
  hc.set("pip", { on: true });
  turn(ws, { text: "No, wrong again" });
  assert.equal(signals(hc).length, 0);
  ws.state.settings.selfImprovement = true;
  turn(ws, { text: "No, wrong again" });
  assert.equal(signals(hc).length, 1);
});

test("pattern keys cluster: the same failure with other paths, ids and numbers is one pattern", () => {
  const a = patternKey({ kind: "tool_failure", tool: "bash", error: "ENOENT: no such file /home/a/x.txt (pid 123)" });
  const b = patternKey({ kind: "tool_failure", tool: "bash", error: "ENOENT: no such file /tmp/b/y.json (pid 98765)" });
  assert.equal(a, b);
  assert.notEqual(a, patternKey({ kind: "tool_failure", tool: "bash", error: "permission denied" }));
  assert.equal(errorClass('fetch "https://x.test/a?b=1" failed after 3 retries'), "fetch-url-failed-after-retries");
  assert.equal(patternKey({ kind: "correction", text: "No, use Central time!" }), patternKey({ kind: "correction", text: "no — use central time" }));
  assert.equal(classify("No problem, thanks"), null);
  assert.equal(classify("That’s not what I asked"), "correction", "typographic apostrophes are folded");
  assert.equal(classify("From now on, give me times in Central"), "preference");
  assert.match(scrub("password: hunter2hunter2 and Authorization: Bearer abcdefghijkl"), /password \[redacted\].*Authorization \[redacted\]/);
  assert.equal(scrub("Maintains skill-marketplace, skills-catalog-v1, and npm-run-typecheck."), "Maintains skill-marketplace, skills-catalog-v1, and npm-run-typecheck.");
  assert.equal(scrub("sk-ant-api03-abcdefghijkl1234 and ghp_abcdefghijkl1234"), "[redacted] and [redacted]");
});

test("the gate wakes at 3 hits of a pattern across 2 chats within 30 days, not at 3 in one chat", (t) => {
  const { ws, hc } = setup(t);
  const fail = [{ name: "calendar_list", status: "Failed", output: "403 Forbidden" }];
  for (let i = 0; i < 3; i++) turn(ws, { chat: "one", text: "ok", steps: fail });
  assert.equal(hc.gate("pip"), null, "three times in one chat is one conversation's trouble");
  turn(ws, { chat: "two", text: "ok", steps: fail });
  const plan = hc.gate("pip");
  assert.equal(plan.mode, "full");
  assert.match(plan.reasons[0], /recurring: tool:calendar_list:forbidden/);
  // Older than 30 days does not count.
  const later = Date.now() + 31 * DAY;
  assert.equal(hc.gate("pip", later), null);
});

test("cooldown: one full retro per 6 hours and four a day; one quick capture per stated rule", async (t) => {
  const { ws, hc } = setup(t);
  const fail = [{ name: "x", status: "Failed", output: "boom" }];
  for (const chat of ["a", "b", "c"]) turn(ws, { chat, steps: fail });
  const now = Date.now();
  await hc.retro("pip", hc.gate("pip", now), now);
  // Nothing marked reviewed, so the pattern is still fresh: only the cooldown holds it back.
  assert.equal(hc.gate("pip", now + 60_000), null, "not again within 6 hours");
  assert.equal(hc.gate("pip", now + 7 * 3_600_000)?.mode, "full", "after 6 hours it may");
  // A stated rule gets one quick capture, never a second for the same message.
  hc.markReviewed("pip", Date.now());
  await tick(5);
  turn(ws, { chat: "d", text: "From now on, never use the Gmail API" });
  const quick = hc.gate("pip");
  assert.equal(quick.mode, "quick");
  await hc.retro("pip", quick);
  assert.equal(hc.gate("pip"), null);
});

test("a change with no baseline turns is judged after 30 turns on its watch pattern alone", (t) => {
  const none = { turns: 0, friction: 0, rate: null, watched: 0, watchedRate: null };
  assert.deepEqual(judge(none, { turns: 12, friction: 0, rate: 0, watched: 0, watchedRate: 0 }, /x/)[0], "wait");
  assert.equal(judge(none, { turns: 30, friction: 0, rate: 0, watched: 0, watchedRate: 0 }, /central/)[0], "keep");
  assert.equal(judge(none, { turns: 30, friction: 4, rate: 13.3, watched: 2, watchedRate: 6.7 }, /central/)[0], "revert");
  // End to end: a change logged before any turn was counted gets a verdict once 30 owner turns follow it.
  const { ws, hc } = setup(t);
  const change = hc.log("pip", { target: "AGENTS.md", change: "Give times in Central", why: "asked twice", watch: "central" }, Date.now() - 3 * DAY);
  const state = hc.state("pip");
  state.turns = { [new Date(Date.now() - DAY).toISOString().slice(0, 10)]: 30 };
  hc.saveState("pip", state);
  const [scored] = hc.score("pip");
  assert.equal(scored.id, change.id);
  assert.equal(scored.verdict, "keep");
  assert.equal(hc.gate("pip")?.mode, "full", "a ready verdict wakes a retro");
});

test("38 identical failures count as one unit of friction, not 38", (t) => {
  const { ws, hc } = setup(t);
  const fail = Array.from({ length: 38 }, () => ({ name: "web_fetch", status: "Failed", output: "429 Too Many Requests" }));
  turn(ws, { steps: fail });
  assert.equal(hc.pending("pip")[0].count, 38);
  const day = Date.now() - (Date.now() % DAY);
  const change = hc.log("pip", { target: "memory", change: "x", why: "y" }, day + DAY);
  const [scored] = hc.score("pip", { now: day + 3 * DAY });
  assert.equal(scored.id, change.id);
  assert.equal(scored.before.friction, 1);
});

test("the retro's unattended tools change only the bot's own memory and profile, within budget, and refuse shared targets", async (t) => {
  const { ws, hc } = setup(t);
  ws.board.post = (botId, item) => ({ id: "card", ...item });
  let tools;
  hc.runRetro = async (botId, plan) => {
    tools = Object.fromEntries(hc.tools(ws.bot(botId), null, null, null, { retro: plan, live: () => hc.running.has(botId) }).map((tool) => [tool.name, tool]));
    const call = (name, args) => JSON.parse(tools[name].handler(args));
    assert.throws(() => call("hill_log", { target: "skills/email-triage/SKILL.md", change: "x", why: "y" }), /hill_propose/);
    assert.throws(() => call("hill_log", { target: "skill:email-triage", change: "x", why: "y" }), /skill_write/);
    assert.throws(() => call("hill_log", { target: "wiki/people.md", change: "x", why: "y" }), /hill_propose/);
    assert.throws(() => call("profile_write", { file: "IDENTITY.md", previous: "", text: "x" }));
    assert.throws(() => call("profile_write", { file: "PERSONALITY.md", previous: "", text: "x" }));
    assert.throws(() => call("profile_write", { file: "AGENTS.md", previous: "", text: Array.from({ length: 61 }, (_, i) => "- rule " + i).join("\n") }), /budget/);
    call("profile_write", { file: "AGENTS.md", previous: "", text: "- Give times in Central\n" });
    call("hill_log", { target: "AGENTS.md", change: "- Give times in Central", why: "the person said so twice", undo: "remove the line" });
    assert.throws(() => call("profile_write", { file: "AGENTS.md", previous: "- Give times in Central\n", text: "- Something else\n" }), /still being watched/);
    assert.throws(() => call("memory_forget", { text: "the person's birthday" }), /hill_propose/);
    call("memory_save", { text: "Prefers Central time" });
    call("hill_log", { target: "memory", change: "Prefers Central time", why: "said so" });
    call("hill_propose", { title: "Add a calendar skill", body: "Twice the calendar tool failed the same way." });
    call("profile_write", { file: "USER.md", text: "- Prefer tables.\n" });
    call("hill_log", { target: "USER.md", change: "- Prefer tables.", why: "w" });
    assert.throws(() => call("skill_write", { name: "extra", description: "Use when x.", instructions: "y" }), /3 changes/);
  };
  const job = await hc.retro("pip", { mode: "full", reasons: ["test"], through: Date.now() });
  assert.equal(job.changes.length, 3);
  assert.equal(hc.state("pip").lastRetro.status, "done", "every assertion inside the retro held");
  assert.equal(job.proposals, 1);
  assert.throws(() => tools.hill_pending.handler({}), /no longer active/, "its tools end with it");
  assert.equal(readFileSync(join(ws.dir, "files", "pip", "AGENTS.md"), "utf8"), "- Give times in Central\n");
  assert.match(unattendedWrite("USER.md", "- The person's line\n", ""), /did not add/, "a line the person wrote is never removed unattended");
});

test("a retro that changed something posts one Feed item; one that changed nothing posts none", async (t) => {
  const { ws, hc } = setup(t);
  const posted = [];
  const post = ws.board.post.bind(ws.board);
  ws.board.post = (...args) => (posted.push(args[1]), post(...args));
  await hc.retro("pip", { mode: "full", reasons: ["test"], through: Date.now() });
  assert.equal(posted.length, 0);
  hc.runRetro = async (botId, plan) => {
    plan.job.changes.push(hc.log(botId, { target: "memory", change: "Prefers Central", why: "said so", undo: "memory_forget 'Central'" }));
  };
  await hc.retro("pip", { mode: "quick", reasons: ["rule"], signal: { t: 1, run: "r" }, through: Date.now() });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].kind, "feed");
  assert.match(posted[0].body, /Undo: memory_forget 'Central'/);
});

test("a retro has ordinary unattended tools alongside its learning tools, adds no chat and leaves no unread", async (t) => {
  let session;
  const fake = fakeClient(async (id, options, live) => {
    if (!id.startsWith("hill-")) return { data: { content: "ok" } };
    session = id;
    await live.tool("profile_write", { file: "AGENTS.md", text: "- Give times in Central\n" });
    await live.tool("hill_log", { target: "AGENTS.md", change: "Give times in Central", why: "said twice", watch: "central", undo: "remove the line" });
    await live.tool("hill_reviewed", {});
    return { data: { content: "Added one line." } };
  });
  const ws = new Workspace(join(tempDir(t), "data"), fake.client, () => {});
  const chats = ws.state.chats.length;
  ws.setBotToolPolicy("pip", "wiki_search", "off", { scope: "tool" });
  const job = await ws.hillClimber.retro("pip", { mode: "full", reasons: ["test"], through: Date.now() });
  assert.ok(session, "the retro opened its own session");
  assert.ok(job.promoteId, "a profile can be created without a read or previous");
  assert.equal(readProfile(ws, "pip", "AGENTS.md"), "- Give times in Central\n");
  const config = fake.log.configs.get(session);
  const tools = (config.tools?.definitions ?? config.tools ?? []).map((tool) => tool.name).sort();
  for (const name of ["hill_digest", "hill_log", "hill_pending", "hill_propose", "hill_reviewed", "hill_score", "hill_verdict", "memory_forget", "memory_read", "memory_save", "profile_read", "profile_write", "skill_list", "skill_read", "skill_remove", "skill_write", "memory_search", "note_list", "task_list"]) assert.ok(tools.includes(name), name);
  assert.equal(new Set(tools).size, tools.length);
  assert.ok(!tools.includes("wiki_search") && !tools.includes("hill_settings") && !tools.some((name) => name.startsWith("phone_")));
  assert.equal(ws.active.size, 0);
  assert.equal(job.changes.length, 1);
  assert.equal(ws.state.chats.length, chats, "no chat was made");
  assert.ok(!ws.state.chats.some((c) => c.unread));
  assert.ok(fake.log.deleted.includes(session) || fake.log.disconnected.includes(session), "the session is closed after");
  assert.equal(ws.board.list("pip", "feed").length, 1, "one Feed item for the change");
});

test("hill tools are offered in the owner's own turns only", async (t) => {
  const { ws } = setup(t);
  const id = ws.createChat("pip");
  await ws.send(id, "hi");
  await tick();
  const chat = ws.chat(id);
  const run = ws.state.runs.find((r) => r.chatId === id);
  const names = (c, r, task) => ws.hillClimber.tools(ws.bot("pip"), c, r, task).map((tool) => tool.name);
  const task = { stopped: false };
  assert.ok(names(chat, run, task).includes("hill_log"));
  assert.deepEqual(names({ ...chat, helper: true }, run, task), []);
  assert.deepEqual(names(chat, { ...run, panelId: "p" }, task), []);
  assert.deepEqual(names(chat, run, { ...task, author: { memberId: "m_1" } }), []);
});

test("the marketplace plugin's ledger and signals are brought in once, per bot", (t) => {
  const dir = join(tempDir(t), "data");
  const plugin = join(dir, ".botkins-plugin-data", "botkins-hill-climber-abc");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "signals.jsonl"), [
    { t: 1, bot: "pip", chat: "c", kind: "correction", text: "no, token=ghp_abcdefghijklmnop1234" },
    { t: 2, bot: "pip", chat: "c", kind: "session" },
    { t: 3, bot: "ghost", chat: "c", kind: "correction", text: "x" },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(plugin, "ledger.jsonl"), JSON.stringify({ id: "c1", at: new Date().toISOString(), bot: "pip", target: "memory", change: "x", why: "y" }) + "\n" + JSON.stringify({ at: new Date().toISOString(), of: "c1", verdict: "kept" }) + "\n");
  writeFileSync(join(plugin, "state.json"), JSON.stringify({ turns: { pip: { "2026-11-01": 4 } }, reviewed: { pip: 2 } }));
  const ws = new Workspace(dir, fakeClient().client, () => {});
  const hc = ws.hillClimber;
  assert.equal(hc.signals("pip").length, 1);
  assert.doesNotMatch(hc.signals("pip")[0].text, /ghp_/);
  assert.equal(hc.ledger("pip")[0].verdict, "kept");
  assert.equal(hc.state("pip").turns["2026-11-01"], 4);
  assert.equal(hc.importPlugin(), 0, "only once");
});

// ── Learned skills and the number of changes per review ──

/** Runs one retro whose body is `body(call, hc, job)`, with the retro's own tools. Resolves the job; throws what the body threw. */
async function withRetro(hc, ws, botId, body) {
  let failure;
  hc.runRetro = async (id, plan) => {
    const tools = Object.fromEntries(hc.tools(ws.bot(id), null, null, null, { retro: plan, live: () => hc.running.has(id) }).map((tool) => [tool.name, tool]));
    const call = (name, args = {}) => {
      if (!tools[name]) throw new Error("no tool " + name);
      return JSON.parse(tools[name].handler(args));
    };
    try {
      await body(call, plan.job, tools);
    } catch (error) {
      failure = error;
    }
  };
  const job = await hc.retro(botId, { mode: "full", reasons: ["test"], through: Date.now() });
  if (failure) throw failure;
  return job;
}
const skillDirs = (ws, botId) => ws.integrations.skillsFor(ws.bot(botId)).directories;
const readSkill = (ws, botId, name) => {
  for (const dir of skillDirs(ws, botId)) {
    try {
      return readFileSync(join(dir, name, "SKILL.md"), "utf8");
    } catch {}
  }
  return null;
};
const steps = "1. Check the calendar's zone.\n2. Convert to Central.\n3. Say the zone.\n\nCheck: the reply names Central.";

test("a retro's learned skill is in that bot's sessions only, and a template of the bot leaves it out", async (t) => {
  const { ws, hc } = setup(t);
  await withRetro(hc, ws, "pip", (call) => {
    const saved = call("skill_write", { name: "time-zones", description: "Use when giving a meeting time.", instructions: steps });
    assert.equal(saved.created, true);
    call("hill_log", { target: "skill:time-zones", change: "Added a time-zone skill", why: "corrected 3 times" });
    assert.ok(call("skill_list").skills.some((s) => s.name === "time-zones" && s.source === "learned"));
    assert.match(call("skill_read", { name: "time-zones" }).text, /Convert to Central/);
  });
  assert.match(readSkill(ws, "pip", "time-zones"), /^---\nname: time-zones\ndescription: "Use when giving a meeting time\."\n---\n\n1\. Check/);
  assert.equal(readSkill(ws, "scout", "time-zones"), null, "another bot never sees it");
  const [change] = hc.ledger("pip");
  assert.equal(change.scope, "own", "a learned skill is this bot's own");
  assert.equal(change.restore.remove, true);
  assert.equal(JSON.parse(ws.templates.exportText({ botId: "pip" }).text ?? JSON.stringify(ws.templates.exportText({ botId: "pip" }))).bundle, undefined, "a template carries no learned skill");
  assert.equal(ws.bot(ws.agents.duplicateBot("pip")).learnedSkills, undefined, "nor does a copy");
});

test("changing a shared or built-in skill makes a private version; protected skills, commands and odd text are refused", async (t) => {
  const { ws, hc } = setup(t);
  ws.integrations.saveSkill({ name: "email-triage", description: "Use when sorting mail.", instructions: "Shared steps." });
  ws.bot("pip").learning = { protectedSkills: ["daily-brief"] };
  await withRetro(hc, ws, "pip", (call) => {
    call("skill_write", { name: "email-triage", description: "Use when sorting mail.", instructions: "Pip's own steps." });
    for (const name of ["hill-climb-retro", "hill-climb-curate", "daily-brief", "use-botkins"]) assert.throws(() => call("skill_write", { name, description: "Use when x.", instructions: "y" }), /protected|command/, name);
    assert.throws(() => call("skill_write", { name: "x", description: "Use when x.", instructions: "---\nallowed-tools: bash\n---\nrun it" }), /header/);
    assert.throws(() => call("skill_write", { name: "x", description: "Sorts mail.", instructions: "y" }), /when to use/);
    assert.throws(() => call("skill_write", { name: "x", description: "Use when x.", instructions: Array.from({ length: 81 }, (_, i) => "line " + i).join("\n") }), /80 lines/);
    assert.throws(() => call("skill_write", { name: "x", description: "Use when x.", instructions: "y".repeat(9000) }), /8 KB/);
    assert.throws(() => call("skill_write", { name: "../etc", description: "Use when x.", instructions: "y" }), /lowercase/);
  });
  assert.match(readSkill(ws, "pip", "email-triage"), /Pip's own steps/);
  assert.match(readSkill(ws, "scout", "email-triage"), /Shared steps/, "the shared copy is unchanged for everyone else");
  assert.equal(learnedSkillText({ name: "k", description: "Use when k.", instructions: "token=ghp_abcdefghijklmnopqrstu" }).instructions.includes("ghp_"), false, "credentials are scrubbed");
});

test("reverting a learned skill's change puts it back: the previous text, or no skill", async (t) => {
  const { ws, hc } = setup(t);
  await withRetro(hc, ws, "pip", (call) => {
    call("skill_write", { name: "time-zones", description: "Use when giving a time.", instructions: "First version." });
    call("hill_log", { target: "skill:time-zones", change: "Added", why: "w" });
  });
  const first = hc.ledger("pip")[0];
  hc.decide("pip", first.id, "kept");
  await withRetro(hc, ws, "pip", (call) => {
    call("skill_write", { name: "time-zones", description: "Use when giving a time.", instructions: "Second version." });
    call("hill_log", { target: "skill:time-zones", change: "Rewrote", why: "w" });
  });
  const second = hc.ledger("pip").at(-1);
  assert.match(second.undo, /previous SKILL\.md/);
  await withRetro(hc, ws, "pip", (call) => call("hill_verdict", { id: second.id, verdict: "reverted" }));
  assert.match(readSkill(ws, "pip", "time-zones"), /First version/);
  // A skill that a change created goes when that change is reverted.
  await withRetro(hc, ws, "pip", (call) => {
    call("skill_write", { name: "fresh", description: "Use when fresh.", instructions: "x" });
    call("hill_log", { target: "skill:fresh", change: "Added", why: "w" });
  });
  await withRetro(hc, ws, "pip", (call) => call("hill_verdict", { id: hc.ledger("pip").at(-1).id, verdict: "reverted" }));
  assert.equal(readSkill(ws, "pip", "fresh"), null);
});

test("skill_remove takes away only a learned skill that a logged change of this bot created", async (t) => {
  const { ws, hc } = setup(t);
  ws.integrations.saveLearnedSkill(ws.bot("pip"), { name: "by-hand", description: "Use when x.", instructions: "y" });
  await withRetro(hc, ws, "pip", (call) => {
    assert.throws(() => call("skill_remove", { name: "by-hand" }), /created/);
    assert.throws(() => call("skill_remove", { name: "care-log" }), /created/, "never a built-in");
  });
  assert.ok(readSkill(ws, "pip", "by-hand"));
});

test("a kept learned skill for a pattern other bots share is offered to the person once, and shared only on their yes", async (t) => {
  const { ws, hc } = setup(t);
  const fail = [{ name: "calendar_list", status: "Failed", output: "403 Forbidden" }];
  turn(ws, { bot: "pip", chat: "p1", steps: fail });
  turn(ws, { bot: "scout", chat: "s1", steps: fail });
  const pattern = hc.signals("pip")[0].key;
  await withRetro(hc, ws, "pip", (call) => {
    call("skill_write", { name: "calendar-auth", description: "Use when the calendar answers 403.", instructions: "Sign in again, then retry once." });
    call("hill_log", { target: "skill:calendar-auth", change: "Added", why: "w", pattern });
  });
  const id = hc.ledger("pip")[0].id;
  await withRetro(hc, ws, "pip", (call) => call("hill_verdict", { id, verdict: "kept" }));
  const ideas = ws.state.board.filter((i) => i.botId === "pip" && i.kind === "idea" && i.promote);
  assert.equal(ideas.length, 1);
  assert.equal(ws.integrations.skills().some((s) => s.name === "calendar-auth"), false, "nothing is shared unattended");
  ws.board.act(ideas[0].id, "yes", undefined, "owner");
  assert.equal(ws.integrations.skills().find((s) => s.name === "calendar-auth")?.origin, "botkins");
});

test("changes per review: the bot's number, else the computer's, else 3; only 1 to 10 is taken", (t) => {
  const { ws, hc } = setup(t);
  assert.deepEqual(hc.maxChanges("pip"), { value: 3, source: "default" });
  ws.setPreferences({ selfImprovementMaxChanges: 5 });
  assert.deepEqual(hc.maxChanges("pip"), { value: 5, source: "computer" });
  hc.set("pip", { maxChanges: 2 });
  assert.deepEqual(hc.maxChanges("pip"), { value: 2, source: "bot" });
  assert.equal(hc.maxChanges("scout").value, 5);
  for (const bad of [0, 11, 2.5, "4", -1]) {
    assert.throws(() => hc.set("pip", { maxChanges: bad }), /1 to 10/, String(bad));
    assert.throws(() => ws.setPreferences({ selfImprovementMaxChanges: bad }), /1 to 10/, String(bad));
  }
  assert.equal(hc.maxChanges("pip").value, 2, "a refused value changes nothing");
  hc.set("pip", { maxChanges: null });
  assert.equal(hc.maxChanges("pip").value, 5);
});

test("a review holds to its bot's number: with 1, a second profile file can't be written, and it proposes at most 1 thing", async (t) => {
  const { ws, hc } = setup(t);
  ws.board.post = (botId, item) => ({ id: "card", ...item });
  hc.set("pip", { maxChanges: 1 });
  let prompt;
  const job = await withRetro(hc, ws, "pip", (call, job) => {
    prompt = hc.retroInstructions(ws.bot("pip"), { mode: "full", job });
    call("profile_write", { file: "AGENTS.md", previous: "", text: "- One\n" });
    call("hill_log", { target: "AGENTS.md", change: "- One", why: "w" });
    assert.throws(() => call("profile_write", { file: "USER.md", previous: "", text: "- Two\n" }), /1 change/);
    call("hill_propose", { title: "a", body: "b" });
    assert.throws(() => call("hill_propose", { title: "c", body: "d" }), /at most 1 thing/);
  });
  assert.equal(job.limit, 1);
  assert.match(prompt, /At most 1 change\b/);
});

test("hill_settings is the owner's turn's alone: never in a retro, a helper's, a routine's or a member's turn", async (t) => {
  const { ws, hc } = setup(t);
  const id = ws.createChat("pip");
  await ws.send(id, "hi");
  await tick();
  const chat = ws.chat(id);
  const run = ws.state.runs.find((r) => r.chatId === id);
  const tools = (c, r, task) => hc.tools(ws.bot("pip"), c, r, task);
  const has = (list) => list.some((tool) => tool.name === "hill_settings");
  const task = { stopped: false };
  const own = tools(chat, run, task);
  assert.ok(has(own));
  assert.ok(!has(tools({ ...chat, helper: true }, run, task)));
  assert.ok(!has(tools({ ...chat, subagent: true }, run, task)));
  assert.ok(!has(tools(chat, { ...run, scheduleId: "s" }, task)));
  assert.ok(!has(tools(chat, { ...run, panelId: "p" }, task)));
  assert.ok(!has(tools(chat, { ...run, proactive: true }, task)));
  assert.ok(!has(tools(chat, run, { ...task, author: { memberId: "m_1" } })));
  await withRetro(hc, ws, "pip", (call, job, retroTools) => assert.ok(!("hill_settings" in retroTools)));
  // In the owner's turn it changes this bot, or another one by name, and answers what is in force.
  ws.active.set(id, task);
  const settings = own.find((tool) => tool.name === "hill_settings");
  assert.equal(JSON.parse(settings.handler({ maxChanges: 4 })).maxChanges, 4);
  assert.equal(JSON.parse(settings.handler({ bot: "Scout", maxChanges: 6 })).maxChanges, 6);
  assert.equal(hc.maxChanges("scout").value, 6);
  assert.throws(() => settings.handler({ maxChanges: 12 }), /1 to 10/);
  ws.active.delete(id);
});

test("unattended retros refuse cross-file duplicates across memory, AGENTS.md and USER.md and skip already-remembered lines without spending budget", async (t) => {
  const { ws, hc } = setup(t);
  ws.memory.save("pip", "Merge verified PRs without waiting to be told");
  hc.set("pip", { maxChanges: 1 });
  assert.deepEqual(crossFileDuplicate("USER.md", ["- Merge verified PRs without waiting to be told"], { memory: ws.memory.read("pip") }), {
    file: "memory",
    line: "merge verified prs without waiting to be told",
  });
  await withRetro(hc, ws, "pip", (call, job) => {
    // Re-saving an existing memory line is a no-op and does not consume the 1-change budget.
    const dupMem = call("memory_save", { text: "Merge verified PRs without waiting to be told" });
    assert.equal(dupMem.note, "Already remembered.");
    assert.equal(job.counted.size, 0);
    // Copying that memory line into USER.md or AGENTS.md is refused.
    assert.throws(
      () => call("profile_write", { file: "USER.md", previous: "", text: "- Merge verified PRs without waiting to be told\n" }),
      /already stored in memory/i,
    );
    assert.throws(
      () => call("profile_write", { file: "AGENTS.md", previous: "", text: "- Merge verified PRs without waiting to be told\n" }),
      /already stored in memory/i,
    );
    // Writing a distinct communication preference to USER.md still works within the 1-change budget.
    call("profile_write", { file: "USER.md", previous: "", text: "- Keep replies under 100 words\n" });
    call("hill_log", { target: "USER.md", change: "Keep replies under 100 words", why: "stated rule" });
  });
  // In a subsequent retro, copying the USER.md directive into memory or AGENTS.md is also refused.
  hc.decide("pip", hc.ledger("pip")[0].id, "kept");
  await withRetro(hc, ws, "pip", (call) => {
    assert.throws(() => call("memory_save", { text: "Keep replies under 100 words" }), /already stored in USER\.md/i);
    assert.throws(
      () => call("profile_write", { file: "AGENTS.md", previous: "", text: "- Keep replies under 100 words\n" }),
      /already stored in USER\.md/i,
    );
  });
});

// Exercise the actual background session, including its tool adapter, deferred ledger and Upkeep promotion.
function profileRetro(t, body) {
  const fake = fakeClient(async (id, _options, live) => {
    if (id.startsWith("hill-")) await body(async (name, args) => JSON.parse(await live.tool(name, args)));
    return { data: { content: "Done." } };
  });
  const ws = new Workspace(join(tempDir(t), "data"), fake.client, () => {});
  t.after(() => ws.stop());
  const hc = ws.hillClimber;
  const dir = join(ws.dir, "files", "pip");
  mkdirSync(dir, { recursive: true });
  const run = async (mode = "full") => {
    const through = Date.now();
    const signal = { t: through, run: "r1", chat: "c1", text: "Always verify units." };
    const job = await hc.retro("pip", { mode, reasons: ["test"], through, signal });
    const { status, error } = hc.state("pip").lastRetro;
    assert.equal(status, "done", error);
    return job;
  };
  return { ws, hc, path: join(dir, "AGENTS.md"), run };
}

for (const [scenario, kept, legacy, mode] of [
  ["omit a kept line without reading", true, false, "full"],
  ["omit a kept line with matching previous", true, true, "quick"],
  ["restore an owner deletion", false, false, "quick"],
  ["restore an owner deletion with previous", false, true, "full"],
]) {
  test(`a retro cannot ${scenario} or log the rejected profile change`, async (t) => {
    const file = "AGENTS.md";
    const first = "- Check dates.\n";
    const next = "- Verify units.\n";
    const errors = [];
    const { ws, hc, path, run } = profileRetro(t, async (call) => {
      const proposal = { file, text: next };
      if (!kept) {
        const { text } = await call("profile_read", { file });
        writeFileSync(path, "");
        proposal.text = text + next;
      }
      if (legacy) proposal.previous = first;
      // A provider can continue after a tool refusal. A second tool call must not invent a success.
      await call("profile_write", proposal).catch(e => errors.push(e.message));
      await call("hill_log", { target: file, change: next, why: "test" }).catch(e => errors.push(e.message));
    });
    writeFileSync(path, first);
    if (kept) hc.decide("pip", hc.log("pip", { target: file, change: first, why: "test" }).id, "kept");
    const before = hc.ledgerRows("pip");
    const job = await run(mode);
    assert.equal(readFileSync(path, "utf8"), kept ? first : "");
    assert.deepEqual(hc.ledgerRows("pip"), before);
    assert.deepEqual(job.writes, []);
    assert.equal(job.counted.size, 0);
    assert.equal(job.promoteId, undefined);
    assert.deepEqual(ws.board.list("pip", "feed"), []);
    assert.match(errors[0], kept ? /remove/ : /restore/);
    assert.match(errors[1], /profile_write/);
  });
}

test("a refused retry leaves only the earlier, successful profile addition available to log", async (t) => {
  const file = "AGENTS.md";
  const owner = "- Check dates.\n";
  const added = "- Verify units.\n";
  const rejected = "- Use fractions.\n";
  const { hc, path, run } = profileRetro(t, async (call) => {
    const log = change => call("hill_log", { target: file, change, why: "test" });
    await call("profile_write", { file, text: owner + added });
    await assert.rejects(call("profile_write", { file, text: rejected }), /remove/);
    await assert.rejects(log(rejected), /profile_write/);
    await assert.rejects(log(owner), /profile_write/);
    await log("Verify units."); // Older callers omit the bullet.
  });
  writeFileSync(path, owner);
  assert.ok((await run()).promoteId);
  assert.equal(readFileSync(path, "utf8"), owner + added);
  assert.deepEqual(hc.ledger("pip").map(c => c.change), [added.trim()]);
});

function scoreForDates(hc) {
  const now = Date.now();
  hc.saveState("pip", { ...hc.state("pip"), turns: { [new Date(now - DAY).toISOString().slice(0, 10)]: 30 } });
  hc.append("pip", { t: now - DAY, kind: "correction", text: "Check dates." });
}

function scoredRevert(hc, target, change) {
  const trial = hc.log("pip", { target, change, watch: "dates", why: "test" }, Date.now() - 3 * DAY);
  scoreForDates(hc);
  return trial;
}

// Create the trial through the tool, not hc.log: the original addition is available only in the first review.
for (const [kind, owner, trial] of [
  ["whitespace", "- Preserve two spaces.", "- Preserve  two spaces."],
  ["indentation", "- Nested example.", "  - Nested example."],
  ["truncation", "- " + "x".repeat(598), "- " + "x".repeat(598) + " with a suffix"],
]) {
  test(`real retro undo preserves an owner line that collides after ${kind}`, async (t) => {
    const file = "AGENTS.md";
    const both = owner + "\n" + trial + "\n";
    let review;
    const { hc, path, run } = profileRetro(t, call => review(call));
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 3 * DAY });
    writeFileSync(path, owner + "\n");
    review = async (call) => {
      await call("profile_write", { file, text: both });
      const logged = await call("hill_log", { target: file, change: trial, why: "test", watch: "dates" });
      assert.equal(logged.profileIdentity, undefined, "the digest stays internal");
    };
    assert.ok((await run()).promoteId);
    t.mock.timers.tick(3 * DAY);
    scoreForDates(hc);
    const [change] = hc.score("pip");
    assert.equal(change.verdict, "revert");
    assert.equal(change.change, owner, "display text is still compact and scrubbed");
    const before = hc.ledgerRows("pip");
    assert.ok(!JSON.stringify(before).includes(trial), "never store the raw line as undo metadata");
    const verdict = { id: change.id, verdict: "reverted" };
    review = async (call) => {
      await assert.rejects(call("profile_write", { file, text: trial + "\n" }), /remove|undo/);
      await assert.rejects(call("hill_verdict", verdict), /undo/);
    };
    assert.equal((await run()).promoteId, undefined);
    assert.deepEqual(hc.ledgerRows("pip"), before, "a refused undo cannot close the trial");
    assert.equal(readFileSync(path, "utf8"), both);
    review = async (call) => {
      await call("profile_write", { file, text: owner + "\n" });
      await call("hill_verdict", verdict);
    };
    assert.ok((await run()).promoteId);
    assert.equal(readFileSync(path, "utf8"), owner + "\n");
    assert.equal(hc.ledger("pip")[0].verdict, "reverted");
    assert.equal(hc.view("pip").recent[0].profileIdentity, undefined);
    assert.equal(hc.gate("pip", Date.now() + DAY), null);
  });
}

test("a staged verdict checks the exact trial even when only its display label is absent or remains", async (t) => {
  const file = "AGENTS.md";
  const trial = "- Check  dates twice.";
  const owner = "- Verify units.\n";
  let review;
  const { hc, path, run } = profileRetro(t, call => review(call));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 3 * DAY });
  writeFileSync(path, owner);
  review = async (call) => {
    await call("profile_write", { file, text: owner + trial });
    await call("hill_log", { target: file, change: trial, why: "test", watch: "dates" });
  };
  assert.ok((await run()).promoteId);
  t.mock.timers.tick(3 * DAY);
  scoreForDates(hc);
  const [change] = hc.score("pip");
  const verdict = { id: change.id, verdict: "reverted" };
  review = async (call) => {
    await assert.rejects(call("profile_write", { file, text: trial }), /remove/);
    await assert.rejects(call("hill_verdict", verdict), /undo/);
  };
  assert.equal((await run()).promoteId, undefined);
  assert.equal(hc.ledgerRows("pip").length, 1);
  assert.equal(readFileSync(path, "utf8"), owner + trial);
  writeFileSync(path, owner + trial.replace("- ", "* "));
  review = async (call) => {
    await assert.rejects(call("profile_write", { file, text: owner }), /undo|remove/);
    await assert.rejects(call("hill_verdict", verdict), /undo/, "a changed bullet alone does not prove deletion");
  };
  assert.equal((await run()).promoteId, undefined);
  assert.equal(hc.ledgerRows("pip").length, 1);
  writeFileSync(path, owner + change.change);
  review = call => call("hill_verdict", verdict);
  assert.equal((await run()).promoteId, undefined);
  assert.equal(hc.ledger("pip")[0].verdict, "reverted");
  assert.equal(readFileSync(path, "utf8"), owner + change.change);
});

test("a staged legacy undo resolves one literal dash bullet and releases the target", async (t) => {
  const file = "AGENTS.md";
  const owner = "- Check dates twice. Keep this example.\n";
  const line = "- Check dates twice.\n";
  const { hc, path, run } = profileRetro(t, async (call) => {
    const verdict = { id: change.id, verdict: "reverted" };
    await assert.rejects(call("profile_write", { file, text: line }), /remove/);
    await assert.rejects(call("hill_verdict", verdict), /undo/);
    await call("profile_write", { file, text: owner });
    await call("hill_verdict", verdict);
  });
  writeFileSync(path, owner + line);
  const change = scoredRevert(hc, file, "Check dates twice.");
  assert.ok((await run()).promoteId);
  assert.equal(readFileSync(path, "utf8"), owner);
  assert.equal(hc.ledger("pip")[0].verdict, "reverted");
  assert.equal(hc.gate("pip", Date.now() + DAY), null);
});

test("ambiguous legacy profile text grants no removal or phantom revert, and may close unchanged", async (t) => {
  const file = "AGENTS.md";
  const text = "Check dates twice.\n- Check dates twice.\n";
  const { hc, path, run } = profileRetro(t, async (call) => {
    for (const line of text.trim().split("\n")) await assert.rejects(call("profile_write", { file, text: line }), /undo|remove/);
    await assert.rejects(call("hill_verdict", { id: change.id, verdict: "reverted" }), /kept/);
    await call("hill_verdict", { id: change.id, verdict: "kept", note: "Cannot identify the old line; left both unchanged." });
  });
  writeFileSync(path, text);
  const change = scoredRevert(hc, file, "Check dates twice.");
  assert.equal((await run()).promoteId, undefined);
  assert.equal(readFileSync(path, "utf8"), text);
  assert.deepEqual(hc.ledger("pip").map(c => c.verdict), ["kept"]);
  assert.equal(hc.gate("pip", Date.now() + DAY), null);
});

test("a legacy bare label cannot claim a kept line or a line reformatted since profile_read", async (t) => {
  const file = "AGENTS.md";
  const text = "- Check dates twice.\n";
  const { ws, hc, path, run } = profileRetro(t, async (call) => {
    await call("profile_read", { file });
    writeFileSync(path, text);
    for (const change of [reformatted, kept]) {
      await assert.rejects(call("profile_write", { file: change.target, text: "" }), /kept/);
      await assert.rejects(call("hill_verdict", { id: change.id, verdict: "reverted" }), /kept/);
      await call("hill_verdict", { id: change.id, verdict: "kept", note: "Owner text may match." });
    }
  });
  writeFileSync(path, text.slice(2));
  const reformatted = scoredRevert(hc, file, text.slice(2));
  writeProfile(ws, "pip", { file: "TOOLS.md", text });
  hc.decide("pip", hc.log("pip", { target: "TOOLS.md", change: text, why: "earlier lesson" }).id, "kept");
  const kept = scoredRevert(hc, "TOOLS.md", text.slice(2));
  assert.equal((await run()).promoteId, undefined);
  assert.equal(readFileSync(path, "utf8"), text);
  assert.equal(readProfile(ws, "pip", "TOOLS.md"), text);
  assert.equal(hc.gate("pip", Date.now() + DAY), null);
});

test("a scored revert already removed by the owner closes without another edit or recurring review", async (t) => {
  const file = "AGENTS.md";
  const owner = "- Verify links.\n";
  const line = "- Check dates twice.";
  const { ws, hc, path, run } = profileRetro(t, async (call) => {
    const close = () => call("hill_verdict", { id: trial.id, verdict: "reverted" });
    await assert.rejects(close(), /undo/);
    writeFileSync(path, owner + "* Check dates twice.\n");
    await assert.rejects(close(), /undo/, "changing the bullet is not a deletion");
    writeFileSync(path, owner);
    await close();
  });
  writeFileSync(path, owner + line);
  const trial = scoredRevert(hc, file, line);
  assert.equal(hc.gate("pip")?.mode, "full");
  const job = await run();
  assert.equal(job.promoteId, undefined);
  assert.deepEqual(job.writes, []);
  assert.equal(job.counted.size, 0);
  assert.equal(readFileSync(path, "utf8"), owner);
  assert.equal(hc.ledger("pip")[0].verdict, "reverted");
  assert.equal(hc.gate("pip", Date.now() + DAY), null);
  assert.deepEqual(ws.board.list("pip", "feed"), [], "the bot did not make the owner's edit");
});

test("an absent scored line unlocks its file without authorizing a removal at promotion", async (t) => {
  const file = "AGENTS.md";
  const next = "- Check units.";
  const { ws, hc, path, run } = profileRetro(t, async (call) => {
    await assert.rejects(call("hill_verdict", { id: waiting.id, verdict: "reverted" }), /watched|undo/);
    await call("hill_verdict", { id: trial.id, verdict: "reverted" });
    await call("profile_write", { file, text: next });
    await call("hill_log", { target: file, change: next, why: "test" });
  });
  const trial = scoredRevert(hc, file, "- Check dates.");
  const waiting = hc.log("pip", { target: "USER.md", change: "- Prefer lists.", why: "test" });
  const promote = ws.upkeep.stageAndPromote.bind(ws.upkeep);
  ws.upkeep.stageAndPromote = (set, options) => {
    assert.deepEqual(options.addedLinesByBot("pip", file), []);
    return promote(set, options);
  };
  assert.ok((await run()).promoteId);
  assert.equal(readFileSync(path, "utf8"), next);
  assert.deepEqual(hc.ledger("pip").map(c => c.verdict), ["reverted", undefined, undefined]);
});

test("a retro can undo only the exact scored line on its own target, alongside kept and owner lines", async (t) => {
  const file = "AGENTS.md";
  const kept = "- Verify links.\n";
  const owner = "- Check dates\n";
  const undo = "- Check dates twice.\n";
  const { ws, hc, path, run } = profileRetro(t, async (call) => {
    const { changes } = await call("hill_score", {});
    assert.deepEqual(changes.map(c => c.verdict), ["revert", "revert"]);
    const original = kept + owner + undo;
    assert.equal((await call("profile_write", { file, text: original })).unchanged, true);
    await assert.rejects(call("profile_write", { file, text: original + "- Unrelated.\n" }), /Only undo/);
    await assert.rejects(call("hill_verdict", { id: change.id, verdict: "reverted" }), /undo/, "neither call removed the trial");
    await assert.rejects(call("profile_write", { file, text: owner }), /remove/, "cannot also drop the kept line");
    await assert.rejects(call("profile_write", { file, text: kept }), /remove/, "neither another file's score nor a substring authorizes removal");
    await assert.rejects(call("profile_write", { file, text: kept + owner + "- Unrelated.\n" }), /Only undo/);
    await call("profile_write", { file, text: kept + owner });
    assert.equal(readFileSync(path, "utf8"), kept + owner + undo, "not yet promoted");
    assert.equal((await call("profile_read", { file })).text, kept + owner);
    await assert.rejects(call("hill_verdict", { id: other.id, verdict: "reverted" }), /undo/);
    await call("hill_verdict", { id: change.id, verdict: "reverted" });
  });
  writeFileSync(path, kept + owner + undo);
  writeProfile(ws, "pip", { file: "TOOLS.md", text: owner });
  hc.decide("pip", hc.log("pip", { target: file, change: kept, why: "test" }).id, "kept");
  const change = scoredRevert(hc, file, undo);
  const other = scoredRevert(hc, "TOOLS.md", owner);
  const job = await run();
  assert.ok(job.promoteId);
  assert.equal(job.counted.size, 0, "undo does not spend the change budget");
  assert.equal(readFileSync(path, "utf8"), kept + owner);
  assert.match(ws.board.items.find(item => item.kind === "feed" && item.botId === "pip").body, /Took back: - Check dates twice\./);
  assert.deepEqual(hc.ledger("pip").map(c => c.verdict), ["kept", "reverted", undefined]);
});

test("promotion rejects an unconfirmed profile undo and discards the rest of the retro", async (t) => {
  const { ws, hc } = setup(t);
  t.after(() => ws.stop());
  const file = "AGENTS.md";
  const text = "- Check dates.\n";
  writeProfile(ws, "pip", { file, text });
  scoredRevert(hc, file, text);
  const before = hc.ledgerRows("pip");
  const job = await withRetro(hc, ws, "pip", (call) => {
    call("profile_write", { file, text: "" });
    call("profile_write", { file: "USER.md", text: "- Prefer tables.\n" });
    call("hill_log", { target: "USER.md", change: "- Prefer tables.", why: "test" });
    // No hill_verdict for the scored undo.
  });
  assert.match(hc.state("pip").lastRetro.error, /profile-unattended:cannot-remove-lines:AGENTS\.md/);
  assert.equal(job.promoteId, undefined);
  assert.equal(readProfile(ws, "pip", file), text);
  assert.equal(readProfile(ws, "pip", "USER.md"), "");
  assert.deepEqual(hc.ledgerRows("pip"), before);
});

test("a retro promotes safe no-read updates and respects intervening owner edits regardless of previous", async (t) => {
  const file = "AGENTS.md";
  const first = "- Check dates.\n";
  const owner = "- Use ISO dates.\n";
  const next = "- Verify units.\n";
  const { ws, hc, path, run } = profileRetro(t, async (call) => {
    const { text: previous } = await call("profile_read", { file });
    writeFileSync(path, owner);
    await call("profile_write", { file: "TOOLS.md", text: first + "- Use the desk speaker.\n", previous: "" });
    assert.equal((await call("profile_read", { file })).text, owner);
    await assert.rejects(call("profile_write", { file, text: previous + owner + next }), /restore/);
    await call("profile_write", { file, text: owner + next, previous });
    await call("hill_log", { target: file, change: next, why: "test" });
  });
  writeFileSync(path, first);
  writeProfile(ws, "pip", { file: "TOOLS.md", text: first });
  assert.ok((await run()).promoteId);
  assert.equal(readFileSync(path, "utf8"), owner + next);
  assert.equal(readProfile(ws, "pip", "TOOLS.md"), first + "- Use the desk speaker.\n");
  assert.equal(hc.ledger("pip").length, 1);
});

test("repeated profile lines may grow unless an occurrence was removed since a read", async (t) => {
  const file = "AGENTS.md";
  const before = "## Examples\n---\n---\n";
  const current = "## Examples\n---\n";
  const { path, run } = profileRetro(t, async (call) => {
    await call("profile_read", { file });
    writeFileSync(path, current);
    await call("profile_read", { file });
    await assert.rejects(call("profile_write", { file, text: before }), /restore/, "a later read cannot hide a removed copy");
    await call("profile_write", { file, text: current + "## Examples\n" });
  });
  writeFileSync(path, before);
  assert.ok((await run()).promoteId);
  assert.equal(readFileSync(path, "utf8"), current + "## Examples\n");
});

test("a profile addition remains loggable after a second bullet and a trailing newline", async (t) => {
  const file = "AGENTS.md";
  const first = "- Verify links.";
  const both = first + "\n- Check dates.";
  const { hc, path, run } = profileRetro(t, async (call) => {
    for (const text of [first, both, both + "\n"]) await call("profile_write", { file, text });
    await call("hill_log", { target: file, change: first, why: "test" });
  });
  const job = await run();
  assert.ok(job.promoteId);
  assert.equal(job.counted.size, 1);
  assert.equal(readFileSync(path, "utf8"), both + "\n");
  assert.deepEqual(hc.ledger("pip").map(c => c.change), [first]);
});

test("an identical profile write skips staging and spends no budget", async (t) => {
  const file = "AGENTS.md";
  const text = "- Check dates.\n";
  const { hc, path, run } = profileRetro(t, async (call) => {
    assert.equal((await call("profile_write", { file, text })).unchanged, true);
    await assert.rejects(call("hill_log", { target: file, change: text, why: "test" }), /profile_write/);
  });
  writeFileSync(path, text);
  const job = await run();
  assert.equal(job.promoteId, undefined);
  assert.equal(job.counted.size, 0);
  assert.deepEqual(job.writes, []);
  assert.deepEqual(hc.ledgerRows("pip"), []);
});

function directProfileRetro(t, existing) {
  const { ws, hc } = existing ?? setup(t);
  if (!existing) t.after(() => ws.stop());
  const job = { limit: 1, counted: new Set(), writes: [], changes: [], verdicts: [] };
  const tools = hc.tools(ws.bot("pip"), null, null, null, { retro: { job }, live: () => true });
  const call = (name, args) => JSON.parse(tools.find(tool => tool.name === name).handler(args));
  return { ws, hc, job, call };
}

// Log a real addition, then score it in a second review. The fallback has no session to call report for it.
async function occurrenceTrial(t, mode, original, written) {
  const file = "AGENTS.md";
  let body;
  const fixture = profileRetro(t, call => body(call));
  const { ws, hc, path, run } = fixture;
  const review = async (fn) => {
    if (mode === "staged") {
      body = fn;
      return run();
    }
    const { call, job } = directProfileRetro(t, fixture);
    await fn(async (...args) => call(...args));
    hc.report("pip", job);
    return job;
  };
  const feed = () => ws.board.items.filter(item => item.kind === "feed" && item.botId === "pip").map(item => item.body);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 3 * DAY });
  writeFileSync(path, original);
  const first = await review(async (call) => {
    await call("profile_write", { file, text: written });
    await call("hill_log", { target: file, change: "- Verify dates.", why: "test", watch: "dates" });
  });
  if (mode === "staged") assert.ok(first.promoteId);
  assert.equal(readFileSync(path, "utf8"), written);
  assert.equal(feed().length, 1);
  t.mock.timers.tick(3 * DAY);
  scoreForDates(hc);
  const [trial] = hc.score("pip");
  assert.equal(trial.verdict, "revert");
  return { ws, hc, path, review, feed, id: trial.id };
}

for (const mode of ["staged", "direct"]) {
  const file = "AGENTS.md";
  const drafts = "## Drafts\n";
  const final = "## Final reports\n";
  const line = "- Verify dates.\n";
  const both = drafts + line + final + line;

  for (const lostCopy of [false, true]) {
    const scenario = lostCopy ? "a copy disappeared after profile_read" : "identical rules occupy different sections";
    test(`${mode} undo leaves the profile, ledger and Feed intact when ${scenario}`, async (t) => {
      const initial = lostCopy ? drafts + final : drafts + line + final;
      const logged = lostCopy ? drafts + line + final : both;
      const { ws, hc, path, review, feed, id } = await occurrenceTrial(t, mode, initial, logged);
      const before = hc.ledgerRows("pip");
      const posts = feed();
      const remaining = drafts + final + line;
      if (lostCopy) setBotProfileFile(ws, "pip", file, logged, both);
      const errors = [];
      const job = await review(async (call) => {
        assert.equal((await call("profile_read", { file })).text, both);
        if (lostCopy) {
          setBotProfileFile(ws, "pip", file, both, remaining);
          assert.equal((await call("profile_read", { file })).text, remaining);
        }
        // Let the session finish even on refusal so the test observes what promotion actually persisted.
        await call("profile_write", { file, text: lostCopy ? drafts + final : remaining }).catch(e => errors.push(e.message));
        await call("hill_verdict", { id, verdict: "reverted" }).catch(e => errors.push(e.message));
      });
      assert.equal(readFileSync(path, "utf8"), lostCopy ? remaining : both);
      assert.deepEqual(hc.ledgerRows("pip"), before);
      assert.deepEqual(feed(), posts);
      assert.equal(job.promoteId, undefined);
      assert.deepEqual(job.writes, []);
      assert.equal(errors.length, 2);
      assert.match(errors[0], /kept/);
      assert.match(errors[1], /kept/);
      await review(async (call) => {
        if (!lostCopy) await assert.rejects(call("profile_write", { file, text: drafts + line + final }), /kept/);
        await call("hill_verdict", { id, verdict: "kept", note: "Cannot distinguish identical copies." });
      });
      assert.equal(hc.ledger("pip")[0].verdict, "kept");
      assert.equal(readFileSync(path, "utf8"), lostCopy ? remaining : both);
      assert.deepEqual(feed(), posts);
      assert.equal(hc.gate("pip", Date.now() + DAY), null);
    });
  }

  test(`${mode} undo removes one equivalent adjacent copy without moving the other lines`, async (t) => {
    const original = drafts + line + final;
    const written = drafts + line + line + final;
    const { hc, path, review, feed, id } = await occurrenceTrial(t, mode, original, written);
    const job = await review(async (call) => {
      await assert.rejects(call("profile_write", { file, text: final + drafts + line }), /undo/);
      await assert.rejects(call("hill_verdict", { id, verdict: "reverted" }), /undo/);
      await call("profile_write", { file, text: original });
      await call("hill_verdict", { id, verdict: "reverted" });
      await assert.rejects(call("profile_write", { file, text: final + drafts + line }), /undo/, "a second write cannot reorder the surviving copy");
    });
    if (mode === "staged") assert.ok(job.promoteId);
    assert.equal(readFileSync(path, "utf8"), original);
    assert.equal(hc.ledger("pip")[0].verdict, "reverted");
    assert.equal(feed().length, 2);
    assert.equal(feed().filter(body => body.includes("Took back: - Verify dates.")).length, 1);
  });
}

test("single-line undo preserves blank rows, line terminators and the position of a unique trial", () => {
  const line = "- Verify dates.";
  const check = (before, after) => unattendedWrite("AGENTS.md", before, after, [line]);
  const head = "## Drafts\r\n\r\n";
  const end = "## Final reports\r\n";
  const before = head + line + "\r\n" + end;
  assert.equal(check(before, head + end), null);
  assert.match(check(before, end + head), /undo/);
  assert.match(check(before, (head + end).replaceAll("\r", "")), /undo/);
  assert.match(check(before, head.trimEnd() + "\r\n" + end), /undo/);
  assert.match(check(line + "\r\n" + line + "\n", line + "\n"), /kept/);
  assert.equal(check(line + "\n" + line, line), null);
  assert.equal(check(head + (line + "\r\n").repeat(3) + end, head + (line + "\r\n").repeat(2) + end), null);
});

test("the direct retro fallback protects kept and owner-deleted lines without requiring a read", (t) => {
  const { ws, hc, job, call } = directProfileRetro(t);
  const file = "AGENTS.md";
  const first = "- Check dates.\n";
  const next = "- Verify units.\n";
  writeProfile(ws, "pip", { file, text: first });
  hc.decide("pip", hc.log("pip", { target: file, change: first, why: "test" }).id, "kept");
  assert.throws(() => call("profile_write", { file, text: next }), /remove/);
  const { text } = call("profile_read", { file });
  writeProfile(ws, "pip", { file, text: "" });
  assert.throws(() => call("profile_write", { file, text: text + next }), /restore/);
  assert.throws(() => call("hill_log", { target: file, change: next, why: "test" }), /profile_write/);
  assert.equal(readProfile(ws, "pip", file), "");
  assert.equal(hc.ledger("pip").length, 1);
  call("profile_write", { file, text: next, previous: "irrelevant" });
  assert.equal(readProfile(ws, "pip", file), next);
  const change = scoredRevert(hc, file, next);
  call("profile_write", { file, text: "" });
  call("hill_verdict", { id: change.id, verdict: "reverted" });
  assert.equal(readProfile(ws, "pip", file), "");
  assert.deepEqual(hc.ledger("pip").map(c => c.verdict), ["kept", "reverted"]);
  const legacy = scoredRevert(hc, "TOOLS.md", "Use the desk speaker.");
  const owner = "- Keep this device.\n";
  writeProfile(ws, "pip", { file: "TOOLS.md", text: owner + "- Use the desk speaker.\n" });
  const close = () => call("hill_verdict", { id: legacy.id, verdict: "reverted" });
  assert.throws(close, /undo/, "an old log entry without a bullet still matches the line");
  call("profile_write", { file: "TOOLS.md", text: owner });
  close();
  assert.equal(readProfile(ws, "pip", "TOOLS.md"), owner);
  assert.equal(hc.ledger("pip").at(-1).verdict, "reverted");
  assert.deepEqual([...job.profileUndoIds], [change.id, legacy.id]);
  assert.equal(hc.gate("pip", Date.now() + DAY), null);
});

for (const [kind, owner, line] of [
  ["no matching display text", "- Verify units.\n", "- Check  dates twice."],
  ["a clipped display collision", "- " + "y".repeat(598) + "\n", "- " + "y".repeat(598) + " with a suffix"],
  ["a redacted display collision", "- token [redacted]\n", "- token exampleword"],
]) {
  test(`a direct undo matches the actual addition with ${kind}`, (t) => {
    const file = "AGENTS.md";
    const first = directProfileRetro(t);
    const { ws, hc } = first;
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 3 * DAY });
    writeProfile(ws, "pip", { file, text: owner });
    first.call("profile_write", { file, text: owner + line });
    const change = first.call("hill_log", { target: file, change: line.slice(2), watch: "dates", why: "test" });
    assert.ok(!JSON.stringify(hc.ledgerRows("pip")).includes(line));
    assert.equal(change.change, scrub(line.slice(0, 600).replace(/\s+/g, " ")));
    t.mock.timers.tick(3 * DAY);
    scoreForDates(hc);
    const { call } = directProfileRetro(t, first);
    const close = () => call("hill_verdict", { id: change.id, verdict: "reverted" });
    assert.throws(() => call("profile_write", { file, text: line }), /remove/);
    assert.throws(close, /undo/);
    assert.equal(hc.ledgerRows("pip").length, 1);
    call("profile_write", { file, text: owner });
    close();
    assert.equal(readProfile(ws, "pip", file), owner);
    assert.equal(hc.ledger("pip")[0].verdict, "reverted");
  });
}

test("a verified trial cannot consume the owner's remaining identical copy", (t) => {
  const file = "AGENTS.md";
  const line = "- Check dates.\n";
  const first = directProfileRetro(t);
  const { ws, hc } = first;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 3 * DAY });
  writeProfile(ws, "pip", { file, text: line });
  first.call("profile_write", { file, text: line + line });
  const { id } = first.call("hill_log", { target: file, change: line, watch: "dates", why: "test" });
  t.mock.timers.tick(3 * DAY);
  scoreForDates(hc);
  writeProfile(ws, "pip", { file, text: line });
  const { call } = directProfileRetro(t, first);
  assert.throws(() => call("profile_write", { file, text: "" }), /undo|remove/);
  assert.equal(readProfile(ws, "pip", file), line);
  call("hill_verdict", { id, verdict: "kept", note: "One copy already disappeared." });
  assert.equal(hc.gate("pip", Date.now() + DAY), null);
});

test("legacy labels cannot authorize an ambiguous, reformatted or truncated removal", (t) => {
  const { ws, hc, call } = directProfileRetro(t);
  const file = "AGENTS.md";
  const body = "Check dates twice.";
  for (const [label, text] of [
    [body, "- " + body + "\n- " + body], [body, "* " + body], [body, "- Check  dates twice."],
    ["- " + body, "- " + body + "\n- Check  dates twice."], ["x".repeat(600), "x".repeat(600)],
  ]) {
    writeProfile(ws, "pip", { file, text });
    const { id } = scoredRevert(hc, file, label);
    assert.throws(() => call("profile_write", { file, text: "" }), /kept/);
    assert.throws(() => call("hill_verdict", { id, verdict: "reverted" }), /kept/);
    assert.equal(readProfile(ws, "pip", file), text);
    call("hill_verdict", { id, verdict: "kept", note: "Ambiguous." });
  }
  const long = "z".repeat(599);
  writeProfile(ws, "pip", { file, text: "- " + long });
  const { id } = scoredRevert(hc, file, long);
  assert.throws(() => call("hill_verdict", { id, verdict: "reverted" }), /undo/, "strip the marker before checking the old label length");
  call("profile_write", { file, text: "" });
  call("hill_verdict", { id, verdict: "reverted" });
  assert.equal(readProfile(ws, "pip", file), "");
});

test("a single scored undo cannot remove a second identical owner line in the direct fallback", (t) => {
  const { ws, hc, call } = directProfileRetro(t);
  const file = "AGENTS.md";
  const line = "- Check dates.\n";
  writeProfile(ws, "pip", { file, text: line + line });
  const trial = scoredRevert(hc, file, line);
  call("profile_write", { file, text: line });
  assert.throws(() => call("profile_write", { file, text: "" }), /undo|remove/);
  call("hill_verdict", { id: trial.id, verdict: "reverted" });
  assert.equal(readProfile(ws, "pip", file), line);
});

test("a retro checks the current file for protected lines, not a previous profile_read", async (t) => {
  const { ws, hc } = setup(t);
  const file = "AGENTS.md";
  const dir = join(ws.dir, "files", "pip");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  const text = "- Keep existing notes.\n- Check dates.\n- Use Central time.\n";
  writeFileSync(path, "- Keep existing notes.\n");
  await withRetro(hc, ws, "pip", (call, _job, tools) => {
    assert.deepEqual(tools.profile_write.parameters.required, ["file", "text"]);
    assert.equal(tools.profile_write.parameters.properties.previous.type, "string");
    const { text: previous } = call("profile_read", { file });
    writeFileSync(path, previous + "- Check dates.\n");
    assert.throws(() => call("profile_write", { file, previous, text: previous + "- Use Central time.\n" }), /did not add/);
    call("profile_write", { file, previous, text });
    assert.equal(call("profile_read", { file }).text, text);
  });
  assert.equal(readFileSync(path, "utf8"), text);
});

for (const mode of ["quick", "full"]) {
  test(`${mode} review: the assembled prompt keeps writing corrections proposal-only`, async (t) => {
    const through = Date.now() - 1000;
    const cutoff = new Date(through).toISOString();
    const signal = { chat: "c1", t: through, run: "r1", text: "From now on, shorter replies." };
    let prompt, instructions;
    const fake = fakeClient(async (id, options, live) => {
      if (!id.startsWith("hill-")) return { data: { content: "ok" } };
      prompt = options.prompt;
      instructions = live.config().systemMessage.content;
      await live.tool("hill_propose", { title: "PERSONALITY.md", body: signal.text });
      await live.tool("hill_reviewed", { through: cutoff });
      return { data: { content: "Proposed shorter replies." } };
    });
    const ws = new Workspace(join(tempDir(t), "data"), fake.client, () => {});
    t.after(() => ws.stop());
    const job = await ws.hillClimber.retro("pip", { mode, through, reasons: ["stated rule"], ...(mode === "quick" && { signal }) });
    assert.equal(job.proposals, 1);
    assert.deepEqual(ws.hillClimber.ledger("pip"), []);
    assert.equal(ws.hillClimber.state("pip").reviewed, through);

    if (mode === "quick") assert.ok(prompt.includes(signal.text));
    assert.doesNotMatch(prompt, /save one small change|log it with hill_log/i);
    assert.match(prompt, /writing style.*hill_propose for PERSONALITY\.md only, never USER\.md or AGENTS\.md/i);
    assert.match(prompt, /do not save, verify or log a proposal/i);
    assert.match(prompt, /Use profile_read as needed/);
    assert.match(prompt, /skip rules already covered in memory or a profile file/i);
    assert.match(prompt, /skip.*being watched.*different file/i);
    assert.match(prompt, /memory for durable facts and standing decisions/);
    assert.match(prompt, /correction to how you work goes in AGENTS\.md/i);
    assert.match(prompt, /after a successful write.*read it back.*hill_log only for verified/i);
    assert.ok(prompt.includes(`Always call hill_reviewed with through ${cutoff}`));

    // Check the actual bundled steps too: a correct final prompt cannot cancel conflicting examples.
    const bundled = (name) => readFileSync(new URL(`../desktop/skills/${name}/SKILL.md`, import.meta.url), "utf8")
      .replace(/^---[\s\S]*?---\r?\n/, "").trim();
    const retro = bundled("hill-climb-retro");
    assert.ok(retro && instructions.includes(retro));
    assert.match(retro, /^\| `memory` .*User bio \(`USER\.md`\), writing style \(`PERSONALITY\.md`\)/m);
    assert.match(retro, /^\| `AGENTS\.md` .*checks.*\| Writing style \(`PERSONALITY\.md`\)/m);
    assert.match(retro, /^\| `PERSONALITY\.md` .*writing style.*`hill_propose` only/m);
    assert.match(retro, /Quick capture.*hill_propose.*only after a successful write.*hill_log/i);
    assert.match(retro, /writing style.*`hill_propose`.*`PERSONALITY\.md`.*never `USER\.md` or `AGENTS\.md`/i);
    assert.match(retro, /skip steps 5[–-]7.*proposals/i);
    assert.match(retro, /Verify.*only after a successful write/i);
    assert.match(retro, /Log.*only verified edits.*`hill_log`/i);
    assert.match(retro, /hill_reviewed.*even if.*proposed or skipped/i);
    assert.doesNotMatch(instructions, /(?:communication|writing) style \(`USER\.md`\)|how they want you to communicate/i);
    assert.doesNotMatch(instructions, /otherwise make that one change|\*\*Change it\.\*\*|\*\*Log\*\* each change/i);
    if (mode === "full") {
      const curate = bundled("hill-climb-curate");
      assert.ok(curate && instructions.includes(curate));
      assert.match(curate, /Duplicates across files: the same rule or fact stored in more than one of `memory` and the profile files/);
      assert.match(curate, /hill_log.*only for verified edits/i);
    }
    assert.ok(instructions.includes(PROFILE_ROUTING));
    assert.match(instructions, /memory holds durable non-profile facts and standing decisions/);
    assert.match(instructions, /USER\.md for who the person is: .*, never instructions for your style/);
    assert.match(instructions, /AGENTS\.md for your operating procedures, habits and decision rules, including behavior corrections/);
    assert.match(instructions, /PERSONALITY\.md for your voice, tone, humor, vocabulary, formatting and writing style, including corrections to how you write/);
    assert.match(instructions, /Classify information by its subject, not by who said it/);
    assert.match(instructions, /Every proactive or alert rule goes in PROACTIVE_PREFERENCES\.md, never AGENTS\.md/);
    assert.match(instructions, /hill_propose so the person decides/);
    assert.match(instructions, /never spill a lesson into a different file when the right target is being watched/);
    assert.match(instructions, /profile_write`? replaces the (whole|entire) file/);
    assert.match(instructions, /kept lines/i);
  });
}

test("Hill Climber retro captures read-time baseHash and commits no ledger, reviewed, skill, or Feed rows when promote is rejected", async (t) => {
  const dir = join(tempDir(t), "data");
  let ws;
  const fake = fakeClient(async (id, _options, live) => {
    if (!id.startsWith("hill-")) return { data: { content: "ok" } };
    // Read MEMORY.md first so read-time baseHash is captured
    await live.tool("memory_read", {});
    await live.tool("memory_save", { text: "Retro line that should fail promote." });
    await live.tool("skill_write", {
      name: "retro-skill",
      description: "Use when testing rejected promote rollback.",
      instructions: "Never persist when promote fails.",
    });
    await live.tool("hill_log", {
      target: "memory",
      change: "Retro line that should fail promote.",
      why: "test concurrent edit conflict",
      watch: "retro",
    });
    await live.tool("hill_reviewed", {});
    // Simulate a concurrent owner edit modifying MEMORY.md before promote runs
    ws.memory.save("pip", "Concurrent owner edit.");
    return { data: { content: "Done." } };
  });
  ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.upkeep.close());
  ws.memory.save("pip", "Initial memory line.");
  const hc = ws.hillClimber;
  let reported = 0;
  hc.report = () => {
    reported++;
  };

  const beforeState = hc.state("pip");
  const job = await hc.retro("pip", { mode: "full", reasons: ["test"], through: Date.now() });
  assert.equal(job.changes.length, 0, "no changes recorded when promote is rejected");
  assert.equal(hc.ledger("pip").length, 0, "no phantom ledger rows written on failed promote");
  assert.equal(hc.state("pip").reviewed, beforeState.reviewed, "state.reviewed unchanged on failed promote");
  assert.equal(hc.state("pip").lastRetro.changes, 0);
  assert.equal(hc.view("pip").learnedSkills.length, 0, "learned skills not saved when promote fails");
  assert.equal(reported, 0, "Feed report not posted when promote fails");
  assert.match(ws.memory.read("pip"), /Concurrent owner edit/, "concurrent owner edit preserved");
  assert.doesNotMatch(ws.memory.read("pip"), /Retro line that should fail promote/);
});
