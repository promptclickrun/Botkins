// What each worker, task and background command says it is, the same on the computer and the phone,
// and what the pill under the face counts (src/shared/childWork.ts).
import assert from "node:assert/strict";
import test from "node:test";
import {
  backgroundLabel, backgroundLine, backgroundOf, chatWorkersLine, elapsedWords, endedWords, isOver, isWorking, latestWords, previewWords,
  stateLine, workerHistory, workersLedgerStats, workersOf, workOf, withCommands,
} from "../src/shared/childWork.ts";

const T0 = 1_700_000_000_000, MIN = 60_000, NOW = T0 + 300 * MIN;
const row = (over) => ({ id: "x", kind: "task", label: "Release 2", chatId: "c", runId: "r", status: "running", started: T0, steps: 0, ...over });
const command = (over) => row({ id: "serve", kind: "command", label: "Start the server", intent: "npm run dev", ...over });
// As the computer sends them: `status` is a word an app from before these states knows.
const review = row({ status: "done", state: "review", finished: T0 + 10 * MIN, detail: "Waiting for review" });
const held = row({ status: "stopped", state: "held", finished: T0, detail: "Waiting for “Release 1”" });
const queued = row({ status: "stopped", state: "queued", finished: T0, detail: "Waiting for its bot" });
const back = row({ status: "stopped", state: "queued", finished: T0 + 10 * MIN, detail: "Sent back, waiting for its bot" });
const ended = { done: row({ status: "done", finished: T0 + MIN }), failed: row({ status: "failed", finished: T0 + MIN, detail: "No key." }), stopped: row({ status: "stopped", finished: T0 + MIN }) };

test("each state in words, with the time its bot worked and none for one that hasn't begun", () => {
  assert.equal(stateLine(row({}), NOW), "Working · 5h 0m");
  assert.equal(stateLine(row({ status: "waiting", finished: T0 }), NOW), "Waiting on you");
  assert.deepEqual([review, held, queued, back].map((one) => stateLine(one, NOW)), ["Waiting for review · 10m 0s", "Waiting for a task", "Queued", "Queued · 10m 0s"]);
  assert.deepEqual(Object.values(ended).map((one) => stateLine(one, NOW)), ["Finished · 1m 0s", "Failed · 1m 0s", "Stopped · 1m 0s"]);
  assert.equal(elapsedWords(held, NOW), "");
});

test("a task that waits is neither at work nor over", () => {
  for (const one of [review, held, queued, back]) {
    assert.deepEqual([isWorking(one), isOver(one), endedWords(one, NOW)], [false, false, ""], one.state);
    assert.equal(latestWords(one), one.detail);
    assert.equal(workerHistory({ ...one, log: [] }).some((item) => item.kind === "ended"), false, "its history doesn't end");
  }
  assert.ok(Object.values(ended).every((one) => isOver(one) && endedWords(one, NOW)));
  assert.equal(previewWords(held), "Waiting for “Release 1”");
  assert.equal(workersLedgerStats([row({}), review, held, queued, ended.done]), "1 working · 1 in review · 2 queued · 1 finished");
  assert.deepEqual([chatWorkersLine([review, ended.done]), chatWorkersLine([ended.done])], ["1 task waiting", "1 helper finished"]);
});

test("a task at work says the step it is at", () => {
  const at = row({ now: "Rehearsing the release", latest: { id: "s", label: "Read a file" } });
  assert.deepEqual([latestWords(at), previewWords(at)], ["Rehearsing the release", "Rehearsing the release"]);
});

test("the pill counts the commands and subagents that run in this chat, and is gone without any", () => {
  const helper = row({ id: "h", kind: "subagent", label: "Reader", started: T0 + 5, latest: { id: "s", label: "Reading page 4" } });
  const elsewhere = [row({}), row({ id: "m", kind: "teammate" }), command({ id: "far", chatId: "other" }), command({ id: "over", status: "failed", finished: T0 + 9 })];
  assert.equal(backgroundOf(elsewhere, "c").length, 0);
  assert.equal(backgroundOf(undefined, "c"), backgroundOf(elsewhere, "c"), "the same nothing, so nothing is drawn again");
  assert.equal(backgroundLabel([]), undefined);
  assert.equal(backgroundLabel(backgroundOf([...elsewhere, command()], "c")), "1 running in background");
  const rows = backgroundOf([command(), ...elsewhere, helper, command({ id: "test" })], "c");
  assert.deepEqual([rows.map((one) => one.id), backgroundLabel(rows)], [["h", "serve", "test"], "3 running in background"]);
  assert.deepEqual(rows.map(backgroundLine), ["Reading page 4", "npm run dev", "npm run dev"]);
  // One that waits for the person doesn't run, but is in the list.
  const waits = { ...helper, status: "waiting", detail: "Wants to run a command" };
  const both = backgroundOf([waits, command()], "c");
  assert.deepEqual([both.length, backgroundLabel(both), backgroundLine(both[0])], [2, "1 running in background", "Wants to run a command"]);
  assert.equal(backgroundLabel(backgroundOf([waits], "c")), undefined);
  // A Main chat shows its open fork's.
  assert.equal(backgroundOf([command({ forkId: "a" })], "c", { main: true, activeFork: "b" }).length, 0);
});

test("a command is no agent, and keeps every character of what it runs", () => {
  const list = [command({ intent: "grep '**' *.md\n | wc -l" }), row({ id: "h", kind: "subagent" })];
  assert.deepEqual([workersOf(list, "c").length, workOf(list, "c").length], [1, 2]);
  assert.equal(backgroundLine(list[0]), "grep '**' *.md | wc -l");
  assert.equal(latestWords(command({ status: "failed", detail: "Ended with exit code 1." })), "Ended with exit code 1.");
});

test("a turn's step that left a command running says how the command does", () => {
  const run = { id: "r", steps: [{ id: "serve", status: "Done", finished: 5 }, { id: "read", status: "Done", finished: 6 }] };
  assert.equal(withCommands(run, [command({ runId: "another" })]), run);
  const [serve, read] = withCommands(run, [command({ stoppable: true })]).steps;
  assert.deepEqual(serve, { id: "serve", status: "Running", finished: undefined, background: true, stoppable: true });
  assert.equal(read, run.steps[1]);
  const [over] = withCommands(run, [command({ status: "failed", finished: 9 })]).steps;
  assert.deepEqual([over.status, over.finished, over.stoppable], ["Failed", 9, false]);
});
