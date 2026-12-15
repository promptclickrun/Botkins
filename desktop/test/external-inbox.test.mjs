import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { InboxStore } from "../desktop/external-inbox/store.mjs";

const bot = { principalId: "agent-1", botId: "bot-1", actor: "bot" };
const agent = { ...bot, actor: "external" };
const origin = { chatId: "private-chat", turnId: "private-turn", unattended: true };
const ask = { version: 1, type: "request", idempotencyKey: "ask", text: "Check the totals" };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "external-inbox-"));
  const file = join(dir, "inbox.sqlite");
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let time = 1_800_000_000_000;
  function open() {
    const store = new InboxStore(file, { now: () => time });
    stores.push(store);
    return store;
  }
  return { file, open, store: open(), now: () => time, advance: (ms) => { time += ms; } };
}

const action = (request, type, extra = {}) => ({
  version: 1, type, requestId: request.requestId, idempotencyKey: type, ...extra,
});

async function race({ file, now }, ...calls) {
  const module = new URL("../desktop/external-inbox/store.mjs", import.meta.url).href;
  const workers = calls.map(args => new Worker(`
    const { workerData: data, parentPort } = require("node:worker_threads");
    import(data.module).then(({ InboxStore }) => {
      const store = new InboxStore(data.file, { now: () => data.time });
      parentPort.once("message", () => {
        try { parentPort.postMessage(store.mutate(...data.args)); }
        catch (error) { parentPort.postMessage({ error: error.code, message: error.message }); }
        finally { store.close(); }
      });
      parentPort.postMessage("ready");
    });
  `, { eval: true, workerData: { file, module, args, time: now() } }));
  try {
    await Promise.all(workers.map(worker => once(worker, "message")));
    const results = workers.map(worker => once(worker, "message").then(([value]) => value));
    for (const worker of workers) worker.postMessage("start");
    return await Promise.all(results);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

test("the committed request, private wait and retry result survive restart in exactly one Inbox", (t) => {
  const { open, store } = fixture(t);
  const caller = { ...bot, origin };
  const receipt = store.mutate(caller, ask);
  store.close();
  const next = open();
  assert.deepEqual(next.mutate(caller, { text: ask.text, ...ask }), receipt);
  assert.throws(() => next.mutate(caller, { ...ask, text: "Other" }), { code: "IDEMPOTENCY_CONFLICT" });
  assert.throws(() => next.mutate({ ...bot, origin: { ...origin, turnId: "other" } }, ask), { code: "IDEMPOTENCY_CONFLICT" });
  const page = next.read(agent);
  assert.equal(page.events.length, 1);
  const [event] = page.events;
  assert.equal(event.eventId, receipt.eventId);
  assert.equal(event.message.messageId, receipt.requestMessageId);
  assert.equal(event.message.text, ask.text);
  assert.deepEqual(event.sender, { kind: "bot", id: bot.botId });
  assert.equal(event.state, "pending");
  assert.equal(JSON.stringify(page).includes(origin.chatId), false);
  assert.deepEqual(next.wait(bot, receipt.requestId).origin, origin);
  assert.throws(() => next.wait(agent, receipt.requestId), { code: "FORBIDDEN" });
  for (const other of [{ ...agent, principalId: "agent-2" }, { ...agent, botId: "bot-2" }]) {
    assert.deepEqual(next.read(other).events, []);
    assert.throws(() => next.get(other, receipt.requestId), { code: "NOT_FOUND" });
    assert.throws(() => next.read(other, { cursor: page.cursor }), { code: "CURSOR_EXPIRED" });
    assert.throws(() => next.mutate(other, { ...ask, threadId: receipt.threadId }), { code: "NOT_FOUND" });
  }
  for (const field of ["origin", "sender", "principalId", "botId", "actor"]) {
    assert.throws(() => next.mutate(agent, { ...ask, [field]: "forged" }), { code: "INVALID_INPUT" });
  }
  assert.throws(() => next.mutate(agent, { ...ask, version: 2 }), { code: "UNSUPPORTED_VERSION" });
});

test("simultaneous duplicate delivery commits once; only one worker owns a live lease", async (t) => {
  const f = fixture(t);
  const { store } = f;
  const [job, duplicate] = await race(f, [bot, ask], [bot, ask]);
  assert.deepEqual(job, duplicate);
  assert.deepEqual(store.available(bot), []);
  assert.equal(store.available(agent)[0].requestId, job.requestId);
  const claim = action(job, "claim", { leaseMs: 1000 });
  assert.throws(() => store.mutate(bot, claim), { code: "FORBIDDEN" });
  assert.throws(() => store.mutate({ ...agent, principalId: "agent-2" }, claim), { code: "NOT_FOUND" });
  const [first, second] = await race(f, [agent, claim], [agent, { ...claim, idempotencyKey: "other" }]);
  const [won, lost] = first.error ? [second, first] : [first, second];
  assert.equal(lost.error, "CLAIMED");
  assert.equal(won.state, "claimed");
  assert.deepEqual(store.available(agent), []);
  assert.equal(store.read(bot).events.length, 2);
  assert.equal(JSON.stringify(store.read(agent)).includes(won.leaseId), false);
  f.advance(900);
  const renewed = store.mutate(agent, action(job, "renew", { leaseId: won.leaseId, leaseMs: 1000 }));
  f.advance(100);
  assert.deepEqual(store.available(agent), []);
  assert.equal(renewed.leaseExpiresAt, f.now() + 900);
  f.advance(900);
  const restarted = f.open();
  assert.equal(restarted.available(agent)[0].requestId, job.requestId);
  const stale = action(job, "acknowledge", { leaseId: won.leaseId });
  assert.throws(() => restarted.mutate(agent, stale), { code: "STALE_LEASE" });
  const reclaimed = restarted.mutate(agent, { ...claim, idempotencyKey: "recover" });
  assert.notEqual(reclaimed.leaseId, won.leaseId);
  assert.throws(() => store.mutate(agent, stale), { code: "STALE_LEASE" });
  assert.equal(store.mutate(agent, { ...stale, leaseId: reclaimed.leaseId }).state, "acknowledged");
});

function pickup(store, request, actor = agent) {
  const { leaseId } = store.mutate(actor, action(request, "claim", { idempotencyKey: request.requestId }));
  return (type, extra = {}) => action(request, type, { leaseId, idempotencyKey: `${request.requestId}:${type}`, ...extra });
}

test("interleaved threads replay in commit order and resume the right turn for every reply", (t) => {
  const { store, open, advance } = fixture(t);
  const a = store.mutate({ ...bot, origin }, ask);
  const b = store.mutate({ ...bot, origin: { ...origin, turnId: "turn-2" } }, { ...ask, idempotencyKey: "second" });
  assert.equal(b.conversationId, a.conversationId);
  assert.notEqual(b.threadId, a.threadId);
  const first = store.read(agent, { limit: 1 });
  assert.ok(first.hasMore);
  const thread = store.read(agent, { threadId: a.threadId });
  const writer = open();
  const work = pickup(writer, a);
  const other = pickup(writer, b);
  assert.throws(() => writer.mutate(agent, work("reply", { text: "before ack" })), { code: "INVALID_STATE" });
  writer.mutate(agent, work("acknowledge"));
  writer.mutate(agent, other("acknowledge"));
  assert.throws(() => writer.mutate(agent, work("decline")), { code: "INVALID_STATE" });
  const updates = ["one", "two"].map(text => writer.mutate(agent, work("progress", { text, idempotencyKey: text })));
  assert.deepEqual(updates.map(u => u.state), ["in_progress", "in_progress"]);
  const reply = work("reply", { text: "subtotal" });
  const r1 = writer.mutate(agent, reply);
  assert.deepEqual(store.mutate(agent, reply), r1);
  const r2 = writer.mutate(agent, other("reply", { text: "other turn" }));
  advance(900_000);
  const { leaseId, state } = writer.mutate(agent, action(a, "claim", { idempotencyKey: "next" }));
  assert.equal(state, "in_progress");
  const r3 = writer.mutate(agent, work("reply", { leaseId, text: "total", idempotencyKey: "last" }));
  const done = writer.mutate(agent, work("complete", { leaseId }));
  assert.equal(done.state, "completed");
  assert.notEqual(r3.replyId, r1.replyId);
  assert.notEqual(r3.messageId, r1.messageId);
  const next = store.read(bot, { threadId: a.threadId, cursor: thread.cursor });
  assert.deepEqual(next.events.map(e => e.type), ["claim", "acknowledge", "progress", "progress", "reply", "claim", "reply", "complete"]);
  for (const event of next.events) {
    assert.equal(event.requestId, a.requestId);
    assert.deepEqual(event.sender, { kind: "external", id: agent.principalId });
    if (event.message) assert.equal(event.message.replyTo, a.requestMessageId);
  }
  assert.throws(() => store.read(agent, { threadId: b.threadId, cursor: thread.cursor }), { code: "CURSOR_EXPIRED" });
  const all = [...first.events];
  let page = first;
  while (page.hasMore) {
    page = store.read(agent, { limit: 3, cursor: page.cursor });
    all.push(...page.events);
  }
  assert.deepEqual(all, store.read(agent).events);
  assert.equal(new Set(all.map(e => e.eventId)).size, 13);
  assert.equal(store.read(agent, { cursor: page.cursor }).cursor, page.cursor);
  writer.close();
  store.close();
  const restarted = open();
  const resumes = restarted.pendingResumes(bot);
  assert.deepEqual(resumes.map(r => r.event.eventId), [r1.eventId, r2.eventId, r3.eventId, done.eventId]);
  assert.deepEqual(resumes.map(r => r.origin.turnId), [origin.turnId, "turn-2", origin.turnId, origin.turnId]);
  assert.throws(() => restarted.markResumed(agent, r1.eventId), { code: "FORBIDDEN" });
  restarted.markResumed(bot, r1.eventId);
  restarted.markResumed(bot, r1.eventId);
  assert.equal(open().pendingResumes(bot, { limit: 1 })[0].event.eventId, r2.eventId);
});

test("decline, failure and completion are final in the other direction too", (t) => {
  const { store } = fixture(t);
  for (const [type, state] of [["decline", "declined"], ["fail", "failed"], ["complete", "completed"]]) {
    const job = store.mutate(agent, { ...ask, idempotencyKey: type });
    const work = pickup(store, job, bot);
    if (type !== "decline") store.mutate(bot, work("acknowledge"));
    const finish = work(type, { text: "result" });
    const receipt = store.mutate(bot, finish);
    assert.equal(receipt.state, state);
    assert.deepEqual(store.mutate(bot, finish), receipt);
    assert.equal(store.get(agent, job.requestId).leaseExpiresAt, null);
    assert.throws(() => store.mutate(agent, action(job, "cancel")), { code: "INVALID_STATE" });
    assert.throws(() => store.mutate(bot, work("reply", { text: "late" })), { code: "INVALID_STATE" });
    assert.throws(() => store.mutate(bot, action(job, "claim")), { code: "INVALID_STATE" });
  }
  assert.deepEqual(store.available(bot), []);
});

test("cancellation and completion have exactly one winner across connections", async (t) => {
  const f = fixture(t);
  const job = f.store.mutate({ ...bot, origin }, ask);
  const work = pickup(f.store, job);
  f.store.mutate(agent, work("acknowledge"));
  f.store.mutate(agent, work("reply", { text: "partial" }));
  const cancel = action(job, "cancel");
  assert.throws(() => f.store.mutate(agent, cancel), { code: "FORBIDDEN" });
  const outcomes = await race(f, [bot, cancel], [agent, work("complete")]);
  const [winner] = outcomes.filter(r => !r.error);
  assert.deepEqual(outcomes.filter(r => r.error).map(r => r.error), ["INVALID_STATE"]);
  assert.equal(f.store.get(bot, job.requestId).state, winner.state);
  assert.equal(f.store.read(agent).events.length, 5);
  assert.equal(f.store.pendingResumes(bot).length, winner.state === "cancelled" ? 0 : 2);
});

test("a failed receipt write rolls back the state, event and retry key together", (t) => {
  const { file, store, open } = fixture(t);
  const request = store.mutate(bot, ask);
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TRIGGER stop_write BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END");
    assert.throws(() => store.mutate(agent, action(request, "claim")), /simulated write failure/);
    db.exec("DROP TRIGGER stop_write");
  } finally { db.close(); }
  const recovered = open();
  assert.equal(recovered.read(agent).events.length, 1);
  assert.equal(recovered.get(agent, request.requestId).state, "pending");
  assert.equal(recovered.mutate(agent, action(request, "claim")).state, "claimed");
});

test("attachment metadata has stable host IDs and cannot carry a file, URL or caller ID", (t) => {
  const { store, open } = fixture(t);
  const meta = { name: "totals.csv", mediaType: "text/csv", sizeBytes: 25 * 1024 * 1024, sha256: "f".repeat(64) };
  for (const bad of [{ path: "file" }, { url: "https://example.org" }, { attachmentId: "given" }, { name: "../totals" },
    { mediaType: "invalid" }, { sizeBytes: meta.sizeBytes + 1 }, { sizeBytes: -1 }, { sha256: "invalid" }]) {
    assert.throws(() => store.mutate(bot, { ...ask, attachments: [{ ...meta, ...bad }] }), { code: "INVALID_INPUT" });
  }
  assert.throws(() => store.mutate(bot, { ...ask, attachments: Array(9).fill(meta) }), { code: "INVALID_INPUT" });
  assert.throws(() => store.mutate(bot, { ...ask, text: "\u00e9".repeat(32769) }), { code: "INVALID_INPUT" });
  const request = { ...ask, attachments: [meta] };
  const job = store.mutate(bot, request);
  assert.deepEqual(open().mutate(bot, request), job);
  assert.deepEqual(store.available(agent)[0].message.attachments, [{ ...meta, attachmentId: job.attachmentIds[0] }]);
  const work = pickup(store, job);
  store.mutate(agent, work("acknowledge"));
  const result = store.mutate(agent, work("complete", { attachments: [meta] }));
  assert.notEqual(result.attachmentIds[0], job.attachmentIds[0]);
  const last = open().read(bot).events.at(-1).message;
  assert.equal(last.replyId, result.replyId);
  assert.equal(last.replyTo, job.requestMessageId);
  assert.equal(last.attachments[0].attachmentId, result.attachmentIds[0]);
});

test("cancel and conversation removal retire pending wakes, including when the caller retries after restart", (t) => {
  const { store, open } = fixture(t);
  const a = store.mutate({ ...bot, origin }, ask);
  const b = store.mutate({ ...bot, origin }, { ...ask, idempotencyKey: "b", threadId: a.threadId });
  const other = store.mutate(bot, { ...ask, idempotencyKey: "keep" });
  assert.throws(() => store.mutate(bot, { ...ask, idempotencyKey: "bad", threadId: a.threadId, conversationId: other.conversationId }), { code: "NOT_FOUND" });
  const work = pickup(store, a);
  store.mutate(agent, work("acknowledge"));
  store.mutate(agent, work("reply", { text: "not delivered yet" }));
  assert.equal(store.pendingResumes(bot).length, 1);
  const cancel = action(a, "cancel");
  const receipt = store.mutate(bot, cancel);
  assert.equal(receipt.state, "cancelled");
  assert.deepEqual(open().mutate(bot, cancel), receipt);
  assert.equal(store.wait(bot, a.requestId).origin, null);
  assert.deepEqual(store.pendingResumes(bot), []);
  assert.throws(() => store.mutate(agent, work("complete")), { code: "INVALID_STATE" });
  const second = pickup(store, b);
  store.mutate(agent, second("acknowledge"));
  store.mutate(agent, second("reply", { text: "don't wake a deleted chat" }));
  const before = store.read(agent);
  assert.throws(() => store.removeConversation(agent, b.conversationId), { code: "FORBIDDEN" });
  store.removeConversation(bot, b.conversationId);
  const next = open();
  next.removeConversation(bot, b.conversationId);
  assert.deepEqual(next.pendingResumes(bot), []);
  assert.throws(() => next.read(agent, { cursor: before.cursor }), { code: "CURSOR_EXPIRED" });
  assert.throws(() => next.mutate(agent, second("complete")), { code: "NOT_FOUND" });
  assert.throws(() => next.mutate(agent, { ...ask, threadId: a.threadId }), { code: "NOT_FOUND" });
  assert.throws(() => next.mutate({ ...bot, origin }, { ...ask, idempotencyKey: "new" }), { code: "NOT_FOUND" });
  assert.deepEqual(next.mutate({ ...bot, origin }, ask), a);
  assert.deepEqual(next.read(agent).events.map(e => e.requestId), [other.requestId]);
});

test("cleanup expires cursors across a hole, not active work, other threads or undelivered results", (t) => {
  const { store, advance } = fixture(t);
  const active = store.mutate(bot, ask);
  const early = store.read(agent).cursor;
  const safe = store.read(agent, { threadId: active.threadId }).cursor;
  const old = store.mutate(bot, { ...ask, idempotencyKey: "old" });
  store.mutate(bot, action(old, "cancel"));
  const waiting = store.mutate({ ...bot, origin }, { ...ask, idempotencyKey: "wait" });
  const work = pickup(store, waiting);
  const finish = store.mutate(agent, work("decline", { text: "unavailable" }));
  advance(30 * 86_400_000 - 1);
  assert.equal(store.cleanup(bot), 0);
  advance(1);
  assert.throws(() => store.cleanup(agent), { code: "FORBIDDEN" });
  assert.equal(store.cleanup(bot), 1);
  assert.throws(() => store.read(agent, { cursor: early }), { code: "CURSOR_EXPIRED" });
  assert.equal(store.read(agent, { threadId: active.threadId, cursor: safe }).events.length, 0);
  assert.equal(store.available(agent)[0].requestId, active.requestId);
  assert.equal(store.pendingResumes(bot)[0].event.eventId, finish.eventId);
  assert.throws(() => store.get(bot, old.requestId), { code: "NOT_FOUND" });
  assert.deepEqual(store.mutate(bot, { ...ask, idempotencyKey: "old" }), old);
  store.markResumed(bot, finish.eventId);
  assert.equal(store.cleanup(bot), 1);
  assert.deepEqual(store.read(agent).events.map(e => e.requestId), [active.requestId]);
});
