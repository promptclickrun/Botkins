// Learn as you go on the phone: the shared consent logic (desktop/src/shared/learningConsent.ts) against the dev
// mock, as src/state/learning.ts sends it: an interrupted setup answer resends one request id, a second device is
// never asked, and the history's Undo is retry-safe and refuses what changed since. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { asksSetup, historyRows, LEARNING_COPY, queueIntent, sendIntent, setupIntent, switchIntent, type Intent, type PolicyResult } from "../../desktop/src/shared/learningConsent";

async function flush(backend: MockBackend, queue: Intent[], { lose = false } = {}) {
  const messages: string[] = [];
  while (queue.length) {
    const intent = queue[0];
    if (lose) {
      await backend.call("setLearningPolicy", [intent.change]);
      lose = false;
      continue;
    }
    const out = await sendIntent(intent, (change) => backend.call("setLearningPolicy", [change]) as Promise<PolicyResult>, () => true);
    assert.equal(out.status, "done");
    queue = queue.slice(1);
    if (out.status === "done" && out.message) messages.push(out.message);
  }
  return messages;
}
const view = (backend: MockBackend) => backend.call("learningPolicy", []);

test("phone setup answer survives an interrupted send, and a later device isn't asked", async () => {
  const backend = new MockBackend();
  const before = await view(backend);
  assert.equal(asksSetup(before, true), true);
  assert.deepEqual(await flush(backend, [setupIntent("yes", before)], { lose: true }), []);
  const after = await view(backend);
  assert.deepEqual([after.consent.state, after.revision], ["yes", before.revision + 1], "applied once");
  assert.equal(asksSetup(after, true), false);
  assert.deepEqual(await flush(backend, [setupIntent("no", before)]), [LEARNING_COPY.answeredElsewhere]);
});

test("offline switches: the newest edit per switch is the one sent", async () => {
  const backend = new MockBackend();
  await flush(backend, [setupIntent("yes", await view(backend))]);
  const seen = await view(backend);
  let queue: Intent[] = [];
  queue = queueIntent(queue, switchIntent("showUpdates", true, seen));
  queue = queueIntent(queue, switchIntent("showUpdates", false, seen));
  queue = queueIntent(queue, switchIntent("learn", false, seen));
  assert.equal(queue.length, 2);
  await flush(backend, queue);
  const after = await view(backend);
  assert.deepEqual([after.on, after.showUpdates], [false, false]);
});

test("history rows and Undo: plain words, retry-safe, refused when changed since", async () => {
  const backend = new MockBackend();
  const bot = backend.state.bots[0].id;
  const view = await backend.call("botLearning", [bot]);
  const rows = historyRows([{ id: bot, name: "Mira", history: view.history, proposals: view.proposals }]);
  const undoable = rows.find((r) => r.undo)!;
  assert.equal(undoable.title, "Give times in Central.");
  assert.ok(undoable.details.some((d) => d.label === "Usage"));
  const locked = rows.find((r) => !r.undo)!;
  assert.match(locked.undoNote ?? "", /changed again since/);

  const after = await backend.call("setBotLearning", [bot, { undo: undoable.undo }]);
  assert.equal(after.history.find((h: { id: string }) => h.id === undoable.undo).status, "reverted");
  await backend.call("setBotLearning", [bot, { undo: undoable.undo }]);
  await assert.rejects(backend.call("setBotLearning", [bot, { undo: "demo-change-1" }]), /changed again since/);
  await assert.rejects(backend.call("setBotLearning", [bot, { undo: undoable.undo, report: false }]), /on its own/);
  const again = historyRows([{ id: bot, name: "Mira", history: (await backend.call("botLearning", [bot])).history }]);
  assert.equal(again.find((r) => r.key.endsWith(undoable.undo!))?.status, "Undone by you");
});

test("learning calls go to the selected Settings computer, never the primary", async () => {
  const { routeMobileCall } = await import("../src/state/unified");
  const ctx = { primaryId: "A", settingsHostId: "B", poolIds: ["A", "B"] };
  for (const method of ["learningPolicy", "setLearningPolicy"]) {
    assert.equal((routeMobileCall(method, [], ctx) as { hostId: string }).hostId, "B");
    assert.deepEqual(routeMobileCall(method, [], { ...ctx, poolIds: ["A"] }), { kind: "unavailable", hostId: "B", error: "That computer is not connected." });
  }
});
