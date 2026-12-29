import test from "node:test";
import assert from "node:assert/strict";
import { serialize } from "node:v8";
import { createWindowPush, shapeOf } from "../desktop/window-push.mjs";
import { applyHot, share, WindowState } from "../src/hotState.ts";
import { benchStart } from "./perf-updates.mjs";

const bytes = (value) => serialize(value).length;

/** A workspace state with many chats, one turn that runs and a lot of step output. */
function makeState({ chats = 200, messages = 100, steps = 40 } = {}) {
  const words = "Botkins reads the files, runs the tests and tells you what it found. ".repeat(6);
  return {
    bots: [{ id: "bot-1", name: "Bot" }],
    settings: { theme: "light" },
    chats: Array.from({ length: chats }, (_, c) => ({
      id: "chat-" + c,
      title: "Chat " + c,
      botId: "bot-1",
      messages: Array.from({ length: messages }, (_, m) => ({ role: m % 2 ? "assistant" : "user", text: words + m, time: 1000 + m, runId: "old-" + c })),
    })),
    runs: [
      {
        id: "run-live",
        chatId: "chat-0",
        status: "Working",
        title: "Live",
        time: 5000,
        detail: "",
        steps: Array.from({ length: steps }, (_, i) => ({ id: "step-" + i, name: "shell", label: "Run " + i, input: "x".repeat(2000), output: "y".repeat(12000), status: i === steps - 1 ? "Running" : "Done", started: 6000 + i })),
        reasoning: [{ id: "r", text: "Thinking about it", started: 5001 }],
      },
      ...Array.from({ length: chats }, (_, c) => ({ id: "old-" + c, chatId: "chat-" + c, status: "Completed", title: "Old", time: 100 + c, detail: "", steps: [{ id: "s", name: "shell", label: "Old", output: "z".repeat(12000), status: "Done", started: 1 }] })),
    ],
    streams: { "chat-0": "" },
    thinking: {},
    intents: { "chat-0": "Running tests" },
    speakers: {},
    steerable: { "chat-0": true },
    queued: {},
    requests: [],
    wiki: { revision: 1 },
  };
}

test("desktop measurements reach a window that is already receiving timestamped host updates", () => {
  const window = new WindowState();
  const host = { ...makeState({ chats: 1, messages: 2, steps: 1 }), seq: 4_000_000_000_000 };
  window.whole(host);
  const base = benchStart(host);
  window.whole({ ...host, seq: base });
  window.whole({ ...host, seq: host.seq + 1 });
  const append = { name: "streams", chat: "chat-0", from: 0, add: "first reply" };
  window.hot({ base, seq: base + 1, appends: [append] });
  assert.equal(window.text("local", "chat-0"), "first reply");
  const item = { ...host.chats[0], title: "Updated" };
  const patch = { lists: { chats: { items: [item] } } };
  assert.equal(window.hot({ base, seq: base + 3, patch }), false, "a gap invalidates the final check");
  assert.equal(window.hot({ base, seq: base + 2, patch }), true);
  assert.equal(window.workspace().chats[0].title, "Updated");
  assert(benchStart(host, base + 2) > base + 2);
  assert.throws(() => benchStart({ seq: Number.MAX_SAFE_INTEGER }));
});

/** The window, as the page keeps it (src/app.tsx): whole states replace, hot messages apply. */
function windowOf() {
  const log = [];
  const held = { state: undefined };
  return {
    log,
    held,
    send(message) {
      log.push({ kind: "whole", message });
      held.state = share(held.state, structuredClone(message));
    },
    sendHot(message) {
      log.push({ kind: "hot", message });
      const sent = structuredClone(message);
      if (held.state?.seq !== sent.base) return;
      held.state = applyHot(held.state, sent) ?? held.state;
    },
  };
}

function setup(state, options = {}) {
  const page = windowOf();
  let clock = 0;
  const push = createWindowPush({ snapshot: () => state, send: page.send, sendHot: page.sendHot, now: () => clock, later: () => 0, ...options });
  return { page, push, tick: (ms = 40) => { clock += ms; push.flush(); }, state };
}
const withoutSeq = ({ seq: _seq, ...state }) => state;

test("a live decision can resolve mid-stream without a new message, even during a quiet comparison interval", () => {
  const state = makeState({ chats: 1, messages: 1 });
  state.chats[0].inboxActions = [{ key: "form", kind: "form" }];
  state.workflowRuns = [{ id: "flow", status: "waiting_approval", pendingApproval: { nodeId: "step" } }];
  state.tasks = [{ id: "t", status: "review", updatedAt: 10 }];
  const { page, tick } = setup(state, { every: 60_000 });
  tick();
  delete state.chats[0].inboxActions;
  tick();
  assert.equal(page.held.state.chats[0].inboxActions, undefined);
  state.workflowRuns[0].status = "completed";
  tick();
  assert.equal(page.held.state.workflowRuns[0].status, "completed");
  state.tasks[0].status = "done";
  tick();
  assert.equal(page.held.state.tasks[0].status, "done");
});

test("a cache refresh reaches the window while another chat streams, even between full comparisons", () => {
  const state = makeState({ chats: 2, messages: 1 });
  const chat = state.chats[1];
  chat.context = { cache: { status: "warm", expiresAt: 100 } };
  const { page, tick } = setup(state, { every: 60_000 });
  tick();
  chat.context.cache = { ...chat.context.cache, expiresAt: 300_080 };
  tick();
  assert.equal(page.held.state.chats[1].context.cache.expiresAt, 300_080);
});

test("while nothing streams every push is the whole state", () => {
  const state = makeState({ chats: 3, messages: 3, steps: 2 });
  state.streams = {};
  state.runs.shift();
  const { page, tick } = setup(state);
  tick();
  state.settings.theme = "dark";
  tick();
  assert.deepEqual(page.log.map((entry) => entry.kind), ["whole", "whole"]);
  assert.equal(page.held.state.settings.theme, "dark");
});

test("a streaming turn sends the live parts only, and the window ends up with the same state", () => {
  const state = makeState();
  const { page, tick } = setup(state);
  tick();
  assert.equal(page.log.at(-1).kind, "whole");
  const base = page.log.at(-1).message.seq;
  for (let i = 0; i < 20; i++) {
    state.streams["chat-0"] += "word " + i + " ";
    state.runs[0].steps.at(-1).output += "line " + i + "\n";
    tick();
    assert.deepEqual(withoutSeq(page.held.state), state);
  }
  const hots = page.log.filter((entry) => entry.kind === "hot");
  assert.equal(hots.length, 20);
  assert.ok(hots.every(({ message }) => message.base === base));
  // Only the step that changed, and no other step or run, is in the message.
  const message = hots.at(-1).message;
  assert.equal(message.fields, undefined);
  assert.deepEqual(message.appends.map(({ name, chat, add }) => ({ name, chat, add })), [{ name: "streams", chat: "chat-0", add: "word 19 " }]);
  assert.equal(message.runs.length, 1);
  assert.deepEqual(message.runs[0].steps.map((step) => step.id), ["step-39"]);
  assert.equal(message.runs[0].rest, undefined);
  assert.equal(message.runs[0].order, undefined);
});

test("what did not change keeps its identity in the window", () => {
  const state = makeState({ chats: 20, messages: 10, steps: 5 });
  const { page, tick } = setup(state);
  tick();
  const before = page.held.state;
  state.streams["chat-0"] += "more";
  state.runs[0].steps.at(-1).output = "changed";
  tick();
  const after = page.held.state;
  assert.notEqual(after, before);
  assert.equal(after.chats, before.chats);
  assert.equal(after.bots, before.bots);
  assert.equal(after.settings, before.settings);
  assert.notEqual(after.runs, before.runs);
  assert.equal(after.runs[1], before.runs[1]);
  assert.equal(after.runs[0].steps[0], before.runs[0].steps[0]);
  assert.notEqual(after.runs[0].steps[4], before.runs[0].steps[4]);
});

test("a push with nothing new sends nothing", () => {
  const state = makeState({ chats: 5, messages: 5, steps: 3 });
  const { page, tick } = setup(state);
  tick();
  tick();
  const count = page.log.length;
  tick();
  tick();
  assert.equal(page.log.length, count);
});

test("a message added mid-stream goes at once as a whole state, before any later live part", () => {
  const state = makeState({ chats: 5, messages: 5, steps: 3 });
  const { page, tick } = setup(state);
  tick();
  state.streams["chat-0"] += "hello";
  tick();
  // The turn commits its text before a tool call: the live text is cleared and a message is added.
  state.chats[0].messages.push({ role: "assistant", text: "hello", interim: true, runId: "run-live", time: 7000 });
  state.streams["chat-0"] = "";
  tick();
  assert.equal(page.log.at(-1).kind, "whole");
  assert.equal(page.held.state.chats[0].messages.at(-1).text, "hello");
  const seq = page.log.at(-1).message.seq;
  state.streams["chat-0"] = "next";
  tick();
  assert.equal(page.log.at(-1).kind, "hot");
  assert.equal(page.log.at(-1).message.base, seq);
  assert.equal(page.held.state.streams["chat-0"], "next");
});

test("a turn ending or starting is a whole state", () => {
  const state = makeState({ chats: 3, messages: 3, steps: 2 });
  const { page, tick } = setup(state);
  tick();
  state.runs[0].status = "Completed";
  state.streams = {};
  state.intents = {};
  tick();
  assert.equal(page.log.at(-1).kind, "whole");
  assert.deepEqual(withoutSeq(page.held.state), state);
  state.runs.unshift({ id: "run-2", chatId: "chat-1", status: "Working", title: "Second", time: 9000, detail: "", steps: [] });
  state.streams = { "chat-1": "" };
  tick();
  assert.equal(page.log.at(-1).kind, "whole");
  assert.ok(page.held.state.runs.some((run) => run.id === "run-2"));
});

test("a change to the rest that the shape does not show is found by the slower comparison", () => {
  const state = makeState({ chats: 5, messages: 5, steps: 3 });
  const { page, tick } = setup(state, { every: 500 });
  tick();
  state.settings.theme = "dark";
  state.streams["chat-0"] += "x";
  tick(40);
  assert.equal(page.held.state.settings.theme, "light");
  assert.equal(page.log.at(-1).kind, "hot");
  state.streams["chat-0"] += "y";
  tick(600);
  assert.equal(page.log.at(-1).kind, "whole");
  assert.equal(page.held.state.settings.theme, "dark");
  assert.deepEqual(withoutSeq(page.held.state), state);
});

test("a running turn's other fields and the order of its steps reach the window", () => {
  const state = makeState({ chats: 3, messages: 3, steps: 3 });
  const { page, tick } = setup(state);
  tick();
  state.runs[0].reasoning[0].text += " and more";
  state.runs[0].steps.push({ id: "step-new", name: "read", label: "Read", status: "Running", started: 9 });
  state.runs[0].todos = [{ id: "t", text: "Do it", status: "in_progress" }];
  tick();
  assert.equal(page.log.at(-1).kind, "hot");
  assert.deepEqual(withoutSeq(page.held.state), state);
  delete state.runs[0].steps;
  tick();
  assert.deepEqual(withoutSeq(page.held.state), state);
});

test("a live part that does not fit the window's state asks for the whole state", () => {
  const state = makeState({ chats: 3, messages: 3, steps: 2 });
  const { page, tick } = setup(state);
  tick();
  const held = page.held.state;
  const hot = { base: held.seq, seq: held.seq + 1, runs: [{ id: "no-such-run", rest: {} }] };
  assert.equal(applyHot(held, hot), null);
  const missing = { base: held.seq, seq: held.seq + 1, runs: [{ id: "run-live", order: ["step-0", "never-sent"] }] };
  assert.equal(applyHot(held, missing), null);
});

test("when there is no window the next push starts again with a whole state", () => {
  const state = makeState({ chats: 3, messages: 3, steps: 2 });
  const sent = [];
  let open = true;
  const push = createWindowPush({
    snapshot: () => state,
    send: (message) => { if (!open) return false; sent.push("whole"); },
    sendHot: () => { if (!open) return false; sent.push("hot"); },
    now: () => 0,
    later: () => 0,
  });
  push.flush();
  state.streams["chat-0"] = "a";
  push.flush();
  open = false;
  state.streams["chat-0"] = "ab";
  push.flush();
  open = true;
  state.streams["chat-0"] = "abc";
  push.flush();
  assert.deepEqual(sent, ["whole", "hot", "whole"]);
});

test("a hot message is a small part of the whole state for a chat with many messages", () => {
  const state = makeState({ chats: 300, messages: 200, steps: 40 });
  const { page, tick } = setup(state);
  tick();
  const whole = page.log.at(-1).message;
  state.streams["chat-0"] += "a few more words of the reply";
  state.runs[0].steps.at(-1).output += "one more line of output\n";
  tick();
  const hot = page.log.at(-1).message;
  const ratio = bytes(hot) / bytes(whole);
  console.log(`whole state ${(bytes(whole) / 1e6).toFixed(1)} MB (${state.chats.length} chats x 200 messages, ${state.runs.length} runs), hot message ${(bytes(hot) / 1e3).toFixed(1)} KB (${(ratio * 100).toFixed(3)}%)`);
  assert.equal(page.log.at(-1).kind, "hot");
  assert.ok(ratio < 0.01, "ratio " + ratio);
});

test("the shape changes with what a person waits for", () => {
  const state = makeState({ chats: 2, messages: 2, steps: 1 });
  const before = shapeOf(state);
  state.chats[1].messages.push({ role: "user", text: "hi", time: 3 });
  assert.notEqual(shapeOf(state), before);
});

test("share matches lists of things with an id by the id, and other lists by place", () => {
  const before = { chats: [{ id: "a", messages: [{ text: "1" }] }, { id: "b", messages: [{ text: "2" }] }] };
  const after = share(before, structuredClone({ chats: [{ id: "new", messages: [] }, ...before.chats] }));
  assert.equal(after.chats[1], before.chats[0]);
  assert.equal(after.chats[2], before.chats[1]);
  const appended = share(before, structuredClone({ chats: [{ id: "a", messages: [{ text: "1" }, { text: "3" }] }, before.chats[1]] }));
  assert.equal(appended.chats[0].messages[0], before.chats[0].messages[0]);
  assert.equal(appended.chats[1], before.chats[1]);
  assert.equal(share(before, structuredClone(before)), before);
});

test("two streaming chats publish their text to their own rows and activity transitions to the workspace", () => {
  const window = new WindowState();
  const input = makeState({ chats: 2, messages: 500 });
  input.streams = { "chat-0": "", "chat-1": "started" };
  let workspace = 0, foreground = 0, background = 0;
  window.subscribe(() => workspace++);
  window.subscribeText("chat-0", () => foreground++);
  const leave = window.subscribeText("chat-1", () => background++);
  window.whole({ ...input, seq: 1 });
  const history = window.workspace().chats;
  const send = (seq, fields) => window.hot({ base: 1, seq, fields });
  let stream = "First paragraph\n\n```js\n";
  send(2, { streams: { ...input.streams, "chat-0": stream } });
  assert.equal(workspace, 2, "the first text changes the bot from thinking to replying");
  for (let i = 0; i < 100; i++) {
    stream += "const line" + i + " = " + i + ";\n";
    assert.ok(send(i + 3, { streams: { "chat-0": stream, "chat-1": "started" } }));
  }
  assert.equal(window.text("local", "chat-0"), stream);
  assert.deepEqual([workspace, foreground, background], [2, 102, 1]);
  send(103, { streams: { "chat-0": stream, "chat-1": "background reply" } });
  assert.deepEqual([workspace, foreground, background], [2, 102, 2]);
  assert.equal(window.workspace().chats, history);
  leave();
  // A mid-turn message and cleared live tail arrive together. Old text never moves onto a new turn or host.
  const final = stream + "```";
  const chats = structuredClone(input.chats);
  chats[0].messages.push({ role: "assistant", text: final, runId: "run-live" });
  window.whole({ ...input, chats, streams: {}, seq: 104 });
  assert.equal(window.workspace().chats[0].messages.at(-1).text, final);
  assert.equal(window.text("local", "chat-0"), "");
  assert.ok(send(103, { streams: { "chat-0": "old" } }));
  window.whole({ ...input, seq: 105, remote: { using: { id: "remote" } }, streams: { "chat-0": "other host" } });
  assert.equal(window.text("local", "chat-0"), "");
  assert.equal(window.text("remote", "chat-0"), "other host");
  assert.equal(background, 2);
});

test("a missing patch needs a fresh base, and a duplicate or stale patch cannot replace it", () => {
  const window = new WindowState();
  const state = makeState({ chats: 1, messages: 1, steps: 1 });
  const hot = (base, seq, text) => window.hot({ base, seq, fields: { streams: { "chat-0": text } } });
  window.whole({ ...state, seq: 7 });
  assert.ok(hot(7, 8, "one"));
  assert.ok(hot(7, 8, "duplicate"));
  assert.equal(hot(7, 10, "gap"), false);
  assert.equal(window.text("local", "chat-0"), "one");
  assert.equal(hot(11, 12, "unknown base"), false);
  window.whole({ ...state, seq: 13, streams: { "chat-0": "fresh" } });
  window.whole({ ...state, seq: 11 });
  assert.ok(hot(7, 10, "old"));
  assert.equal(window.text("local", "chat-0"), "fresh");
  assert.ok(hot(13, 14, "after recovery"));
  assert.equal(window.text("local", "chat-0"), "after recovery");
});

test("reply and thinking suffixes preserve replacement, truncation and UTF-16 cursors", () => {
  const state = makeState({ chats: 2, messages: 1, steps: 1 });
  state.streams["chat-0"] = "🤖";
  state.thinking = { "chat-0": "looking", "chat-1": "busy" };
  const { page, tick } = setup(state);
  tick();
  state.streams["chat-0"] += "!";
  state.thinking["chat-1"] += "…";
  tick();
  assert.deepEqual(page.log.at(-1).message.appends, [
    { name: "streams", chat: "chat-0", from: 2, add: "!" },
    { name: "thinking", chat: "chat-1", from: 4, add: "…" },
  ]);
  const window = new WindowState();
  window.whole({ ...structuredClone(state), seq: 2 });
  assert.equal(window.hot({ base: 2, seq: 3, appends: [{ name: "streams", chat: "chat-0", from: 20, add: "wrong cursor" }] }), false);
  assert.equal(window.text("local", "chat-0"), "🤖!");
  state.streams["chat-0"] = "";
  state.thinking["chat-0"] = "other";
  delete state.thinking["chat-1"];
  tick();
  assert.deepEqual(withoutSeq(page.held.state), state);
});

test("coalesced dirty notifications carry every edit and a general change overrides narrower hints", () => {
  const state = makeState({ chats: 2, messages: 1, steps: 3 });
  const page = windowOf();
  let pending;
  const push = createWindowPush({ snapshot: () => state, send: page.send, sendHot: page.sendHot, now: () => 0, later: f => (pending = f) });
  push.flush();
  state.runs[0].steps[2].output += "1";
  push.push({ kind: "tool-step", runId: "run-live", stepId: "step-2" });
  state.runs[0].steps[0].output += "2";
  push.push({ kind: "tool-step", runId: "run-live", stepId: "step-0" });
  state.streams["chat-0"] += "first";
  push.push({ kind: "stream-append", chatId: "chat-0", previous: "", body: state.streams["chat-0"] });
  pending();
  assert.deepEqual(page.log.at(-1).message.runs[0].steps.map(step => step.id), ["step-0", "step-2"]);
  assert.deepEqual(withoutSeq(page.held.state), state);
  state.runs[0].steps[1].output = "same length edit";
  state.runs[0].steps[1].metadata = { status: "old" };
  push.push();
  push.push({ kind: "stream-append", chatId: "chat-0", previous: "", body: state.streams["chat-0"] });
  pending();
  state.runs[0].steps[1].metadata.status = "new";
  push.push();
  pending();
  assert.deepEqual(withoutSeq(page.held.state), state);
});

test("closing to the tray cancels pending work and restoring sends exactly one fresh base", () => {
  const state = makeState({ chats: 2, messages: 1, steps: 1 });
  let shown = true, pending, snapshots = 0;
  const page = windowOf();
  const push = createWindowPush({
    snapshot: () => { snapshots++; return state; }, visible: () => shown,
    send: page.send, sendHot: page.sendHot, later: f => (pending = f), cancel: () => { pending = undefined; },
  });
  push.visibilityChanged();
  state.streams["chat-0"] += "one";
  push.push({ kind: "stream-append", chatId: "chat-0", previous: "", body: state.streams["chat-0"] });
  shown = false;
  push.visibilityChanged();
  assert.equal(pending, undefined);
  state.streams["chat-0"] += " hidden";
  for (let i = 0; i < 100; i++) push.push({ kind: "stream-append", chatId: "chat-0", previous: "", body: state.streams["chat-0"] });
  assert.equal(pending, undefined);
  assert.equal(snapshots, 1);
  shown = true;
  push.visibilityChanged();
  push.visibilityChanged();
  assert.equal(snapshots, 2);
  assert.deepEqual(page.log.map(entry => entry.kind), ["whole", "whole"]);
  assert.deepEqual(withoutSeq(page.held.state), state);
  state.streams["chat-0"] += " again";
  push.push({ kind: "stream-append", chatId: "chat-0", previous: "", body: state.streams["chat-0"] });
  pending();
  assert.equal(page.log.at(-1).message.base, page.log[1].message.seq);
  assert.deepEqual(withoutSeq(page.held.state), state);
});

test("one hundred growing reply updates send each new character once and keep completed steps clean", () => {
  const state = makeState({ chats: 1, messages: 1, steps: 100 });
  state.streams["chat-0"] = "x";
  let inspected = 0;
  for (const step of state.runs[0].steps) {
    const output = "z".repeat(2048);
    Object.defineProperty(step, "output", { enumerable: true, get: () => { inspected++; return output; } });
  }
  let pending;
  const page = windowOf();
  const push = createWindowPush({ snapshot: () => state, send: page.send, sendHot: page.sendHot, now: () => 0, later: fn => (pending = fn) });
  push.flush();
  inspected = 0;
  for (let i = 0; i < 100; i++) {
    // Multiple provider events per window push. Keep only the first boundary and the latest body.
    for (let n = 0; n < 4; n++) {
      const previous = state.streams["chat-0"];
      const body = previous + "a".repeat(16);
      state.streams["chat-0"] = body;
      push.push({ kind: "stream-append", chatId: "chat-0", previous, body });
    }
    pending();
  }
  assert.equal(inspected, 0, "pure reply updates should never traverse a tool step");
  const messages = page.log.filter(entry => entry.kind === "hot").map(entry => entry.message);
  assert.equal(messages.length, 100);
  assert.equal(messages.reduce((sum, message) => sum + message.appends[0].add.length, 0), 6400);
  assert.deepEqual(page.held.state.streams, state.streams);

  const first = state.streams["chat-0"];
  state.streams["chat-0"] += "unused";
  push.push({ kind: "stream-append", chatId: "chat-0", previous: first, body: state.streams["chat-0"] });
  // A recovered draft is reset in between the two provider chunks.
  state.streams["chat-0"] = "new draft";
  push.push({ kind: "stream-append", chatId: "chat-0", previous: "", body: state.streams["chat-0"] });
  pending();
  assert.deepEqual(page.held.state.streams, state.streams);
});

test("a running turn's thinking goes as appends, like reply text, and the window ends up with the same state", () => {
  const state = makeState({ chats: 3, messages: 3, steps: 2 });
  state.thinking = { "chat-0": "Thinking about it" };
  const { page, tick } = setup(state);
  tick();
  for (let i = 0; i < 20; i++) {
    state.runs[0].reasoning[0].text += " and more " + i;
    state.thinking["chat-0"] = state.runs[0].reasoning[0].text;
    tick();
    const sent = page.log.at(-1);
    assert.equal(sent.kind, "hot");
    const run = sent.message.runs[0];
    assert.equal(run.rest, undefined, "the run's fields are not sent again");
    assert.deepEqual(run.reasoning, [{ at: 0, from: state.runs[0].reasoning[0].text.length - (" and more " + i).length, add: " and more " + i }]);
    assert.deepEqual(withoutSeq(page.held.state), state);
  }
  // A new block, a block that finishes, and the run's own fields changing too.
  state.runs[0].reasoning[0].finished = 7000;
  state.runs[0].reasoning.push({ id: "r2", text: "Next", started: 7001 });
  tick();
  assert.deepEqual(page.log.at(-1).message.runs[0].reasoning.map((p) => [p.at, !!p.entry]), [[0, true], [1, true]]);
  assert.deepEqual(withoutSeq(page.held.state), state);
  state.runs[0].detail = "Reading files";
  state.runs[0].reasoning[1].text += " step";
  tick();
  assert.ok(page.log.at(-1).message.runs[0].rest, "a change beside the thinking sends the fields whole");
  assert.deepEqual(withoutSeq(page.held.state), state);
  // Blocks that go away (a turn that ends drops empty ones) send the fields whole.
  state.runs[0].reasoning.pop();
  tick();
  assert.ok(page.log.at(-1).message.runs[0].rest);
  assert.deepEqual(withoutSeq(page.held.state), state);
});

test("a thinking append that does not fit the window's block asks for the whole state", () => {
  const state = makeState({ chats: 3, messages: 3, steps: 2 });
  const { page, tick } = setup(state);
  tick();
  const held = page.held.state;
  assert.equal(applyHot(held, { base: held.seq, seq: held.seq + 1, runs: [{ id: "run-live", reasoning: [{ at: 0, from: 3, add: "x" }] }] }), null);
  assert.equal(applyHot(held, { base: held.seq, seq: held.seq + 1, runs: [{ id: "run-live", reasoning: [{ at: 4, entry: { id: "x", text: "y" } }] }] }), null, "no gaps");
});
