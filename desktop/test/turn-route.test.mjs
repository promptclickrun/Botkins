// A turn's route: the words of its handoff dividers, its tag and its inspector rows
// (src/shared/modelRouter.ts), which the computer and the phone both draw.
import test from "node:test";
import assert from "node:assert/strict";
import { handoffLine, routeRows, turnTag } from "../src/shared/modelRouter.ts";

const name = (id) => ({ "small-1": "Small", "big-1": "Big", "mid-1": "Mid" })[id] ?? id;
const run = {
  id: "r1",
  time: 1000,
  finished: 9000,
  status: "Completed",
  model: { model: "mid-1", reasoningEffort: "medium" },
  mode: "plan",
  router: { level: "balanced", pattern: "cascade" },
  route: [
    { id: "draft-2", kind: "draft", model: "small-1", started: 1500, finished: 3000, status: "done", agentId: "sub-a", input: 900, output: 100 },
    { id: "decision-1", kind: "decision", model: "dec", started: 1000, finished: 1400, status: "done", pattern: "cascade", reason: "needs-frontier" },
    { id: "judge-3", kind: "judge", started: 3000, finished: 3200, status: "rejected", p: 0.412 },
    { id: "escalate-4", kind: "escalate", model: "big-1", started: 3200, status: "failed", finished: 6000 },
    { id: "failover-5", kind: "failover", from: "Big", to: "Other", reason: "quota", started: 6100, finished: 6100, status: "done" },
  ],
};

test("each handoff reads as what happened, live and after", () => {
  assert.equal(handoffLine({ id: "a", kind: "draft", model: "small-1", started: 0, status: "running" }, name), "Small is drafting");
  assert.equal(handoffLine(run.route[0], name), "Small drafted");
  assert.equal(handoffLine(run.route[1], name), "Router chose Cascade · needs a frontier model");
  assert.equal(handoffLine(run.route[2], name), "Draft judged not enough (0.41)");
  assert.equal(handoffLine(run.route[3], name), "Big couldn't take over");
  assert.equal(handoffLine(run.route[4], name), "Big reached its usage limit, so Other took over");
  assert.equal(handoffLine({ id: "d", kind: "decision", started: 0, status: "skipped", reason: "no-decision-model" }), "Router stayed on the chat's model · no Decision model");
});

test("the tag names the model, the mode, the router and any failover; nothing when nothing is known", () => {
  assert.equal(turnTag(run, name), "Mid · Plan · Router Balanced · Cascade · Failover");
  assert.equal(turnTag({ id: "x", time: 0, status: "Completed", model: { model: "mid-1" } }, name), "Mid");
  assert.equal(turnTag({ id: "x", time: 0, status: "Completed" }), "");
});

test("the inspector lists handoffs in the order they started, then the reply, with only measured times and tokens", () => {
  const rows = routeRows(run, name);
  assert.deepEqual(rows.map((r) => r.kind), ["decision", "draft", "judge", "escalate", "failover", "reply"]);
  assert.equal(rows[1].tokens, 1000);
  assert.equal(rows[1].agentId, "sub-a");
  assert.equal(rows[0].tokens, undefined, "no tokens are made up when none were reported");
  const reply = rows.at(-1);
  assert.equal(reply.model, "mid-1");
  assert.equal(reply.ms, 9000 - 6100, "the reply's time runs from the last handoff to the turn's end");
  // While the turn runs, the reply has no time yet.
  const live = routeRows({ ...run, status: "Working", finished: undefined }, name).at(-1);
  assert.equal(live.status, "running");
  assert.equal(live.ms, undefined);
});
