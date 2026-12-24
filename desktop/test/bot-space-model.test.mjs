// The Bots page and a bot's space (src/shared/botSpace.ts): 0, 1, 6 and 30 bots, one primary per
// person, one home for every task, space and card, and where links from before Face go now.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";
import {
  botPageGroups, botCards, botSpaces, botTasks, botThreads, EDIT_GROUPS, EDIT_MORE, EDIT_TITLES, keepPrimary, offlineNote, placeBeside, placeForOldLink,
  primaryStatus, replacements, rosterGroups, searchBots, stepInGroup, taskOwner, wholeOrder,
} from "../src/shared/botSpace.ts";

import { activityRows, botPart, pageSpot } from "../src/botPageModel.ts";

const team = (n) => Array.from({ length: n }, (_, i) => ({ id: "b" + i, name: "Bot " + i, role: i % 2 ? "Research" : "Writing" }));
const task = (id, extra = {}) => ({ id, title: id, botId: null, status: "ready", priority: "normal", createdBy: "you", updatedAt: 1, ...extra });
const all = { board: true, threads: true, work: true, activity: true, files: true, spaces: true };

test("the roster groups work for 0, 1, 6 and 30 bots and keep the person's order", () => {
  assert.deepEqual(rosterGroups(team(0), []), []);
  assert.deepEqual(rosterGroups(team(1), []).map((g) => g.id), ["primary"]);
  for (const n of [6, 30]) {
    const groups = rosterGroups(team(n), []);
    assert.deepEqual(groups.flatMap((g) => g.bots.map((b) => b.id)), team(n).map((b) => b.id));
  }
  const bots = team(6);
  bots[3].pinned = true;
  bots[4].sectionId = "s";
  bots[5].sectionId = "gone";
  const groups = rosterGroups(bots, [{ id: "s", name: "Studio" }, { id: "empty", name: "Empty" }]);
  assert.deepEqual(groups.map((g) => [g.title, g.bots.map((b) => b.id)]), [["Primary", ["b0"]], ["Pinned", ["b3"]], ["Studio", ["b4"]], ["Other bots", ["b1", "b2", "b5"]]]);
});

test("search finds every word in the name, role, About line or computer", () => {
  const bots = [{ id: "a", name: "Glory", role: "Coding partner" }, { id: "b", name: "Proof", role: "Editor", hostName: "Studio" }];
  assert.deepEqual(searchBots(bots, " coding GLO ").map((b) => b.id), ["a"]);
  assert.deepEqual(searchBots(bots, "studio").map((b) => b.id), ["b"]);
  assert.equal(searchBots(bots, "").length, 2);
  assert.equal(searchBots(bots, "nobody").length, 0);
});

test("reordering stays in a group, never moves the primary, and keeps hidden bots where they were", () => {
  const bots = team(5);
  bots[3].pinned = true;
  const ids = bots.map((b) => b.id);
  const groups = rosterGroups(bots, []);
  assert.equal(stepInGroup(ids, groups, "b0", 1), null, "the primary");
  assert.equal(stepInGroup(ids, groups, "b3", -1), null, "the only pinned bot");
  assert.equal(stepInGroup(ids, groups, "b4", 1), null, "the last bot");
  assert.deepEqual(stepInGroup(ids, groups, "b4", -1), ["b0", "b1", "b4", "b2", "b3"]);
  assert.deepEqual(stepInGroup(ids, groups, "b1", 1), ["b0", "b2", "b1", "b3", "b4"]);
  assert.equal(placeBeside(ids, "b1", "b0", true), null, "already there");
  assert.deepEqual(wholeOrder([{ id: "p" }, { id: "hidden" }, { id: "x" }, { id: "y" }], ["p", "y", "x"]), ["p", "hidden", "y", "x"]);
  assert.deepEqual(wholeOrder([{ id: "p" }, { id: "x" }], ["x", "p"]), ["p", "x"], "a drag can't take the primary's place");
});

test("a missing primary is offered a replacement; an offline one is not", () => {
  const bots = team(3);
  const kept = { id: "old", name: "Gordie", hostId: "studio" };
  assert.deepEqual(primaryStatus(null, bots), { kind: "ok" });
  assert.deepEqual(primaryStatus({ id: "b0", name: "Bot 0" }, bots), { kind: "ok" });
  assert.deepEqual(primaryStatus(kept, bots), { kind: "missing", name: "Gordie", next: "b0" });
  assert.deepEqual(primaryStatus(kept, bots, [{ id: "studio", name: "Studio Mac" }]), { kind: "away", name: "Gordie", computer: "Studio Mac" });
  assert.deepEqual(primaryStatus(null, []), { kind: "none" });
  // Nothing is replaced until the person picks: what is kept stays.
  assert.equal(keepPrimary(kept, bots, primaryStatus(kept, bots)), kept);
  // Making another bot primary is the person's own choice, and is followed.
  assert.deepEqual(keepPrimary({ id: "b2", name: "Bot 2" }, bots, primaryStatus({ id: "b2", name: "Bot 2" }, bots)), { id: "b0", name: "Bot 0" });
  assert.deepEqual(replacements([...bots, { id: "h", hidden: true }], "b0").map((b) => b.id), ["b1", "b2"]);
});

test("every task has one home: who does it, leads it, reviews it or asked for it, else its channel or the primary", () => {
  const bots = team(3);
  const tasks = [
    task("does", { botId: "b1", orchestratorBotId: "b2" }),
    task("leads", { assignee: { kind: "person", id: "owner" }, orchestrator: { kind: "bot", id: "b2" } }),
    task("asked", { createdBy: "b1" }),
    task("channel", { projectId: "p" }),
    task("nobody"),
    task("gone", { botId: "deleted" }),
    task("old", { botId: "b1", status: "archived" }),
    task("blocked", { botId: "b1", status: "blocked" }),
  ];
  assert.equal(taskOwner(tasks[0], bots), "b1");
  assert.deepEqual(botTasks(tasks, "b1", bots).map((t) => t.id), ["blocked", "does", "asked"]);
  assert.deepEqual(botTasks(tasks, "b2", bots).map((t) => t.id), ["leads"]);
  assert.deepEqual(botTasks(tasks, "b0", bots).map((t) => t.id), ["nobody", "gone"]);
  const homes = bots.flatMap((b) => botTasks(tasks, b.id, bots).map((t) => t.id));
  assert.equal(new Set(homes).size, homes.length, "never on two pages");
  assert.deepEqual(tasks.filter((t) => t.status !== "archived" && !homes.includes(t.id)).map((t) => t.id), ["channel"]);
});

test("a space is on the page of each bot with a panel in it, and an empty one on the primary's", () => {
  const bots = team(3);
  const panels = [{ id: "p1", botId: "b1" }, { id: "p2", botId: "b2" }, { id: "p3", botId: "b1", spaceId: "legacy" }];
  const spaces = [{ id: "today", builtin: "today", apps: [{ id: "p1" }, { id: "p2" }] }, { id: "feed", builtin: "feed" }, { id: "blank", builtin: "today", mine: true, count: 0, apps: [] }, { id: "new", apps: [] }, { id: "legacy" }, { id: "theirs", builtin: "goals", mine: false }];
  const on = (bot) => botSpaces(spaces, panels, bot, bots).map((s) => s.id);
  assert.deepEqual([on("b0"), on("b1"), on("b2")], [["new", "theirs"], ["today", "legacy"], ["today"]]);
});

test("cards and threads are the bot's own; a snoozed goal, Main and channels are left out", () => {
  const card = (id, extra) => ({ id, botId: "b1", kind: "goal", status: "open", read: false, ...extra });
  const board = [card("g"), card("later", { snoozedUntil: 99 }), card("done", { status: "done" }), card("feed", { kind: "feed" }), card("other", { botId: "b2" })];
  assert.deepEqual(botCards(board, "b1", "goal", 10).map((c) => c.id), ["g"]);
  assert.deepEqual(botCards(board, "b1", "goal", 10, true).map((c) => c.id), ["done"]);
  const chat = (id, extra) => ({ id, botId: "b1", title: id, time: 1, ...extra });
  const chats = [chat("old"), chat("new plan", { time: 5 }), chat("pinned", { pinned: true }), chat("main", { main: true }), chat("away", { archived: true }), chat("topic", { topicChannel: {} }), chat("group", { botId: "b2", botIds: ["b2", "b1"] }), chat("nightly", { r: 1 })];
  const isRoutine = (c) => !!c.r;
  assert.deepEqual(botThreads(chats, "b1", { isRoutine }).map((c) => c.id), ["pinned", "new plan", "old", "group"]);
  assert.deepEqual(botThreads(chats, "b1", { isRoutine, query: "PLAN new" }).map((c) => c.id), ["new plan"]);
  assert.deepEqual(botThreads(chats, "b1", { isRoutine, archived: true }).map((c) => c.id), ["away"]);
});

test("empty groups are left out, unknown is never zero, and a limited member isn't told about the rest", () => {
  const counts = { updates: 2, feed: 0, idea: 1, goal: 0, threads: 4, work: 0, activity: 3, files: undefined, spaces: 1 };
  assert.deepEqual(botPageGroups(counts, all).map((g) => [g.view, g.count]), [["updates", 2], ["idea", 1], ["threads", 4], ["activity", 3], ["files", undefined], ["spaces", 1]]);
  assert.ok(!("count" in botPageGroups({ files: undefined }, all).find((g) => g.view === "files")));
  assert.deepEqual(botPageGroups(counts, { board: false, threads: true, work: false, activity: false, files: false, spaces: false }).map((g) => g.view), ["updates", "threads"]);
});

test("an offline computer says what is shown is old", () => {
  assert.equal(offlineNote("Studio Mac", "online"), undefined);
  assert.equal(offlineNote("This Mac", undefined), undefined);
  assert.match(offlineNote("Studio Mac", "offline"), /^Studio Mac is offline/);
  assert.match(offlineNote("Studio Mac", "connecting"), /^Connecting to Studio Mac/);
});

test("old links open the exact item with its owner, a list opens on the primary, and a missing item is not replaced", () => {
  const data = {
    bots: team(3),
    tasks: [task("t1", { botId: "b2", projectId: "p" }), task("t2", { projectId: "p" }), task("t3")],
    board: [{ id: "g1", botId: "b1", kind: "goal", status: "done", read: true }, { id: "g2", botId: "b2", kind: "goal", status: "open", read: false }],
    runs: [{ id: "r1", chatId: "c1" }], chats: [{ id: "c1", botId: "b2" }],
    spaces: [{ id: "s1", builtin: "today", apps: [{ id: "p1" }] }, { id: "s2" }, { id: "s3", builtin: "goals", mine: true }], panels: [{ id: "p1", botId: "b1" }],
  };
  const go = (link) => placeForOldLink(link, data);
  assert.deepEqual(go({ kind: "tasks", taskId: "t1" }), { to: "bot", botId: "b2", view: "work", itemId: "t1" });
  assert.deepEqual(go({ kind: "tasks", taskId: "t2" }), { to: "channel", projectId: "p", taskId: "t2" });
  assert.deepEqual(go({ kind: "tasks", taskId: "t3" }), { to: "bot", botId: "b0", view: "work", itemId: "t3" });
  assert.deepEqual(go({ kind: "tasks", projectId: "p" }), { to: "channel", projectId: "p" });
  assert.deepEqual(go({ kind: "activity", runId: "r1" }), { to: "bot", botId: "b2", view: "activity", itemId: "r1" });
  assert.deepEqual(go({ kind: "card", id: "g1" }), { to: "bot", botId: "b1", view: "goal", itemId: "g1" });
  assert.deepEqual(go({ kind: "card", id: "g2" }), { to: "bot", botId: "b2", view: "goal", itemId: "g2" });
  assert.deepEqual(go({ kind: "space", id: "today", panel: "weather" }), { to: "space", spaceId: "s1", panel: "weather", botId: "b1" });
  assert.deepEqual(go({ kind: "space", id: "s2" }), { to: "space", spaceId: "s2", botId: "b0" });
  assert.deepEqual(go({ kind: "space", id: "s3" }), { to: "bot", botId: "b0", view: "goal" });
  for (const [kind, view] of [["today", "feed"], ["ideas", "idea"], ["goals", "goal"], ["spaces", "spaces"], ["files", "files"], ["tasks", "work"], ["activity", "activity"]])
    assert.deepEqual(go({ kind }), { to: "bot", botId: "b0", view });
  for (const link of [{ kind: "tasks", taskId: "x" }, { kind: "activity", runId: "x" }, { kind: "card", id: "x" }, { kind: "space", id: "x" }]) assert.equal(go(link), null);
  assert.equal(placeForOldLink({ kind: "today" }, { bots: [] }), null);
});

test("Edit bot has every part the spec names, each once", () => {
  const rows = [...EDIT_GROUPS.flatMap((g) => g.rows), ...EDIT_MORE];
  assert.equal(new Set(rows).size, rows.length);
  for (const row of ["look", "identity", "personality", "voice", "instructions", "intelligence", "memory", "capabilities", "access", "teamwork", "loading", "files"]) assert.ok(rows.includes(row) && EDIT_TITLES[row], row);
});

/** The window's own `openAlertItem` and `openOld`, run from src/app.tsx with the real link rules and recorded doors. */
function alertDoors(state, attention) {
  const app = readFileSync(new URL("../src/app.tsx", import.meta.url), "utf8");
  const cut = (from, end) => {
    const at = app.indexOf(from), to = app.indexOf(end, at);
    assert.ok(at >= 0 && to > at, "app.tsx no longer has " + from);
    return app.slice(at, to + end.length);
  };
  const source = [cut("  function openOld(", "\n  }\n"), cut("  const openToday = ", ";\n"), cut("  openAlertItem.current = (item)", "\n  };\n"), cut("  function waitingItem(", "\n  }\n")].join("\n");
  const { code } = transformSync(source, { loader: "ts" });
  const went = [];
  const door = (name) => (...args) => void went.push([name, ...args]);
  const doors = {
    state, attention, placeForOldLink, openAlertItem: { current: null }, leave: (go) => go(), setTaskTarget: door("tasks"),
    ...Object.fromEntries(["botPage", "openSpace", "follow", "nav", "setError", "setTodoSheet", "openAttention", "routines"].map((name) => [name, door(name)])),
  };
  new Function(...Object.keys(doors), code)(...Object.values(doors));
  return (item) => {
    went.length = 0;
    doors.openAlertItem.current(item);
    return [...went];
  };
}

test("a notification opens what it is about: the goal on its own bot, a held workflow, Flows or the to-dos", () => {
  const goal = (id, botId) => ({ id, botId, kind: "goal", status: "open", read: false });
  const held = { requestId: "q1", botId: "b1", workflow: { id: "w1" } };
  // One no bot on Home carries is asked in the bar at the top of the window, so its alert opens Flows.
  const uncarried = { requestId: "q3", workflow: { id: "w3" } };
  // Put aside today: its notification still opens it.
  const aside = { requestId: "q4", botId: "b2", workflow: { id: "w4" } };
  const open = alertDoors({ bots: team(3), board: [goal("g1", "b1"), goal("g2", "b2")] }, { all: [held, uncarried], dismissed: [aside] });
  assert.deepEqual(open({ kind: "goal", id: "g1" }), [["botPage", "b1", { view: "goal", item: "g1" }]]);
  assert.deepEqual(open({ kind: "goal", id: "g2" }), [["botPage", "b2", { view: "goal", item: "g2" }]]);
  assert.deepEqual(open({ kind: "goal", id: "gone" }), [["setError", "That isn’t here any more, or it isn’t shared with you."]]);
  assert.deepEqual(open({ kind: "todos" }), [["setTodoSheet", true]]);
  assert.deepEqual(open({ kind: "workflow", id: "w1" }), [["openAttention", held]]);
  assert.deepEqual(open({ kind: "workflow", id: "w4" }), [["openAttention", aside]]);
  assert.deepEqual(open({ kind: "workflow", id: "w2" }), [["routines"]]);
  assert.deepEqual(open({ kind: "workflow", id: "w3" }), [["routines"]]);
});

test("a second link into an open part opens its own item", () => {
  assert.notEqual(pageSpot({ view: "goal", n: 1 }), pageSpot({ view: "goal", n: 2 }));
  assert.equal(pageSpot({ view: "goal" }), pageSpot({ view: "goal" }));
});

test("every run previewed on a bot's page is in its full Activity, also from a chat it shares", () => {
  const chats = [{ id: "own", botId: "b1", title: "Own" }, { id: "group", botId: "b2", botIds: ["b2", "b1"], title: "Group" }, { id: "other", botId: "b2", title: "Other" }];
  const runs = chats.map((c, i) => ({ id: "r" + i, chatId: c.id, title: "", time: i, status: "Done" }));
  const full = new Set(botPart({ chats, runs, panels: [] }, "b1").runs.map((r) => r.id));
  const rows = activityRows("b1", chats, runs, 10);
  assert.deepEqual(rows.map((r) => r.id), ["d:r1", "d:r0"]);
  assert.ok(rows.every((r) => full.has(r.id.slice(2))) && full.size === 2);
});

test("Activity says each thing once: no chat name twice, and a flow is called a flow", () => {
  const flow = { id: "s1", routine: true, enabled: true, name: "Morning brief", nextAt: 50 };
  const chats = [{ id: "c1", botId: "b1", title: "Island sources", schedules: [flow] }];
  const run = (id, title, status) => ({ id, chatId: "c1", title, status, detail: "", time: 1 });
  const runs = [run("r1", "Island sources", "Completed"), run("r2", "Check the ferries", "Completed"), run("r3", "Island sources", "Working")];
  assert.deepEqual(activityRows("b1", chats, runs, 10).map(({ title, sub }) => [title, sub]), [
    ["Island sources", ""], ["Morning brief", "Flow"], ["Island sources", "Done"], ["Check the ferries", "Island sources"],
  ]);
});
