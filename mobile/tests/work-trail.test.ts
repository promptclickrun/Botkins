// A turn's work as the chat shows it (the approved 1219 design): one plain action above Ripple
// while the turn runs, the grouped calls and the turn's helpers, workers and background commands as
// rows when it opens, and "Completed · 3 actions · 2 still running" above the final reply once it ended.
// The plain logic is src/features/chat/workTrail.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Run, Step } from "../src/link/types";
import { foregroundRequests, type ChildWorkRow } from "../src/features/chat/childWork";
import { backgroundWords, liveCalls, trailSteps, workCounts, workedLine, workRows, workAlerts } from "../src/features/chat/workTrail";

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

test("the calls under way are the bot's own, oldest first: never a helper's, a background command or one that ended", () => {
  const now = { status: "Running" as const, finished: undefined };
  const working = run({ steps: [step("a", 1), build(), step("h", 7, { agentId: "glory", ...now }), step("b", 8, now), step("c", 9, now), step("d", 10, { status: "Failed" })] });
  assert.deepEqual(liveCalls(working).map((s) => s.id), ["b", "c"]);
  assert.deepEqual(liveCalls(undefined), [], "a stream that came before its run");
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

test("what is outside the trail: N in background while it runs, and what outlived the turn once it ended", () => {
  assert.equal(backgroundWords({ running: 2, waiting: 0, failed: 0 }), "2 in background");
  assert.equal(backgroundWords({ running: 0, waiting: 1, failed: 0 }), "");
  const row = (id: string, status: "running" | "waiting" | "done" | "failed") => ({ key: id, kind: "helper" as const, id, label: id, status, depth: 0, started: 0 });
  // "a" is the call that started the first helper: one event, not two.
  const fold = { calls: ["a", "b"], updates: ["Looking."], took: 42_000 };
  assert.deepEqual(workedLine(fold, [row("a", "running"), row("c", "running")]), { lead: "Completed · 4 events · 42s", running: "2 still running", spoken: "Completed, 4 events, 42 seconds, 2 still running" });
  const waits = workedLine(fold, [row("a", "running"), row("c", "waiting")]);
  assert.equal(waits.lead, "Needs attention · 4 events · 42s", "work it started waits on the person");
  assert.match(waits.spoken, /^Needs attention, .*1 needs you$/);
  assert.deepEqual(workedLine(fold, [row("c", "failed")]), { lead: "Completed · 4 events · 42s", running: "", spoken: "Completed, 4 events, 42 seconds" }, "a failure shows in its row");
  assert.equal(workedLine({ ...fold, ending: "stopped" }, [row("c", "waiting")]).lead, "Stopped · 4 events · 42s");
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

test("a command says how it does itself, not how the call that let it go did", () => {
  const run = { id: "r", chatId: "c", time: 1, status: "Completed", finished: 9, steps: [build({ status: "Done", finished: 7 })] } as unknown as Run;
  const row = { id: "build", kind: "command", label: "Mobile build", chatId: "c", runId: "r", status: "running", started: 6, steps: 0, intent: "npm run build:mobile" } as ChildWorkRow;
  const shown = (over: Partial<ChildWorkRow>) => workRows(run, [{ ...row, ...over }]).map((one) => [one.kind, one.id, one.status, one.detail]);
  assert.deepEqual(shown({}), [["command", "build", "running", "npm run build:mobile"]]);
  assert.deepEqual(shown({ status: "failed", finished: 8, detail: "Ended with exit code 1." }), [["command", "build", "failed", "Ended with exit code 1."]]);
});
