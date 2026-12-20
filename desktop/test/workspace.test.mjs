import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";

test("a chat survives reopen, resumes its session and records one work item per prompt", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const handlers = new Set();
  const session = {
    on: (handler) => (handlers.add(handler), () => handlers.delete(handler)),
    emit: (event) => handlers.forEach((handler) => handler(event)),
    disconnect: async () => {},
    send: async ({ prompt }) => {
      const messageId = "message:" + prompt;
      session.emit({ type: "user.message", id: messageId, data: { messageId } });
      session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: prompt } });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
      return messageId;
    },
  };
  const client = async () => ({
    createSession: async (cfg) => {
      calls.push(cfg.sessionId);
      return session;
    },
    resumeSession: async (id) => {
      calls.push(id);
      return session;
    },
  });
  const open = () =>
    new Workspace(
      dir,
      client,
      () => {},
      () => ({ kind: "reject" }),
    );
  const first = open();
  const bot = first.addBot({
    name: "Nova",
    role: "Editor",
    instructions: "Edit prose",
    face: "idle",
  });
  const id = first.createChat(bot);
  const started = first.send(id, "First");
  assert.throws(() => first.send(id, "Overlap"));
  await started;
  const second = open();
  await second.send(id, "Second");
  assert.deepEqual(calls, [id, id]);
  assert.deepEqual(
    second.state.chats[0].messages.map((m) => m.text),
    ["First", "First", "Second", "Second"],
  );
  assert.deepEqual(
    second.state.runs.map((r) => r.status),
    ["Completed", "Completed"],
  );
  const source = "    indented\n**bold**  \n";
  await second.send(id, source);
  assert.equal(open().state.chats[0].messages.at(-2).text, source);
});

test("a failed reply can be retried and an active run resumes in place after restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handlers = new Set();
  const emit = (event) => handlers.forEach((handler) => handler(event));
  const session = {
    on: (handler) => (handlers.add(handler), () => handlers.delete(handler)),
    emit,
    send: async () => {
      throw new Error("Copilot is unavailable");
    },
    abort: async () => {},
    disconnect: async () => {},
  };
  const client = async () => ({
    createSession: async () => session,
    resumeSession: async () => session,
  });
  const open = () =>
    new Workspace(
      dir,
      client,
      () => {},
      () => ({ kind: "reject" }),
    );
  const workspace = open();
  const id = workspace.createChat("pip");
  await workspace.send(id, "Hello");
  assert.equal(workspace.state.runs[0].status, "Needs you");
  assert.match(workspace.state.runs[0].detail, /unavailable/);
  session.send = async () => {
    const messageId = "message:retry";
    emit({ type: "user.message", id: messageId, data: { messageId } });
    emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: "Hello again" } });
    emit({ type: "session.idle", data: { mode: "interactive" } });
    return messageId;
  };
  await workspace.send(id, "Retry");
  assert.equal(workspace.state.runs[0].status, "Completed");
  let finish;
  session.send = () =>
    new Promise((resolve) => {
      finish = () => {
        const messageId = "message:stopped";
        emit({ type: "user.message", id: messageId, data: { messageId } });
        emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: "late" } });
        emit({ type: "session.idle", data: { mode: "interactive" } });
        resolve(messageId);
      };
    });
  const started = workspace.send(id, "One more");
  await new Promise((resolve) => setImmediate(resolve));
  const again = open();
  const resumed = [];
  session.send = async ({ prompt }) => {
    resumed.push(prompt);
    const messageId = "message:resume";
    emit({ type: "user.message", id: messageId, data: { messageId } });
    emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: "Finished after restart" } });
    emit({ type: "session.idle", data: { mode: "interactive" } });
    return messageId;
  };
  assert.equal(again.state.runs[0].status, "Working");
  await Promise.all(again.resumeActive());
  assert.match(resumed[0], /One more/);
  assert.match(resumed[0], /continue/i);
  assert.equal(again.state.runs[0].id, workspace.state.runs[0].id);
  assert.equal(again.state.runs[0].status, "Completed");
  assert.deepEqual(again.chat(id).messages.slice(-2).map((m) => m.text), ["One more", "Finished after restart"]);
  assert.deepEqual(again.resumeActive(), []);
  await workspace.stop(id);
  finish();
  await started;
  assert.equal(workspace.state.runs[0].status, "Stopped");
  assert.equal(Object.keys(workspace.snapshot().streams).length, 0);
});

test("the side menu's places, their order and its collapsed state are settings", async (t) => {
  const { mkdtempSync, rmSync, writeFileSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { SIDEBAR, SIDEBAR_USUAL, sidebarField } = await import("../desktop/preferences.mjs");
  const dir = mkdtempSync(join(tmpdir(), "botkins-sidebar-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Workspace(dir, async () => ({}), () => {});
  const after = (...first) => [...first, ...SIDEBAR.filter((place) => !first.includes(place))];
  // Every place can be on the menu. A new menu is short: the rest are tiles on the All page.
  assert.deepEqual(SIDEBAR, ["Home", "Today", "Chats", "Work", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"]);
  assert.deepEqual(SIDEBAR_USUAL, ["Home", "Chats", "Work", "Projects", "Tasks", "Spaces"]);
  const off = ["Today", "Routines", "Wiki", "Market", "Activity", "Usage"];
  assert.deepEqual(ws.state.settings.sidebar, { order: [...SIDEBAR], hidden: off, collapsed: false });
  // A new order names the places it cares about; the rest follow in their usual order. Unknown and repeated names are dropped.
  ws.setPreferences({ sidebar: { order: ["Wiki", "Chats", "Nope", "Wiki"] } });
  assert.deepEqual(ws.state.settings.sidebar, { order: after("Wiki", "Chats"), hidden: off, collapsed: false }, "reordering is not a choice about icons, and takes nothing off the menu or onto it");
  // The places kept off the menu are a list of their own, kept in the usual order. Unknown and repeated names are dropped.
  ws.setPreferences({ sidebar: { hidden: ["Usage", "Home", "Nope", "Usage"] } });
  assert.deepEqual(ws.state.settings.sidebar, { order: after("Wiki", "Chats"), hidden: ["Home", "Usage"], collapsed: false }, "taking places off keeps the order");
  ws.setPreferences({ sidebar: { hidden: [] } });
  assert.deepEqual(ws.state.settings.sidebar.hidden, [], "every place can be on the menu at once");
  ws.setPreferences({ sidebar: { hidden: ["Market"] } });
  // Opening the menu is the person's choice, and is kept as one.
  ws.setPreferences({ sidebar: { collapsed: false } });
  assert.deepEqual(ws.state.settings.sidebar, { order: after("Wiki", "Chats"), hidden: ["Market"], collapsed: false, picked: true }, "opening keeps the order and the places");
  ws.setPreferences({ sidebar: { order: [...SIDEBAR].reverse() } });
  assert.equal(ws.state.settings.sidebar.collapsed, false, "reordering keeps the open menu");
  for (const bad of ["Home", ["Home"], { order: "Home" }, { order: [1] }, { hidden: "Wiki" }, { hidden: [1] }, { collapsed: "yes" }, { picked: "yes" }])
    assert.throws(() => ws.setPreferences({ sidebar: bad }), /side menu/);
  // It survives a restart.
  const again = new Workspace(dir, async () => ({}), () => {});
  assert.deepEqual(again.state.settings.sidebar, { order: [...SIDEBAR].reverse(), hidden: ["Market"], collapsed: false, picked: true });
  again.setPreferences({ sidebar: { collapsed: true } });
  assert.deepEqual(new Workspace(dir, async () => ({}), () => {}).state.settings.sidebar, { order: [...SIDEBAR].reverse(), hidden: ["Market"], collapsed: true, picked: true }, "so does collapsing it again");
  assert.deepEqual(sidebarField({ order: ["Chats", "Home"] }).order, after("Chats", "Home"));
  // Places that no longer exist are dropped. The remaining places keep their order.
  assert.deepEqual(sidebarField({ order: ["Wiki", "Old page", "Home", "Projects"], collapsed: true }).order, after("Wiki", "Home", "Projects"));
  // A menu saved before places could be taken off it showed six places and the spaces. One left in
  // the usual order becomes today's shorter menu. One the person had put in their own order keeps
  // all six. Either way the places added since start as tiles on the All page.
  assert.deepEqual(sidebarField({ order: ["Home", "Today", "Chats", "Work", "Wiki", "Market"] }).hidden, off);
  assert.deepEqual(sidebarField({ order: ["Home", "Today"] }).hidden, off, "an order that changes nothing is the usual order");
  assert.deepEqual(sidebarField({ order: ["Wiki", "Chats"] }).hidden, ["Projects", "Tasks", "Routines", "Activity", "Usage"]);
  // A client from before then sends only an order: the places off the menu stay as they were.
  assert.deepEqual(sidebarField({ order: ["Work"] }, { order: SIDEBAR, hidden: ["Home"], collapsed: true, picked: true }), { order: after("Work"), hidden: ["Home"], collapsed: true, picked: true });
  const old = join(dir, "old");
  mkdirSync(old);
  writeFileSync(join(old, "workspace.json"), JSON.stringify({ bots: [], chats: [], runs: [], settings: { sidebar: { order: ["Work", "Home"], collapsed: "broken" } } }));
  assert.deepEqual(new Workspace(old, async () => ({}), () => {}).state.settings.sidebar, { order: [...SIDEBAR], hidden: off, collapsed: false }, "a damaged setting falls back to the usual menu");
  // A menu saved open before the choice was recorded was only the usual menu of its day: it becomes
  // today's usual menu, in its own order. Only an explicitly picked collapse overrides the default.
  const earlier = join(dir, "earlier");
  mkdirSync(earlier);
  writeFileSync(join(earlier, "workspace.json"), JSON.stringify({ bots: [], chats: [], runs: [], settings: { sidebar: { order: ["Work", "Home"], collapsed: false } } }));
  const moved = new Workspace(earlier, async () => ({}), () => {});
  assert.deepEqual(moved.state.settings.sidebar, { order: after("Work", "Home"), hidden: ["Projects", "Tasks", "Routines", "Activity", "Usage"], collapsed: false });
  assert.deepEqual(sidebarField({ order: SIDEBAR, collapsed: true }), { order: [...SIDEBAR], hidden: off, collapsed: false });
  // Once opened by the person, it stays open across restarts, and so do the places.
  moved.setPreferences({ sidebar: { collapsed: false } });
  const kept = new Workspace(earlier, async () => ({}), () => {}).state.settings.sidebar;
  assert.equal(kept.collapsed, false);
  assert.deepEqual(kept.hidden, ["Projects", "Tasks", "Routines", "Activity", "Usage"], "a menu made whole once is not made over again");
});

test("a turn's live text starts a new paragraph when a new message begins", async () => {
  const { appendStream } = await import("../desktop/workspace.mjs");
  // The Copilot runtime: two pieces of commentary around a tool call, each under its own message id.
  const task = { stream: "" };
  for (const data of [
    { messageId: "a", deltaContent: "I'll pull a fresh copy of today's" },
    { messageId: "a", deltaContent: " calendar." },
    { messageId: "b", deltaContent: "Two calendars had more results" },
    { messageId: "b", deltaContent: ", so I'm getting the rest." },
  ])
    appendStream(task, data);
  assert.equal(task.stream, "I'll pull a fresh copy of today's calendar.\n\nTwo calendars had more results, so I'm getting the rest.");
  // A message that starts with nothing adds no break yet; one that follows a line break adds none either.
  appendStream(task, { messageId: "c", deltaContent: "" });
  assert.ok(task.stream.endsWith("the rest."));
  appendStream(task, { messageId: "c", deltaContent: "Done." });
  assert.ok(task.stream.endsWith("the rest.\n\nDone."));
  const listed = { stream: "First.\n" };
  appendStream(listed, { messageId: "x", deltaContent: "one" });
  appendStream(listed, { messageId: "y", deltaContent: "two" });
  assert.equal(listed.stream, "First.\none\n\ntwo");
  // The other providers' adapters send no id and put their own break in: their text is taken as it comes.
  const plain = { stream: "" };
  for (const deltaContent of ["One.", "\n\n", "Two."]) appendStream(plain, { deltaContent });
  assert.equal(plain.stream, "One.\n\nTwo.");
});

// A chat's context meter counts to the catalog's limit for the model (maxPrompt, else contextWindow).
function metering(t, known) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-meter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Workspace(dir, async () => ({}), () => {}, () => ({ kind: "reject" }));
  const asked = [];
  ws.providers.known = (selection) => (asked.push(selection), typeof known === "function" ? known(selection) : known);
  return { ws, asked };
}
const usage = (data = { currentTokens: 1200, tokenLimit: 128000 }, extra = {}) => ({ type: "session.usage_info", data, ...extra });
const selection = { model: "gpt-x", provider: "codex" };

test("a context report counts to the model's prompt limit when the catalog has one", (t) => {
  const { ws, asked } = metering(t, { id: "gpt-x", maxPrompt: 258400, contextWindow: 272000 });
  const out = ws.metered(usage(), selection);
  assert.deepEqual(out.data, { currentTokens: 1200, tokenLimit: 258400 });
  assert.deepEqual(asked, [selection], "the catalog is asked about the chat's own model");
});

test("a context report counts to the model's window when the catalog has no prompt limit", (t) => {
  const { ws } = metering(t, { id: "gpt-x", contextWindow: 272000 });
  assert.equal(ws.metered(usage(), selection).data.tokenLimit, 272000);
});

test("a context report keeps what the harness reported when the catalog knows neither limit", (t) => {
  for (const known of [{ id: "gpt-x" }, { id: "gpt-x", maxOutput: 4000 }, null, undefined]) {
    const { ws } = metering(t, known);
    const event = usage();
    assert.equal(ws.metered(event, selection), event, "the same event, untouched");
    assert.equal(event.data.tokenLimit, 128000);
  }
});

test("the meter changes only the limit of a report, and leaves the event it was given as it was", (t) => {
  const { ws } = metering(t, { id: "gpt-x", contextWindow: 272000 });
  const event = usage({ currentTokens: 5, tokenLimit: 100, extra: "kept" }, { id: "e1" });
  const out = ws.metered(event, selection);
  assert.deepEqual(out, { type: "session.usage_info", id: "e1", data: { currentTokens: 5, tokenLimit: 272000, extra: "kept" } });
  assert.equal(event.data.tokenLimit, 100, "the original is not changed");
});

test("events of other types are left alone", (t) => {
  const { ws, asked } = metering(t, { id: "gpt-x", contextWindow: 272000 });
  for (const event of [{ type: "assistant.usage", data: { tokenLimit: 1 } }, { type: "assistant.message_delta", data: { deltaContent: "hi" } }, { type: "session.idle", data: {} }]) assert.equal(ws.metered(event, selection), event);
  assert.deepEqual(asked, [], "the catalog is not even asked");
});

test("a report from a helper agent is left alone", (t) => {
  const { ws } = metering(t, { id: "gpt-x", contextWindow: 272000 });
  const event = usage(undefined, { agentId: "t5" });
  assert.equal(ws.metered(event, selection), event);
  assert.equal(event.data.tokenLimit, 128000);
});

test("a report with no data, and no event at all, are left alone", (t) => {
  const { ws } = metering(t, { id: "gpt-x", contextWindow: 272000 });
  const bare = { type: "session.usage_info" };
  assert.equal(ws.metered(bare, selection), bare);
  assert.equal(ws.metered(undefined, selection), undefined);
  assert.equal(ws.metered(null, selection), null);
});

test("a context report is metered by the provider that serves the chat's model", (t) => {
  const { ws } = metering(t, (s) => (s.provider === "claude" ? { contextWindow: 1_000_000 } : { contextWindow: 200000 }));
  assert.equal(ws.metered(usage(), { model: "opus", provider: "claude" }).data.tokenLimit, 1_000_000);
  assert.equal(ws.metered(usage(), { model: "gpt-x", provider: "codex" }).data.tokenLimit, 200000);
});

test("a stopped turn stays stopped across a crash, and its queued message is delivered once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-stopped-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { fakeClient } = await import("./fake-copilot.mjs");
  const pending = Promise.withResolvers();
  const { client } = fakeClient(() => pending.promise);
  const first = new Workspace(dir, client, () => {});
  const id = first.createChat("pip");
  const old = first.send(id, "Stop this");
  await new Promise((resolve) => setImmediate(resolve));
  first.submit(id, "Do this next with /review and @Pip", { clientMessageId: "queued-before-restart", promptTags: ["/review", "@Pip", "@Pip", "#not-in-text", "next", null] });
  await first.stop(id);
  const replacement = fakeClient();
  const again = new Workspace(dir, replacement.client, () => {});
  again.resumeActive();
  await again.active.get(id).done;
  assert.deepEqual(again.state.runs.map((r) => r.status), ["Completed", "Stopped"]);
  assert.deepEqual(replacement.log.sent.map(([, prompt]) => prompt), ["Do this next with /review and @Pip"]);
  const delivered = again.chat(id).messages.find(m => m.clientMessageId === "queued-before-restart");
  assert.deepEqual(delivered.promptTags, ["/review", "@Pip"]);
  assert.equal(again.queues.size, 0);
  first.closing = true;
  pending.resolve({ data: { content: "" } });
  await old;
});

test("live speech streams into the chat and reopens as one user message", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-voice-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => new Workspace(dir, async () => ({}), () => {});
  const ws = open();
  const id = ws.createChat("pip");
  assert.equal(typeof ws.recordVoiceLine, "function");
  ws.recordVoiceLine(id, "call:u1", "Turn", false);
  assert.equal(ws.chat(id).messages.at(-1).text, "Turn");
  ws.recordVoiceLine(id, "call:u1", "Turn left.", true);
  const restored = open();
  restored.recordVoiceLine(id, "call:u1", "Turn", false);
  assert.deepEqual(restored.chat(id).messages.map(m => [m.role, m.text]), [["user", "Turn left."]]);
  assert.equal(restored.state.runs.filter(r => r.chatId === id).length, 0);
});

for (const late of [false, true]) {
  test(`live voice keeps one turn when the transcript arrives ${late ? "after" : "before"} the tool`, async t => {
    const { VoiceDesk } = await import("../desktop/voicedesk.mjs");
    const { fakeClient } = await import("./fake-copilot.mjs");
    const dir = mkdtempSync(join(tmpdir(), "voice-turn-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { client, log } = fakeClient(async () => ({ data: { content: "Rain. [Forecast](https://example.com)" } }));
    const open = () => new Workspace(dir, client, () => {});
    const ws = open();
    const chat = ws.createChat("pip");
    const desk = new VoiceDesk({ workspace: () => ws });
    desk.noteSession("call", { chatId: chat });
    const heard = () => desk.heard("call", "Do I need my umbrella?", true, { item: "mic" });
    if (!late) heard();
    await desk.liveTool("call", "ask_bot", { request: "Check today's weather." });
    if (late) heard();
    const rows = w => w.chat(chat).messages.map(m => [m.role, m.voiceCaption ?? m.text]);
    const expected = [["user", "Do I need my umbrella?"], ["assistant", "Rain. [Forecast](https://example.com)"]];
    assert.deepEqual(rows(ws), expected);
    assert.match(log.sent[0][1], /Check today's weather/);
    desk.heard("call", "Bring", false, { role: "assistant", item: "recap" });
    assert.deepEqual(rows(ws), [expected[0], ["assistant", "Bring"]]);
    desk.heard("call", "Bring one.", true, { role: "assistant", item: "recap" });
    assert.deepEqual(rows(open()), expected);
    desk.heard("call", "Thanks", true, { item: "next" });
    desk.heard("call", "Any", false, { role: "assistant", item: "direct" });
    assert.deepEqual(rows(ws).slice(-2), [["user", "Thanks"], ["assistant", "Any"]]);
    desk.heard("call", "time.", false, { role: "assistant", item: "direct" });
    desk.forget("call");
    assert.deepEqual(rows(open()).slice(-2), [["user", "Thanks"], ["assistant", "Anytime."]]);
  });
}

test("a voice acknowledgement and tool share the input item even before its words arrive", async t => {
  const { VoiceDesk } = await import("../desktop/voicedesk.mjs");
  const { fakeClient } = await import("./fake-copilot.mjs");
  const dir = mkdtempSync(join(tmpdir(), "voice-overlap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Workspace(dir, fakeClient().client, () => {});
  const chat = ws.createChat("pip");
  const desk = new VoiceDesk({ workspace: () => ws });
  desk.noteSession("call", { chatId: chat });
  desk.heard("call", "", false, { item: "input", started: true });
  desk.heard("call", "Checking.", true, { role: "assistant", item: "ack" });
  await desk.liveTool("call", "ask_bot", { request: "Check the list" });
  desk.heard("call", "Anything on my list?", true, { item: "input" });
  assert.deepEqual(ws.chat(chat).messages.map(m => m.text), ["Anything on my list?", "Checking.", "ok"]);
  const ack = ws.chat(chat).messages[1];
  assert.equal(ack.role, "assistant");
  assert.equal(ack.runId, undefined, "voice acknowledgement stays a standalone chat message, not part of the work block");
  assert.equal(ack.interim, undefined);
});

test("live voice transcripts spoken while ask_bot is still running stay outside the running run", async t => {
  const { VoiceDesk } = await import("../desktop/voicedesk.mjs");
  const { fakeClient } = await import("./fake-copilot.mjs");
  const dir = mkdtempSync(join(tmpdir(), "voice-midturn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let finishTurn;
  const { client } = fakeClient(() => new Promise((resolve) => {
    finishTurn = () => resolve({ data: { content: "Finished the refactor." } });
  }));
  const ws = new Workspace(dir, client, () => {});
  const chat = ws.createChat("pip");
  const desk = new VoiceDesk({ workspace: () => ws });
  desk.noteSession("call", { chatId: chat });
  desk.heard("call", "Refactor the parser", true, { item: "u1" });
  const asking = desk.liveTool("call", "ask_bot", { request: "Refactor the parser" });
  await new Promise((r) => setImmediate(r));
  desk.heard("call", "Sure, starting on that now.", true, { role: "assistant", item: "a1" });
  desk.heard("call", "How is it going?", true, { item: "u2" });
  desk.heard("call", "Still running through the tests.", true, { role: "assistant", item: "a2" });
  const during = ws.chat(chat).messages;
  assert.deepEqual(during.map((m) => [m.role, m.text]), [
    ["user", "Refactor the parser"],
    ["assistant", "Sure, starting on that now."],
    ["user", "How is it going?"],
    ["assistant", "Still running through the tests."],
  ]);
  assert.ok(during[0].runId, "the ask_bot prompt owns the running turn");
  for (const line of during.slice(1)) {
    assert.equal(line.runId, undefined, "mid-turn voice lines are not attached to the running turn");
    assert.equal(line.interim, undefined, "mid-turn voice lines are not marked as work-block interims");
  }
  finishTurn();
  await asking;
  const after = ws.chat(chat).messages;
  assert.equal(after.at(-1).text, "Finished the refactor.");
  assert.equal(after.at(-1).runId, during[0].runId);
});

test("longPromptCache is on by default, takes only on or off, and is kept across a restart", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-prompt-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Workspace(dir, async () => ({}), () => {});
  assert.equal(ws.state.settings.longPromptCache, true);
  for (const bad of ["yes", "on", 1, null]) assert.throws(() => ws.setPreferences({ longPromptCache: bad }), /on or off/);
  assert.equal(ws.state.settings.longPromptCache, true, "a refused value changes nothing");
  ws.setPreferences({ longPromptCache: false });
  assert.equal(ws.state.settings.longPromptCache, false);
  assert.equal(new Workspace(dir, async () => ({}), () => {}).state.settings.longPromptCache, false);
});

test("toolLoading defaults to auto, upgrades a missing legacy setting to auto, and keeps saved always and deferred across restarts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-tool-loading-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // A fresh install is on Auto: on demand on the Botkins harness, up front elsewhere (tool-defer.mjs toolLoadingFor).
  const fresh = new Workspace(dir, async () => ({}), () => {});
  assert.equal(fresh.state.settings.toolLoading, "auto");
  for (const bad of ["all", "eager", true, 1, null, ""]) {
    assert.throws(() => fresh.setPreferences({ toolLoading: bad }), /auto, always or deferred/);
  }
  assert.equal(fresh.state.settings.toolLoading, "auto", "refused value changes nothing");

  // An install saved before toolLoading existed, with legacy modelToolLoading overrides, upgrades to Auto.
  const legacyDir = mkdtempSync(join(tmpdir(), "botkins-tool-loading-legacy-"));
  t.after(() => rmSync(legacyDir, { recursive: true, force: true }));
  const seed = new Workspace(legacyDir, async () => ({}), () => {});
  delete seed.state.settings.toolLoading;
  seed.state.settings.modelToolLoading = { "gpt-5.4": "defer", "claude/claude-opus-4-7": "all" };
  seed.save();
  const migrated = new Workspace(legacyDir, async () => ({}), () => {});
  assert.equal(migrated.state.settings.toolLoading, "auto", "a missing setting upgrades to auto");
  assert.equal(Object.hasOwn(migrated.state.settings, "modelToolLoading"), false, "legacy modelToolLoading is migrated away on load");
  assert.equal(Object.hasOwn(new Workspace(legacyDir, async () => ({}), () => {}).state.settings, "modelToolLoading"), false);

  // An unknown value also becomes auto.
  migrated.state.settings.toolLoading = "legacy-defer";
  migrated.save();
  assert.equal(new Workspace(legacyDir, async () => ({}), () => {}).state.settings.toolLoading, "auto");

  // A saved "always" is kept: the earlier default wrote it into every install, so it can't be told from a choice.
  const savedAlways = new Workspace(legacyDir, async () => ({}), () => {});
  savedAlways.state.settings.toolLoading = "always";
  savedAlways.save();
  assert.equal(new Workspace(legacyDir, async () => ({}), () => {}).state.settings.toolLoading, "always", "saved always survives restart");

  // An explicit "deferred" persists across restarts and marks sessionPrompts stale on change.
  const reopened = new Workspace(legacyDir, async () => ({}), () => {});
  const chat = reopened.chat(reopened.createChat(reopened.state.bots[0].id));
  const prompt = reopened.sessionPrompt(chat, reopened.state.bots[0], { id: "copilot" }, { model: "claude-opus-4-7", source: "claude" });
  assert.equal(reopened.sessionPrompts.get(prompt.key)?.stale, undefined);
  reopened.setPreferences({ toolLoading: "deferred" });
  assert.equal(reopened.state.settings.toolLoading, "deferred");
  assert.equal(reopened.sessionPrompts.get(prompt.key)?.stale, true, "switching toolLoading marks active prompts stale once");
  assert.equal(new Workspace(legacyDir, async () => ({}), () => {}).state.settings.toolLoading, "deferred");
});
