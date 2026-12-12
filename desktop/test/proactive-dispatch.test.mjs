import assert from "node:assert/strict";
import test from "node:test";
import { findTrace } from "../desktop/proactive-traces.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { readPersistedWorkspace, Workspace } from "./starter.mjs";

function setup(t) {
  const { client } = fakeClient(async () => ({ data: { content: "[SILENT]" } }));
  const ws = new Workspace(tempDir(t), client, () => {});
  t.after(() => ws.stop());
  for (const id of ["pip", "scout"]) {
    ws.proactive.setBot(id, { enabled: true, setUp: true, watch: ["runs"], sweepHours: 0, people: { owner: { on: true } } });
  }
  ws.state.runs.unshift({ id: "pending", chatId: ws.createChat("patch"), scheduleId: 1, status: "Needs you", title: "Backups", time: Date.now() });
  const { chat, entry } = ws.proactive.routine("pip");
  return { ws, tick: () => dispatch(ws, chat, entry, "scheduled") };
}

test("a signal stays reserved through the decision, including a save before the verdict", async (t) => {
  const { ws, tick } = setup(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  ws.proactive.decide = async (_chat, check) => {
    check.offer = { prompt: "unverified draft" };
    started.resolve();
    await finish.promise;
    return "[SILENT]";
  };
  const pending = tick();
  await started.promise;
  try {
    const now = Date.now();
    ws.checkWatchdog(now);
    ws.checkWatchdog(now + ws.orphanGraceMs + 1);
    assert.equal(ws.proactive.wake("scout", "scheduled"), null);
    ws.save();
    const run = readPersistedWorkspace(ws.dir).runs.find((r) => r.proactive);
    assert.equal(run.status, "Working");
    assert.deepEqual(run.recovery.proactiveCheck.keys, ["run:pending"]);
    assert.doesNotMatch(JSON.stringify(run), /unverified draft/);
  } finally {
    finish.resolve();
    await pending;
  }
  assert.equal(ws.proactive.wake("scout", "scheduled"), null);
});

test("an unexpected decision error is visible without leaking provider text or losing the signal", async (t) => {
  const { ws, tick } = setup(t);
  ws.proactive.decide = async () => { throw new Error("private provider text"); };
  await tick();
  const log = ws.proactive.view("pip").log[0];
  const run = ws.state.runs.find((r) => r.id === log.runId);
  const trace = findTrace(ws, "pip", run.id);
  assert.equal(log.outcome, "failed");
  assert.equal(trace.outcome, "failed");
  assert.equal(run.status, "Needs you");
  assert.equal(run.ending, "failed");
  assert.equal(run.delivery, undefined);
  assert.doesNotMatch(JSON.stringify([run, log, trace]), /private provider text/);
  assert.deepEqual(ws.proactive.wake("pip", "scheduled")?.keys, ["run:pending"]);
});

test("a verifier outage leaves local signals eligible without repeating the connected-source sweep early", async (t) => {
  const { ws, tick } = setup(t);
  ws.proactive.setBot("pip", { sweepHours: 3 });
  ws.proactive.decide = async (_chat, check) => {
    check.held = { reason: "verifier_unavailable", count: 1 };
    return "[SILENT]";
  };
  await tick();
  const view = ws.proactive.view("pip");
  assert.equal(view.log[0].outcome, "held");
  assert.equal(view.pings, 0);
  const next = ws.proactive.wake("pip", "scheduled", Date.now() + 30 * 60_000);
  assert.deepEqual(next?.keys, ["run:pending"]);
  assert.equal(next.sweep, false);
});
