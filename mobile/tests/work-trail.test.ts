// A turn's work as the chat shows it (the approved 1219 design): one plain action beside Ripple
// while the turn runs, the grouped calls and the turn's helpers, workers and background commands as
// rows when it opens, and "Worked for 42s · 2 still running" above the final reply once it ended.
// The plain logic is src/features/chat/workTrail.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Run, Step } from "../src/link/types";
import { foregroundRequests, type ChildWorkRow } from "../src/features/chat/childWork";
import { backgroundWords, liveAction, trailSteps, workCounts, workedLine, workRows, workAlerts } from "../src/features/chat/workTrail";

const T0 = 1_700_000_000_000;
const at = (seconds: number) => T0 + seconds * 1000;
const step = (id: string, seconds: number, more: Partial<Step> = {}): Step => ({ id, name: "read_file", label: "Read " + id, input: JSON.stringify({ path: id + ".ts" }), status: "Done", started: at(seconds), finished: at(seconds + 1), ...more });
const run = (more: Partial<Run> = {}): Run => ({ id: "r1", chatId: "c1", title: "Rotation fix", time: at(0), status: "Working", ...more });
const worker = (id: string, more: Partial<ChildWorkRow> = {}): ChildWorkRow => ({ id, kind: "teammate", label: id, chatId: "c1", runId: "r1", status: "running", started: at(5), steps: 1, ...more });
const build = (more: Partial<Step> = {}) => step("build", 6, { name: "bash", label: "Mobile build", input: JSON.stringify({ command: "npm run build:mobile" }), background: true, status: "Running", finished: undefined, ...more });

test("only a blocking foreground request stops Ripple, not a previous worker's request", () => {
  const turnNeedsResponse = (requests: { id: string; detached?: boolean }[], workers: ChildWorkRow[]) => foregroundRequests(requests, workers).some(request => !request.detached);
  const jobs = [worker("check", { requests: ["confirm"], status: "waiting" })];
  const question = { id: "confirm", title: "Check the build?" };
  assert.deepEqual(foregroundRequests([question, {id:"other"}], jobs), [{...question, detached:true}, {id:"other"}]);
  assert.deepEqual(question, { id: "confirm", title: "Check the build?" }, "display routing never mutates the live request");
  assert.equal(turnNeedsResponse([{ id: "confirm" }], jobs), false);
  assert.equal(turnNeedsResponse([{ id: "confirm" }, { id: "which" }], jobs), true);
  assert.equal(turnNeedsResponse([{ id: "which", detached: true }], jobs), false);
  assert.equal(turnNeedsResponse([{ id: "confirm" }], [{ ...jobs[0], kind: "agent" }]), true);
  assert.equal(workRows(run(), [{ ...jobs[0], kind: "agent" }]).length, 0, "group speakers are foreground");
});

test("when work is hidden only unresolved waits and failures remain, without duplicating a visible decision", () => {
  const rows = workRows(run({steps:[build({status:"Failed"})]}), [
    worker("check", {status:"waiting", requests:["approve"]}), worker("wait", {status:"waiting"}),
    worker("done", {status:"done"}), worker("running"), worker("old", {runId:"r2", status:"failed"}),
  ]);
  assert.deepEqual(workAlerts(rows, new Set(["approve"])).map(row => row.id).sort(), ["build", "wait"]);
  assert.deepEqual(workAlerts(rows, new Set()).map(row => row.id).sort(), ["build", "check", "wait"]);
});

test("the action beside Ripple is the bot's own running call, else what it says it is doing, never a helper's or a background command's", () => {
  const working = run({ steps: [step("a", 1), build(), step("h", 7, { agentId: "glory", status: "Running", finished: undefined })] });
  assert.equal(liveAction(working, { intent: "Testing rotation", tools: true }), "Testing rotation");
  assert.equal(liveAction(working, { tools: true }), "Working");
  const calling = run({ steps: [...working.steps!, step("ChatScreen", 8, { status: "Running", finished: undefined })] });
  assert.match(liveAction(calling, { intent: "Testing rotation", tools: true }), /ChatScreen/);
  assert.equal(liveAction(calling, { intent: "Testing rotation", tools: false }), "Testing rotation", "Tool calls off keeps call names out");
  assert.equal(liveAction(undefined, { tools: true }), "Working", "a stream that came before its run");
});

test("the trail groups the bot's own calls and leaves out helpers', background commands, lookups and the call under way", () => {
  const working = run({ steps: [step("a", 1), step("b", 2), build(), step("h", 3, { agentId: "glory" }), step("now", 9, { status: "Running", finished: undefined })] });
  assert.deepEqual(trailSteps(working, true).map((s) => s.id), ["a", "b"]);
  assert.deepEqual(trailSteps(run({ ...working, status: "Completed" }), false).map((s) => s.id), ["a", "b", "now"], "a finished turn keeps every call");
});

test("helpers, workers and background commands are one row each, nested workers under their parent, with no double counts", () => {
  const turn = run({
    steps: [step("a", 1), build()],
    agents: [
      { id: "glory", name: "Glory", status: "Running", started: at(5) },
      { id: "scout", name: "Scout", status: "Done", started: at(2), finished: at(4) },
    ],
  });
  const workers = [
    worker("glory", { label: "Glory", status: "waiting", gateReason: "person_approval" }),
    worker("pip", { label: "Pip", parentAgentId: "glory", started: at(7) }),
    worker("other", { runId: "r0", label: "Earlier turn" }),
  ];
  const rows = workRows(turn, workers);
  assert.deepEqual(rows.map((r) => [r.kind, r.label, r.status, r.depth]), [
    ["worker", "Glory", "waiting", 0],
    ["worker", "Pip", "running", 1],
    ["helper", "Scout", "done", 0],
    ["command", "npm run build:mobile", "running", 0],
  ]);
  assert.equal(rows[0].detail, "Waiting for your approval");
  assert.deepEqual(workCounts(rows), { running: 2, waiting: 1, failed: 0 }, "a waiting worker is not counted as running");
  assert.deepEqual(workRows(undefined, workers), []);
});

test("a listed worker owns nested helper calls, but a real child worker keeps its own row", () => {
  const helper = { id: "review", name: "Reviewer", started: at(3), status: "Running" as const, parentAgentId: "parent" };
  const turn = run({ agents: [helper], steps: [build({ agentId: "review" })] });
  assert.deepEqual(workRows(turn, [worker("parent")]).map(r => r.id), ["parent"]);
  assert.deepEqual(workRows(turn, [worker("parent"), worker("review", {parentAgentId:"parent"})]).map(r => r.id), ["parent", "review"]);
  assert.deepEqual(workRows(turn, [worker("parent", {runId:"older"})]).map(r => r.id), ["review", "build"]);
});

test("what is outside the trail: N in background while it runs, and Worked for … · N still running once it ended", () => {
  assert.equal(backgroundWords({ running: 2, waiting: 0, failed: 0 }), "2 in background");
  assert.equal(backgroundWords({ running: 0, waiting: 1, failed: 0 }), "");
  const fold = { lead: "Worked 42s", count: "3 steps", failed: "", spoken: "Worked 42 seconds, 3 steps" };
  assert.deepEqual(workedLine(fold, { running: 2, waiting: 0, failed: 0 }), { lead: "Worked for 42s", failed: "", running: "2 still running", waiting: "", spoken: "Worked for 42 seconds, 3 steps, 2 still running" });
  assert.deepEqual(workedLine(fold, { running: 1, waiting: 1, failed: 0 }).waiting, "1 needs you");
  const late = workedLine({ ...fold, failed: "1 failed", spoken: "Worked 42 seconds, 3 steps, 1 failed" }, { running: 0, waiting: 0, failed: 1 });
  assert.equal(late.failed, "2 failed", "a background failure stays with its turn");
  assert.equal(late.spoken, "Worked for 42 seconds, 3 steps, 2 failed", "each failure said once");
  assert.equal(late.running, "");
  assert.equal(workedLine({ lead: "Stopped after 3m 10s", count: "14 steps", failed: "", spoken: "Stopped after 3 minutes 10 seconds, 14 steps" }, { running: 0, waiting: 0, failed: 0 }).lead, "Stopped after 3m 10s");
  assert.equal(workedLine({ lead: "", count: "", failed: "", spoken: "Show work" }, { running: 0, waiting: 0, failed: 0 }).lead, "Show work");
  assert.equal(workedLine({ lead: "Thought for 9s", count: "", failed: "", spoken: "Thought for 9 seconds" }, { running: 0, waiting: 0, failed: 0 }).lead, "Thought for 9s");
});

test("a finished turn's line sits directly above its final reply, not in the reply's footer", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/features/chat/Messages.tsx", import.meta.url), "utf8");
  const row = source.slice(source.indexOf("export const MessageRow"));
  const line = row.indexOf("<WorkStory");
  assert.ok(line > 0, "the reply row draws the line");
  assert.ok(line < row.indexOf("<Reply "), "above the reply");
  assert.ok(line < row.indexOf("<ReplyFooter"), "not under it");
  const footer = source.slice(source.indexOf("function ReplyFooter"), source.indexOf("export const MessageRow"));
  assert.equal(footer.includes("WorkStory"), false);
});
