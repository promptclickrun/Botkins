import test from "node:test";
import assert from "node:assert/strict";
import { AnswerClock } from "../src/shared/answerTiming.ts";

const runId = crypto.randomUUID();
const clientMessageId = crypto.randomUUID();
const done = (id) => id === runId;
const user = { role: "user", clientMessageId, runId, text: "secret prompt" };
const draft = { role: "assistant", interim: true, runId, text: "secret progress" };
const first = { role: "assistant", runId, answerId: "reply", segmentId: "a", text: "private data" };
const last = { ...first, segmentId: "b", text: "secret final", answerPartCount: 2 };
const messages = [user, draft, first, last];
const start = () => {
  const recorded = [];
  const state = { ms: 10, allowed: true };
  const clock = new AnswerClock(
    () => state.allowed,
    () => state.ms,
    (x) => recorded.push(x),
  );
  clock.start(clientMessageId);
  return { state, recorded, clock };
};

test("a delivery belongs to the submitting device, once, in its own monotonic clock", () => {
  const { state, recorded, clock } = start();
  const peer = new AnswerClock(
    () => true,
    () => 10,
    () => assert.fail("peer"),
  );
  state.ms = 18;
  assert.equal(
    clock.receipt(messages, () => false),
    undefined,
  );
  assert.equal(peer.receipt(messages, done), undefined);
  const ticket = clock.receipt(messages, done);
  assert.deepEqual(ticket.rows, [2, 3]);
  clock.painted(ticket, false);
  state.ms = 24;
  assert.deepEqual(recorded, []);
  clock.painted(clock.receipt(messages, done), true);
  clock.painted(ticket, true);
  assert.deepEqual(recorded, [{ run: runId, receiptUs: 8000, renderUs: 14000, parts: 2 }]);
  assert.equal(clock.receipt(messages, done), undefined);
  assert.doesNotMatch(JSON.stringify(recorded), /progress|secret|reply|private/);
});

test("a terminal state, partial group, overlapping IDs or hidden artifact cannot attest to a render", () => {
  const { clock } = start();
  for (const rows of [
    [user],
    [user, first],
    [user, last],
    [user, draft, last],
    [user, first, { ...last, answerId: "another" }],
    [user, first, { ...last, botId: "other" }],
    [user, first, { ...last, segmentId: first.segmentId }],
    [user, first, { ...last, answerPartCount: 3 }],
    [user, { ...first, attachments: [{}] }, last],
    [user, { ...first, a2uiSurfaces: [{}] }, last],
    [user, { ...first, text: "" }, last],
    [user, { ...first, runId: "other" }, last],
    [{ ...user, clientMessageId: "other" }, first, last],
    [user, { ...last, answerPartCount: 0 }],
  ])
    assert.equal(clock.receipt(rows, done), undefined);
  assert.ok(clock.receipt([user, { ...last, answerPartCount: 1 }], done));
});

test("consent loss, stale callbacks, time reversal and expired submissions fail closed", () => {
  for (const update of [{ allowed: false }, { ms: 0 }, { ms: 24 * 60 * 60 * 1000 + 55 }]) {
    const { state, recorded, clock } = start();
    state.ms = 21;
    const ticket = clock.receipt(messages, done);
    Object.assign(state, update);
    clock.painted(ticket, true);
    assert.deepEqual(recorded, []);
    assert.equal(clock.waiting, false);
  }
  const { clock } = start();
  for (let i = 0; i < 32; i++) clock.start(crypto.randomUUID());
  assert.equal(clock.receipt(messages, done), undefined);
  clock.clear();
  clock.start("raw-name");
  assert.equal(clock.waiting, false);
});

test("a later correction stays on its original clock, with no fallback to an older answer", () => {
  const { clock, state, recorded } = start();
  const other = crypto.randomUUID();
  state.ms = 30;
  clock.start(other);
  const earlier = { ...first, answerPartCount: 1 };
  const revised = [user, earlier, { ...user, clientMessageId: other }, last];
  assert.equal(clock.receipt(revised, done), undefined);
  const ticket = clock.receipt([...revised.slice(0, -1), { ...last, answerPartCount: 1 }], done);
  clock.painted(ticket, true, 33);
  assert.equal(recorded[0].renderUs, 23000);
  assert.equal(clock.receipt([...revised.slice(0, -1), { ...last, answerPartCount: 1 }], done), undefined);
});

test("old answers are skipped without rechecking every completed run", () => {
  const { clock } = start();
  const history = [];
  for (let i = 0; i < 1000; i++) {
    const past = crypto.randomUUID();
    history.push({ ...user, runId: past, clientMessageId: crypto.randomUUID() }, { ...last, runId: past, answerPartCount: 1 });
  }
  let checked = 0;
  assert.equal(
    clock.receipt(history, () => (++checked, true)),
    undefined,
  );
  assert.equal(checked, 0);
  // A steering user cannot take ownership of a run started on an older pairing.
  assert.equal(clock.receipt([{ ...user, clientMessageId: undefined }, ...messages], done), undefined);
  assert.deepEqual(clock.receipt([...history, ...messages], done).rows, [2002, 2003]);
});

test("only an explicit artifact check can attest a local card and the sample includes no card data", () => {
  const { clock, recorded, state } = start();
  const card = { surfaceId: "private-city", components: [{ id: "root", component: "Collapsible" }] };
  const rows = [user, { ...first, a2uiSurfaces: [card] }, last];
  assert.equal(clock.receipt(rows, done), undefined);
  assert.equal(
    clock.receipt(rows, done, () => false),
    undefined,
  );
  state.ms = 11;
  const ticket = clock.receipt(rows, done, (i) => i === 1);
  assert.deepEqual(ticket.rows, [1, 2]);
  assert.equal(ticket.cards, 1);
  clock.painted(ticket, false);
  assert.deepEqual(recorded, []);
  state.ms = 12;
  clock.painted(ticket, true);
  assert.deepEqual(recorded, [{ run: runId, receiptUs: 1000, renderUs: 2000, parts: 2, cards: 1 }]);
  assert(!JSON.stringify(recorded).includes("private-city"));
});

test("an update between the two visible rows is never counted or used to bridge another group", () => {
  const { clock } = start();
  const gap = { ...first, interim: true, segmentId: "progress", text: "Checking." };
  for (const change of [{ segmentId: undefined }, { botId: "other" }, { runId: "other" }, { answerId: "another" }, { role: "user" }]) {
    assert.equal(clock.receipt([user, first, { ...gap, ...change }, last], done), undefined);
  }
  assert.deepEqual(clock.receipt([user, first, gap, last], done)?.rows, [1, 3]);
});
