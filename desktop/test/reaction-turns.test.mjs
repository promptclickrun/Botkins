// A person's reaction gives the bot a quiet turn, and [SILENT] leaves nothing (desktop/reaction-turns.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Workspace } from "./starter.mjs";
import { decide } from "../desktop/notify.mjs";
import { mayBeSilent, mostUsed, PER_DAY, reactionPrompt } from "../desktop/reaction-turns.mjs";

/** A workspace whose bot streams `script.reply` in pieces, and every snapshot the apps were sent. */
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-reaction-turns-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = { reply: ["Hello", " there!"], prompts: [], handlers: new Set(), hold: null, tools: [], act: null };
  const session = {
    setTools: async (tools) => void (script.tools = tools),
    on: (handler) => (script.handlers.add(handler), () => script.handlers.delete(handler)),
    disconnect: async () => {},
    abort: async () => script.release?.(),
    send: async ({ prompt }) => {
      script.prompts.push(prompt);
      const id = "message:" + script.prompts.length;
      const emit = (event) => { for (const handler of script.handlers) handler(event); };
      emit({ type: "user.message", id, data: { messageId: id } });
      // A tool the bot calls before it answers, as the runtime would call it.
      if (script.act) await script.act((name, args) => script.tools.find((t) => t.name === name).handler(args, { toolCallId: "t1" }), emit);
      for (const piece of script.reply) {
        emit({ type: "assistant.message_delta", data: { messageId: id, deltaContent: piece } });
        if (script.hold) await script.hold();
      }
      emit({ type: "assistant.message", data: { messageId: id, content: script.reply.join("") } });
      emit({ type: "session.idle", data: { mode: "interactive" } });
      return id;
    },
  };
  const opened = async (config) => ((script.tools = config?.tools?.definitions ?? script.tools), session);
  const client = async () => ({ createSession: opened, resumeSession: async (_id, config) => opened(config), deleteSession: async () => {} });
  const seen = [];
  let ws;
  ws = new Workspace(dir, client, () => ws && seen.push(ws.snapshot()), () => ({ kind: "reject" }));
  ws.reactionTurns.debounceMs = 5;
  return { ws, script, seen, restart: () => new Workspace(dir, client, () => {}) };
}

/** A chat where the bot has said hello, and the index of its message. */
async function greeted(ws) {
  const chat = ws.createChat("pip");
  await ws.send(chat, "Hi");
  const index = ws.chat(chat).messages.findIndex((m) => m.role === "assistant");
  assert.ok(index > 0);
  return { chat, index, time: ws.chat(chat).messages[index].time };
}

/** Waits for the reaction's turn to start and finish; returns its run, or undefined when none started. */
async function reactionRun(ws, chat) {
  for (let i = 0; i < 100 && !ws.state.runs.some((r) => r.reaction && r.chatId === chat); i++) await wait(5);
  await ws.active.get(chat)?.done;
  return ws.state.runs.find((r) => r.reaction && r.chatId === chat);
}

const shows = (snapshot, chat, runId) =>
  snapshot.runs.some((r) => r.id === runId) || chat in snapshot.streams || chat in snapshot.intents;

test("a standalone silent reply stays out of the live stream and the session transcript", async (t) => {
  const { ws, script, seen } = setup(t);
  const chat = ws.createChat("pip");
  script.reply = [" [SIL", "ENT]", "\n"];
  await ws.send(chat, "[SILENT]");
  assert.deepEqual(ws.chat(chat).messages.map(m => [m.role, m.text]), [["user", "[SILENT]"]]);
  assert.equal(ws.state.runs[0].status, "Completed");
  assert.ok(seen.every(snapshot => !snapshot.streams[chat]));

  script.reply.push(" is the marker.");
  await ws.send(chat, "Explain it.");
  assert.equal(ws.chat(chat).messages.at(-1).text, "[SILENT]\n is the marker.");
});

test("a reaction answered with [SILENT] leaves nothing: no message, typing, unread mark or notification", async (t) => {
  const { ws, script, seen } = setup(t);
  const { chat, index, time } = await greeted(ws);
  const before = ws.chat(chat).messages.length;
  ws.chat(chat).unread = false;
  script.reply = ["[SIL", "ENT", "]"];
  const from = seen.length;
  ws.reactToMessage(chat, index, time, "👍", "owner");
  const run = await reactionRun(ws, chat);
  assert.ok(run, "the reaction started a turn");
  assert.equal(run.status, "Completed", run.detail);
  assert.equal(run.silent, true);
  assert.equal(ws.chat(chat).messages.length, before, "no message, from the person or the bot");
  assert.equal(ws.chat(chat).unread, false);
  assert.ok(seen.length > from, "the apps were sent snapshots while it ran");
  for (const snapshot of seen.slice(from)) assert.equal(shows(snapshot, chat, run.id), false, "never shown working or streaming");
  assert.equal(decide({ type: "turn", bot: ws.bot("pip"), chat: ws.chat(chat), run }, { settings: ws.state.settings, focused: false }), null);
  // What the bot was told: the reaction, the message, and how to stay quiet.
  const prompt = script.prompts.at(-1);
  assert.match(prompt, /reacted 👍 to your latest message: “Hello there!”/);
  assert.match(prompt, /reply with exactly \[SILENT\] and nothing else/);
});

test("off persists only current reactions across restart and delivers once", async (t) => {
  const { ws, script, restart } = setup(t);
  const { chat, index, time } = await greeted(ws);
  ws.setPreferences({ chatDisplay: { realtimeReactions: false } });
  ws.reactToMessage(chat, index, time, "👍");
  ws.reactToMessage(chat, index, time, "❤️");
  ws.reactToMessage(chat, index, time, "👏", "member:a");
  ws.reactToMessage(chat, index, time, "", "member:a");
  assert.deepEqual(ws.chat(chat).messages[index].reactions, [{ actor: "owner", emoji: "❤️" }]);
  await wait(25);
  assert.equal(script.prompts.length, 1);
  const next = restart();
  assert.equal(next.state.settings.chatDisplay.realtimeReactions, false);
  await next.send(chat, "Next");
  assert.match(script.prompts.at(-1), /reacted ❤️ .*Hello there!/);
  assert.doesNotMatch(script.prompts.at(-1), /👍|👏/);
  next.reactToMessage(chat, index, time, "❤️");
  await next.send(chat, "Again");
  assert.doesNotMatch(script.prompts.at(-1), /reacted ❤️/);
});

test("busy reactions wait for idle, recheck preferences and do not repeat", async (t) => {
  const { ws, script } = setup(t);
  const { chat, index, time } = await greeted(ws);
  let release;
  script.act = () => new Promise(resolve => { release = resolve; });
  const active = ws.send(chat, "Do work");
  for (let i = 0; i < 200 && !release; i++) await wait(5);
  assert.ok(release);
  ws.reactToMessage(chat, index, time, "👍");
  await wait(25);
  assert.equal(script.prompts.length, 2);
  script.act = null;
  release();
  await active;
  assert.ok(await reactionRun(ws, chat));
  assert.match(script.prompts.at(-1), /reacted 👍/);
  ws.reactToMessage(chat, index, time, "👍");
  await wait(25);
  assert.equal(script.prompts.length, 3);
  ws.reactToMessage(chat, index, time, "😂");
  ws.setPreferences({ chatDisplay: { realtimeReactions: false } });
  await wait(25);
  assert.equal(script.prompts.length, 3);
  await ws.send(chat, "Next");
  assert.match(script.prompts.at(-1), /reacted 😂/);
  assert.doesNotMatch(script.prompts.at(-1), /reacted 👍/);
});

test("retried writes cannot restore a replaced or removed reaction across restart", async t => {
  const { ws, script, restart } = setup(t);
  const { chat, index, time } = await greeted(ws);
  ws.setPreferences({ chatDisplay: { realtimeReactions: false } });
  const write = (host, emoji, seq) => host.reactToMessage(chat, index, time, emoji, "owner", `c8dcb19d-1a6d-48c8-b0ba-f6278da8da91:${seq}`);
  write(ws, "👍", 1);
  write(ws, "😂", 2);
  assert.deepEqual(write(ws, "👍", 1), [{ actor: "owner", emoji: "😂" }]);
  await ws.send(chat, "First");
  assert.match(script.prompts.at(-1), /reacted 😂/);
  assert.doesNotMatch(script.prompts.at(-1), /reacted 👍/);
  write(ws, "", 4);
  const next = restart();
  assert.deepEqual(write(next, "😂", 2), []);
  assert.deepEqual(write(next, "👍", 3), []);
  await next.send(chat, "Second");
  assert.doesNotMatch(script.prompts.at(-1), /reacted/);
  assert.deepEqual(write(next, "👍", 5), [{ actor: "owner", emoji: "👍" }]);
  assert.deepEqual(write(next, "", 4), [{ actor: "owner", emoji: "👍" }]);
});

test("a member's deferred reaction does not join the owner's quiet turn", async (t) => {
  const { ws, script } = setup(t);
  const { chat, index, time } = await greeted(ws);
  ws.reactionTurns.memberPreference = id => id !== "a";
  ws.reactToMessage(chat, index, time, "😂", "member:a");
  ws.reactToMessage(chat, index, time, "👏");
  assert.ok(await reactionRun(ws, chat));
  assert.match(script.prompts.at(-1), /reacted 👏/);
  assert.doesNotMatch(script.prompts.at(-1), /reacted 😂/);
  await ws.send(chat, "What next?");
  assert.match(script.prompts.at(-1), /reacted 😂/);
  assert.doesNotMatch(script.prompts.at(-1), /reacted 👏/);
});

test("a setting change cancels an in-flight usage lookup and re-enabling sends only the replacement", async (t) => {
  const { ws, script } = setup(t);
  const { chat, index, time } = await greeted(ws);
  let finish;
  ws.reactionTurns.usage = () => new Promise(resolve => { finish = resolve; });
  ws.reactToMessage(chat, index, time, "👍");
  for (let i = 0; i < 100 && !finish; i++) await wait(5);
  assert.ok(finish);
  ws.setPreferences({ chatDisplay: { realtimeReactions: false } });
  ws.reactToMessage(chat, index, time, "😂");
  finish(null);
  await wait(20);
  assert.equal(script.prompts.length, 1);
  ws.reactionTurns.usage = null;
  ws.setPreferences({ chatDisplay: { realtimeReactions: true } });
  assert.ok(await reactionRun(ws, chat));
  assert.match(script.prompts.at(-1), /reacted 😂/);
  assert.doesNotMatch(script.prompts.at(-1), /reacted 👍/);
});

test("a react-only acknowledgment is ambient even with tool progress and no final text", async (t) => {
  const { ws, script, restart } = setup(t);
  const chat = ws.createChat("pip");
  ws.setPreferences({ chatDisplay: { realtimeReactions: false } });
  script.act = async (tool, emit) => {
    emit({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "mcp__botkins__react" } });
    emit({ type: "tool.execution_progress", data: { toolCallId: "t1", progressMessage: "Reacting" } });
    assert.equal(shows(ws.snapshot(), chat, ws.state.runs[0].id), false);
    await tool("react", { emoji: "👍" });
    await tool("react", { emoji: "👏" });
    emit({ type: "tool.execution_complete", data: { toolCallId: "t1", success: true } });
  };
  script.reply = [];
  await ws.send(chat, "Thanks");
  const run = ws.state.runs[0];
  assert.equal(run.status, "Completed", run.detail);
  assert.equal(ws.chat(chat).messages.length, 1);
  assert.deepEqual(ws.chat(chat).messages[0].reactions, [{ actor: "bot:pip", emoji: "👍" }]);
  assert.ok(!ws.chat(chat).unread);
  assert.equal(decide({ type: "turn", bot: ws.bot("pip"), chat: ws.chat(chat), run }, { settings: ws.state.settings, focused: false }), null);
  assert.equal(shows(restart().snapshot(), chat, run.id), false);
});

test("react events stay diagnostic only in live, mixed and reloaded runs", async (t) => {
  const { ws, script, seen, restart } = setup(t);
  const chat = ws.createChat("pip");
  script.act = async (tool, emit) => {
    emit({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "botkins_react" } });
    await tool("react", { emoji: "👍" });
    emit({ type: "tool.execution_complete", data: { toolCallId: "t1", success: true, result: { content: "Reaction saved." } } });
    emit({ type: "tool.execution_start", data: { toolCallId: "t2", toolName: "read" } });
    emit({ type: "tool.execution_complete", data: { toolCallId: "t2", success: true } });
  };
  await ws.send(chat, "Check");
  assert.equal(ws.state.runs[0].steps.length, 2);
  for (const snapshot of [...seen, restart().snapshot()]) {
    for (const run of snapshot.runs) assert.ok(!run.steps?.some(s => s.id === "t1"));
  }
  assert.deepEqual(ws.snapshot().runs[0].steps.map(s => s.name), ["read"]);
});

test("a reaction the bot answers is shown and kept as a reply", async (t) => {
  const { ws, script, seen } = setup(t);
  const { chat, index, time } = await greeted(ws);
  script.reply = ["Want me to", " go deeper on that?"];
  const from = seen.length;
  ws.reactToMessage(chat, index, time, "🤔", "owner");
  const run = await reactionRun(ws, chat);
  assert.equal(run.status, "Completed", run.detail);
  assert.equal(run.revealed, true);
  assert.equal(run.notify, undefined, "a real reply notifies as any reply does");
  const messages = ws.chat(chat).messages;
  assert.equal(messages.at(-1).role, "assistant");
  assert.equal(messages.at(-1).text, "Want me to go deeper on that?");
  assert.equal(messages.filter((m) => m.role === "user").length, 1, "the reaction's prompt is not a message");
  assert.ok(seen.slice(from).some((snapshot) => snapshot.runs.some((r) => r.id === run.id)), "the turn was shown once it replied");
  assert.ok(ws.chat(chat).unread);
});

test("a bot may answer a reaction with a reaction of its own, and nothing else shows", async (t) => {
  const { ws, script, seen } = setup(t);
  const { chat, index, time } = await greeted(ws);
  const before = ws.chat(chat).messages.length;
  script.act = (tool) => tool("react", { emoji: "❤️" });
  script.reply = ["[SILENT]"];
  const from = seen.length;
  ws.reactToMessage(chat, index, time, "❤️", "owner");
  const run = await reactionRun(ws, chat);
  assert.equal(run.status, "Completed", run.detail);
  assert.equal(ws.chat(chat).messages.length, before, "no new message");
  const person = ws.chat(chat).messages.findLast((m) => m.role === "user");
  assert.deepEqual(person.reactions, [{ actor: "bot:pip", emoji: "❤️" }], "the bot's ❤️ is on the person's latest message");
  for (const snapshot of seen.slice(from)) assert.equal(shows(snapshot, chat, run.id), false);
  assert.match(script.prompts.at(-1), /a reaction of your own \(react/);
  assert.doesNotMatch(script.prompts.at(-1), /don't react back/);
});

test("only a person's reaction to a bot's finished message, in a one-bot chat, starts a turn", async (t) => {
  const { ws } = setup(t);
  const { chat, index, time } = await greeted(ws);
  const user = ws.chat(chat).messages[0];
  ws.reactToMessage(chat, 0, user.time, "👍", "owner");
  ws.reactToMessage(chat, index, time, "👍", "bot:pip");
  assert.equal(await reactionRun(ws, chat), undefined);
  // A group chat's members answer messages, not reactions.
  const group = ws.createGroupChat?.(["pip", "scout"]);
  if (group) {
    ws.chat(group).messages.push({ role: "assistant", botId: "pip", text: "Hi all", time: Date.now() });
    ws.reactToMessage(group, ws.chat(group).messages.length - 1, ws.chat(group).messages.at(-1).time, "👍", "owner");
    assert.equal(await reactionRun(ws, group), undefined);
  }
});

test("reactions made together are one turn, and a message from the person replaces it", async (t) => {
  const { ws, script } = setup(t);
  const { chat, index, time } = await greeted(ws);
  const sent = script.prompts.length;
  script.reply = ["[SILENT]"];
  ws.reactToMessage(chat, index, time, "👍", "owner");
  ws.reactToMessage(chat, index, time, "❤️", "owner");
  await reactionRun(ws, chat);
  assert.equal(script.prompts.length, sent + 1, "one turn");
  assert.match(script.prompts.at(-1), /reacted ❤️/);
  assert.doesNotMatch(script.prompts.at(-1), /reacted 👍/, "the reaction they changed it from isn't told");

  // A reaction, then the person writes before its turn begins: only their message runs.
  ws.reactionTurns.debounceMs = 200;
  ws.reactToMessage(chat, index, time, "🎉", "owner");
  script.reply = ["Sure."];
  await ws.send(chat, "Also, one more thing");
  assert.match(script.prompts.at(-1), /reacted 🎉/);
  assert.doesNotMatch(script.prompts.at(-1), /reacted ❤️/);
  await wait(250);
  assert.equal(ws.state.runs.filter((r) => r.reaction).length, 1, "no second reaction turn");
});

test("the person's message during a reaction's hidden turn ends that turn and goes next", async (t) => {
  const { ws, script } = setup(t);
  const { chat, index, time } = await greeted(ws);
  let release;
  script.hold = () => new Promise((resolve) => (release = resolve));
  script.release = () => release?.();
  script.reply = ["[SIL", "ENT]"];
  ws.reactToMessage(chat, index, time, "👍", "owner");
  for (let i = 0; i < 100 && !release; i++) await wait(5);
  assert.ok(release, "the reaction's turn is streaming");
  script.hold = null;
  script.reply = ["Here you go."];
  assert.equal(ws.submit(chat, "What about tomorrow?"), null, "queued behind the hidden turn");
  release();
  for (let i = 0; i < 200 && ws.chat(chat).messages.at(-1)?.text !== "Here you go."; i++) await wait(5);
  const run = ws.state.runs.find((r) => r.reaction);
  assert.equal(run.status, "Stopped");
  assert.equal(ws.chat(chat).messages.at(-1).text, "Here you go.");
  assert.ok(!ws.chat(chat).messages.some((m) => /SIL/.test(m.text ?? "")));
});

test("a plan near its limits spends no turn on a reaction, and the bot is told how much is used", async (t) => {
  const { ws, script } = setup(t);
  const { chat, index, time } = await greeted(ws);
  let used = 95;
  ws.reactionTurns.usage = async () => ({ limits: [{ label: "monthly premium requests", percentUsed: used }, { label: "chat", unlimited: true }] });
  ws.reactToMessage(chat, index, time, "👍", "owner");
  await wait(40);
  assert.equal(await reactionRun(ws, chat), undefined, "no turn at 95% used");

  used = 62;
  script.reply = ["[SILENT]"];
  ws.reactToMessage(chat, index, time, "🙏", "owner");
  assert.ok(await reactionRun(ws, chat));
  assert.match(script.prompts.at(-1), /has used 62% of its monthly premium requests/);
});

test("a bot gets at most its daily number of reaction turns", async (t) => {
  const { ws } = setup(t);
  const { chat, index, time } = await greeted(ws);
  ws.reactionTurns.counts.set("pip", { day: new Date().toDateString(), n: PER_DAY });
  ws.reactToMessage(chat, index, time, "👍", "owner");
  await wait(40);
  assert.equal(await reactionRun(ws, chat), undefined);
});

test("bots are told about reactions and about confirming a routine's notifications", async (t) => {
  const { ws } = setup(t);
  const chat = ws.chat(ws.createChat("pip"));
  const text = ws.instructionsFor(chat, ws.bot("pip"), { id: "r" });
  assert.match(text, /Read incoming reactions with the original message and conversation/);
  assert.match(text, /never announce a reaction/);
  assert.match(text, /Never .*treat a reaction as authorization/);
  // The bot judges a reaction by what it means in the conversation: no emoji is named as one to answer or not.
  const guidance = text.match(/\n## Replies\n[^\n]*/)[0];
  assert.doesNotMatch(guidance, /\p{Extended_Pictographic}/u);
  const told = reactionPrompt([{ emoji: "👍", text: "Done.", latest: true }]).split("\n").filter((line) => !line.startsWith("- "));
  for (const line of told) assert.doesNotMatch(line, /\p{Extended_Pictographic}/u, line);
  assert.match(text, /\[SILENT\]/);
  assert.match(text, /send brief user-facing progress updates alongside your tool calls/);
  assert.match(text, /60-90 seconds of work.*natural break/);
  assert.match(text, /nothing changed.*skip the update/i);
  assert.match(text, /never .*extra calls.*update/i);
  assert.match(text, /Before routine_create, confirm only what the person hasn't said: cadence and timezone, where results go \(deliver\) and whether it notifies/);
  assert.match(text, /today_routine to keep one panel fresh \(it updates silently and alerts only on failure\)/);
});

test("streamed text is held back only while it can still be [SILENT]", () => {
  for (const text of ["", "  ", "[", "[SIL", " [SILENT", "[SILENT]", "[SILENT]\n"]) assert.equal(mayBeSilent(text), true, JSON.stringify(text));
  for (const text of ["Hi", "[S]", "[SILENT] but", "Sure [SILENT]"]) assert.equal(mayBeSilent(text), false, JSON.stringify(text));
  assert.deepEqual(mostUsed({ limits: [{ label: "a", percentRemaining: 30 }, { label: "b", percentUsed: 20 }, { label: "c", unlimited: true, percentUsed: 100 }] }), { percent: 70, label: "a" });
  assert.equal(mostUsed({ limits: [] }), null);
  assert.match(reactionPrompt([{ emoji: "👍", text: "x".repeat(900), latest: false }]), /an earlier message of yours: “x{599}…”/);
});

test("a child-result reaction turn reveals on tool use and is never silently aborted when the person writes", async (t) => {
  const { ws, script, seen } = setup(t);
  const { chat } = await greeted(ws);
  let releaseTool;
  let toolStarted;
  const toolWait = new Promise((r) => (toolStarted = r));
  script.act = async (_tool, emit) => {
    emit({ type: "tool.execution_start", data: { toolCallId: "tc1", toolName: "bash", arguments: { command: "echo hi" } } });
    toolStarted();
    await new Promise((r) => (releaseTool = r));
    emit({ type: "tool.execution_complete", data: { toolCallId: "tc1", success: true, result: { content: "hi" } } });
  };
  script.reply = ["Finished fixing the PR."];
  const from = seen.length;
  const childTurn = ws.reactionTurn(chat, "Teammate result data", { child: { kind: "Teammate", runId: ws.state.runs[0].id } });
  await toolWait;
  const childRun = ws.state.runs.find((r) => r.reaction && r.childOf);
  assert.ok(childRun, "child-result run exists");
  assert.equal(childRun.revealed, true, "revealed immediately when substantive tool work starts");
  assert.ok(seen.slice(from).some((s) => s.runs.some((r) => r.id === childRun.id)), "visible in snapshots while running tools");

  // Person sends a follow-up while the child-result turn is still running tools: it queues instead of aborting the turn.
  script.act = null;
  const queued = ws.submit(chat, "Any update?");
  assert.equal(queued, null, "queued behind the active child-result turn");
  assert.equal(ws.active.get(chat)?.stopped, false, "child-result turn was NOT silently aborted");

  // Let the child-result turn finish, then the queued message runs next.
  releaseTool();
  await childTurn;
  assert.equal(childRun.status, "Completed", "child-result turn completed instead of being Stopped");
  for (let i = 0; i < 200 && ws.chat(chat).messages.filter((m) => m.role === "assistant").length < 3; i++) await wait(5);
  assert.ok(ws.chat(chat).messages.some((m) => m.text === "Finished fixing the PR."));
});

test("a child-result turn is not silently aborted even before its first tool or text token arrives", async (t) => {
  const { ws, script } = setup(t);
  const { chat } = await greeted(ws);
  let release;
  script.hold = () => new Promise((r) => (release = r));
  script.release = () => release?.();
  script.reply = ["[SIL", "ENT]"];
  const childTurn = ws.reactionTurn(chat, "Teammate result data", { child: { kind: "Teammate", runId: ws.state.runs[0].id } });
  for (let i = 0; i < 100 && !release; i++) await wait(5);
  assert.ok(release);
  script.hold = null;
  script.reply = ["Got your message."];
  ws.submit(chat, "Checking in");
  assert.equal(ws.active.get(chat)?.stopped, false, "childOf turn must not be stopped on submit");
  release();
  await childTurn;
  const childRun = ws.state.runs.find((r) => r.reaction && r.childOf);
  assert.equal(childRun.status, "Completed");
  for (let i = 0; i < 200 && ws.chat(chat).messages.at(-1)?.text !== "Got your message."; i++) await wait(5);
  assert.equal(ws.chat(chat).messages.at(-1).text, "Got your message.");
});

test("a different author's steer message never injects into an owner-authorized live child turn", async (t) => {
  const { ws, script } = setup(t);
  const { chat } = await greeted(ws);
  const steered = [];
  let releaseTurn;
  let turnReady;
  const readyWait = new Promise((r) => (turnReady = r));
  const origSend = ws.sendOrRecover.bind(ws);
  ws.sendOrRecover = async (session, run, task, bot, input, onReady) => {
    if (run.childOf) {
      onReady?.(async (msg) => { steered.push(msg); return true; });
      turnReady();
      await new Promise((r) => (releaseTurn = r));
      return { text: "Owner child finished." };
    }
    return origSend(session, run, task, bot, input, onReady);
  };
  const childTurn = ws.reactionTurn(chat, "Teammate result data", { child: { kind: "Teammate", runId: ws.state.runs[0].id } });
  await readyWait;

  // Chat-only member submits with delivery="steer" during owner's active child turn.
  ws.submit(chat, "Member follow-up", { delivery: "steer", author: { memberId: "m1", name: "Ana" } });
  await wait(25);
  assert.equal(steered.length, 0, "live owner session must receive zero steered input from a different author");
  assert.equal(ws.active.get(chat)?.stopped, false, "owner child turn continues uninterrupted");

  // Owner finishes, then member's queued message starts a fresh turn under member's author identity.
  script.reply = ["Member turn answer."];
  releaseTurn();
  await childTurn;
  for (let i = 0; i < 200 && ws.chat(chat).messages.at(-1)?.text !== "Member turn answer."; i++) await wait(5);
  const memberMsg = ws.chat(chat).messages.find((m) => m.role === "user" && m.text === "Member follow-up");
  assert.equal(memberMsg?.author?.memberId, "m1");
  assert.equal(memberMsg?.steeredRunId, undefined, "delivered as its own fresh turn, not steered into owner run");
});
