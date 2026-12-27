// What memory upkeep keeps (#1598): who wrote the words and whether they last are asked apart, on the way in and again when
// an older note or bank entry is passed on. All words here are made up.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { lastingSentences } from "../desktop/memory-evidence.mjs";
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
    { recipeEvent: true }, { workflowRunId: "w1" }, { receipt: true }, { from: { kind: "bot", botId: "helper", name: "Helper" } }];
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
  // The second bank entry is not the message's own words, so upkeep never cut it from there.
  assert.deepEqual(memory(ws).sort(), ["- Do not reply in French.", "- Keeps the garden notes short.", "- Writes replies in English."]);
  assert.equal(readAllBankEntries(ws.dir).find((e) => e.text === "Do not reply in French.").by, "bot");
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
