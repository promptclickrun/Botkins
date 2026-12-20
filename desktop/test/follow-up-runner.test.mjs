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
  h.boot = () => {
    const ws = new Workspace(dir, client, () => {}, { following: { enabled: following } });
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
  h.rows = () => followingPart(h.ws, true)?.following ?? [];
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
