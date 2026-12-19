// The shared Goals > Following up logic both clients use, against the real host store. Synthetic data only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Following } from "../desktop/improvement/following.mjs";
import { due } from "../desktop/improvement/follow-up.mjs";
import {
  eventLabel, FollowingOutbox, followingCommand, followingError, followingView, snoozeChoices, sourceLabel, stateLabel, trackCommand, whenLabel,
} from "../src/shared/following.ts";
import { messageMenuGroups } from "../src/messageMenu.ts";

const bots = [{ id: "b1", name: "Nova" }, { id: "b2", name: "Orbit" }];
const NOW = new Date(2026, 11, 19, 15, 0).getTime();
function host() {
  let n = 0;
  return new Following({ state: { bots: bots.map(({ id }) => ({ id })) } }, { enabled: true, file: null, now: () => NOW, newId: () => "x" + ++n });
}

test("rows say what, who, next and when, soonest first, with check pending never shown as resolved", () => {
  const f = host();
  const part = () => f.part();
  f.mutate(trackCommand({ version: 1, hostId: f.state.hostId, following: [] }, { botId: "b2", chatId: "c1", messageId: "1", text: "  Refund\nfor order A  ", now: NOW }, "k1"));
  f.mutate({ version: 1, hostId: f.state.hostId, idempotencyKey: "k2", expectedRevision: 0, type: "track", botId: "b1", sourceId: "chat:c2:9", title: "Repair quote", next: "Ask for the quote", nextCheckAt: NOW + 3_600_000 });
  const rows = followingView(part(), { bots, now: NOW });
  assert.deepEqual(rows.map((r) => [r.what, r.who, r.next]), [["Repair quote", "Nova", "Ask for the quote"], ["Refund for order A", "Orbit", "Check back on this"]]);
  assert.match(rows[0].when, /^Today /);
  assert.match(rows[1].when, /^Tomorrow /);
  assert.equal(whenLabel(NOW - 1, NOW), "Due now");
  assert.deepEqual(stateLabel({ state: "waiting", checkPending: true }), { label: "Check pending", tone: "warning" });
  assert.deepEqual(stateLabel({ state: "snoozed", checkPending: false }), { label: "Snoozed", tone: "neutral" });
  // The same rows for the same part: what the phone and the desktop both draw.
  assert.deepEqual(followingView(JSON.parse(JSON.stringify(part())), { bots, now: NOW }), rows);
  assert.deepEqual(followingView(undefined, { bots, now: NOW }), []);
  assert.deepEqual(followingView({ ...part(), version: 2 }, { bots, now: NOW }), []);
});

test("offline replay: a handled row is gone at once, sent again with its key, applied once", async () => {
  const f = host();
  const base = { version: 1, hostId: f.state.hostId, following: [] };
  f.mutate(trackCommand(base, { botId: "b1", chatId: "c1", messageId: "1", text: "Refund A", now: NOW }, "k1"));
  const part = f.part();
  const outbox = new FollowingOutbox();
  let online = false;
  let sent = 0;
  const call = async (cmd) => {
    if (!online) throw new Error("offline");
    sent++;
    return f.mutate(JSON.parse(JSON.stringify(cmd)));
  };
  const cmd = followingCommand(part, part.following[0], { type: "handle" });
  assert.equal(await outbox.send(call, cmd), null);
  assert.deepEqual(followingView(part, { bots, now: NOW, hidden: outbox.hidden() }), []);
  online = true;
  const [first] = await outbox.flush(call);
  assert.equal(first.status, "applied");
  assert.equal(outbox.pending.size, 0);
  // The connection dropped after the computer applied it: the same command again is the old receipt.
  assert.deepEqual(await call(cmd), first);
  assert.equal(sent, 2);
  assert.deepEqual(f.part().following, []);
  assert.deepEqual(due(f.state.matters, NOW + 10 * 86_400_000), []);
  // A refused change is not retried for ever.
  const stuck = new FollowingOutbox();
  const failing = async () => { throw new Error("offline"); };
  await stuck.send(failing, followingCommand(part, part.following[0], { type: "stop" }, "s1"));
  await stuck.flush(failing);
  await stuck.flush(failing);
  assert.equal(stuck.pending.size, 0);
});

test("Track this from two devices and a stale edit: one row, one check, plain words for the conflict", () => {
  const f = host();
  const base = { version: 1, hostId: f.state.hostId, following: [] };
  const input = { botId: "b1", chatId: "c1", messageId: "42", text: "Follow up until the refund arrives", now: NOW };
  const desk = f.mutate(trackCommand(base, input));
  const phone = f.mutate(trackCommand(base, input));
  assert.equal(desk.targetId, phone.targetId);
  const [row] = f.part().following;
  assert.equal(f.mutate(followingCommand(f.part(), row, { type: "snooze", nextCheckAt: snoozeChoices(NOW)[1].at })).status, "applied");
  const stale = f.mutate(followingCommand(f.part(), row, { type: "handle" }));
  assert.equal(followingError(stale), "This changed on another device. Look again and retry.");
  assert.equal(due(f.state.matters, NOW + 7 * 86_400_000).length, 1);
});

test("snooze choices, source and history lines", () => {
  const choices = snoozeChoices(NOW);
  assert.deepEqual(choices.map((c) => c.label), ["Later today", "Tomorrow morning", "Next week"]);
  assert.ok(choices.every((c) => c.at > NOW));
  assert.equal(new Date(choices[2].at).getDay(), 1);
  assert.deepEqual(sourceLabel("chat:c1:3", [{ id: "c1", title: "Orders" }]), { label: "Chat: Orders", chatId: "c1" });
  assert.deepEqual(sourceLabel("mail:x", []), { label: "From mail" });
  const ctx = { bots, goals: [{ id: "g1", title: "Refunds" }], now: NOW };
  assert.equal(eventLabel({ at: NOW, kind: "tracked", botId: "b1" }, ctx), "You asked Nova to track this");
  assert.equal(eventLabel({ at: NOW, kind: "committed", botId: "b2" }, ctx), "Orbit committed to follow up");
  assert.equal(eventLabel({ at: NOW, kind: "linked", goalId: "g1" }, ctx), "Linked to Refunds");
});

test("Track this sits after Remind me on the desktop and the phone", () => {
  const nothing = () => {};
  const ids = messageMenuGroups({ actions: { reply: nothing, remind: { schedule: nothing }, track: nothing, fork: nothing, copy: nothing } }).map((g) => g.map((i) => i.id));
  assert.deepEqual(ids, [["reply", "remind", "track", "fork"], ["copy"]]);
  assert.equal(messageMenuGroups({ actions: { copy: nothing } }).flat().some((i) => i.id === "track"), false);
  const phone = readFileSync(new URL("../../mobile/src/features/chat/messageMenu.ts", import.meta.url), "utf8");
  assert.match(phone, /if \(a\.remind\)[^\n]*\n {2}if \(a\.track\) chat\.push\(\{ id: "track", label: "Track this", run: a\.track \}\);/);
});
