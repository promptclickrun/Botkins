// Focused unit & contract tests for Desktop Studio project workspace.
import test from "node:test";
import assert from "node:assert/strict";
import {
  gateReasonLabel,
  projectAttention,
} from "../src/projectWorkspaceLogic.ts";

const NOW = 1_765_000_000_000;
const bot = (id, name, extra = {}) => ({ id, name, role: "Helper", instructions: "", ...extra });
const chat = (id, time, extra = {}) => ({ id, botId: "pip", title: id, time, messages: [], projectId: "p1", ...extra });
const task = (id, status, extra = {}) => ({ id, title: id, body: "", botId: "glory", priority: "normal", status, createdBy: "person", projectId: "p1", createdAt: NOW - 10_000, updatedAt: NOW - 5_000, ...extra });

test("projectAttention matches the Tasks Inbox: only what waits on this person, never bot-reviewed tasks", t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const owner = { kind: "person", id: "owner" };
  const state = {
    bots: [bot("pip", "Pip"), bot("glory", "Glory")],
    chats: [chat("own", NOW - 3000, { projectChat: true }), chat("other", NOW - 1000, { projectId: "p2" })],
    requests: [{ id: "r1", chatId: "own", botId: "pip", title: "Approve deploy", time: NOW - 100 }, { id: "r2", chatId: "other", botId: "pip", title: "Other project" }],
    tasks: [
      task("t-gate", "review", { title: "Ship it", gate: { stageId: "ship", kind: "merged", waitingOn: [owner], since: NOW - 500, reason: "bring_in" } }),
      task("t-bot-review", "review", { title: "Bot reviews this", reviewerBotId: "pip" }),
      task("t-bot-gate", "review", { title: "Waits on a bot", reviewers: [{ kind: "bot", id: "pip" }], gate: { stageId: "review", kind: "reviewers_all", waitingOn: [{ kind: "bot", id: "pip" }], since: NOW - 500 } }),
      task("t-blocked", "blocked", { title: "Fix build", problem: "Missing token" }),
      task("t-mine", "ready", { title: "Write copy", botId: null, assignee: owner }),
      task("t-later", "later", { assignee: owner }),
      task("t-decided", "review", { gate: { kind: "reviewers_all", waitingOn: [owner] }, reviewDecisions: { "person:owner": { decision: "approved" } } }),
      task("t-done", "done", { title: "Shipped" }),
      task("t-other", "blocked", { projectId: "p2" }),
    ],
  };
  const items = projectAttention(state, "p1");
  assert.deepEqual(items.map((i) => [i.id, i.badge, i.tone]), [
    ["req:r1", "Needs you", "warning"],
    ["review:t-gate", "Review", "warning"],
    ["blocked:t-blocked", "Blocked", "negative"],
    ["assigned:t-mine", "Assigned to you", "warning"],
  ]);
  assert.match(items[1].subtitle, /Ready to bring in/);
  assert.doesNotMatch(items.map((i) => i.subtitle).join(" "), /bring_in|setup/);
  // A team member sees only what waits on them.
  const member = { ...state, team: { me: { memberId: "m1", role: { perms: { today: ["view"] } } } } };
  assert.deepEqual(projectAttention(member, "p1").map((i) => i.id), []);
  t.mock.timers.setTime(new Date(NOW).setHours(24, 0, 0, 0));
  assert.deepEqual(projectAttention(state, "p1"), []);
});

test("gateReasonLabel turns gate codes into words", () => {
  assert.equal(gateReasonLabel({ reason: "bring_in", kind: "merged" }), "Ready to bring in");
  assert.equal(gateReasonLabel({ reason: "setup", kind: "person_approval" }), "Worktree setup needs approval");
  assert.equal(gateReasonLabel({ kind: "person_approval" }), "Waiting for approval");
  assert.equal(gateReasonLabel(undefined), "");
});

