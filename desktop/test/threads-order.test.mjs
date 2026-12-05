// The Threads list's order and chips on the desktop app: working chats first (newest made first),
// the rest by when they last finished; the chips in the person's synced order, the leftmost the
// default view; sections filed or matched by their rules; and the host's chat timestamps.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
import { orderThreads, threadComparator, mergedChipOrder, pickedChip } from "../src/shared/threadsOrder.ts";
import { activeChatIds, chatChips, chatGroups, chipOrderMoved, chipOrderWith, shownChip } from "../src/chatSections.ts";
import { keywordLines, keywordProblem, sectionRulesOn, sectionSaveCalls } from "../src/chatSectionForm.ts";
import { chatSectionHandlers, withOwnerChatSections } from "../desktop/chat-sections-ipc.mjs";
import { backfillChatTimes } from "../desktop/chat-times.mjs";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";
import { chatChipOrderField, cleanChatChipOrder } from "../desktop/link/settings-sync.mjs";
import { SYNCED_SETTINGS } from "../desktop/remotehosts.mjs";

const today = new Date(2026, 11, 5).getTime();
const hour = 3600000;
const chat = (id, more = {}) => ({ id, botId: "pip", title: id, time: today, messages: [], ...more });
const ids = (list) => list.map((one) => one.id);
const shape = (groups) => groups.map((group) => [group.label, group.chats.map((one) => one.id)]);

test("working chats come first, newest made first; the rest by latest completion", () => {
  const chats = [
    chat("old-done", { createdAt: today - 5 * hour, completedAt: today + 4 * hour, time: today + 4 * hour }),
    chat("new-done", { createdAt: today + hour, completedAt: today + 2 * hour, time: today + 2 * hour }),
    chat("old-working", { createdAt: today - 9 * hour, completedAt: today - 8 * hour, time: today + 5 * hour }),
    chat("new-working", { createdAt: today + 3 * hour, time: today + 3 * hour }),
  ];
  const active = new Set(["old-working", "new-working"]);
  assert.deepEqual(ids(orderThreads(chats, active)), ["new-working", "old-working", "old-done", "new-done"]);
  // A chat that started earlier but finished later sits above one that finished before it.
  // With nothing working, every chat goes by when it last finished (time stands in where none ended).
  assert.deepEqual(ids(orderThreads(chats)), ["old-done", "new-working", "new-done", "old-working"]);
  assert.deepEqual(ids(orderThreads(chats.filter((one) => !active.has(one.id)))), ["old-done", "new-done"]);
  assert.deepEqual(ids(chats), ["old-done", "new-done", "old-working", "new-working"], "the input is not changed");
});

test("a turn's start doesn't move an idle chat: only completedAt does", () => {
  const a = chat("a", { createdAt: 1, completedAt: 50, time: 50 });
  const b = chat("b", { createdAt: 2, completedAt: 40, time: 40 });
  assert.deepEqual(ids(orderThreads([b, a])), ["a", "b"]);
  // b gets a message (time moves) but its turn has not ended yet, and it isn't working in the list.
  b.time = 90;
  assert.deepEqual(ids(orderThreads([b, a])), ["a", "b"]);
  // Its turn ends: it goes to the top of the idle chats.
  b.completedAt = 95;
  assert.deepEqual(ids(orderThreads([a, b])), ["b", "a"]);
});

test("a computer without createdAt or completedAt orders by time", () => {
  const older = [chat("x", { time: 10 }), chat("y", { time: 30 }), chat("z", { time: 20 })];
  assert.deepEqual(ids(orderThreads(older)), ["y", "z", "x"]);
  assert.deepEqual(ids(orderThreads(older, new Set(["x", "z"]))), ["z", "x", "y"]);
  // Ties keep the id order, so the list never swaps two rows back and forth.
  assert.equal(threadComparator()(chat("b", { time: 1 }), chat("a", { time: 1 })), 1);
});

test("the list is active first in flat, section and grouped views, and archived working chats stay out", () => {
  const chats = [
    chat("done", { completedAt: today + 2 * hour, time: today + 2 * hour, sectionId: "cs_w" }),
    chat("working", { createdAt: today + hour, time: today + hour, sectionId: "cs_w" }),
    chat("matched", { completedAt: today + 3 * hour, time: today + 3 * hour, matchedSectionIds: ["cs_w"] }),
    chat("loose", { completedAt: today + 4 * hour, time: today + 4 * hour }),
    chat("put-away", { archived: true, time: today + 5 * hour }),
  ];
  const sections = [{ id: "cs_w", name: "Work" }];
  const active = new Set(["working", "put-away"]);
  assert.deepEqual(shape(chatGroups({ chats, sections, active, today })), [
    ["Work", ["working", "matched", "done"]],
    ["Today", ["loose"]],
  ]);
  assert.deepEqual(shape(chatGroups({ chats, sections, active, today, filter: "section:cs_w" })), [["Work", ["working", "matched", "done"]]]);
  assert.deepEqual(shape(chatGroups({ chats, sections, active, today, filter: "running" })), [["Today", ["working"]]]);
  assert.deepEqual(shape(chatGroups({ chats, sections, active, today, filter: "archived" })), [["Today", ["put-away"]]]);
  // A gone section's chip shows every chat, as All does.
  assert.deepEqual(shape(chatGroups({ chats, sections: [], active, today, filter: "section:cs_gone" })), [["Today", ["working", "loose", "matched", "done"]]]);
});

test("a filed chat stays in its own section; an unfiled one goes in the first section whose rules match", () => {
  const sections = [{ id: "cs_a", name: "A" }, { id: "cs_b", name: "B", filters: { keywords: ["deploy"] } }];
  const chats = [chat("filed", { sectionId: "cs_a", matchedSectionIds: ["cs_b"] }), chat("ruled", { matchedSectionIds: ["cs_b"] })];
  assert.deepEqual(shape(chatGroups({ chats, sections, today })), [["A", ["filed"]], ["B", ["ruled"]]]);
  // The B chip shows both: the filed chat matches its rules too.
  assert.deepEqual(shape(chatGroups({ chats, sections, today, filter: "section:cs_b" })), [["B", ["filed", "ruled"]]]);
});

test("chips: the usual order, then the person's; the leftmost is the default view", () => {
  const sections = [{ id: "cs_1", name: "Work" }];
  const usual = chatChips(sections, { unread: 2, running: 1, archived: 0 });
  assert.deepEqual(usual.map((chip) => chip.value), ["all", "running", "unread", "archived", "section:cs_1"]);
  assert.equal(usual.find((chip) => chip.value === "unread").count, 2);
  assert.equal(usual.find((chip) => chip.value === "archived").count, undefined);
  const mine = chatChips(sections, {}, ["section:cs_1", "unread"]);
  assert.deepEqual(mine.map((chip) => chip.value), ["section:cs_1", "unread", "all", "running", "archived"]);
  assert.equal(shownChip(mine, null), "section:cs_1", "Threads opens on the leftmost chip");
  assert.equal(shownChip(mine, "unread"), "unread");
  // The section is deleted: its stale id is ignored, and the default view falls to the next chip.
  const after = chatChips([], {}, ["section:cs_1", "unread"]);
  assert.deepEqual(after.map((chip) => chip.value), ["unread", "all", "running", "archived"]);
  assert.equal(shownChip(after, "section:cs_1"), "unread");
  assert.equal(pickedChip([], null, "all"), "all");
});

test("moving a chip, by drag or Move left/right or Make default view, keeps chips this window doesn't show", () => {
  const chips = chatChips([{ id: "cs_1", name: "Work" }], {});
  const saved = ["running", "section:cs_far"];
  assert.deepEqual(chipOrderWith(chips, "section:cs_1", 0, saved), ["section:cs_1", "all", "running", "unread", "archived", "section:cs_far"]);
  assert.deepEqual(chipOrderMoved(chips, "unread", -1, saved), ["all", "unread", "running", "archived", "section:cs_1", "section:cs_far"]);
  assert.equal(chipOrderMoved(chips, "all", -1, saved), null);
  assert.equal(chipOrderMoved(chips, "section:cs_1", 1, saved), null);
  assert.deepEqual(mergedChipOrder(["a", "b"], ["c", "a", "c", "d"]), ["a", "b", "c", "d"]);
});

test("the working chats come from streams and working runs", () => {
  const set = activeChatIds({ streams: { s: "…" }, runs: [{ chatId: "r", status: "Working" }, { chatId: "d", status: "Completed" }] });
  assert.deepEqual([...set].sort(), ["r", "s"]);
});

test("the section form: keyword limits, which computer takes rules, and the calls it makes", () => {
  assert.deepEqual(keywordLines(" deploy \n\n release notes \n"), ["deploy", "release notes"]);
  assert.equal(keywordProblem(Array.from({ length: 40 }, (_, i) => "k" + i)), undefined);
  assert.match(keywordProblem(Array.from({ length: 41 }, (_, i) => "k" + i)), /up to 40/);
  assert.match(keywordProblem(["x".repeat(161)]), /160 characters/);
  assert.equal(sectionRulesOn({}), true);
  assert.equal(sectionRulesOn({ remote: { using: { capabilities: ["chat-sections-v1"] } } }), false);
  assert.equal(sectionRulesOn({ remote: { using: { capabilities: ["chat-section-filters-v1"] } } }), true);
  assert.equal(sectionRulesOn({ remote: { unified: true, unifiedHosts: [{ id: "h2", capabilities: [] }] } }, "h2"), false);
  assert.equal(sectionRulesOn({ remote: { unified: true, unifiedHosts: [] } }, "local"), true);
  const filters = { keywords: ["deploy"], botIds: ["pip"] };
  assert.deepEqual(sectionSaveCalls({ name: " Ops ", filters, rules: true, chatId: "c1" }), [{ call: "link.chats.addSection", args: ["Ops", filters, "c1"] }]);
  assert.deepEqual(sectionSaveCalls({ section: { id: "cs_1" }, name: "Ops", filters: {}, rules: true }), [{ call: "link.chats.renameSection", args: ["cs_1", "Ops", { keywords: [], botIds: [] }] }]);
  // An older computer: the name alone, and the chat filed by a second call.
  assert.deepEqual(sectionSaveCalls({ name: "Ops", filters, rules: false, chatId: "c1" }), [
    { call: "link.chats.addSection", args: ["Ops"] },
    { call: "link.chats.setSection", args: ["c1", "$created"] },
  ]);
  assert.deepEqual(sectionSaveCalls({ section: { id: "cs_1" }, name: "Ops", filters, rules: false }), [{ call: "link.chats.renameSection", args: ["cs_1", "Ops"] }]);
});

test("the window forwards filters and chatId to the link, and leaves them off when not given", async () => {
  const calls = [];
  const host = { addChatSection: (...a) => (calls.push(["add", ...a]), "cs_new"), renameChatSection: (...a) => (calls.push(["rename", ...a]), null) };
  const handlers = chatSectionHandlers(() => host);
  const filters = { keywords: ["deploy"], botIds: ["pip"] };
  await handlers["link.chats.addSection"]("Ops", filters, "c1");
  await handlers["link.chats.addSection"]("Plain");
  await handlers["link.chats.addSection"]("Filed", undefined, "c2");
  await handlers["link.chats.renameSection"]("cs_1", "Ops", filters);
  await handlers["link.chats.renameSection"]("cs_1", "Ops");
  assert.deepEqual(calls, [
    ["add", "owner", "Ops", filters, "c1"],
    ["add", "owner", "Plain"],
    ["add", "owner", "Filed", undefined, "c2"],
    ["rename", "owner", "cs_1", "Ops", filters],
    ["rename", "owner", "cs_1", "Ops"],
  ]);
});

test("the window's snapshot carries section rules and the sections each chat matches", () => {
  const state = { chats: [{ id: "a" }, { id: "b" }, { id: "c", matchedSectionIds: ["stale"] }] };
  const host = {
    chatSectionsFor: () => ({ list: [{ id: "cs_1", name: "Ops", filters: { keywords: ["deploy"] } }], of: { a: "cs_1" } }),
    chatSectionMatchesFor: (person, chats) => (assert.equal(person, "owner"), assert.equal(chats, state.chats), { b: ["cs_1"] }),
  };
  const next = withOwnerChatSections(state, host);
  assert.deepEqual(next.chatSections, [{ id: "cs_1", name: "Ops", filters: { keywords: ["deploy"] } }]);
  assert.deepEqual(next.chats, [{ id: "a", sectionId: "cs_1" }, { id: "b", matchedSectionIds: ["cs_1"] }, { id: "c" }]);
  // A link from before rules has no chatSectionMatchesFor: no matches, and nothing breaks.
  const older = withOwnerChatSections({ chats: [{ id: "b" }] }, { chatSectionsFor: () => ({ list: [], of: {} }) });
  assert.deepEqual(older.chats, [{ id: "b" }]);
});

test("chatChipOrder is a synced setting, checked like the phone's", () => {
  assert.ok(SYNCED_SETTINGS.includes("chatChipOrder"));
  assert.deepEqual(defaultSettings.chatChipOrder, []);
  assert.deepEqual(changeSettings(defaultSettings, { chatChipOrder: ["section:cs_1", "all", "all"] }).chatChipOrder, ["section:cs_1", "all"]);
  assert.throws(() => changeSettings(defaultSettings, { chatChipOrder: "all" }), /chip order/);
  assert.throws(() => chatChipOrderField(["ok", 3]), /chip/);
  assert.deepEqual(cleanChatChipOrder(["a", 3, "", "a", "b"]), ["a", "b"]);
});

test("older chats get createdAt from their earliest record and completedAt from their last finished run", () => {
  const chats = [
    { id: "a", time: 500, messages: [{ time: 120 }, { time: 300 }] },
    { id: "b", time: 700, messages: [] },
    { id: "c", time: 900, createdAt: 50, completedAt: 60, messages: [] },
    { id: "main", main: true, time: 0, messages: [] },
  ];
  const runs = [{ chatId: "a", time: 100, finished: 400 }, { chatId: "a", time: 200, finished: 450 }, { chatId: "b", time: 650 }];
  backfillChatTimes(chats, runs);
  assert.deepEqual(chats.map(({ id, createdAt, completedAt }) => [id, createdAt, completedAt]), [
    ["a", 100, 450],
    ["b", 650, 700],
    ["c", 50, 60],
    ["main", 0, 0],
  ]);
});

test("the workspace stamps createdAt once and completedAt only when a turn ends; the summary carries both", async (t) => {
  let seenDuringTurn = "not called";
  let ws;
  let id;
  const fake = fakeClient(async () => {
    seenDuringTurn = ws.state.chats.find((one) => one.id === id).completedAt;
    return { data: { content: "done" } };
  });
  ws = new Workspace(join(tempDir(t), "data"), fake.client, () => {});
  id = ws.createChat("pip", "Times");
  const made = ws.state.chats.find((one) => one.id === id);
  const createdAt = made.createdAt;
  assert.ok(Number.isFinite(createdAt));
  assert.equal(made.completedAt, undefined, "a new chat has no finished turn yet");
  const before = Date.now();
  await ws.send(id, "hello");
  assert.equal(seenDuringTurn, undefined, "starting a turn doesn't stamp completedAt");
  assert.equal(made.createdAt, createdAt, "createdAt never changes");
  assert.ok(made.completedAt >= before, "the turn's end stamps completedAt");
  const run = ws.state.runs.find((one) => one.chatId === id);
  assert.equal(made.completedAt, run.finished);
  const summary = baseParts(ws.snapshot(), {}).chats.find((one) => one.id === id);
  assert.equal(summary.createdAt, createdAt);
  assert.equal(summary.completedAt, made.completedAt);
  // Reloaded from disk, both are kept.
  const again = new Workspace(join(ws.dir), fakeClient().client, () => {});
  const kept = again.state.chats.find((one) => one.id === id);
  assert.equal(kept.createdAt, createdAt);
  assert.equal(kept.completedAt, made.completedAt);
});
