// A voice call beside the bot's work ("voice-call-v1", desktop/link/voice-call.mjs), on a clock the test moves. The
// golden cases are shared with the Rust host: contracts/voice-call-v1.json.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as Call from "../desktop/link/voice-call.mjs";
import { recordVoiceLine, VoiceTurns } from "../desktop/link/voice-history.mjs";

const golden = JSON.parse(readFileSync(new URL("../../contracts/voice-call-v1.json", import.meta.url), "utf8"));
const like = (text, pattern) => new RegExp("^" + pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\S]*") + "$").test(text);
const drain = async () => {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
};

function handClock() {
  let time = 1000;
  let id = 0;
  const timers = new Map();
  return {
    now: () => time,
    set: (fn, ms) => (timers.set(++id, { at: time + ms, fn }), id),
    clear: (timer) => timers.delete(timer),
    size: () => timers.size,
    async move(ms) {
      const end = time + ms;
      await drain();
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        time = Math.max(time, next[1].at);
        next[1].fn();
        await drain();
      }
      time = end;
      await drain();
    },
  };
}

/** One chat and one call with it. `tells` answers what the voice made of each update (true: taken). */
function world(start = {}, options = {}) {
  const clock = handClock();
  const chat = { busy: false, runs: [], messages: [], asks: [], queued: [], from: 0, ...structuredClone(start) };
  if (chat.run && !chat.runs.some((run) => run.id === chat.run.id)) chat.runs.push(chat.run);
  const w = { clock, chat, sent: [], told: [], abouts: [], stops: 0, offline: false, onSend: () => {}, onStop: () => {}, tells: () => true };
  w.apply = ({ chat: patch, run, messages = [], key } = {}) => {
    Object.assign(chat, structuredClone(patch ?? {}));
    if (run) {
      const known = chat.runs.find((item) => item.id === run.id);
      if (known) Object.assign(known, run);
      else chat.runs.unshift({ ...run });
    }
    chat.run = chat.busy ? chat.runs.find((item) => item.status === "Working") : undefined;
    for (const { mine, ...message } of messages) chat.messages.push({ ...message, ...(mine && key) });
    w.call.changed();
  };
  w.call = new Call.VoiceCall({
    name: golden.name,
    clock,
    read: () => (w.offline ? null : chat),
    send: async (text, key) => {
      w.sent.push({ text, key });
      return w.onSend(text, key);
    },
    stop: async () => {
      w.stops++;
      await w.onStop();
    },
    tell: async (text, about) => {
      const took = await w.tells(text, about);
      if (took) w.told.push(text), w.abouts.push(about);
      return took;
    },
    ...options,
  });
  w.call.begin();
  return w;
}
const working = (extra = {}) => ({ busy: true, run: { id: "r1", status: "Working", time: 1, title: "Order seeds" }, messages: [{ role: "user", text: "Order seeds", runId: "r1" }], ...extra });
const finished = (text = "Ordered.") => ({ chat: { busy: false }, run: { id: "r1", status: "Completed" }, messages: [{ role: "assistant", text, runId: "r1" }] });

test("golden: tools, waits, and the plain phrases that are answered without the bot", () => {
  assert.deepEqual(["ask_bot", ...Call.CALL_TOOLS.map((tool) => tool.name)], golden.tools);
  assert.equal(Call.UPDATE, golden.updatePrefix);
  for (const [provider, ms] of Object.entries(golden.askWaitMs)) assert.equal(Call.askWaitMs(provider), ms, provider);
  for (const text of golden.statusQuestions) assert.equal(Call.isStatusQuestion(text), true, text);
  for (const text of golden.notStatusQuestions) assert.equal(Call.isStatusQuestion(text), false, text);
  for (const text of golden.stopRequests) assert.equal(Call.isStopRequest(text), true, text);
  for (const text of golden.notStopRequests) assert.equal(Call.isStopRequest(text), false, text);
});

for (const { name, snapshot, text } of golden.descriptions) test("golden: " + name, () => assert.equal(Call.describeCall(snapshot, golden.name), text));

for (const flow of golden.flows)
  test("golden: " + flow.name, async () => {
    const w = world(flow.start);
    let voice = 0;
    for (const [i, step] of flow.steps.entries()) {
      const at = "step " + (i + 1);
      if (step.offline !== undefined) w.offline = step.offline;
      let answer;
      if (step.hangUp) w.call.end();
      if (step.tool === "bot_status") answer = w.call.status();
      if (step.ask !== undefined) {
        const key = { voiceId: "v" + ++voice };
        w.onSend = () => {
          const { then = {} } = step;
          if (then.queue) w.chat.queued = [{ id: "q1", text: step.ask, ...key }];
          w.apply({ ...then, key });
          if (then.next) w.clock.set(() => w.apply({ ...then.next, key }), 1000);
          return { delivery: step.delivery };
        };
        w.onStop = () => step.stopEnds && w.apply({ chat: { busy: false }, run: { id: step.stopEnds, status: "Stopped" } });
        let result;
        void w.call.ask(step.ask, key).then((text) => (result = text));
        await w.clock.move(5000);
        answer = result;
        assert.ok(answer, at + ": the voice isn't left waiting");
      } else w.apply({ ...step, key: { voiceId: "v" + voice } });
      await w.clock.move(step.wait ?? 0);
      if (step.answer) assert.ok(like(answer, step.answer), at + ": " + answer);
      if (step.sent !== undefined) assert.equal(w.sent.length, step.sent, at);
      if (step.stops !== undefined) assert.equal(w.stops, step.stops, at);
      if (step.told) {
        assert.equal(w.told.length, step.told.length, at + ": " + JSON.stringify(w.told));
        step.told.forEach((pattern, n) => assert.ok(like(w.told[n], pattern), at + ": " + w.told[n]));
      }
    }
    w.call.end();
    await w.clock.move(0);
    assert.equal(w.clock.size(), 0, "no timer is left");
  });

test("a result that waits for a free moment is given to the person who asks for it, not said twice", async () => {
  const w = world(working());
  const waiting = [];
  w.tells = (text, about) => new Promise((resolve) => waiting.push(() => resolve(about.wanted())));
  w.apply(finished());
  await w.clock.move(0);
  assert.match(await w.call.ask("Is it done?"), /finished the work that was under way.*Ordered\.$/);
  waiting[0]();
  await w.clock.move(60_000);
  assert.deepEqual(w.told, [], "it had been said already");
  assert.equal(w.sent.length, 0);
  assert.match(await w.call.ask("How did that go?"), /isn't working on anything right now\. It finished, and said: Ordered\./);
  assert.equal(w.sent.length, 0);
});

test("a voice that can't be told yet is told once it can", async () => {
  const w = world(working());
  let ready = false;
  w.tells = () => ready;
  w.apply(finished());
  await w.clock.move(5000);
  assert.deepEqual(w.told, []);
  ready = true;
  await w.clock.move(5000);
  assert.equal(w.told.length, 1);
  assert.equal(w.abouts[0].runId, "r1", "which written reply it reads");
});

test("a message typed on another screen: the person's own answer is said, another person's isn't", async () => {
  const w = world({ busy: false }, { mine: (message) => message.author?.memberId === "ana" });
  w.apply({ chat: { busy: true }, run: { id: "r1", status: "Working", time: 5 }, messages: [{ role: "user", text: "Hello", runId: "r1", author: { memberId: "ben" } }] });
  w.apply(finished("For Ben."));
  w.apply({ chat: { busy: true }, run: { id: "r2", status: "Working", time: 6 }, messages: [{ role: "user", text: "Hello", runId: "r2", author: { memberId: "ana" } }] });
  w.apply({ chat: { busy: false }, run: { id: "r2", status: "Completed" }, messages: [{ role: "assistant", text: "For Ana.", runId: "r2" }] });
  await w.clock.move(0);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0], /has answered a message in the chat\..*For Ana\.$/);
});

test("the end of a turn can come before its reply: the reply is waited for, not reported missing", async () => {
  const w = world(working());
  w.apply({ chat: { busy: false }, run: { id: "r1", status: "Completed" } });
  await w.clock.move(500);
  assert.deepEqual(w.told, []);
  w.apply({ messages: [{ role: "assistant", text: "Ordered.", runId: "r1" }] });
  await w.clock.move(5000);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0], /Ordered\.$/);
});

test("a reply that comes before its send returned answers the request, and isn't said again", async () => {
  const w = world();
  w.onSend = (text, key) => {
    w.apply({ chat: { busy: true }, run: { id: "r1", status: "Working", time: 5 }, messages: [{ role: "user", text, runId: "r1", ...key }] });
    w.apply(finished("Quick."));
  };
  assert.equal(await w.call.ask("Hello", { voiceId: "v1" }), "Quick.");
  await w.clock.move(60_000);
  assert.deepEqual(w.told, []);
});

test("a send that fails says so, and leaves nothing waiting", async () => {
  const w = world();
  w.onSend = () => {
    throw new Error("That computer is not connected.");
  };
  assert.equal(await w.call.ask("Hello"), "The message didn't reach the bot: That computer is not connected.");
  w.call.end();
  assert.equal(w.clock.size(), 0);
});

test("in a car an error's own words are left out, in the host's own sentences; elsewhere they are said", async () => {
  const host = readFileSync(new URL("../../rust/crates/bk-voice/src/call.rs", import.meta.url), "utf8");
  const [later, retry] = ["WHY_LATER", "TRY_LATER"].map((name) => host.match(new RegExp("const " + name + ': &str = "([^"]+)"'))[1]);
  const why = "Turn on Ordering in Settings.";
  const refuse = () => {
    throw new Error(why);
  };
  for (const drives of [false, true]) {
    const says = (start, end) => start + (drives ? ". " + end : ": " + why);
    const unsent = world({}, { drives });
    unsent.onSend = refuse;
    assert.equal(await unsent.call.ask("Hello"), says("The message didn't reach the bot", retry));

    const unstopped = world(working(), { drives });
    unstopped.onStop = refuse;
    assert.equal(await unstopped.call.stopWork(), says("Pip wasn't stopped", retry));

    const command = world({}, { drives });
    command.onSend = () => ({ done: Promise.reject(new Error(why)) });
    assert.equal(await command.call.ask("/order"), says("Pip couldn't do that", retry));

    const failed = world(working(), { drives });
    failed.apply({ chat: { busy: false }, run: { id: "r1", status: "Failed", detail: why } });
    await failed.clock.move(5000);
    assert.equal(failed.told.length, 1);
    assert.ok(failed.told[0].endsWith(says("Pip couldn't finish that", later)), failed.told[0]);
    for (const w of [unsent, unstopped, command, failed]) w.call.end();
  }
});

test("anything shaped like a key stays out of what a voice provider is told", () => {
  const secret = "sk-" + "a1B2".repeat(8);
  const text = Call.describeCall(working({ messages: [{ role: "user", text: "Use " + secret + " for it", runId: "r1" }], intent: "Calling with " + "Zz9".repeat(20) }), "Pip");
  assert.ok(!text.includes(secret) && !text.includes("Zz9Zz9"), text);
});

test("Floor: an update waits for the person and the voice, then goes, one at a time", async () => {
  const clock = handClock();
  const floor = new Call.Floor({ clock });
  const said = [];
  floor.person(true);
  void floor.say(() => (said.push("one"), true));
  void floor.say(() => (said.push("two"), true));
  await clock.move(5000);
  assert.deepEqual(said, [], "the person speaks");
  floor.person(false);
  await clock.move(1000);
  floor.voice(true);
  await clock.move(6000);
  assert.deepEqual(said, [], "the voice answers them first");
  floor.voice(false, 2000);
  await clock.move(2000);
  assert.deepEqual(said, [], "its sound still plays");
  await clock.move(1500);
  assert.deepEqual(said, ["one"]);
  await clock.move(1000);
  assert.deepEqual(said, ["one"], "the voice says the first");
  await clock.move(5000);
  assert.deepEqual(said, ["one", "two"]);
  const late = floor.say(() => true);
  floor.person(true);
  floor.end();
  assert.equal(await late, false);
  assert.equal(clock.size(), 0);
});

test("the voice reading a reply captions the written one: no second message, also for a turn from before the call", () => {
  const chat = { messages: [{ role: "user", text: "Order seeds", runId: "r1" }, { role: "assistant", text: "Ordered. [Receipt](https://example.com)", runId: "r1" }] };
  const turns = new VoiceTurns("s");
  turns.tell("r1");
  const options = turns.output("o1");
  assert.equal(options.runId, "r1");
  recordVoiceLine(chat, "s:o1", "Your seeds are ordered.", false, undefined, options);
  recordVoiceLine(chat, "s:o1", "Your seeds are ordered.", true, undefined, options);
  assert.equal(chat.messages.length, 2);
  assert.equal(chat.messages[1].text, "Ordered. [Receipt](https://example.com)");
  // What the voice says next is its own line.
  assert.equal(turns.output("o2").runId, undefined);
  // The person spoke before the voice did: the voice answers them, so that line is a line of its own.
  turns.tell("r1");
  turns.start("u1");
  assert.equal(turns.output("o3").runId, undefined);
});
