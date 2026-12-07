// A turn's route: the words of its handoff dividers, its tag and its inspector rows
// (src/shared/modelRouter.ts), which the computer and the phone both draw.
import test from "node:test";
import assert from "node:assert/strict";
import { handoffLine, handoffSlot, routeRows, turnTag } from "../src/shared/modelRouter.ts";
import { closeRoute } from "../desktop/canvas.mjs";
import { finishStep, settled } from "../desktop/router.mjs";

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

test("the decision divider names the model the turn runs on, never just 'the chat's model'", () => {
  const single = { id: "d1", kind: "decision", model: "dec", started: 0, finished: 1, status: "done", pattern: "single", reason: "parent-fits", chose: "mid-1", choseEffort: "medium" };
  assert.equal(handoffLine(single, name), "Router picked Mid (medium) · Single · no handoff needed");
  assert.equal(handoffLine({ ...single, pattern: "cascade", reason: "needs-frontier", choseEffort: undefined }, name), "Router picked Mid · Cascade · needs a frontier model");
  assert.equal(handoffLine({ ...single, status: "skipped", reason: "no-scores" }, name), "Router stayed on Mid (medium) · no scores from the Decision model");
  // A turn saved before the pick was recorded still reads.
  assert.equal(handoffLine({ ...single, chose: undefined, choseEffort: undefined }, name), "Router chose Single · no handoff needed");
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

test("a handoff the turn's end cut off reads as stopped, never as running", () => {
  const cut = { id: "r", time: 0, status: "Interrupted", route: [{ id: "draft-1", kind: "draft", model: "small-1", started: 5, status: "running" }] };
  // On a restart Botkins doesn't know when the turn stopped: no end is made up.
  const restarted = structuredClone(cut);
  closeRoute(restarted, undefined);
  assert.deepEqual([restarted.route[0].status, restarted.route[0].finished], ["stopped", undefined]);
  assert.equal(routeRows(restarted, name)[0].ms, undefined);
  closeRoute(cut, 50);
  assert.deepEqual([cut.route[0].status, cut.route[0].finished], ["stopped", 50]);
  assert.equal(handoffLine(cut.route[0], name), "Small was stopped");
});

test("a turn routed before handoffs were recorded keeps its workers in the tag and the inspector", () => {
  const old = { id: "o", time: 0, finished: 10, status: "Completed", model: { model: "mid-1" }, router: { level: "balanced", pattern: "cascade", workers: [{ model: "small-1", role: "draft", ok: false }, { model: "big-1", role: "escalate", reasoningEffort: "high" }] } };
  assert.equal(turnTag(old, name), "Mid · Router Balanced · Cascade · Small → Big");
  const rows = routeRows(old, name);
  assert.deepEqual(rows.map((r) => [r.kind, r.model, r.status]), [["draft", "small-1", "failed"], ["escalate", "big-1", "done"], ["reply", "mid-1", "done"]]);
  assert.equal(rows[1].effort, "high");
  assert.equal(rows[0].ms, undefined, "no times are made up for an older turn");
  assert.equal(rows.at(-1).ms, undefined, "nor for its reply: the workers' share of the turn isn't known");
});

test("a handoff goes before the work it started at the same moment, and after what came before it", () => {
  const events = [{ at: 1 }, { at: 5 }, { at: 9 }];
  assert.equal(handoffSlot(events, 5), 1);
  assert.equal(handoffSlot(events, 6), 2);
  assert.equal(handoffSlot(events, 10), 3);
  // Two handoffs at the same moment keep the order they were recorded in.
  const placed = [{ at: 1 }, { at: 5 }];
  for (const id of ["a", "b"]) placed.splice(handoffSlot(placed, 5), 0, { at: 5, kind: "handoff", id });
  assert.deepEqual(placed.map((e) => e.id ?? e.at), [1, "a", "b", 5]);
});

test("a worker's handoff ends as its subagent did: a stopped worker is stopped, not failed", () => {
  assert.equal(settled({ status: "Done" }), "done");
  assert.equal(settled({ status: "Stopped" }), "stopped");
  assert.equal(settled({ status: "Failed" }), "failed");
  assert.equal(settled(null), "failed");
});

test("only a completed turn's reply has a time", () => {
  const base = { id: "r", time: 0, finished: 10, model: { model: "mid-1" }, route: [{ id: "d", kind: "decision", started: 0, finished: 2, status: "done" }] };
  assert.equal(routeRows({ ...base, status: "Completed" }).at(-1).ms, 8);
  assert.equal(routeRows({ ...base, status: "Interrupted" }).at(-1).ms, undefined);
});

test("a worker's or judge's result that comes after the step was closed changes nothing on it", () => {
  const worker = { id: "draft-1", kind: "draft", started: 1, status: "running" };
  const judge = { id: "judge-2", kind: "judge", started: 2, status: "running" };
  const run = { route: [worker, judge] };
  closeRoute(run, 9);
  const before = structuredClone(run.route);
  assert.equal(finishStep(worker, { status: "done", agentId: "sub-1", input: 50, output: 5 }), false);
  assert.equal(finishStep(judge, { status: "accepted", p: 0.9, input: 10 }), false);
  assert.deepEqual(run.route, before);
  const open = { id: "x", kind: "draft", started: 1, status: "running" };
  assert.equal(finishStep(open, { status: "done", agentId: "sub-2" }), true);
  assert.equal(open.agentId, "sub-2");
  assert.ok(open.finished >= 1);
});

test("a completed turn whose last handoff has no known end shows no reply time", () => {
  const recovered = { id: "r", time: 0, finished: 10_000_000, status: "Completed", model: { model: "mid-1" }, route: [{ id: "d", kind: "draft", started: 5, status: "stopped" }] };
  assert.equal(routeRows(recovered).at(-1).ms, undefined);
});
