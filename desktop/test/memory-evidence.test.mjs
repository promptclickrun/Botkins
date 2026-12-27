// What memory upkeep keeps (#1598): who wrote the words and whether they last are asked apart, on the way in and again when
// an older note or bank entry is passed on. All words here are made up.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { lastingSentences } from "../desktop/memory-evidence.mjs";
import { collectOwnerDayActivity } from "../desktop/dreaming.mjs";
import { createPeopleUpkeepPass } from "../desktop/upkeep-people.mjs";
import { createConsolidateUpkeepPass, createBankCurateUpkeepPass } from "../desktop/upkeep-memory.mjs";
import { promoteStaged, stageChangeSet } from "../desktop/upkeep-staging.mjs";
import { newBankId, newDailyId, readAllBankEntries, readBotDailyEntries } from "../desktop/memory-tier.mjs";

const NOW = 1_760_000_000_000;
const PREFERENCE = "From now on, I prefer dates in ISO format.";
const QUESTION = "Can you make sure the test job finished?";
const UPDATE = "Sample build notes.\nDo not restart the sample build.\nAlways wait for the sample job.";

// The Rust host checks the same cases (rust/crates/bk-upkeep/src/memory/evidence.rs).
test("lasting words are kept; requests, approvals, news and other people's words are not", () => {
  const cases = JSON.parse(readFileSync(new URL("../../rust/crates/bk-upkeep/tests/golden/lasting.json", import.meta.url), "utf8"));
  for (const { text, keeps } of cases) assert.deepEqual(lastingSentences(text), keeps, JSON.stringify(text));
});

function setup(t) {
  const ws = new Workspace(join(tempDir(t), "data"), fakeClient().client, () => {});
  ws.hillClimber.schedule = () => {};
  ws.hillClimber.runRetro = async () => {};
  t.after(() => ws.upkeep.close());
  return ws;
}

function chatOf(ws, messages, id = "c1") {
  const chat = { id, botId: "pip", title: "Chat", createdBy: "owner", time: NOW, messages };
  ws.state.chats.push(chat);
  return chat;
}

const said = (text, at, extra = {}) => ({ role: "user", text, time: NOW - 10_000 + at, runId: "run-" + at, ...extra });

async function upkeep(ws, now = NOW) {
  for (const make of [createConsolidateUpkeepPass, createBankCurateUpkeepPass]) {
    const pass = make(ws);
    const out = await pass.run({ botId: "pip", now });
    if (!out) continue;
    const staged = stageChangeSet(ws, { passId: pass.id, scopes: pass.scopes, botId: "pip", summary: out.summary, targets: out.targets, startedAt: now });
    const result = await promoteStaged(ws, staged.runDir, { now });
    assert.equal(result.ok, true, result.reason);
  }
}

const memory = (ws) => ws.memory.read("pip").split("\n").filter(Boolean);
const bank = (ws) => readAllBankEntries(ws.dir).map((e) => e.text).sort();
const notes = (ws) => readBotDailyEntries(ws.dir, "pip").map((e) => e.text).sort();

test("learning admits a lasting preference to memory only, never a lesson, changed text or an opt-out", async (t) => {
  const ws = new Workspace(tempDir(t), fakeClient().client, () => {}, { learningPolicy: { enabled: true }, onBattery: () => false });
  t.after(() => ws.close());
  const chat = ws.chat(ws.createChat("pip"));
  const hc = ws.hillClimber;
  const learn = (learn, revision) => assert.equal(ws.learningPolicy.set({ requestId: `test-${revision}`, expectedRevision: revision, learn }).applied, true);
  const turn = (text, extra = {}) => {
    const time = Date.now();
    const run = { id: `test-${chat.messages.length}`, chatId: chat.id, time, status: "Completed", steps: [] };
    const message = { role: "user", text, runId: run.id, time, ...extra };
    chat.messages.push(message);
    ws.state.runs.unshift(run);
    hc.admit(chat, run);
    ws.events.emit("turn", { chat, run });
    return message;
  };
  learn(true, 0);
  turn("I prefer red notebooks.");
  learn(false, 1);
  turn("I prefer green notebooks.");
  assert.equal((await ws.upkeep.runPass("consolidate", { botId: "pip", force: true })).skipped, "disabled");
  learn(true, 2);
  assert.equal(ws.upkeep.analyzeChatActivity(chat).ownerMessages, 0);
  assert.equal(ws.upkeep.quietTimers.has(chat.id), false);
  // A previous host version could advance only the ordinary input list after off/on.
  hc.saveState("pip", { ...hc.state("pip"), inputs: {}, inputEpoch: ws.learningPolicy.epoch });
  assert.equal(ws.upkeep.analyzeChatActivity(chat).ownerMessages, 0, "old memory inputs have their own consent epoch");
  const pref = turn(PREFERENCE);
  const activity = ws.upkeep.analyzeChatActivity(chat);
  assert.equal(activity.ownerMessages, 1);
  const scheduled = ws.upkeep.quietTimers.has(chat.id);
  assert.equal(hc.reviewFilter("pip")(chat, pref), false, "not available to model reviews");
  turn(QUESTION);
  turn(UPDATE, { taskUpdate: true });
  turn("I prefer metric units."); // A typed lesson has its own Undo.
  turn("I prefer yellow notebooks.").text = "I prefer purple notebooks.";
  turn("I prefer blue notebooks.", { taskResult: { taskId: "t1" } });
  turn("I prefer dotted notebooks. You deleted my notes.");
  assert.doesNotMatch(JSON.stringify([hc.state("pip"), hc.signals("pip")]), /ISO format|notebooks/);
  for (let i = 0; i < 2; i++) {
    ws.state.runs = [];
    for (const pass of ["consolidate", "bank-curate"]) {
      await ws.upkeep.runPass(pass, { botId: "pip", force: true, window: `test-${pass}-${i}` });
    }
    assert.deepEqual(notes(ws), [PREFERENCE]);
    assert.deepEqual(bank(ws), [PREFERENCE]);
    assert.deepEqual(memory(ws), ["- " + PREFERENCE]);
    const day = new Date(readBotDailyEntries(ws.dir, "pip")[0].createdAt).toISOString().slice(0, 10);
    assert.deepEqual(collectOwnerDayActivity(ws, "pip", day, "UTC").dailyEntries, [], "no back door into reviews via daily notes");
    for (const row of [...readAllBankEntries(ws.dir), ...readBotDailyEntries(ws.dir, "pip")]) {
      assert.deepEqual(row.source, { type: "chat", chatId: chat.id, message: 2, messageTime: pref.time, botId: "pip" });
    }
  }
  assert.equal(activity.substantial, true, "a preference alone must trigger quiet upkeep");
  assert.equal(scheduled, true, "the turn event schedules quiet upkeep");
  const [{ id }] = readAllBankEntries(ws.dir);
  assert.equal(ws.memory.forgetEntry(id).ok, true);
  for (const pass of ["consolidate", "bank-curate"]) {
    await ws.upkeep.runPass(pass, { botId: "pip", force: true, window: `forgotten-${pass}` });
  }
  assert.deepEqual(memory(ws), []);
  assert.deepEqual(readAllBankEntries(ws.dir).map(e => e.tombstone?.reason), ["forget"]);
  assert.equal(ws.memory.undoForget(id).ok, true);
  assert.deepEqual(memory(ws), ["- " + PREFERENCE]);
});

test("a task update steered into a chat stays out, with its run retained or gone, over repeat upkeep", async (t) => {
  const ws = setup(t);
  const chat = chatOf(ws, [said(QUESTION, 1), said(PREFERENCE, 2)]);
  const task = { id: "task-1", title: "Sample build", status: "working" };
  ws.state.tasks = [task];
  const run = { id: "run-task", chatId: chat.id, botId: "pip", chatTaskId: task.id, time: NOW, status: "Working", steps: [] };
  ws.state.runs.push(run);
  ws.active.set(chat.id, { run, deliverSteer: async () => true });
  // The real way a bot's update reaches a running task, with the marks it leaves on the chat.
  const update = ws.tasks.formatTaskUpdate(task, { byName: "Helper", byRole: "bot", roleDesc: "creator bot", at: NOW, text: UPDATE });
  assert.equal((await ws.steerTaskUpdate(chat.id, update, { taskId: task.id })).steered, true);
  ws.active.delete(chat.id);
  const steered = chat.messages.find((m) => m.taskUpdate);
  assert.equal(steered.runId, undefined);
  assert.equal(steered.from, undefined);
  steered.time = NOW - 5;

  await upkeep(ws);
  assert.deepEqual(memory(ws), ["- " + PREFERENCE]);
  assert.deepEqual(bank(ws), [PREFERENCE]);
  assert.deepEqual(notes(ws), [PREFERENCE]);

  ws.state.runs = [];
  await upkeep(ws, NOW + 1000);
  assert.deepEqual(memory(ws), ["- " + PREFERENCE]);
  assert.deepEqual(bank(ws), [PREFERENCE]);
  assert.deepEqual(notes(ws), [PREFERENCE]);
});

test("Botkins-made messages stay out once their run is gone, even when the words would last", async (t) => {
  const ws = setup(t);
  const marks = [{ automatic: true }, { taskResult: { taskId: "task-1" } }, { taskCardId: "task-1" }, { taskUpdate: true },
    { recipeEvent: true }, { workflowRunId: "w1" }, { receipt: true }, { agent: "helper" }, { sender: "helper" },
    { from: { kind: "bot", botId: "helper", name: "Helper" } }];
  chatOf(ws, marks.map((mark, i) => said(`Always restart sample build number ${i}.`, i, mark)));
  await upkeep(ws);
  assert.deepEqual([memory(ws), bank(ws), notes(ws)], [[], [], []]);
});

// What an earlier version wrote: whole lines under "upkeep:consolidate", pointing at the message they came from.
function leftBehind(ws, rows) {
  const entry = (id, [text, message], extra = {}) => ({
    v: 1, id, kind: "rule", text, confidence: 0.9, sensitivity: "normal",
    source: { type: "chat", chatId: "c1", message, messageTime: ws.state.chats.find((c) => c.id === "c1").messages[message].time, botId: "pip" },
    by: "upkeep:consolidate", bots: ["pip"], createdAt: NOW, observedAt: NOW, updatedAt: NOW, ...extra,
  });
  const write = (path, list) => {
    const full = join(ws.dir, "memory", path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, list.map((row) => JSON.stringify(row)).join("\n") + "\n");
  };
  write("@owner/bank/rule.jsonl", (rows.bank ?? []).map(([text, message, extra]) => entry(newBankId(), [text, message], extra)));
  write("pip/daily/2025-10-09.jsonl", (rows.daily ?? []).map(([text, message, extra]) => entry(newDailyId(), [text, message], extra)));
}

test("reviews keep the owner's part of a mixed message and reject task notes even without a run", (t) => {
  const ws = setup(t);
  const note = "My sister Rosa and I prefer cold tea.";
  const chat = chatOf(ws, [said(note, 1, { taskUpdate: true }), said("We discussed tea.\n> My brother Luis likes hiking.", 2)]);
  ws.state.runs = [];
  leftBehind(ws, { daily: [[note, 0]] });
  const review = collectOwnerDayActivity(ws, "pip", "2025-10-09", "UTC");
  assert.deepEqual(review.dailyEntries, []);
  assert.deepEqual(review.turns.flatMap(c => c.messages.map(m => m.text)), ["We discussed tea."]);
  const people = createPeopleUpkeepPass(ws);
  assert.equal(people.due(), false);
  chat.messages.push(said("My sister Maya loves hiking.", 3));
  assert.equal(people.due(), true);
});

test("an automatic entry cannot use a task chat or a different bot's chat as evidence", async (t) => {
  for (const extra of [{ taskId: "t1" }, { botId: "another" }]) {
    const ws = setup(t);
    Object.assign(chatOf(ws, [said(PREFERENCE, 1)]), extra);
    leftBehind(ws, { bank: [[PREFERENCE, 0]] });
    await upkeep(ws);
    assert.deepEqual(memory(ws), []);
    assert.deepEqual(bank(ws), [PREFERENCE]);
  }
});

test("older candidates are asked again before they enter MEMORY.md, and none is removed", async (t) => {
  const ws = setup(t);
  const update = "[Task update from Helper, 3:00 PM: (creator bot) Notes.\nNever restart the sample build.\nAlways wait for the sample job.]";
  chatOf(ws, [said(update, 1, { taskUpdate: true, runId: undefined }), said(QUESTION, 2), said(PREFERENCE, 3)]);
  // The chat was read before; only what was left behind is in question.
  ws.upkeep.state.chatCursors = { c1: { lastConsolidatedTime: NOW, lastConsolidatedIndex: 3 } };
  leftBehind(ws, {
    bank: [["Never restart the sample build.", 0], [QUESTION, 1], [PREFERENCE, 2]],
    daily: [["Always wait for the sample job.]", 0]],
  });
  assert.deepEqual(collectOwnerDayActivity(ws, "pip", "2025-10-09", "UTC").dailyEntries, []);
  for (const at of [NOW, NOW + 1000]) {
    await upkeep(ws, at);
    assert.deepEqual(memory(ws), ["- " + PREFERENCE]);
    assert.deepEqual(bank(ws), [PREFERENCE, QUESTION, "Never restart the sample build."].sort());
    assert.deepEqual(notes(ws), ["Always wait for the sample job.]"]);
  }
});

test("explicit saves are not judged, also when they reach the bank through a daily note", async (t) => {
  const ws = setup(t);
  chatOf(ws, [said("Do not reply in French.", 1)]);
  ws.upkeep.state.chatCursors = { c1: { lastConsolidatedTime: NOW, lastConsolidatedIndex: 1 } };
  leftBehind(ws, {
    bank: [["Writes replies in English.", 0, { by: "bot" }], ["Keeps the garden notes short.", 0]],
    daily: [["Do not reply in French.", 0, { by: "bot" }]],
  });
  await upkeep(ws);
  await upkeep(ws, NOW + 1000);
  assert.deepEqual(memory(ws).sort(), ["- Do not reply in French.", "- Writes replies in English."]);
  assert.ok(bank(ws).includes("Keeps the garden notes short."), "unverified entry retained in place");
  assert.equal(readAllBankEntries(ws.dir).find((e) => e.text === "Do not reply in French.").by, "bot");
});

test("historical promotion requires complete lasting sentences from the owner, as on first extraction", async (t) => {
  const ws = setup(t);
  const standing = "From now on, can you use ISO dates?";
  const mixed = "I prefer tea. Restart the sample job.";
  const other = "Always use square labels.";
  chatOf(ws, [said(UPDATE, 1, { taskUpdate: true }), said("> I prefer coffee.", 2), said(mixed, 3), said(standing, 4),
    said(other, 5, { sender: "helper" }), said("For this run, always use long names.", 6)]);
  ws.upkeep.state.chatCursors = { c1: { lastConsolidatedTime: NOW, lastConsolidatedIndex: 6 } };
  leftBehind(ws, {
    bank: [["Never restart a build.", 0], [mixed, 2], [other, 4], ["always use long names.", 5]],
    daily: [["I prefer espresso.", 1], [standing, 3], ["Always use numbered builds.", 0]],
  });
  for (const at of [NOW, NOW + 1000]) {
    await upkeep(ws, at);
    assert.deepEqual(memory(ws), ["- " + standing]);
    assert.equal(notes(ws).length, 3);
    assert.equal(bank(ws).length, 5);
  }
});

test("an entry that does not hold up does not stand in for the owner saying the same", async (t) => {
  const ws = setup(t);
  const rule = "Always wait for the sample job.";
  chatOf(ws, [said("[Task update from Helper, 3:00 PM: (creator bot) Notes.\n" + rule, 1, { taskUpdate: true }), said(rule, 2)]);
  ws.upkeep.state.chatCursors = { c1: { lastConsolidatedTime: NOW - 9999, lastConsolidatedIndex: 1 } };
  leftBehind(ws, { bank: [[rule, 0]] });
  await upkeep(ws);
  await upkeep(ws, NOW + 1000);
  assert.deepEqual(memory(ws), ["- " + rule]);
  assert.deepEqual(readAllBankEntries(ws.dir).map((e) => e.source.message).sort(), [0, 1]);
});

test("a review or routine prompt that could not be sent keeps its marks and teaches nothing", async (t) => {
  const ws = setup(t);
  const chat = chatOf(ws, []);
  const gone = [{ path: join(ws.dir, "no-such-file"), name: "no-such-file" }];
  ws.tasks.needsCreatorReview = () => true;
  ws.queues.set(chat.id, [
    { id: "q1", text: "Always restart the sample build.", taskReviewId: "task-1", taskResult: { taskId: "task-1" }, attachments: gone },
    { id: "q2", text: "Always post a sample note.", scheduleId: "s1", attachments: gone },
  ]);
  await ws.drain(chat.id);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(chat.messages.map((m) => [!!m.taskResult, !!m.automatic]), [[true, false], [false, true]]);
  ws.state.runs = [];
  await upkeep(ws, Date.now());
  assert.deepEqual([memory(ws), bank(ws), notes(ws)], [[], [], []]);
});
