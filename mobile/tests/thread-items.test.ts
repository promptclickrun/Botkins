// The Threads list's plain logic (src/features/chat/threadItems.ts and the drag's part of sections.ts):
// the flat typed items in order, items that keep their object while their row is the same, a
// time's words and the moment they change, what a search looks in, the places a dragged chat can be
// dropped on and which one is under the finger, and the running set as one string.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chatDropPlan, dropTargets, runningChatIds, runningFromKey, runningKey, targetAt } from "../src/features/chat/sections";
import { chatHaystack, createThreadItems, FACES_PER_ROW, type ChatItem, type ThreadEnv, type ThreadListInput, threadItemKey, threadItemsEqual, threadItemType, timeLabel } from "../src/features/chat/threadItems";
import type { Bot, ChatSummary } from "../src/link/types";
import { ago } from "../src/state/time";

const NOW = new Date(2026, 11, 9, 15, 30, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const bot = (id: string, name: string): Bot => ({ id, name, role: "Helper" }) as Bot;
const BOTS = new Map([["b1", bot("b1", "Glory")], ["b2", bot("b2", "Pip")]]);
const chat = (id: string, more: Partial<ChatSummary> = {}): ChatSummary => ({ id, botId: "b1", title: "Chat " + id, time: NOW - 5 * MIN, count: 2, ...more });
const env = (more: Partial<ThreadEnv> = {}): ThreadEnv => ({ bots: BOTS, unified: false, canView: true, canChat: true, movable: true, markedId: null, workers: undefined, now: NOW, ...more });
const input = ({ recent = [], ...more }: Partial<ThreadListInput> & { recent?: ChatSummary[] } = {}) => ({
  pinned: [], pins: [], groups: recent.length ? [{ key: "recent", title: "Recent", chats: recent }] : [],
  archivedCount: 0, archivedOpen: false, archived: [], emptyText: "No chats", env: env(), ...more,
});

test("the items are the list top to bottom: faces, pinned messages, Recent, then Archived and its chats", () => {
  const build = createThreadItems();
  const pinned = ["p1", "p2", "p3", "p4"].map((id) => chat(id, { pinned: true }));
  const pin = { index: 3, preview: "Remember", pinnedAt: NOW, time: NOW };
  const recent = [chat("c1"), chat("c2", { unread: true })];
  const old = [chat("a1", { archived: true })];
  const items = build(input({ pinned, pins: [{ chat: recent[0]!, title: "Chat c1", pin }], recent, archivedCount: 1, archivedOpen: true, archived: old }));
  assert.deepEqual(items.map(threadItemKey), ["faces:0", "faces:1", "label:pins", 'pin:c1:[null,3]', "label:recent", "chat:c1", "chat:c2", "archived", "chat:a1"]);
  assert.deepEqual(items.map(threadItemType), ["faces", "faces", "label", "pin", "label", "chat", "chat", "archived", "chat"]);
  assert.equal(FACES_PER_ROW, 3);
  const faces = items.filter((item) => item.type === "faces");
  assert.deepEqual(faces.map((row) => row.faces.map((face) => face.chat.id)), [["p1", "p2", "p3"], ["p4"]]);

  // Closed, Archived is its row alone; with no archived chat there is no row.
  assert.deepEqual(build(input({ recent, archivedCount: 1 })).map(threadItemKey), ["label:recent", "chat:c1", "chat:c2", "archived"]);
  assert.deepEqual(build(input({ recent })).map(threadItemKey), ["label:recent", "chat:c1", "chat:c2"]);
  // Nothing to list says why, with the Archived row after it when there are archived chats.
  assert.deepEqual(build(input({ emptyText: "No unread chats", archivedCount: 2 })).map((item) => (item.type === "empty" ? item.text : item.type)), ["No unread chats", "archived"]);
  // Only pinned chats: no "Recent", and no empty line.
  assert.deepEqual(build(input({ pinned: pinned.slice(0, 1) })).map(threadItemKey), ["faces:0"]);
  // A key never repeats, whatever the chats handed in.
  const twice = build(input({ recent: [recent[0]!, recent[0]!] })).map(threadItemKey);
  assert.equal(new Set(twice).size, twice.length);
});

test("a chat's item says what its row shows", () => {
  const build = createThreadItems();
  const group = chat("g", { botIds: ["b1", "b2"], last: { role: "assistant", text: "**Done.** See `x`", botId: "b2" }, unread: true });
  const mine = chat("m", { last: { role: "user", text: "hello" }, hostName: "Studio" });
  const prompt = chat("t", { last: { role:"user", text:"Check fixtures", handoffFrom:{kind:"bot", via:"thread", botId:"b2", name:"Pip"} } });
  assert.equal((build(input({recent:[prompt]}))[1] as ChatItem).preview, "Pip: Check fixtures");
  const routine = chat("r", { unread: true, schedules: [{ id: "s", routine: true }] as never });
  const [, a, b, c] = build(input({ recent: [group, mine, routine], env: env({ unified: true, markedId: "m" }) })) as ChatItem[];
  assert.equal(a!.preview, "Pip: Done. See x");
  assert.deepEqual([a!.group, a!.first, a!.second], [true, BOTS.get("b1"), BOTS.get("b2")]);
  assert.deepEqual([a!.unread, a!.nextUnread, a!.movable, a!.picked], [true, false, true, false]);
  assert.equal(a!.time, "5m");
  assert.deepEqual([b!.preview, b!.hostName, b!.picked, b!.nextUnread], ["You: hello", "Studio", true, true]);
  // A routine chat is never bold, and has no read mark to toggle.
  assert.deepEqual([c!.unread, c!.nextUnread], [false, null]);
  // Without the unified view no computer is named; someone who cannot chat moves nothing.
  const [, plain] = build(input({ recent: [mine], env: env({ canChat: false, movable: false }) })) as ChatItem[];
  assert.deepEqual([plain!.hostName, plain!.movable, plain!.nextUnread], [undefined, false, null]);
  assert.equal((build(input({ recent: [chat("e", { title: "" })] }))[1] as ChatItem).title, "Glory");
  assert.equal((build(input({ recent: [chat("n")] }))[1] as ChatItem).preview, "No messages yet");
});

test("an item keeps its object while its row is the same, and the array too", () => {
  const build = createThreadItems();
  const chats = Array.from({ length: 1200 }, (_, i) => chat("c" + i, { time: NOW - i * MIN }));
  const first = build(input({ recent: chats }));
  assert.equal(first.length, 1201);

  // The same again (a redraw, a later clock that changes no words): the same array.
  assert.equal(build(input({ recent: chats })), first);
  assert.equal(build(input({ recent: [...chats], env: env({ now: NOW + 1000 }) })), first);

  // One chat changes: one item is new, every other is the same object.
  const changed = chats.map((one) => (one.id === "c7" ? { ...one, title: "Renamed" } : one));
  const second = build(input({ recent: changed }));
  assert.notEqual(second, first);
  assert.deepEqual(second.flatMap((item, index) => (item === first[index] ? [] : [item.key])), ["chat:c7"]);

  // A chat object that is new but draws the same keeps its item (the computer resent it unchanged).
  const resent = changed.map((one) => (one.id === "c9" ? { ...one } : one));
  const third = build(input({ recent: resent }));
  assert.deepEqual(third.flatMap((item, index) => (item === second[index] ? [] : [item.key])), ["chat:c9"], "a new chat object is a new item: the row's menu acts on the chat it holds");
  assert.ok(!threadItemsEqual(third[10]!, second[10]!));

  // The chat open beside the list changes: two items.
  const picked = build(input({ recent: resent, env: env({ markedId: "c3" }) }));
  assert.deepEqual(picked.flatMap((item, index) => (item === third[index] ? [] : [item.key])), ["chat:c3"]);
  const moved = build(input({ recent: resent, env: env({ markedId: "c4" }) }));
  assert.deepEqual(moved.flatMap((item, index) => (item === picked[index] ? [] : [item.key])), ["chat:c3", "chat:c4"]);

  // A minute on: only the rows whose words changed ("5m" to "6m") are new; a date never is.
  const later = build(input({ recent: resent, env: env({ markedId: "c4", now: NOW + MIN }) }));
  const redrawn = later.flatMap((item, index) => (item === moved[index] ? [] : [item.key]));
  assert.ok(redrawn.includes("chat:c5") && redrawn.includes("chat:c59"), "minutes tick");
  assert.ok(!redrawn.includes("chat:c1000"), "an hour's or a day's words do not change with the minute");
  assert.ok(redrawn.length < 80, `only the last hour's chats are redrawn, got ${redrawn.length}`);

  // New bots (a rename): every row is worked out again, and only the ones that show it are new.
  const renamed = new Map([["b1", BOTS.get("b1")!], ["b2", bot("b2", "Pippa")]]);
  const after = build(input({ recent: resent, env: env({ markedId: "c4", now: NOW + MIN, bots: renamed }) }));
  assert.equal(after, later, "no chat here shows that bot");
});

test("a time's words stay true until the moment they are said to change", () => {
  for (const back of [0, 20_000, 59_000, MIN, 5 * MIN + 1, 59 * MIN, HOUR, 3 * HOUR + 5, 15 * HOUR, 16 * HOUR, DAY, 2 * DAY, 6 * DAY, 7 * DAY, 8 * DAY + HOUR, 30 * DAY, 400 * DAY]) {
    const time = NOW - back;
    const { label, until } = timeLabel(time, NOW);
    assert.equal(label, ago(time, NOW), `the words are ago()'s, ${back} ms back`);
    assert.ok(until > NOW, "the change is still to come");
    if (until === Infinity) {
      for (const on of [MIN, DAY, 40 * DAY, 900 * DAY]) assert.equal(ago(time, NOW + on), label, `a date stays a date, ${back} ms back`);
      continue;
    }
    // True just before, and for every minute between.
    for (let at = NOW; at < until; at += Math.max(1000, Math.floor((until - NOW) / 50))) assert.equal(ago(time, at), label, `${back} ms back, ${at - NOW} ms on`);
    assert.equal(ago(time, until - 1), label);
  }
  // The words do change at that moment for a minute and an hour.
  assert.notEqual(ago(NOW - 5 * MIN, timeLabel(NOW - 5 * MIN, NOW).until), "5m");
  assert.notEqual(ago(NOW - 3 * HOUR, timeLabel(NOW - 3 * HOUR, NOW).until), ago(NOW - 3 * HOUR, NOW));
  assert.deepEqual(timeLabel(undefined, NOW), { label: "", until: Infinity });
});

test("a search looks in a chat's title, its bots' names and its last message, worked out once", () => {
  const one = chat("c1", { title: "Trip to Oslo", botIds: ["b1", "b2"], last: { role: "assistant", text: "Booked the FERRY" } });
  const text = chatHaystack(one, BOTS);
  assert.equal(text, "trip to oslo glory pip booked the ferry");
  for (const needle of ["oslo", "pip", "ferry"]) assert.ok(text.includes(needle));
  // Renamed bots are another map: the words are worked out again.
  assert.ok(chatHaystack(one, new Map([["b1", bot("b1", "Gloria")]])).includes("gloria"));
});

test("a dragged chat's places are Pinned and each section, and only their frames are tested", () => {
  const sections = [{ id: "s1", name: "Work" }, { id: "s2", name: "Personal" }];
  const places = dropTargets(sections);
  assert.deepEqual(places, [{ key: "pinned", title: "Pinned" }, { key: "section:s1", title: "Work" }, { key: "section:s2", title: "Personal" }]);
  assert.deepEqual(dropTargets(undefined), [{ key: "pinned", title: "Pinned" }]);
  // Each place's key is a group `chatDropPlan` knows.
  assert.deepEqual(chatDropPlan({}, sections, places[0]!.key), { pinned: true });
  assert.deepEqual(chatDropPlan({ pinned: true }, sections, places[1]!.key), { pinned: false, sectionId: "s1" });
  assert.equal(chatDropPlan({ sectionId: "s2" }, sections, places[2]!.key), undefined);

  const rects = [{ x: 20, y: 60, w: 100, h: 44 }, { x: 128, y: 60, w: 100, h: 44 }, { x: 20, y: 112, w: 140, h: 44 }];
  assert.equal(targetAt(rects, 70, 80), 0);
  assert.equal(targetAt(rects, 200, 100), 1);
  assert.equal(targetAt(rects, 30, 150), 2);
  // The gap between two places belongs to the nearer one; well away from all of them, to none.
  assert.equal(targetAt(rects, 123, 80), 0);
  assert.equal(targetAt(rects, 125, 80), 1);
  assert.equal(targetAt(rects, 70, 107), 0);
  assert.equal(targetAt(rects, 70, 109), 2);
  assert.equal(targetAt(rects, 70, 300), -1);
  assert.equal(targetAt(rects, 300, 80), -1);
  assert.equal(targetAt([], 70, 80), -1);
});

test("the running set as one string changes only when a turn starts or ends", () => {
  const live = { active: ["c2", "c1"], streams: { c3: true, c1: true } };
  assert.equal(runningKey(live), runningKey({ active: ["c1", "c3"], streams: { c2: "text" } }));
  assert.deepEqual([...runningFromKey(runningKey(live))].sort(), [...runningChatIds(live)].sort());
  assert.equal(runningKey(undefined), "");
  assert.equal(runningFromKey("").size, 0);
  assert.notEqual(runningKey(live), runningKey({ active: ["c1"], streams: {} }));
});
