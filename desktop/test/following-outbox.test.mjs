// The durable Following up queue (desktop/src/shared/following.ts): ordered persistence, a restore
// that can fail, and promotion that never makes a second goal. Synthetic commands only.
// Review of 7d783923, findings 2 and 3. Finding 1 runs through the real phone adapter in
// mobile/tests/following-outbox.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { FollowingOutbox, promoteToGoal, trackedLabel } from "../src/shared/following.ts";

const part = (hostId) => ({ version: 1, hostId, following: [] });
const row = { matterId: "m-a", revision: 1 };
const stopFor = (hostId, key, matterId = "m-a") => ({ version: 1, hostId, idempotencyKey: key, expectedRevision: 1, type: "stop", matterId });
const applied = (cmd) => ({ version: 1, hostId: cmd.hostId, idempotencyKey: cmd.idempotencyKey, status: "applied", targetId: cmd.matterId ?? "m", revision: 2 });
const offline = async () => { throw new Error("offline"); };
const later = () => {
  let release;
  const promise = new Promise((resolve) => (release = resolve));
  return { promise, release };
};
/** A device store whose writes can be held, and whose reads can be slow or fail. */
function disk() {
  const d = { text: null, saves: 0, holds: new Map(), failSave: false, failLoad: false, slowLoad: false };
  d.store = {
    load: async () => {
      if (d.slowLoad) await new Promise((r) => setTimeout(r, 5));
      if (d.failLoad) throw new Error("locked");
      return d.text;
    },
    save: async (text) => {
      const n = ++d.saves;
      if (d.holds.has(n)) await d.holds.get(n).promise;
      if (d.failSave) throw new Error("disk full");
      d.text = text;
    },
  };
  d.keys = () => (d.text ? JSON.parse(d.text).entries.map((e) => e.cmd.idempotencyKey) : []);
  return d;
}

test("unlocking during a save merges both Stops without waiting on the same write", { timeout: 2000 }, async () => {
  const d = disk();
  await new FollowingOutbox(d.store).send("h1", offline, stopFor("h1", "a"));
  let reads = 0;
  const box = new FollowingOutbox({ ...d.store, load: async () => {
    if (++reads <= 2) throw new Error("locked");
    return d.text;
  } });
  await box.ready();
  await box.send("h1", offline, stopFor("h1", "b", "m-b"));
  assert.deepEqual(d.keys(), ["a", "b"]);
  const cold = new FollowingOutbox(d.store);
  await cold.ready();
  assert.deepEqual(cold.pending("h1"), box.pending("h1"));
});

test("unknown promotion records are preserved and cannot authorize another goal", async () => {
  const d = disk();
  d.text = JSON.stringify({ version: 1, entries: [], intents: { matterId: "m-a" } });
  const original = d.text;
  const box = new FollowingOutbox(d.store);
  await box.ready();
  const result = await promoteToGoal(part("h1"), row, box, { createGoal: assert.fail, call: offline });
  assert.equal(result.state, "unknown");
  assert.equal(box.storage, "damaged");
  assert.deepEqual(JSON.parse(d.text).damaged, [original]);
});

test("2: an older save never overwrites a newer queue; the device matches what is waiting", async () => {
  const d = disk();
  const box = new FollowingOutbox(d.store);
  await box.ready();
  // Save 1 queues A, save 2 settles A as applied (empty). Hold save 2.
  const held = later();
  d.holds.set(2, held);
  const a = box.send("h1", async (cmd) => applied(cmd), stopFor("h1", "a"));
  while (d.saves < 2) await new Promise((r) => setImmediate(r));
  // B is queued offline and its failure recorded while A's settlement is still writing.
  const b = box.send("h1", offline, stopFor("h1", "b", "m-b"));
  await new Promise((r) => setTimeout(r, 5));
  held.release();
  await Promise.all([a, b]);
  assert.equal(box.pending("h1").length, 1);
  assert.deepEqual(d.keys(), ["b"]);
  const cold = new FollowingOutbox(d.store);
  await cold.ready();
  assert.deepEqual(cold.pending("h1").map((e) => [e.cmd.idempotencyKey, e.tries]), [["b", 1]]);
});

test("2: a failed save is never reported as kept; the next good save recovers", async () => {
  const d = disk();
  const box = new FollowingOutbox(d.store);
  await box.ready();
  d.failSave = true;
  assert.equal(await box.send("h1", offline, stopFor("h1", "a")), null);
  assert.equal(box.storage, "unsaved");
  assert.deepEqual(trackedLabel(null, box.storage), { text: "Not saved on this device. Keep the app open until the computer is back.", ok: false });
  assert.equal(box.pending("h1").length, 1, "still waiting in memory");
  d.failSave = false;
  await box.discard("nothing");
  assert.equal(box.storage, "ok");
  assert.deepEqual(d.keys(), ["a"]);
  // Overlapping discards and settlements leave the device equal to memory.
  await Promise.all([box.discard("a"), box.send("h1", offline, stopFor("h1", "c", "m-c")), box.flush("h1", offline)]);
  assert.deepEqual(d.keys(), box.entries.map((e) => e.cmd.idempotencyKey));
});

test("3: a cold queue restores before promotion decides, and never makes a second goal", async () => {
  const d = disk();
  const warm = new FollowingOutbox(d.store);
  const goals = [];
  const createGoal = async () => ({ id: "goal-" + goals.push(1) });
  const first = await promoteToGoal(part("h1"), row, warm, { createGoal, call: offline });
  assert.deepEqual([first.state, first.goalId], ["waiting", "goal-1"]);

  d.slowLoad = true;
  const cold = new FollowingOutbox(d.store);
  // No manual ready(): promotion waits for the restore itself.
  const again = await promoteToGoal(part("h1"), row, cold, { createGoal, call: offline });
  assert.deepEqual([again.state, again.goalId, goals.length], ["waiting", "goal-1", 1]);
  assert.deepEqual(cold.pending("h1").map((e) => e.cmd.type === "linkGoal" && e.cmd.goalId), ["goal-1"]);
});

test("3: concurrent promotions of one row, with the same or different request IDs, make one goal", async () => {
  for (const keys of [["same", "same"], ["one", "two"], [undefined, undefined]]) {
    const d = disk();
    const box = new FollowingOutbox(d.store);
    let made = 0;
    const createGoal = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { id: "goal-" + ++made };
    };
    const results = await Promise.all(keys.map((key) => promoteToGoal(part("h1"), row, box, { createGoal, call: offline, key })));
    assert.equal(made, 1, String(keys));
    assert.deepEqual(new Set(results.map((r) => r.goalId)), new Set(["goal-1"]));
    assert.equal(box.pending("h1").length, 1);
  }
});

test("3: an unreadable queue or a goal whose link was never queued is unknown: no new goal", async () => {
  const d = disk();
  d.failLoad = true;
  let made = 0;
  const createGoal = async () => ({ id: "goal-" + ++made });
  const locked = await promoteToGoal(part("h1"), row, new FollowingOutbox(d.store), { createGoal, call: offline });
  assert.deepEqual([locked.state, made], ["unknown", 0]);

  // The app stopped after the goal was made but before its link was kept.
  d.failLoad = false;
  const box = new FollowingOutbox(d.store);
  const crash = await promoteToGoal(part("h1"), row, box, { createGoal: async () => { throw new Error("app closed"); }, call: offline }).catch(() => null);
  assert.equal(crash, null);
  const after = await promoteToGoal(part("h1"), row, new FollowingOutbox(d.store), { createGoal, call: offline });
  assert.deepEqual([after.state, made], ["unknown", 0]);
  assert.match(after.message, /may already have been made/);
  // The person can clear it, then promote again.
  const clear = new FollowingOutbox(d.store);
  await clear.forgetPromotion("h1", "m-a");
  const ok = await promoteToGoal(part("h1"), row, clear, { createGoal, call: async (cmd) => applied(cmd) });
  assert.deepEqual([ok.state, made], ["linked", 1]);
});

test("a retry cannot bypass the first save or send a discarded Stop with the same key as another host", { timeout: 2000 }, async () => {
  const d = disk();
  const box = new FollowingOutbox(d.store);
  await box.send("h2", offline, stopFor("h2", "same"));
  const held = later();
  d.holds.set(d.saves + 1, held);
  const sent = [];
  const call = async (cmd) => { sent.push(cmd.hostId); return applied(cmd); };
  const sending = box.send("h1", call, stopFor("h1", "same"));
  await new Promise((r) => setImmediate(r));
  assert.equal(box.pending("h1").length, 1);
  const retry = box.flush("h1", call);
  await new Promise((r) => setImmediate(r));
  const discarded = box.discard("same", "h1");
  held.release();
  const [result, answers] = await Promise.all([sending, retry, discarded]);
  assert.deepEqual(sent, []);
  assert.equal(result.status, "discarded");
  assert.deepEqual(answers, []);
  const cold = new FollowingOutbox(d.store);
  await cold.ready();
  assert.deepEqual(cold.entries.map((e) => e.hostId), ["h2"]);
  await cold.flush("h2", call);
  assert.deepEqual(sent, ["h2"]);
});

test("discard after dispatch preserves the host's answer and never promises a retry after a lost reply", async () => {
  for (const acknowledged of [true, false]) {
    const box = new FollowingOutbox(disk().store);
    const started = later(), held = later();
    const sending = box.send("h1", async (cmd) => {
      started.release();
      await held.promise;
      return acknowledged ? applied(cmd) : offline();
    }, stopFor("h1", "a"));
    await started.promise;
    await box.discard("a", "h1");
    held.release();
    assert.equal((await sending)?.status, acknowledged ? "applied" : "unconfirmed");
    assert.deepEqual(box.pending("h1"), []);
  }
});

test("2a: a change discarded while a flush is sending an earlier one is never sent", async () => {
  const d = disk();
  const box = new FollowingOutbox(d.store);
  await box.send("h1", offline, stopFor("h1", "first"));
  await box.send("h1", offline, stopFor("h1", "second", "m-b"));
  const held = later();
  const sent = [];
  const flushing = box.flush("h1", async (cmd) => {
    sent.push(cmd.idempotencyKey);
    if (cmd.idempotencyKey === "first") await held.promise;
    return applied(cmd);
  });
  while (!sent.length) await new Promise((r) => setImmediate(r));
  await box.discard("second", "h1");
  assert.deepEqual(d.keys(), ["first"]);
  held.release();
  await flushing;
  assert.deepEqual(sent, ["first"]);
  assert.deepEqual(d.keys(), []);
});

test("2b: a Discard whose save failed stays retryable and is saved by the next restore or flush", async () => {
  const d = disk();
  const box = new FollowingOutbox(d.store);
  await box.send("h1", offline, stopFor("h1", "a"));
  await box.send("h2", offline, stopFor("h2", "a"));
  d.failSave = true;
  await box.discard("a", "h1");
  assert.equal(box.storage, "unsaved");
  assert.deepEqual(d.keys(), ["a", "a"], "not yet on the device");
  d.failSave = false;
  await box.restore();
  assert.equal(box.storage, "ok");
  const cold = new FollowingOutbox(d.store);
  await cold.ready();
  assert.deepEqual(cold.entries.map((e) => e.hostId), ["h2"]);

  // The same through flush, on a fresh device.
  const e = disk();
  const box2 = new FollowingOutbox(e.store);
  await box2.send("h1", offline, stopFor("h1", "x"));
  e.failSave = true;
  await box2.discard("x", "h1");
  e.failSave = false;
  await box2.flush("h1", offline);
  assert.deepEqual(e.keys(), []);
});
