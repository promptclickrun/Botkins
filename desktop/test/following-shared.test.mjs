// The shared Goals > Following up client logic (both apps), against real Workspaces on ws.matters.
// Synthetic data only. Covers review blockers 3 and 4 of c2b07432.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { followingPart } from "../desktop/improvement/following.mjs";
import {
  eventLabel, FollowingOutbox, followingCommand, followingError, followingView, pendingLabel, promoteToGoal, snoozeChoices, sourceLabel,
  stateLabel, trackCommand, trackedLabel, whenLabel,
} from "../src/shared/following.ts";
import { messageMenuGroups } from "../src/messageMenu.ts";

const NOW = new Date(2026, 11, 19, 15, 0).getTime();
const client = async () => ({
  createSession: async () => ({ on: () => () => {}, disconnect: async () => {}, abort: async () => {}, send: async () => "m1" }),
  resumeSession: async () => ({ on: () => () => {}, disconnect: async () => {}, abort: async () => {}, send: async () => "m1" }),
  deleteSession: async () => {},
});
function host(t, dir) {
  const created = !dir;
  dir ??= mkdtempSync(join(tmpdir(), "following-host-"));
  const ws = new Workspace(dir, client, () => {}, { following: { enabled: true } });
  t.after(() => {
    ws.feedUpkeep?.stop();
    ws.nodeHost?.close();
    ws.hostDispatch?.close();
    if (created) rmSync(dir, { recursive: true, force: true });
  });
  if (!ws.state.chats.some((c) => c.id === "c1")) {
    ws.state.chats.unshift({ id: "c1", botId: ws.state.bots[0].id, title: "Orders", time: NOW, established: true, messages: [
      { role: "user", text: "  Refund\nfor order A  ", runId: "r1", time: NOW + 1 },
      { role: "user", text: "Repair quote", runId: "r2", time: NOW + 2 },
    ] });
  }
  const part = () => followingPart(ws, true);
  const botId = ws.state.bots[0].id;
  return { ws, dir, part, botId, bots: ws.state.bots.map((b) => ({ id: b.id, name: b.name })) };
}
const memory = () => {
  let text = null;
  return { load: () => text, save: (next) => { text = next; }, peek: () => text };
};
/** A connection that can be cut. */
function link(ws) {
  const state = { online: true, sent: [] };
  state.call = async (cmd) => {
    if (!state.online) throw new Error("offline");
    state.sent.push(cmd.idempotencyKey);
    return ws.following.improvementMutate(JSON.parse(JSON.stringify(cmd)));
  };
  return state;
}

test("rows say what, who, next and when, soonest first; check pending never reads as resolved", (t) => {
  const { ws, part, botId, bots } = host(t);
  const [refund, repair] = ws.state.chats[0].messages;
  ws.following.improvementMutate(trackCommand(part(), { botId, chatId: "c1", messageTime: refund.time, text: refund.text, now: NOW }, "k1"));
  ws.following.improvementMutate({ ...trackCommand(part(), { botId, chatId: "c1", messageTime: repair.time, text: repair.text, now: NOW }, "k2"), nextCheckAt: NOW + 3_600_000, next: "Ask for the quote" });
  const rows = followingView(part(), { bots, now: NOW });
  assert.deepEqual(rows.map((r) => [r.what, r.next]), [["Repair quote", "Ask for the quote"], ["Refund for order A", "Check back on this"]]);
  assert.equal(rows[0].who, bots[0].name);
  assert.match(rows[0].when, /^Today /);
  assert.match(rows[1].when, /^Tomorrow /);
  assert.equal(whenLabel(NOW - 1, NOW), "Due now");
  assert.deepEqual(stateLabel({ state: "waiting", checkPending: true }), { label: "Check pending", tone: "warning" });
  assert.deepEqual(followingView(JSON.parse(JSON.stringify(part())), { bots, now: NOW }), rows, "the same rows on both apps");
  assert.deepEqual(followingView({ ...part(), version: 2 }, { bots, now: NOW }), []);
});

test("3: a queued change goes only to its own host, survives restarts and transient errors, and is never dropped silently", async (t) => {
  const a = host(t);
  const b = host(t);
  const [refund] = a.ws.state.chats[0].messages;
  a.ws.following.improvementMutate(trackCommand(a.part(), { botId: a.botId, chatId: "c1", messageTime: refund.time, text: refund.text, now: NOW }, "kA"));
  const store = memory();
  let outbox = new FollowingOutbox(store);
  const toA = link(a.ws), toB = link(b.ws);
  toA.online = false;
  const [row] = a.part().following;
  const stop = followingCommand(a.part(), row, { type: "stop" });
  assert.equal(await outbox.send(a.part().hostId, toA.call, stop), null);
  assert.deepEqual([...outbox.hidden(a.part().hostId)], [row.matterId]);
  await assert.rejects(outbox.send(b.part().hostId, toB.call, stop), /another computer/);

  // Flushing through computer B never sends or drops A's change.
  assert.deepEqual(await outbox.flush(b.part().hostId, toB.call), []);
  assert.deepEqual(toB.sent, []);
  assert.equal(outbox.pending(a.part().hostId).length, 1);

  // Three more failures: still queued, counted and visible.
  for (let i = 0; i < 3; i++) await outbox.flush(a.part().hostId, toA.call);
  assert.equal(outbox.pending(a.part().hostId)[0].tries, 4);
  assert.match(pendingLabel(outbox.pending(a.part().hostId)), /still waiting/);

  // The app restarts: the queue comes back from the device.
  outbox = new FollowingOutbox(store);
  await outbox.ready();
  assert.equal(outbox.pending(a.part().hostId).length, 1);
  toA.online = true;
  const [{ result }] = await outbox.flush(a.part().hostId, toA.call);
  assert.equal(result.status, "applied");
  assert.deepEqual(a.part().following, []);
  assert.deepEqual(a.ws.matters.due(NOW + 30 * 86_400_000), []);
  // A late duplicate of the same command is the old receipt.
  assert.deepEqual(await toA.call(stop), result);
  // Discard is the only other way out.
  await outbox.send(b.part().hostId, async () => { throw new Error("offline"); }, { ...stop, hostId: b.part().hostId, idempotencyKey: "kB" });
  await outbox.discard("kB");
  assert.equal(outbox.entries.length, 0);
});

test("3: a first-ever offline Track this still reaches the same host after it restarts", async (t) => {
  const first = host(t);
  const hostId = first.part().hostId;
  assert.deepEqual(first.part().following, []);
  first.ws.save();
  const [refund] = first.ws.state.chats[0].messages;
  const outbox = new FollowingOutbox(memory());
  const cmd = trackCommand(first.part(), { botId: first.botId, chatId: "c1", messageTime: refund.time, text: refund.text, now: NOW });
  assert.equal(await outbox.send(hostId, async () => { throw new Error("offline"); }, cmd), null);
  assert.deepEqual(trackedLabel(null), { text: "Saved here. Tracking starts when the computer is back.", ok: true });
  const again = host(t, first.dir);
  assert.equal(again.part().hostId, hostId);
  const [{ result }] = await outbox.flush(hostId, link(again.ws).call);
  assert.equal(result.status, "applied");
  assert.equal(again.part().following.length, 1);
  assert.deepEqual(trackedLabel(result).ok, true);
});

test("4: Make it a goal reports a waiting link honestly, retries the same link, never makes a second goal", async (t) => {
  const { ws, part, botId } = host(t);
  const [refund] = ws.state.chats[0].messages;
  ws.following.improvementMutate(trackCommand(part(), { botId, chatId: "c1", messageTime: refund.time, text: refund.text, now: NOW }, "k1"));
  const outbox = new FollowingOutbox(memory());
  const net = link(ws);
  const goals = [];
  const createGoal = async () => {
    const goal = ws.board.createGoal({ title: "Refund for order A", category: "finance" }, "owner");
    goals.push(goal.id);
    return goal;
  };
  net.online = false;
  const [row] = part().following;
  const first = await promoteToGoal(part(), row, outbox, { createGoal, call: net.call });
  assert.equal(first.state, "waiting");
  assert.match(first.message, /waits for the computer/);
  const second = await promoteToGoal(part(), row, outbox, { createGoal, call: net.call });
  assert.deepEqual([second.state, second.goalId, goals.length], ["waiting", first.goalId, 1]);
  net.online = true;
  const [{ result }] = await outbox.flush(part().hostId, net.call);
  assert.equal(result.status, "applied");
  assert.equal(part().following[0].goalId, first.goalId);

  // A conflict is reported as not linked, with the goal kept.
  const stale = { ...row };
  const conflict = await promoteToGoal(part(), stale, outbox, { createGoal, call: net.call });
  assert.equal(conflict.state, "failed");
  assert.match(conflict.message, /not linked: This changed on another device/);
  assert.equal(outbox.entries.length, 0);
});

test("words for snooze, source, history and Track this", () => {
  const choices = snoozeChoices(NOW);
  assert.deepEqual(choices.map((c) => c.label), ["Later today", "Tomorrow morning", "Next week"]);
  assert.equal(new Date(choices[2].at).getDay(), 1);
  assert.deepEqual(sourceLabel("chat:c1:3", [{ id: "c1", title: "Orders" }]), { label: "Chat: Orders", chatId: "c1" });
  const ctx = { bots: [{ id: "b1", name: "Nova" }], goals: [{ id: "g1", title: "Refunds" }], now: NOW };
  assert.equal(eventLabel({ at: NOW, kind: "committed", botId: "b1" }, ctx), "Nova committed to follow up");
  assert.equal(eventLabel({ at: NOW, kind: "linked", goalId: "g1" }, ctx), "Linked to Refunds");
  assert.deepEqual(trackedLabel({ version: 1, status: "conflict", reason: "revision", currentRevision: 1 }), { text: "Already in Goals › Following up", ok: true });
  assert.equal(followingError({ version: 1, status: "conflict", reason: "terminal", currentRevision: 2 }), "This follow-up already ended.");
});

test("Track this names a reply by a short subject, not a truncated opening", () => {
  const title = (text) => trackCommand({ hostId: "h1" }, { botId: "b1", chatId: "c1", messageTime: 1, text, now: NOW }, "k").title;
  const reply = "Got it, Acme promised your $84 refund within 5 business days. I'll check back Friday: Acme denied the first claim, so we may need to escalate with the card issuer.";
  assert.equal(title(reply), "Acme promised your $84 refund within 5 business days");
  assert.equal(title("## Summary\n\n**Sure!** The landlord still owes the deposit; follow up after the inspection on Monday morning at the latest."), "The landlord still owes the deposit");
  assert.equal(title("Okay. Following up with the landlord about the broken dishwasher, the leaking tap and the hallway light that has been out since March"), "Following up with the landlord about the broken dishwasher");
  const long = title("Checking whether the replacement part ordered for the upstairs bathroom sink arrived before the plumber visit");
  assert.ok(long.length <= 60 && long.endsWith("…") && !/\s…$/.test(long), long);
  assert.equal(title("Noted:\n- Call the clinic\n  about the bill\n- Pay the rest"), "Call the clinic about the bill");
  assert.equal(title("Got it."), "Follow up on this message");
  assert.equal(title("  \n "), "Follow up on this message");
});

test("Track this sits after Remind me on the desktop and the phone", () => {
  const nothing = () => {};
  const ids = messageMenuGroups({ actions: { reply: nothing, remind: { schedule: nothing }, track: nothing, fork: nothing, copy: nothing } }).map((g) => g.map((i) => i.id));
  assert.deepEqual(ids, [["reply", "remind", "track", "fork"], ["copy"]]);
  const phone = readFileSync(new URL("../../mobile/src/features/chat/messageMenu.ts", import.meta.url), "utf8");
  assert.match(phone, /if \(a\.remind\)[^\n]*\n {2}if \(a\.track\) chat\.push\(\{ id: "track", label: "Track this", run: a\.track \}\);/);
});
