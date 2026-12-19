// Goals > Following up through the real workspace, Link and team rules. Synthetic data only.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { deviceCall } from "../desktop/device-call.mjs";
import { CAPABILITIES, linkCapabilities } from "../desktop/runtime.mjs";
import { remoteArgs, REMOTE_METHODS } from "../desktop/link/methods.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
import { authorize, defaultTeam, filterParts, TEAM_METHODS } from "../desktop/link/team.mjs";
import { due } from "../desktop/improvement/follow-up.mjs";
import { FOLLOWING_METHODS } from "../desktop/improvement/following.mjs";

const client = async () => ({
  createSession: async () => ({ on: () => () => {}, disconnect: async () => {}, abort: async () => {}, send: async () => "m1" }),
  resumeSession: async () => ({ on: () => () => {}, disconnect: async () => {}, abort: async () => {}, send: async () => "m1" }),
  deleteSession: async () => {},
});
function open(t, dir) {
  const ws = new Workspace(dir, client, () => {}, { following: { enabled: true } });
  t.after(() => {
    ws.feedUpkeep?.stop();
    ws.nodeHost?.close();
    ws.hostDispatch?.close();
  });
  return ws;
}
const handlersOf = (ws) => ({
  improvementRead: (input) => ws.following.read(input),
  improvementMutate: (input) => ws.following.mutate(input, { authorizedGoalIds: ws.ownerGoalIds(input) }),
});
const alice = { kind: "member", memberId: "member-alice", name: "Alice" };

test("owner-only Link surface: methods, arguments, team policy, capability and device refusals", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "following-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = open(t, dir);
  for (const name of FOLLOWING_METHODS) {
    assert.equal(REMOTE_METHODS.has(name), true, name);
    assert.equal(TEAM_METHODS[name], "owner", name);
    assert.ok(authorize(alice, defaultTeam(), name, [{ version: 1 }]), name + " refuses a member");
    assert.throws(() => remoteArgs(name, []), /Update Botkins/);
    assert.throws(() => remoteArgs(name, [{ version: 2 }]), /Update Botkins/);
    assert.throws(() => remoteArgs(name, [{ version: 1 }, "member-alice"]), /Update Botkins/);
  }
  // The capability is told only when both calls travel.
  assert.equal(linkCapabilities(new Set(["improvementRead"])).includes("continuous-improvement-v1"), false);
  const cap = linkCapabilities(REMOTE_METHODS).includes("continuous-improvement-v1");
  assert.equal(cap, CAPABILITIES.includes("continuous-improvement-v1"));
  assert.equal(cap, process.env.BOTKINS_ENABLE_FOLLOWING === "1", "off until integration enables it");

  const call = deviceCall({ workspace: ws, handlers: handlersOf(ws), folders: null });
  const hostId = ws.following.part().hostId;
  const botId = ws.state.bots[0].id;
  const track = { version: 1, hostId, idempotencyKey: "k1", expectedRevision: 0, type: "track", botId, sourceId: "chat:c1:1", title: "Refund A", next: "Check the statement", nextCheckAt: Date.now() + 60_000 };
  await assert.rejects(call("improvementMutate", [track], { principal: alice }), /private to the owner/);
  await assert.rejects(call("improvementMutate", [track], { principal: { kind: "owner" }, gadget: true }), /private to the owner/);
  await assert.rejects(call("improvementMutate", [track], { principal: { kind: "owner" }, browser: true }), /private to the owner/);
  const receipt = await call("improvementMutate", [track], { principal: { kind: "owner" } });
  assert.equal(receipt.status, "applied");
  assert.equal(ws.following.part().following.length, 1);
});

test("shared goal privacy, promotion with one watch, restart and no duplicate reminder", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "following-goal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = open(t, dir);
  const call = deviceCall({ workspace: ws, handlers: handlersOf(ws), folders: null });
  const owner = { principal: { kind: "owner" } };
  const hostId = ws.following.part().hostId;
  const botId = ws.state.bots[0].id;
  const nextCheckAt = Date.now() + 60_000;
  const track = (key) => ({ version: 1, hostId, idempotencyKey: key, expectedRevision: 0, type: "track", botId, sourceId: "chat:c1:7", title: "Refund for order B", next: "Check for the refund", nextCheckAt });
  // The desktop and a phone each send Track this on the same message: one row.
  const desk = await call("improvementMutate", [track("desk")], owner);
  const phone = await call("improvementMutate", [track("phone")], owner);
  assert.equal(phone.targetId, desk.targetId);

  // Promotion: the existing board makes the goal, then the same row links to it.
  const goal = ws.board.createGoal({ title: "Refund for order B", category: "finance" }, "owner");
  const [row] = ws.following.part().following;
  const linked = await call("improvementMutate", [{ version: 1, hostId, idempotencyKey: "link", expectedRevision: row.revision, type: "linkGoal", matterId: row.matterId, goalId: goal.id }], owner);
  assert.equal(linked.status, "applied");
  assert.equal(ws.following.part().following[0].goalId, goal.id);
  // A goal the owner cannot open is refused.
  const refused = await call("improvementMutate", [{ version: 1, hostId, idempotencyKey: "bad", expectedRevision: linked.revision, type: "linkGoal", matterId: row.matterId, goalId: "no-such-goal" }], owner);
  assert.equal(refused.status, "not-found");

  // The goal carries nothing of the matter; a member's parts carry no Following up at all.
  const goalItem = ws.snapshot().board.find((i) => i.id === goal.id);
  const text = JSON.stringify(goalItem);
  for (const secret of [row.matterId, "chat:c1:7", "Check for the refund", "projection"]) assert.equal(text.includes(secret), false, secret);
  const parts = baseParts(ws.snapshot(), {});
  assert.equal(parts.improvement.following.length, 1);
  assert.equal(filterParts(parts, { kind: "owner" }).improvement.following.length, 1);
  assert.equal("improvement" in filterParts(parts, alice, defaultTeam()), false);

  // Restart: same rows, same identity and the one scheduled check.
  const again = open(t, dir);
  assert.deepEqual(again.following.part(), ws.following.part());
  assert.equal(due(again.following.state.matters, nextCheckAt).length, 1);
  // A late exact replay from the phone changes nothing.
  assert.deepEqual(again.following.mutate(track("phone")), phone);
  assert.equal(again.following.state.matters.length, 1);
});
