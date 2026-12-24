// Makes tests/golden/*.json from the JavaScript that the Rust code follows. Run with
// /opt/homebrew/opt/node@24/bin/node tests/generate.mjs
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createWindowPush } from "../../../../desktop/desktop/window-push.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const plain = (value) => JSON.parse(JSON.stringify(value));

// ── window-push.mjs: scripted states and a clock ────────────────────────────────────────────────

const chat = (id, texts, extra = {}) => ({ id, title: id, botId: "b1", messages: texts.map((text, i) => ({ role: i % 2 ? "assistant" : "user", text, time: 1000 + i })), ...extra });
const run = (id, chatId, steps = [], extra = {}) => ({ id, chatId, status: "Working", time: 5, steps, ...extra });
const step = (id, extra = {}) => ({ id, name: "read", status: "Running", started: 1, ...extra });
const base = (over = {}) => ({
  bots: [{ id: "b1", name: "Bo" }], chats: [chat("c1", ["hi", "hello"]), chat("c2", ["x"])], runs: [], settings: { theme: "dark" },
  streams: {}, thinking: {}, intents: {}, speakers: {}, emotes: {}, steerable: {}, queued: {}, requests: [], typing: {}, compactions: {},
  wiki: { revision: 1 }, providers: { revision: 1 }, ...over,
});

function drive(steps) {
  let clock = 1000, vis = true, timers = [], out = [];
  let cur = null;
  const pusher = createWindowPush({
    snapshot: () => plain(cur),
    send: (state) => void out.push({ k: "state", state: plain(state) }),
    sendHot: (message) => void out.push({ k: "hot", message: plain(message) }),
    visible: () => vis, now: () => clock,
    later: (fn) => { timers.push(fn); return timers.length; }, cancel: () => { timers = []; },
  });
  const result = [];
  for (const spec of steps) {
    out = [];
    if (spec.state) cur = spec.state;
    if (spec.vis !== undefined && spec.vis !== vis) { vis = spec.vis; pusher.visibilityChanged(); }
    if (spec.state) {
      clock += 100;
      pusher.push();
      const due = timers; timers = [];
      for (const fn of due) fn();
    }
    result.push({ vis, state: spec.state ? plain(spec.state) : null, out });
  }
  return result;
}

const stream = (c, text) => ({ streams: { [c]: text } });
const scripts = {
  quiet: [
    { state: base() },
    { state: base({ chats: [chat("c1", ["hi", "hello", "more"]), chat("c2", ["x"])] }) },
    { state: base({ settings: { theme: "light" }, chats: [chat("c1", ["hi", "hello", "more"]), chat("c2", ["x"])] }) },
  ],
  words: [
    { state: base() },
    { state: base(stream("c1", "Hel")) },
    { state: base(stream("c1", "Hello")) },
    { state: base(stream("c1", "Hello 🙂")) },
    { state: base(stream("c1", "Hello 🙂 world")) },
    { state: base(stream("c1", "Other")) },
    { state: base({ ...stream("c1", "Other"), thinking: { c1: "hm" } }) },
    { state: base({ ...stream("c1", "Other"), thinking: { c1: "hmm, so" } }) },
    { state: base({ ...stream("c1", "Other"), thinking: { c1: "hmm, so" }, speakers: { c1: "b1" }, queued: { c1: [{ id: "q1", text: "next" }] } }) },
    { state: base({ ...stream("c1", "Other"), thinking: { c1: "hmm, so" }, speakers: { c1: "b1" }, queued: { c1: [{ id: "q1", text: "next" }] }, requests: [{ id: "r1", chatId: "c1" }] }) },
    { state: base({ ...stream("c1", "Other"), thinking: { c1: "hmm, so" }, speakers: {}, queued: {}, requests: [] }) },
  ],
  streams_come_and_go: [
    { state: base() },
    { state: base(stream("c1", "a")) },
    { state: base({ streams: { c1: "ab", c2: "z" } }) },
    { state: base({ streams: { c1: "ab" } }) },
    { state: base() },
  ],
  a_message_while_streaming: [
    { state: base(stream("c1", "a")) },
    { state: base(stream("c1", "ab")) },
    { state: base({ ...stream("c1", "ab"), chats: [chat("c1", ["hi", "hello", "new"]), chat("c2", ["x"])] }) },
    { state: base({ ...stream("c1", "abc"), chats: [chat("c1", ["hi", "hello", "new"]), chat("c2", ["x"])] }) },
  ],
  turn_steps: (() => {
    const chats = [chat("c1", ["hi"])];
    const withRun = (r, more = {}) => base({ chats, runs: [r], ...stream("c1", "w"), ...more });
    return [
      { state: withRun(run("r1", "c1", [step("s1")])) },
      { state: withRun(run("r1", "c1", [step("s1"), step("s2")])) },
      { state: withRun(run("r1", "c1", [step("s1", { status: "Completed", output: "done" }), step("s2")])) },
      { state: withRun(run("r1", "c1", [step("s1", { status: "Completed", output: "done" }), step("s2")], { detail: "Reading" })) },
      { state: withRun(run("r1", "c1", [step("s2"), step("s1", { status: "Completed", output: "done" })], { detail: "Reading" })) },
      { state: withRun(run("r1", "c1", [step("s2"), step("s1", { status: "Completed", output: "done" })], { detail: "Reading", reasoning: [{ id: "t1", text: "let me", started: 1 }] })) },
      { state: withRun(run("r1", "c1", [step("s2"), step("s1", { status: "Completed", output: "done" })], { detail: "Reading", reasoning: [{ id: "t1", text: "let me think", started: 1 }] })) },
      { state: withRun(run("r1", "c1", [step("s2"), step("s1", { status: "Completed", output: "done" })], { detail: "Reading", reasoning: [{ id: "t1", text: "let me think", started: 1, finished: 2 }, { id: "t2", text: "ok", started: 3 }] })) },
      { state: withRun(run("r1", "c1", [step("s2"), step("s1", { status: "Completed", output: "done" })], { detail: "Reading", reasoning: [{ id: "t1", text: "something else", started: 1, finished: 2 }, { id: "t2", text: "ok", started: 3 }] })) },
      { state: withRun(run("r1", "c1", [step("s2"), step("s1", { status: "Completed", output: "done" })], { detail: "Reading" })) },
      { state: withRun(run("r1", "c1", [step("s2")], { detail: "Reading" })) },
      { state: base({ chats, runs: [run("r1", "c1", [step("s2")], { status: "Completed" })] }) },
    ];
  })(),
  hidden_and_shown: [
    { state: base() },
    { vis: false, state: base(stream("c1", "a")) },
    { state: base(stream("c1", "ab")) },
    { vis: true, state: base(stream("c1", "abc")) },
    { state: base(stream("c1", "abcd")) },
  ],
};

const push = Object.fromEntries(Object.entries(scripts).map(([name, steps]) => [name, drive(steps)]));
writeFileSync(join(here, "golden", "push.json"), JSON.stringify(push));
console.log("push:", Object.keys(push).length, "scripts");
