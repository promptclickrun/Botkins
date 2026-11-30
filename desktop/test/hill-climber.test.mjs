// Hill Climber (desktop/hill-climber.mjs): each bot's self-improvement on every harness. It records signals
// from the turn event, gates with no model, and runs a silent retro held to the unattended rules.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir, tick } from "./fake-copilot.mjs";
import { classify, errorClass, judge, patternKey, scrub, unattendedWrite } from "../desktop/hill-climber.mjs";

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
    assert.throws(() => call("hill_log", { target: "skill:email-triage", change: "x", why: "y" }), /hill_propose/);
    assert.throws(() => call("hill_log", { target: "wiki/people.md", change: "x", why: "y" }), /hill_propose/);
    assert.throws(() => call("profile_write", { file: "IDENTITY.md", previous: "", text: "x" }));
    assert.throws(() => call("profile_write", { file: "AGENTS.md", previous: "", text: Array.from({ length: 61 }, (_, i) => "- rule " + i).join("\n") }), /budget/);
    call("profile_write", { file: "AGENTS.md", previous: "", text: "- Give times in Central\n" });
    call("hill_log", { target: "AGENTS.md", change: "- Give times in Central", why: "the person said so twice", undo: "remove the line" });
    assert.throws(() => call("profile_write", { file: "AGENTS.md", previous: "- Give times in Central\n", text: "- Something else\n" }), /still being watched/);
    assert.throws(() => call("memory_forget", { text: "the person's birthday" }), /hill_propose/);
    call("memory_save", { text: "Prefers Central time" });
    call("hill_log", { target: "memory", change: "Prefers Central time", why: "said so" });
    call("hill_propose", { title: "Add a calendar skill", body: "Twice the calendar tool failed the same way." });
    call("hill_log", { target: "USER.md", change: "c", why: "w" });
    assert.throws(() => call("hill_log", { target: "USER.md", change: "d", why: "w" }), /3 changes/);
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

test("a real retro runs in a disposable session with only its own tools, adds no chat, and leaves no unread", async (t) => {
  let session;
  const fake = fakeClient(async (id, options, live) => {
    if (!id.startsWith("hill-")) return { data: { content: "ok" } };
    session = id;
    await live.tool("profile_write", { file: "AGENTS.md", previous: "", text: "- Give times in Central\n" });
    await live.tool("hill_log", { target: "AGENTS.md", change: "Give times in Central", why: "said twice", watch: "central", undo: "remove the line" });
    await live.tool("hill_reviewed", {});
    return { data: { content: "Added one line." } };
  });
  const ws = new Workspace(join(tempDir(t), "data"), fake.client, () => {});
  const chats = ws.state.chats.length;
  const job = await ws.hillClimber.retro("pip", { mode: "full", reasons: ["test"], through: Date.now() });
  assert.ok(session, "the retro opened its own session");
  const config = fake.log.configs.get(session);
  const tools = (config.tools?.definitions ?? config.tools ?? []).map((tool) => tool.name).sort();
  assert.deepEqual(tools, ["hill_digest", "hill_log", "hill_pending", "hill_propose", "hill_reviewed", "hill_score", "hill_verdict", "memory_forget", "memory_read", "memory_save", "profile_read", "profile_write"]);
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
