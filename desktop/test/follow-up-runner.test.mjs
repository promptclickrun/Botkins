// The production follow-up runner and reply flow through the host's normal entry points: a real
// owner turn (fake provider) makes the commitment and answers the alert, the phone and the desktop
// call the Link handlers, and the existing chat schedule tick runs the checks. Only the provider
// and the check model are synthetic. Learning and unsolicited suggestions stay off throughout.
import assert from "node:assert/strict";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { deviceCall } from "../desktop/device-call.mjs";
import { tickChatSchedules } from "../desktop/schedules.mjs";
import { followingPart, messageSource } from "../desktop/improvement/following.mjs";
import { trackCommand } from "../src/shared/following.ts";

const OWNER = { principal: { kind: "owner" } };
const MIN = 60_000;

/** One host folder; `boot` (re)opens it the way the app does, with the turn script and check model stubbed. */
function host(t, { following = true } = {}) {
  const dir = tempDir(t, "follow-up-runner-");
  const h = { turns: [], checks: [], answer: () => ({ status: "unchanged" }), turn: () => "ok" };
  const { client } = fakeClient(async (_, { prompt }, session) => {
    h.turns.push({ prompt, tools: session.toolNames() });
    return { data: { content: await h.turn(prompt, session) } };
  });
  h.boot = (enabled = following) => {
    const ws = new Workspace(dir, client, () => {}, { following: { enabled } });
    t.after(() => ws.close());
    ws.state.settings.upkeepModel = { provider: "copilot", model: "little-owl" };
    // Unsolicited suggestions off: explicit follow-ups never depend on them.
    ws.state.settings.proactive = { ...ws.state.settings.proactive, enabled: false };
    // The check model: the only synthetic part of a check.
    ws.upkeep.runPassModel = async (ctx, { prompt }) => {
      const packet = JSON.parse(prompt);
      h.checks.push({ botId: ctx.botId, pass: ctx.pass.id, packet });
      const answer = await h.answer(packet);
      if (answer instanceof Error) throw answer;
      return { text: JSON.stringify(answer) };
    };
    h.ws = ws;
    h.call = deviceCall({ workspace: ws, handlers: ws.following, folders: null });
    return ws;
  };
  h.boot();
  h.rows = () => followingPart(h.ws, h.ws.followingOn)?.following ?? [];
  h.row = (title) => h.ws.matters.matters.find((m) => m.title === title);
  h.tick = (at) => tickChatSchedules(h.ws, at);
  return h;
}

/** An owner turn whose fake provider calls one tool, returning what the tool answered. */
function calling(h, name, args) {
  h.turn = (prompt, session) => {
    h.turn = () => "ok";
    h.tool = JSON.parse(session.tool(name, typeof args === "function" ? args() : args));
    return "Done.";
  };
}

test("Track this from the phone and an agent commitment both run on the schedule tick; failures stay pending; restart keeps one job each", async (t) => {
  const h = host(t);
  let ws = h.ws;
  assert.ok(ws.followUpJobs, "the host starts the runner while Following up is on");
  assert.equal(ws.state.settings.proactive?.enabled === true, false, "unsolicited suggestions off");
  assert.equal(ws.learningPolicy.enabled, false, "learning policy off");
  const botId = ws.state.bots[0].id;
  const start = Date.now();

  // An agent commitment, made by the bot's own tool in a real owner turn.
  const orders = ws.chat(ws.createChat(botId));
  calling(h, "follow_up_commit", () => ({ title: "Refund for order A", next: "Check for the refund",
    nextCheckAt: new Date(start + MIN).toISOString(), eventKey: "refund:order-a" }));
  await ws.send(orders.id, "Follow up until the refund for order A arrives.", { clientMessageId: "commit-1" });
  assert.equal(h.tool.created, true);

  // Track this from the phone on another message, through the Link handlers.
  const other = ws.chat(ws.createChat(botId));
  await ws.send(other.id, "Has the refund for order B been approved?", { clientMessageId: "ask-b" });
  const message = ws.chat(other.id).messages.find((m) => m.role === "user");
  const track = await h.call("improvementMutate", [{ version: 1, hostId: ws.matters.hostId, idempotencyKey: "phone-track-b", expectedRevision: 0,
    type: "track", botId, sourceId: messageSource(other.id, message), title: "Refund for order B", next: "Check the approval", nextCheckAt: start + MIN }], OWNER);
  assert.equal(track.status, "applied");
  assert.equal(h.rows().length, 2);

  // Not due yet: no check runs.
  await h.tick(start + 30_000);
  assert.equal(h.checks.length, 0);

  // Due: both run independently. A changed, B's model fails.
  h.answer = (p) => p.followUp.title === "Refund for order A"
    ? { status: "changed", fact: "The refund was approved", action: "Watch for the credit", reAlertWhen: "The credit posts", nextCheckAt: new Date(start + 3 * 86_400_000).toISOString() }
    : new Error("provider down");
  await h.tick(start + 90_000);
  assert.deepEqual(h.checks.map((c) => [c.packet.followUp.title, c.pass]).sort(), [["Refund for order A", "follow-up-check"], ["Refund for order B", "follow-up-check"]]);
  const a = h.row("Refund for order A");
  const b = h.row("Refund for order B");
  assert.equal(a.state, "waiting");
  assert.equal(a.checkPending, false);
  assert.ok(a.lastDeliveryId, "the alert is recorded");
  assert.equal(b.state, "pending");
  assert.equal(b.checkPending, true, "a failed check shows pending, never resolved");
  assert.ok(b.job.nextCheckAt > start + 90_000);
  // The alert is in A's private chat, under the delivery's run ID; nothing in B's chat.
  const alert = ws.chat(orders.id).messages.at(-1);
  assert.equal(alert.proactiveRunId, a.lastDeliveryId);
  assert.match(alert.text, /refund was approved/);
  assert.equal(ws.chat(other.id).messages.some((m) => m.proactiveRunId), false);
  assert.ok(ws.state.chats.every((c) => !(c.schedules ?? []).length), "no chat schedules for private follow-ups");

  // Another tick at the same moment: nothing runs twice.
  await h.tick(start + 90_000);
  assert.equal(h.checks.length, 2);

  // Restart: the same rows, one job each, and the pending check retries.
  ws.save();
  ws = h.boot();
  assert.ok(ws.followUpJobs);
  assert.equal(h.rows().length, 2);
  h.answer = () => ({ status: "unchanged", nextCheckAt: new Date(start + 86_400_000).toISOString() });
  await h.tick(start + 10 * MIN);
  assert.deepEqual(h.checks.slice(2).map((c) => c.packet.followUp.title), ["Refund for order B"]);
  assert.equal(h.row("Refund for order B").checkPending, false);
  assert.equal(ws.matters.deliveries.length, 1, "no second alert");
});

test("the same short subject leads the row and alert, including watches from older clients", async (t) => {
  const h = host(t);
  const ws = h.ws;
  const botId = ws.state.bots[0].id;
  const now = Date.now();
  const text = "Got it, Acme promised your $84 refund within five business days and I'll check with them again on Friday.";
  const chats = [ws.chat(ws.createChat(botId)), ws.chat(ws.createChat(botId))];
  for (const [i, chat] of chats.entries()) {
    chat.messages.push({ role: "assistant", text, time: now });
    const cmd = trackCommand(ws.snapshot().improvement, { botId, chatId: chat.id, messageTime: now, text, now });
    if (i) cmd.title = text.slice(0, 79) + "…";
    const receipt = await h.call("improvementMutate", [{ ...cmd, nextCheckAt: now + MIN }], OWNER);
    assert.equal(receipt.status, "applied");
  }
  assert.deepEqual(h.rows().map(r => r.title), ["Acme promised your $84 refund", "Acme promised your $84 refund"]);
  h.answer = () => ({ status: "changed", fact: "Acme denied the claim", action: "Review the decision", reAlertWhen: "A new decision arrives" });
  await h.tick(now + 90_000);
  for (const chat of chats) assert.equal(chat.messages.at(-1).text, "Acme promised your $84 refund: Acme denied the claim\n\nReview the decision");
  const ids = ws.matters.deliveries.map(d => d.deliveryId);
  assert.equal(ids.length, 2);
  ws.close();
  const off = h.boot(false);
  assert.deepEqual(h.rows(), []);
  off.close();
  const restored = h.boot();
  assert.equal(h.rows().length, 2);
  await h.tick(now + 2 * MIN);
  assert.deepEqual(restored.matters.deliveries.map(d => d.deliveryId), ids, "no duplicate alerts after rollback and re-enable");
});

test("a verified reply in a real owner turn is recorded against its alert, and the next check sees it", async (t) => {
  const h = host(t);
  const ws = h.ws;
  const botId = ws.state.bots[0].id;
  const start = Date.now();
  const chat = ws.chat(ws.createChat(botId));
  // Real clock here: a reply must come after the alert it answers.
  calling(h, "follow_up_commit", { title: "Card charge at Store X", next: "Check whether it was intended",
    nextCheckAt: new Date(start + 30).toISOString(), eventKey: "charge:store-x" });
  await ws.send(chat.id, "Keep an eye on the Store X charge.", { clientMessageId: "commit-x" });
  h.answer = () => ({ status: "changed", fact: "A new card charge from Store X", action: "Confirm whether you made it", reAlertWhen: "Another charge appears" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await h.tick(Date.now());
  const m = h.row("Card charge at Store X");
  const deliveryId = m.lastDeliveryId;
  assert.ok(deliveryId);

  // The reply right after the alert: the bot is offered follow_up_answer and records it.
  calling(h, "follow_up_answer", { outcome: "intentional", summary: "They made this purchase" });
  await ws.send(chat.id, "Yes, this purchase was mine.", { clientMessageId: "reply-1" });
  assert.ok(h.turns.at(-1).tools.includes("follow_up_answer"));
  assert.deepEqual(h.tool, { ok: true, note: "Recorded against that alert." });
  const detail = ws.following.improvementRead({ version: 1, hostId: ws.matters.hostId, type: "matter", matterId: m.matterId });
  assert.deepEqual(detail.history.map((r) => [r.deliveryId, r.outcome]), [[deliveryId, "intentional"]]);

  // A later message is not a reply to the alert. A session may keep the earlier tool listed;
  // calling it from this turn is refused and records nothing.
  let refused;
  h.turn = async (prompt, session) => {
    try { await session.tool("follow_up_answer", { outcome: "dismissed", summary: "Not about the charge" }); } catch (error) { refused = error.message; }
    return "ok";
  };
  await ws.send(chat.id, "Thanks. What's on my calendar?", { clientMessageId: "other-1" });
  assert.ok(refused, "an unrelated message cannot answer the alert");
  assert.deepEqual(ws.following.improvementRead({ version: 1, hostId: ws.matters.hostId, type: "matter", matterId: m.matterId }).history.map((r) => r.outcome), ["intentional"]);

  // The next check gets the answer as context; the agent stays quiet.
  h.answer = (p) => {
    assert.equal(p.answer.outcome, "intentional");
    assert.equal(p.answer.deliveryId, deliveryId);
    return { status: "unchanged" };
  };
  await h.tick(start + 2 * 86_400_000);
  assert.equal(h.checks.length, 2);
  assert.equal(ws.matters.deliveries.length, 1);
});

test("a message with no alert before it is offered no answer tool", async (t) => {
  const h = host(t);
  const ws = h.ws;
  const botId = ws.state.bots[0].id;
  const chat = ws.chat(ws.createChat(botId));
  await ws.send(chat.id, "Hello", { clientMessageId: "hello-1" });
  assert.equal(h.turns.at(-1).tools.includes("follow_up_answer"), false, "no alert, no answer tool");
  assert.ok(h.turns.at(-1).tools.includes("follow_up_commit"));
});

test("a desktop snooze while a check is running wins over its late result, and Stop from the phone ends the job", async (t) => {
  const h = host(t);
  const ws = h.ws;
  const botId = ws.state.bots[0].id;
  const start = Date.now();
  const chat = ws.chat(ws.createChat(botId));
  calling(h, "follow_up_commit", { title: "Refund for order C", next: "Check for the refund",
    nextCheckAt: new Date(start + MIN).toISOString(), eventKey: "refund:order-c" });
  await ws.send(chat.id, "Follow up on the order C refund.", { clientMessageId: "commit-c" });
  const hold = Promise.withResolvers();
  h.answer = () => hold.promise;
  const running = h.tick(start + 2 * MIN);
  await new Promise((resolve) => setImmediate(resolve));
  const [row] = h.rows();
  const snoozed = ws.following.improvementMutate({ version: 1, hostId: ws.matters.hostId, idempotencyKey: "desk-snooze", expectedRevision: row.revision,
    type: "snooze", matterId: row.matterId, nextCheckAt: start + 5 * 86_400_000 });
  assert.equal(snoozed.status, "applied");
  hold.resolve({ status: "changed", fact: "The refund was sent", action: "Check your card", reAlertWhen: "It posts" });
  await running;
  const after = h.row("Refund for order C");
  assert.equal(after.state, "snoozed");
  assert.equal(after.job.nextCheckAt, start + 5 * 86_400_000);
  assert.equal(ws.matters.deliveries.length, 0, "the late result sends nothing");
  // Stop from the phone: the job ends and no later tick runs it.
  const stop = await h.call("improvementMutate", [{ version: 1, hostId: ws.matters.hostId, idempotencyKey: "phone-stop", expectedRevision: after.revision,
    type: "stop", matterId: after.matterId }], OWNER);
  assert.equal(stop.status, "applied");
  const checks = h.checks.length;
  await h.tick(start + 10 * 86_400_000);
  assert.equal(h.checks.length, checks);
  assert.equal(h.row("Refund for order C").state, "stopped");
});

test("with Following up off the host starts no runner and offers neither tool", async (t) => {
  const h = host(t, { following: false });
  const ws = h.ws;
  assert.equal(ws.followUpJobs, undefined);
  const chat = ws.chat(ws.createChat(ws.state.bots[0].id));
  await ws.send(chat.id, "Follow up on order A", { clientMessageId: "off-1" });
  const tools = h.turns.at(-1).tools;
  assert.equal(tools.includes("follow_up_commit") || tools.includes("follow_up_answer"), false);
  await h.tick(Date.now() + 86_400_000);
  assert.equal(h.checks.length, 0);
});

// ── Review 2: atomic posts, access after every await, stale evidence and explicit reminders ──

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const posted = (ws) => ws.state.chats.flatMap((c) => c.messages.filter((m) => m.followUp).map((m) => ({ chatId: c.id, runId: m.runId })));

/** A commitment due right away on the real clock. */
async function committed(h, title = "Refund for order D", eventKey = "refund:order-d") {
  const ws = h.ws;
  const chat = ws.chat(ws.createChat(ws.state.bots[0].id));
  calling(h, "follow_up_commit", { title, next: "Check for the refund", nextCheckAt: new Date(Date.now() + 20).toISOString(), eventKey });
  await ws.send(chat.id, "Follow up until the " + title.toLowerCase() + " arrives.", { clientMessageId: "commit-" + eventKey.replace(/\W/g, "") });
  await sleep(40);
  return { chat, title };
}
const changed = { status: "changed", fact: "The refund was approved", action: "Watch for the credit", reAlertWhen: "The credit posts" };

test("a failed save takes back the alert post with the receipt; the retry and a restart keep exactly one", async (t) => {
  const h = host(t);
  let ws = h.ws;
  const { chat, title } = await committed(h);
  const unread = ws.chat(chat.id).unread;
  const time = ws.chat(chat.id).time;
  const real = ws.writer.save.bind(ws.writer);
  let failed = 0;
  ws.writer.save = (data, active) => {
    if (!failed && data.chats?.some((c) => c.messages?.some((m) => m.followUp))) {
      failed++;
      throw new Error("disk full");
    }
    return real(data, active);
  };
  h.answer = () => changed;
  await h.tick(Date.now());
  assert.equal(failed, 1);
  assert.deepEqual(posted(ws), [], "no post without its receipt");
  assert.equal(ws.matters.deliveries.length, 0);
  assert.equal(ws.chat(chat.id).unread, unread);
  assert.equal(ws.chat(chat.id).time, time);
  // The job is still due: the retry posts once, with its receipt.
  await h.tick(Date.now());
  assert.equal(posted(ws).length, 1);
  assert.equal(ws.matters.deliveries.length, 1);
  assert.equal(posted(ws)[0].runId, ws.matters.deliveries[0].deliveryId);
  ws = h.boot();
  assert.equal(posted(ws).length, 1);
  assert.equal(ws.matters.deliveries.length, 1);
  assert.equal(h.row(title).lastDeliveryId, posted(ws)[0].runId);
});

test("an audience change during either await stops the check: no private text to the model, no post anywhere, pending", async (t) => {
  for (const moment of ["model lookup", "inference"]) {
    const h = host(t);
    const ws = h.ws;
    const { chat, title } = await committed(h);
    const people = ws.chatPeople.bind(ws);
    let shared = false;
    ws.chatPeople = (id) => {
      const real = people(id);
      return shared && id === chat.id ? { ...real, invited: [...(real?.invited ?? []), "member-x"] } : real;
    };
    if (moment === "model lookup") {
      const resolve = ws.upkeep.resolveModel.bind(ws.upkeep);
      ws.upkeep.resolveModel = async (...args) => { shared = true; return resolve(...args); };
    }
    h.answer = () => { if (moment === "inference") shared = true; return changed; };
    await h.tick(Date.now());
    assert.equal(h.checks.length, moment === "inference" ? 1 : 0, moment + ": the model never sees the chat once it is shared");
    assert.deepEqual(posted(ws), [], moment);
    assert.equal(ws.matters.deliveries.length, 0, moment);
    const row = h.row(title);
    assert.deepEqual([row.state, row.checkPending], ["pending", true], moment);
  }
});

test("a new owner message during the check makes an old 'resolved' stale: one pending check, then a fresh one", async (t) => {
  const h = host(t);
  const ws = h.ws;
  const { chat, title } = await committed(h);
  const hold = Promise.withResolvers();
  h.answer = () => hold.promise;
  const running = h.tick(Date.now());
  await sleep(5);
  h.turn = () => "I'll keep watching.";
  await ws.send(chat.id, "The refund was reversed, this is not resolved. Please keep watching.", { clientMessageId: "reversed-1" });
  hold.resolve({ status: "resolved" });
  await running;
  const row = h.row(title);
  assert.notEqual(row.state, "handled");
  assert.equal(row.checkPending, true);
  assert.equal(h.rows().length, 1, "still in Following up");
  assert.equal(ws.matters.deliveries.length, 0);
  // The next check sees the correction and decides on it.
  h.answer = (p) => {
    assert.ok(p.conversation.some((m) => /reversed/.test(m.text)));
    return { status: "unchanged" };
  };
  await h.tick(Date.now() + 6 * MIN);
  assert.equal(h.checks.length, 2);
  assert.deepEqual([h.row(title).state, h.row(title).checkPending], ["waiting", false]);
  assert.equal(ws.matters.deliveries.length, 0);
});

/** An owner reply right after the alert whose turn calls follow_up_answer; returns the tool's answer or error. */
async function reply(h, chat, text, args, id) {
  let answer;
  h.turn = async (prompt, session) => {
    try { answer = JSON.parse(await session.tool("follow_up_answer", args)); } catch (error) { answer = { error: error.message }; }
    return "Noted.";
  };
  await h.ws.send(chat.id, text, { clientMessageId: id });
  h.turn = () => "ok";
  return answer;
}
async function alerted(h, title, eventKey) {
  const { chat } = await committed(h, title, eventKey);
  h.answer = () => ({ ...changed, nextCheckAt: new Date(Date.now() + 7 * 86_400_000).toISOString() });
  await h.tick(Date.now());
  return { chat, title };
}

test("an earlier ordinary check cannot silently postpone the owner's explicit reminder", async (t) => {
  const h = host(t);
  const title = "Early check before a reminder";
  const { chat } = await committed(h, title, "refund:order-before-remind");
  const now = Date.now();
  const first = now + 30 * MIN;
  const remindAt = now + 120 * MIN;
  h.answer = () => ({ ...changed, nextCheckAt: new Date(first).toISOString() });
  await h.tick(now);
  assert.equal(h.ws.matters.deliveries.length, 1);
  const result = await reply(h, chat, "Please remind me in two hours.", {
    outcome: "remind", summary: "In two hours", remindAt: new Date(remindAt).toISOString(),
  }, "repeat-after-check");
  assert.equal(result.ok, true);
  assert.equal(h.row(title).job.nextCheckAt, first);
  h.answer = p => p.followUp.agreedReminderDue ? changed : {
    status: "unchanged", nextCheckAt: new Date(now + 7 * 86_400_000).toISOString(),
  };
  await h.tick(first + MIN);
  assert.equal(h.checks.length, 2);
  assert.equal(h.ws.matters.deliveries.length, 1, "no early reminder");
  assert.equal(h.checks.at(-1).packet.followUp.agreedReminderDue, undefined);
  const occurrence = h.ws.matters.reminders[0].reminderId;
  assert.equal(h.row(title).job.nextCheckAt, remindAt);
  h.ws.save();
  h.boot();
  await h.tick(remindAt + MIN);
  assert.equal(h.checks.length, 3);
  assert.equal(h.ws.matters.deliveries.length, 2);
  assert.equal(h.ws.matters.deliveries[0].reminderId, occurrence);
  h.ws.save();
  h.boot();
  await h.tick(now + 3 * 86_400_000);
  assert.equal(h.checks.length, 4);
  assert.equal(h.checks.at(-1).packet.followUp.agreedReminderDue, undefined);
  assert.equal(h.ws.matters.deliveries.length, 2, "a consumed reminder is not repeated");
});

test("remind with an explicit time schedules one same-fact reminder through the runner, across a restart", async (t) => {
  const h = host(t);
  let ws = h.ws;
  const { chat, title } = await alerted(h, "Refund for order E", "refund:order-e");
  assert.equal(ws.matters.deliveries.length, 1);
  const remindAt = Date.now() + 30 * MIN;
  const answer = await reply(h, chat, "Please remind me again in 30 minutes.", { outcome: "remind", summary: "Remind in 30 minutes", remindAt: new Date(remindAt).toISOString() }, "remind-30");
  assert.equal(answer.ok, true);
  assert.match(answer.note, /reminder is scheduled/);
  assert.equal(h.row(title).job.nextCheckAt, remindAt, "the week-away check moves to the time asked for");

  ws.save();
  ws = h.boot();
  assert.equal(h.row(title).job.nextCheckAt, remindAt);
  // Not yet due: nothing.
  await h.tick(remindAt - MIN);
  const before = h.checks.length;
  assert.equal(before, 1);
  // Due: the runner passes the agreed occurrence and the same fact is sent once more.
  h.answer = (p) => (p.followUp.agreedReminderDue ? changed : { status: "unchanged" });
  await h.tick(remindAt + MIN);
  assert.equal(h.checks.at(-1).packet.followUp.agreedReminderDue, true);
  assert.equal(ws.matters.deliveries.length, 2);
  assert.ok(ws.matters.deliveries[0].reminderId);
  assert.equal(posted(ws).length, 2);
  // The next ordinary check with the same fact sends nothing: the reminder was the one repeat.
  h.answer = () => changed;
  await h.tick(Date.now() + 3 * 86_400_000);
  assert.equal(h.checks.at(-1).packet.followUp.agreedReminderDue, undefined);
  assert.equal(ws.matters.deliveries.length, 2);
});

test("remind needs a time, Not now never schedules one, and a later snooze cancels an agreed reminder", async (t) => {
  const h = host(t);
  const ws = h.ws;
  // Remind with no time: refused, nothing recorded or moved.
  const e = await alerted(h, "Refund for order F", "refund:order-f");
  const weekAway = h.row(e.title).job.nextCheckAt;
  const none = await reply(h, e.chat, "Remind me later.", { outcome: "remind", summary: "Later" }, "remind-none");
  assert.match(none.error, /remindAt/);
  assert.deepEqual([h.row(e.title).resolutionJournal ?? [], h.row(e.title).job.nextCheckAt], [[], weekAway]);

  // Not now: recorded as dismissed, no reminder, the check stays where it was.
  const g = await alerted(h, "Refund for order G", "refund:order-g");
  const gWeek = h.row(g.title).job.nextCheckAt;
  const dismissed = await reply(h, g.chat, "Not now.", { outcome: "dismissed", summary: "Not now" }, "not-now");
  assert.equal(dismissed.ok, true);
  assert.equal(h.row(g.title).job.nextCheckAt, gWeek);
  assert.equal(ws.matters.reminders.length, 0);

  // An agreed reminder, then a snooze from the desktop: the snooze wins and the reminder is gone.
  const k = await alerted(h, "Refund for order K", "refund:order-k");
  const remindAt = Date.now() + 30 * MIN;
  assert.equal((await reply(h, k.chat, "Remind me in 30 minutes.", { outcome: "remind", summary: "30 minutes", remindAt: new Date(remindAt).toISOString() }, "remind-k")).ok, true);
  const row = h.row(k.title);
  const snoozed = ws.following.improvementMutate({ version: 1, hostId: ws.matters.hostId, idempotencyKey: "snooze-k", expectedRevision: row.revision,
    type: "snooze", matterId: row.matterId, nextCheckAt: Date.now() + 3 * 86_400_000 });
  assert.equal(snoozed.status, "applied");
  assert.equal(ws.matters.reminders.length, 0);
  const checks = h.checks.length;
  await h.tick(remindAt + MIN);
  assert.equal(h.checks.length, checks, "no check at the cancelled reminder time");
});

test("an 'unchanged' answer at a due agreed reminder retries pending, then sends it once; no duplicate after restart", async (t) => {
  const h = host(t);
  let ws = h.ws;
  const { chat, title } = await alerted(h, "Refund for order R", "refund:order-r");
  const remindAt = Date.now() + 30 * MIN;
  assert.equal((await reply(h, chat, "Remind me in 30 minutes.", { outcome: "remind", summary: "30 minutes", remindAt: new Date(remindAt).toISOString() }, "remind-r")).ok, true);
  // Due, but the model says nothing new: no receipt, still pending, retried soon (not in a day).
  h.answer = () => ({ status: "unchanged", nextCheckAt: new Date(Date.now() + 86_400_000).toISOString() });
  await h.tick(remindAt + MIN);
  assert.equal(ws.matters.deliveries.length, 1);
  const row = h.row(title);
  assert.equal(row.checkPending, true);
  assert.ok(row.job.nextCheckAt <= remindAt + 7 * MIN, "a bounded retry, not a day later");
  // The retry restates the agreed fact: one reminder post.
  h.answer = (p) => (p.followUp.agreedReminderDue ? changed : { status: "unchanged" });
  await h.tick(remindAt + 7 * MIN);
  assert.equal(h.checks.at(-1).packet.followUp.agreedReminderDue, true);
  assert.equal(ws.matters.deliveries.length, 2);
  assert.ok(ws.matters.deliveries[0].reminderId);
  // Restart and later ticks: no duplicate.
  ws.save();
  ws = h.boot();
  h.answer = () => changed;
  await h.tick(Date.now() + 3 * 86_400_000);
  assert.equal(ws.matters.deliveries.length, 2);
  assert.equal(posted(ws).length, 2);
});
