// The chat's list built a stretch at a time (src/features/chat/feedTimeline.ts): it says what
// `chatTimeline` says over the whole chat, a change costs what changed and not the chat's length,
// and a row that didn't change is the same object as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message, Run, Step } from "../src/link/types";
import { createFeedTimeline, visibleTaskRows } from "../src/features/chat/feedTimeline";
import { taskChatCard } from "../../desktop/src/shared/taskChatCard";
import { taskSurface } from "../../desktop/src/shared/messageSurfaces";
import { chatTimeline, inlineFinishedFolds, type Item, type TimelineInput } from "../src/features/chat/turn";
import { mergeChat } from "../src/state/store";

const T0 = 1_700_000_000_000;
test("a loaded phone page moves the same task card past a reply without collapsing namesakes", () => {
  const update = (id: string, text: string) => ({ role: "user", taskUpdate:true, taskTitle:"Shared",taskCardId:id,from:{via:"task",name:"Author"},text } as Message);
  const messages = [update("a","Earlier"),update("b","Namesake"),{role:"assistant",text:"Reply"} as Message,update("a","Latest")];
  const items = createFeedTimeline().build({messages,from:40,runs:{},timeline:true,group:false,prefs:{work:"lines"}} as TimelineInput);
  const rows = visibleTaskRows(items,messages,40);
  assert.deepEqual(rows.flatMap(i=>i.kind==="message"?[i.message.text]:[]),["Namesake","Reply","Latest"]);
  assert.equal(rows[0],items[1]);
  for(const i of [0,3])assert.equal(taskSurface(String(i),taskChatCard(messages[i])!).surfaceId,"task-a");
});
// Settings › Chat › Work in chat: Lines (the default), Full (each turn's line open) and Off (no line).
const FOLDED = { work: "lines", updates: true } as const;
const OPEN = { work: "full" } as const;
const OFF = { work: "off", updates: true } as const;

test("a steered board envelope appears once, never as another line from You in the work fold", () => {
  const text = "[Task update from Pip, 9:20 AM: preserve the original]";
  const messages: Message[] = [
    {role:"user", text:"Start", time:T0, runId:"r"},
    {role:"user", text, taskUpdate:true, taskTitle:"Verify", taskCardId:"t", steeredRunId:"r", time:T0+5},
    {role:"assistant", text:"Done.", time:T0+7, runId:"r"},
  ];
  const runs = {r: {id:"r",chatId:"c",status:"Completed",time:T0,finished:T0+10,steps:[step("s", T0)]} as Run};
  for (const group of [true,false]) {
    const items = chatTimeline({messages,from:0,runs,timeline:true,group,prefs:OPEN} as TimelineInput);
    assert.equal(items.filter(i=>i.kind === "message" && i.message.text === text).length,1);
    assert.ok(!JSON.stringify(items.filter(i=>i.kind === "fold")).includes(text));
  }
});

/** A small seeded generator: the same chats every run. */
function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const step = (id: string, started: number, more: Partial<Step> = {}): Step => ({ id, name: "bash", label: "Ran " + id, status: "Done", started, finished: started + 500, ...more });

/** A chat of `turns` turns, each a little different: steps, thoughts, updates, steers, answers, replies, endings, loose messages. */
function makeChat(turns: number, seed: number, group = false, loose = false) {
  const random = seeded(seed);
  const messages: Message[] = [];
  const runs: Run[] = [];
  let clock = T0;
  for (let n = 0; n < turns; n++) {
    const id = "r" + n;
    const started = (clock += 60_000);
    const kind = random();
    // A loose message between turns: a command's line, or a live voice line.
    if (kind < 0.08) messages.push({ role: "command", text: "/compact done " + n, time: clock - 1000 } as Message);
    if (kind > 0.95) messages.push({ role: "assistant", text: "voice line " + n, voiceId: "v" + n, interim: true, runId: "voice" + n, time: clock - 500 } as Message);
    messages.push({ role: "user", text: "ask " + n, runId: id, time: started } as Message);
    const steps: Step[] = [];
    const count = Math.floor(random() * 4);
    for (let s = 0; s < count; s++) steps.push(step(id + "s" + s, started + 1000 + s * 2000, random() < 0.15 ? { status: "Failed" } : {}));
    const reasoning = random() < 0.5 ? [{ id: id + "t0", text: "thinking about " + n, started: started + 500, finished: started + 900 }] : undefined;
    const ending = random();
    // An update of a turn the phone doesn't hold is checked against the whole chat (its own test below).
    if (random() < 0.3 && (ending < 0.96 || loose)) messages.push({ role: "assistant", text: "update " + n, interim: true, runId: id, time: started + 1500 } as Message);
    if (random() < 0.15) messages.push({ role: "user", text: "steer " + n, steeredRunId: id, runId: id, time: started + 2500 } as Message);
    if (random() < 0.1) messages.push({ role: "user", text: "Allow once", answer: { runId: id, title: "Run it?" }, time: started + 3000 } as Message);
    const finished = started + 9000;
    if (ending < 0.82) {
      if (group && random() < 0.5) messages.push({ role: "assistant", text: "first member " + n, runId: id, botId: "b2", time: finished - 800 } as Message);
      messages.push({ role: "assistant", text: "reply " + n + (random() < 0.2 ? "\n\n```ts\nconst a = 1;\n```" : ""), runId: id, time: finished - 100 } as Message);
      runs.push({ id, chatId: "c", title: "t", time: started, finished, status: "Completed", steps, reasoning, ...(random() < 0.1 && { summary: "Did " + n }) } as Run);
    } else if (ending < 0.9) {
      runs.push({ id, chatId: "c", title: "t", time: started, finished, status: "Stopped", steps, reasoning, detail: "Reply stopped." } as Run);
      // A message that came while the turn had no reply, before it ended.
      if (random() < 0.5) messages.push({ role: "command", text: "note " + n, time: finished - 2000 } as Message);
    } else if (ending < 0.96) {
      runs.push({ id, chatId: "c", title: "t", time: started, finished, status: "Needs you", steps, reasoning, detail: "It timed out" } as Run);
    } else {
      // A turn whose run the phone doesn't hold: its messages are drawn one by one.
      messages.push({ role: "assistant", text: "orphan reply " + n, runId: id, time: finished } as Message);
    }
    clock = finished;
  }
  return { messages, runs: Object.fromEntries(runs.map((run) => [run.id, run])) };
}

/**
 * A list as its rows read it. A person's message reads only its run's id, status and sender, so a
 * kept row may hold the run as it was a few steps ago (`reuseItems`): that much of it is compared.
 */
const read = (items: readonly Item[]) => items.map((item) => (item.kind === "message" && item.message.role === "user" && item.run ? { ...item, run: { id: item.run.id, status: item.run.status, scheduleId: item.run.scheduleId, panelId: item.run.panelId } } : item));
const whole = (input: TimelineInput) => read(inlineFinishedFolds(chatTimeline(input)));
const inputOf = (chat: { messages: Message[]; runs: Record<string, Run> }, more: Partial<TimelineInput> = {}): TimelineInput => ({ messages: chat.messages, from: 0, runs: chat.runs, timeline: true, group: false, prefs: FOLDED, ...more });

test("a chat built a stretch at a time is the chat built whole, for every display choice", () => {
  for (const prefs of [FOLDED, OPEN, OFF] as TimelineInput["prefs"][]) {
    for (const group of [false, true]) {
      for (const timeline of [true, false]) {
        for (let seed = 1; seed <= 12; seed++) {
          const chat = makeChat(40, seed * 7 + (group ? 100 : 0), group);
          const feed = createFeedTimeline();
          const input = inputOf(chat, { prefs, group, timeline });
          assert.deepEqual(read(feed.build(input)), whole(input), `seed ${seed}, group ${group}, timeline ${timeline}`);
          assert.equal(feed.stats.whole, false);
          assert.ok(feed.stats.stretches > 10, "the chat is cut into its turns");
        }
      }
    }
  }
});

test("a turn under way, its steps, its reply landing and a new message each say what the whole chat says", () => {
  for (let seed = 1; seed <= 8; seed++) {
    const chat = makeChat(30, seed);
    const feed = createFeedTimeline();
    const check = (input: TimelineInput, what: string) => {
      assert.deepEqual(read(feed.build(input)), whole(input), `seed ${seed}: ${what}`);
      return feed.build(input);
    };
    let messages = chat.messages;
    let runs = chat.runs;
    check(inputOf({ messages, runs }), "at rest");
    // The person asks; the run starts; steps and thoughts arrive; text streams; the reply lands.
    const asked = T0 + 9_000_000;
    messages = [...messages, { role: "user", text: "new ask", runId: "live", time: asked } as Message];
    check(inputOf({ messages, runs }), "the person's message alone");
    let running: Run = { id: "live", chatId: "c", title: "t", time: asked, status: "Working", steps: [] } as Run;
    check(inputOf({ messages, runs }, { running }), "the run starts");
    for (let n = 0; n < 4; n++) {
      running = { ...running, steps: [...(running.steps ?? []), step("live-s" + n, asked + 1000 * (n + 1))], reasoning: [{ id: "lt", text: "t" + n, started: asked + 100 }] } as Run;
      check(inputOf({ messages, runs }, { running, live: { stream: n > 1 ? "Here is " : undefined, thinking: "t" + n }, livePlaceholder: n > 1 }), "step " + n);
    }
    messages = [...messages, { role: "user", text: "do it faster", steeredRunId: "live", runId: "live", time: asked + 4500 } as Message];
    check(inputOf({ messages, runs }, { running, live: { stream: "Here is the answer" } }), "a steer");
    messages = [...messages, { role: "assistant", text: "Here is the answer", runId: "live", time: asked + 9000 } as Message];
    const done = { ...running, status: "Completed", finished: asked + 9000 } as Run;
    runs = { ...runs, live: done };
    check(inputOf({ messages, runs }, { running: done }), "the reply landed and the run part still says so");
    check(inputOf({ messages, runs }), "at rest again");
    // An earlier page arrives: every index stays, `from` moves.
    const page = makeChat(10, seed + 50);
    const earlier = page.messages.map((message) => ({ ...message, runId: message.runId ? "e" + message.runId : undefined }) as Message);
    const earlierRuns = Object.fromEntries(Object.values(page.runs).map((run) => ["e" + run.id, { ...run, id: "e" + run.id, time: run.time - 9_000_000, finished: (run.finished ?? 0) - 9_000_000 }]));
    const first = inputOf({ messages, runs }, { from: earlier.length });
    check(first, "the same chat at a later place");
    check(inputOf({ messages: [...earlier, ...messages], runs: { ...earlierRuns, ...runs } }, { from: 0 }), "with the earlier page");
  }
});

test("a turn that ended without a reply, a detached answer and a screen card are built as the whole chat builds them", () => {
  const chat = makeChat(12, 3);
  const feed = createFeedTimeline();
  const asked = T0 + 5_000_000;
  // The run part is the newest turn, ended without a reply and not among the chat's runs.
  const ended = { id: "gone", chatId: "c", title: "t", time: asked, finished: asked + 1000, status: "Interrupted", detail: "Stopped by you" } as Run;
  const messages = [...chat.messages, { role: "user", text: "last ask", runId: "gone", time: asked } as Message];
  let input = inputOf({ messages, runs: chat.runs }, { running: ended });
  assert.deepEqual(read(feed.build(input)), whole(input));
  assert.ok(feed.build(input).some((item) => item.kind === "ended" && item.retry), "the newest ended turn offers Try again");
  // An answer to an old question starts the turn under way: the old turn's stretch is built with the new run.
  const working = { id: "next", chatId: "c", title: "t", time: asked + 5000, status: "Working" } as Run;
  const withAnswer = [...messages, { role: "user", text: "Yes", answer: { runId: "r2", title: "Go on?" }, runId: "next", time: asked + 5000 } as Message];
  input = inputOf({ messages: withAnswer, runs: chat.runs }, { running: working, live: { stream: "Going on" } });
  assert.deepEqual(read(feed.build(input)), whole(input));
  // A screen card sits by its time across the whole chat: the chat is built in one piece, and its rows are still kept.
  const screens = [{ id: "p1", kind: "screen", title: "Screen", createdAt: T0 + 200_000 }] as TimelineInput["screens"];
  input = inputOf({ messages: withAnswer, runs: chat.runs }, { running: working, live: { stream: "Going on" }, screens });
  const withScreen = feed.build(input);
  assert.deepEqual(read(withScreen), whole(input));
  assert.equal(feed.stats.whole, true);
  assert.equal(feed.build({ ...input }), withScreen, "the same chat again is the same list");
});

test("an update of a turn the phone doesn't hold builds the chat in one piece, and still keeps its rows", () => {
  let wholeChats = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const chat = makeChat(40, seed, false, true);
    const feed = createFeedTimeline();
    const input = inputOf(chat, { prefs: OPEN });
    const list = feed.build(input);
    assert.deepEqual(read(list), whole(input));
    if (feed.stats.whole) wholeChats++;
    assert.equal(feed.build({ ...input }), list);
  }
  assert.ok(wholeChats > 0);
});

test("in a chat of 2,000 messages a new step builds one stretch and a new message two, and every other row is the same object", () => {
  // As it comes off the link: parsed JSON, so no field holds `undefined`.
  const chat = JSON.parse(JSON.stringify(makeChat(1000, 99))) as ReturnType<typeof makeChat>;
  assert.ok(chat.messages.length >= 2000);
  const feed = createFeedTimeline();
  let view = mergeChat(undefined, { id: "c", from: 0, total: chat.messages.length, messages: chat.messages, runs: Object.values(chat.runs) } as never);
  const first = feed.build(inputOf(view));
  const stretches = feed.stats.stretches;
  assert.ok(stretches > 800, "about one stretch a turn: " + stretches);
  assert.equal(feed.stats.built, stretches);
  assert.equal(feed.build(inputOf(view)), first, "nothing changed: the same list");
  assert.equal(feed.stats.built, 0);

  // The person asks: the page comes again as new objects, and the store keeps what didn't change.
  const asked = T0 + 900_000_000;
  const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const page = (messages: Message[], runs: Run[]) => ({ id: "c", from: view.from + view.messages.length - 60, total: view.messages.length + messages.length, messages: [...copy(view.messages.slice(-60)), ...messages], runs: [...copy(view.messages.slice(-60).map((message) => message.runId).filter((id, i, all): id is string => !!id && all.indexOf(id) === i && !!view.runs[id]).map((id) => view.runs[id])), ...runs] }) as never;
  view = mergeChat(view, page([{ role: "user", text: "one more", runId: "live", time: asked } as Message], []));
  const second = feed.build(inputOf(view));
  assert.ok(feed.stats.built <= 2, "a new message built " + feed.stats.built + " stretches");
  const before = new Set(first);
  const changed = second.filter((item) => !before.has(item));
  // The new message, and the one that was the newest until now.
  assert.ok(changed.length <= 2, "rows made again: " + changed.map((item) => item.key).join(", "));
  assert.equal(second.length, first.length + 1);

  // The run starts and takes steps: only the last stretch is looked at, and no row before it changes.
  let running = { id: "live", chatId: "c", title: "t", time: asked, status: "Working", steps: [] } as unknown as Run;
  let last = feed.build(inputOf(view, { running }));
  for (let n = 0; n < 20; n++) {
    running = { ...running, steps: [...(running.steps ?? []), step("live-s" + n, asked + 1000 * (n + 1))] } as Run;
    const next = feed.build(inputOf(view, { running, live: { stream: "word ".repeat(n) }, livePlaceholder: true }));
    assert.equal(feed.stats.scanned, false, "a step doesn't look at the chat's other stretches");
    assert.equal(feed.stats.built, 1);
    for (let i = 0; i < first.length - 1; i++) assert.equal(next[i], last[i]);
    last = next;
  }
  assert.deepEqual(read(last), whole(inputOf(view, { running, live: { stream: "word ".repeat(19) }, livePlaceholder: true })));

  // The reply lands: the stretch of the turn is built again, nothing else.
  const done = { ...running, status: "Completed", finished: asked + 30_000 } as Run;
  view = mergeChat(view, page([{ role: "user", text: "one more", runId: "live", time: asked } as Message, { role: "assistant", text: "Done.", runId: "live", time: asked + 30_000 } as Message].slice(1), [done]));
  const landed = feed.build(inputOf(view));
  assert.ok(feed.stats.built <= 2);
  assert.deepEqual(read(landed), whole(inputOf(view)));
  for (let i = 0; i < first.length - 1; i++) assert.equal(landed[i], first[i], "row " + i + " is the object it was when the chat opened");

  // An earlier page: the rows already held stay the same objects.
  const shifted = feed.build(inputOf(view, { from: 500 }));
  assert.deepEqual(read(shifted), whole(inputOf(view, { from: 500 })));
});

test("hidden rows: the same list object comes back while only a thought grows", () => {
  const chat = makeChat(20, 5);
  const feed = createFeedTimeline();
  const asked = T0 + 9_000_000;
  const messages = [...chat.messages, { role: "user", text: "think", runId: "live", time: asked } as Message];
  const running = { id: "live", chatId: "c", title: "t", time: asked, status: "Working", steps: [], reasoning: [{ id: "a", text: "one", started: asked + 1 }] } as unknown as Run;
  const input = inputOf({ messages, runs: chat.runs }, { running, prefs: OPEN, livePlaceholder: true });
  const list: Item[] = feed.build(input);
  assert.equal(feed.build({ ...input }), list, "the same run object: the same list object");
});
