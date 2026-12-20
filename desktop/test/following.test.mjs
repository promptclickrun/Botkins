// Goals > Following up on the one private matter store (ws.matters), through a real Workspace.
// Synthetic data only. Covers review blockers 1, 2 and 5 of c2b07432.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { mutationResult, readResult } from "../desktop/improvement/contract.mjs";
import { MATTERS_FIELD } from "../desktop/improvement/matters.mjs";
import { followingPart, followingTools, messageSource } from "../desktop/improvement/following.mjs";

const client = async () => ({
  createSession: async () => ({ on: () => () => {}, disconnect: async () => {}, abort: async () => {}, send: async () => "m1" }),
  resumeSession: async () => ({ on: () => () => {}, disconnect: async () => {}, abort: async () => {}, send: async () => "m1" }),
  deleteSession: async () => {},
});
function open(t, dir, enabled = true) {
  const ws = new Workspace(dir, client, () => {}, { following: { enabled } });
  t.after(() => {
    ws.feedUpkeep?.stop();
    ws.nodeHost?.close();
    ws.hostDispatch?.close();
  });
  return ws;
}
const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "following-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const T0 = 1_797_000_000_000;
/** An owner-only chat with a user message and the bot's reply from run r1. */
function seedChat(ws, id = "c1") {
  const botId = ws.state.bots[0].id;
  const chat = { id, botId, title: "Orders", time: T0, established: true, messages: [
    { role: "user", text: "Where is my refund for order A?", runId: "r1", time: T0 + 1 },
    { role: "assistant", text: "Issued. I'll follow up until it arrives.", runId: "r1", time: T0 + 2 },
    { role: "assistant", text: "Automatic note", automatic: true, time: T0 + 3 },
  ] };
  ws.state.chats.unshift(chat);
  return { chat, botId };
}
const part = (ws) => followingPart(ws, ws.followingOn);
const track = (ws, chat, botId, message, key, fields = {}) => ({
  version: 1, hostId: ws.matters.hostId, idempotencyKey: key, expectedRevision: 0, type: "track", botId,
  sourceId: messageSource(chat.id, message), title: "Refund for order A", next: "Check the card statement", nextCheckAt: T0 + 86_400_000, ...fields,
});
const edit = (ws, type, row, key, fields = {}) => ({
  version: 1, hostId: ws.matters.hostId, idempotencyKey: key, expectedRevision: row.revision, type, matterId: row.matterId, ...fields,
});
/** The agent tool exactly as a turn would hold it. */
function tool(ws, chat, botId, runId = "r1") {
  ws.active ??= new Map();
  if (!ws.active.has(chat.id)) ws.active.set(chat.id, {});
  const task = ws.active.get(chat.id);
  const [commit] = followingTools(ws, { id: botId }, chat, { id: runId }, task, () => ws.followingOn);
  return commit && ((args) => JSON.parse(commit.handler(args)));
}

test("1: Track this and agent commitments share ws.matters: one host, one row, one job, one due queue", (t) => {
  const dir = tmp(t);
  writeFileSync(join(dir, "following.json"), "{not json"); // A leftover second store is never read.
  const ws = open(t, dir);
  const { chat, botId } = seedChat(ws);
  const commit = tool(ws, chat, botId);
  const first = commit({ title: "Refund for order A", next: "Check for the refund", nextCheckAt: new Date(T0 + 3_600_000).toISOString(), eventKey: "refund:order-a" });
  assert.equal(first.created, true);
  // A second, unrelated commitment in the same chat is its own row, never silently merged.
  const other = commit({ title: "Return label", next: "Check the return", nextCheckAt: new Date(T0 + 7_200_000).toISOString(), eventKey: "return:order-b" });
  assert.equal(other.created, true);
  assert.notEqual(other.matterId, first.matterId);
  // The same event again (another wording, another turn) reuses the row.
  const again = tool(ws, chat, botId, "r2")({ title: "Refund A (copy)", next: "Check", nextCheckAt: new Date(T0 + 1).toISOString(), eventKey: "Refund:Order-A" });
  assert.deepEqual([again.created, again.matterId], [false, first.matterId]);

  // Track this on the user's message is a separate event: one more row, on the same store.
  const userTrack = ws.following.improvementMutate(track(ws, chat, botId, chat.messages[0], "k-user"));
  assert.equal(mutationResult.safeParse(userTrack).success, true);
  assert.equal(userTrack.status, "applied");
  // Track this on the agent's committed reply is the commitment itself, from two devices: no second row.
  const reply = chat.messages[1];
  for (const key of ["k-desk", "k-phone"]) {
    const res = ws.following.improvementMutate(track(ws, chat, botId, reply, key));
    assert.deepEqual([res.status, res.reason], ["conflict", "revision"]);
  }
  const rows = part(ws).following;
  assert.equal(rows.length, 3);
  assert.equal(part(ws).hostId, ws.matters.hostId);
  assert.deepEqual(new Set(ws.matters.due(T0 + 10 * 86_400_000).map((m) => m.matterId)), new Set(rows.map((r) => r.matterId)));
  assert.equal(new Set(ws.matters.matters.map((m) => m.job.jobId)).size, 3);
  assert.equal(ws.following.part, undefined, "no second store object");

  // Handled and snoozed change the canonical due queue; detail shows replies and lifecycle.
  const refund = rows.find((r) => r.matterId === first.matterId);
  assert.equal(ws.following.improvementMutate(edit(ws, "snooze", refund, "k-snooze", { nextCheckAt: T0 + 5 * 86_400_000 })).status, "applied");
  const user = rows.find((r) => r.matterId === userTrack.targetId);
  assert.equal(ws.following.improvementMutate(edit(ws, "handle", user, "k-handle")).status, "applied");
  assert.deepEqual(ws.matters.due(T0 + 4 * 86_400_000).map((m) => m.matterId), [other.matterId]);
  const detail = ws.following.improvementRead({ version: 1, hostId: ws.matters.hostId, type: "matter", matterId: first.matterId });
  assert.equal(readResult.safeParse(detail).success, true);
  assert.deepEqual(detail.events.map((e) => e.kind), ["committed", "snoozed"]);
  assert.deepEqual(detail.history, []);
  ws.save();

  // Restart: same host, rows, lifecycle and due queue.
  const back = open(t, dir);
  assert.equal(back.matters.hostId, ws.matters.hostId);
  assert.deepEqual(part(back), part(ws));
  assert.deepEqual(back.matters.due(T0 + 4 * 86_400_000).map((m) => m.matterId), [other.matterId]);
  assert.equal(back.matters.due(T0 + 6 * 86_400_000).length, 2);
  assert.deepEqual(back.matters.events(user.matterId).map((e) => e.kind), ["tracked", "handled"]);
  // A late exact replay changes nothing; the agent cannot restart what the person handled.
  assert.equal(back.following.improvementMutate(track(back, chat, botId, chat.messages[0], "k-user")).targetId, userTrack.targetId);
  assert.equal(back.matters.matters.length, 3);
});

test("Track this checks the message, chat and bot on the host; refusals write nothing", (t) => {
  const ws = open(t, tmp(t));
  const { chat, botId } = seedChat(ws);
  const before = structuredClone(ws.matters.persisted());
  const refused = [
    track(ws, chat, botId, { time: T0 + 99 }, "no-such-message"),
    track(ws, chat, botId, chat.messages[2], "automatic"),
    track(ws, chat, "someone-else", chat.messages[0], "wrong-bot"),
    { ...track(ws, chat, botId, chat.messages[0], "bad-source"), sourceId: "chat:" + chat.id },
  ];
  for (const cmd of refused) assert.equal(ws.following.improvementMutate(cmd).status, "not-found", cmd.idempotencyKey);
  const malformed = track(ws, chat, botId, chat.messages[0], "invalid", { nextCheckAt: -1 });
  assert.equal(ws.following.improvementMutate(malformed).status, "invalid");
  assert.deepEqual(ws.matters.persisted(), before, "a rejected request must not record a private source");
  ws.peopleOf = () => ({ invited: ["member-alice"] });
  assert.equal(ws.following.improvementMutate(track(ws, chat, botId, chat.messages[0], "shared")).status, "not-found");
  assert.equal(ws.following.improvementMutate({ ...track(ws, chat, botId, chat.messages[0], "other-host"), hostId: "host-elsewhere" }).status, "wrong-host");
  assert.deepEqual(structuredClone(ws.matters.persisted()), before);
});

test("2: a granted follow_up_commit is re-checked when it runs: invited member, unknown audience, revoked bot, off", (t) => {
  const ws = open(t, tmp(t));
  const { chat, botId } = seedChat(ws);
  const args = { title: "Refund", next: "Check", nextCheckAt: new Date(T0 + 60_000).toISOString(), eventKey: "refund:x" };
  const untouched = () => structuredClone(ws.matters.persisted());
  const before = untouched();

  const invited = tool(ws, chat, botId);
  ws.peopleOf = () => ({ invited: ["member-alice"] });
  assert.equal(tool(ws, chat, botId), undefined, "not offered once shared");
  assert.throws(() => invited(args), /only for the owner's own private chat/);

  ws.peopleOf = () => { throw new Error("team service down"); };
  assert.throws(() => invited(args), /only for the owner's own private chat/);
  delete ws.peopleOf;

  const granted = tool(ws, chat, botId);
  const bot = ws.state.bots.find((b) => b.id === botId);
  bot.createdBy = "member-alice";
  assert.throws(() => granted(args), /only for the owner's own private chat/);
  delete bot.createdBy;

  const flag = tool(ws, chat, botId);
  ws.followingOn = false;
  assert.throws(() => flag(args), /only for the owner's own private chat/);
  ws.followingOn = true;

  const gone = tool(ws, chat, botId);
  ws.state.chats = ws.state.chats.filter((c) => c.id !== chat.id);
  assert.throws(() => gone(args), /only for the owner's own private chat/);
  assert.deepEqual(untouched(), before, "no source, identity, watch or receipt on any refusal");
  assert.equal(followingTools(ws, { id: botId }, { id: "group", botId, messages: [], createdBy: "member-alice" }, { id: "r" }, {}, () => true).length, 0);
});

test("5: Following up keeps no second store; off ignores everything, on pins the host ID before the first row", (t) => {
  const dir = tmp(t);
  writeFileSync(join(dir, "following.json"), "{not json");
  const off = open(t, dir, false);
  assert.equal(part(off), undefined);
  assert.equal(off.following.improvementMutate({ version: 1 }).status, "unsupported");
  assert.equal(off.following.improvementRead({ version: 1 }).status, "unsupported");
  off.save();
  assert.equal(MATTERS_FIELD in off.matters.persisted(), false, "off: nothing new is saved");

  const on = open(t, dir, true);
  const hostId = on.matters.hostId;
  assert.deepEqual(part(on), { version: 1, hostId, following: [] });
  on.save();
  assert.equal(open(t, dir, true).matters.hostId, hostId, "same host after a restart with no rows yet");
});
