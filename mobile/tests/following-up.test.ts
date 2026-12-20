// Goals > Following up on the phone: the computer's shared rows and its owner-only part. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import { followingView, trackCommand } from "../../desktop/src/shared/following";
import type { FollowingPart } from "../../desktop/src/shared/improvement";
import { filterParts, defaultTeam, TEAM_METHODS } from "../link-host/team.mjs";
import { REMOTE_METHODS } from "../link-host/methods.mjs";

const NOW = new Date(2026, 11, 19, 15, 0).getTime();
const part: FollowingPart = {
  version: 1, hostId: "h-1",
  following: [{ matterId: "m1", revision: 2, botId: "b1", title: "Refund A", next: "Check the statement", nextCheckAt: NOW + 3_600_000, state: "waiting", checkPending: false, projectionId: "p1", goalId: "g1" }],
};

test("the phone draws the same row the computer does", () => {
  const [row] = followingView(part, { bots: [{ id: "b1", name: "Nova" }], goals: [{ id: "g1", title: "Refunds" }], now: NOW });
  assert.deepEqual([row.what, row.who, row.next, row.state, row.goalTitle], ["Refund A", "Nova", "Check the statement", "Waiting", "Refunds"]);
  assert.deepEqual(followingView(part, { bots: [], now: NOW, hidden: new Set(["m1"]) }), []);
  const cmd = trackCommand(part, { botId: "b1", chatId: "c1", messageTime: 5, text: "x".repeat(200), now: NOW }, "k1");
  assert.equal(cmd.type, "track");
  assert.equal(cmd.type === "track" && cmd.title.length, 80);
  assert.equal(cmd.type === "track" && cmd.sourceId, "chat:c1:5");
});

test("a member's parts never carry Following up, even beside a shared goal", () => {
  const parts = { board: [{ id: "g1", kind: "goal", title: "Refunds" }], improvement: part };
  assert.equal("improvement" in filterParts(parts, { kind: "member", memberId: "member-alice", name: "Alice" }, defaultTeam()), false);
  assert.deepEqual(filterParts(parts, { kind: "owner" }).improvement, part);
  assert.equal(REMOTE_METHODS.has("improvementMutate"), true);
  assert.equal(TEAM_METHODS.improvementMutate, "owner");
});
