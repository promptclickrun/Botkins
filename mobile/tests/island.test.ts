// The island: Steps and Thinking set to Open (the owner's approved mockup, 2026-11-24). What goes
// into its window and in which order, the header's words, the receipt, when the capsule shows, how
// a saved choice is read, and where the island sits in the chat's list. The plain logic is
// src/features/chat/islandModel.ts and src/features/chat/turn.ts; Island.tsx draws it.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message, Reasoning, Run, Step } from "../src/link/types";
import { settleSteps, settleThinking } from "../src/features/chat/fold";
import { capsuleShown, islandClock, islandStatus, outcomeFirst, islandExpandedByDefault, islandLabel, islandLines, islandOn, islandOpen, progressSegments, recentSteps, receiptLine, stepFacts, thinkingHeading, thoughtParts, tookText, turnElapsed } from "../src/features/chat/islandModel";
import { createChatViewport, islandAboveDock } from "../src/features/chat/scroll";
import { chatTimeline, type Item, liveRowVisible, type TimelineInput, type TurnPrefs } from "../src/features/chat/turn";

const T0 = 1_700_000_000_000;
const at = (seconds: number) => T0 + seconds * 1000;
const step = (id: string, seconds: number, more: Partial<Step> = {}): Step => ({ id, name: "bash", label: "Ran " + id, status: "Done", started: at(seconds), finished: at(seconds + 1), ...more });
const thought = (id: string, seconds: number, text: string): Reasoning => ({ id, text, started: at(seconds) });
const run = (more: Partial<Run> = {}): Run => ({ id: "r1", chatId: "c1", title: "Trip", time: at(0), status: "Working", ...more });
const ask: Message = { role: "user", text: "Find the cheapest way to Austin", runId: "r1", time: at(0) };

const OPEN: TurnPrefs = { steps: "show", thinking: "show", foldFinishedSteps: true, island: true };
const input = (more: Partial<TimelineInput>): TimelineInput => ({ messages: [], from: 0, runs: {}, timeline: true, group: false, prefs: OPEN, ...more });

function shape(items: Item[]): string[] {
  return items.map((item) => {
    if (item.kind === "message") return (item.message.interim ? "interim" : item.message.role) + ":" + item.message.text;
    if (item.kind === "fold") return (item.island ? (item.live ? "island*" : "receipt") : item.live ? "fold*" : "fold") + ":" + item.line;
    if (item.kind === "work") return "steps:" + item.steps.map((s) => s.id).join(",") + (item.thinking ? "+thinking" : "");
    if (item.kind === "live") return "live:" + item.steps.map((s) => s.id).join(",") + "|" + item.text + (item.thinking ? "+thinking" : "");
    if (item.kind === "text") return "text:" + item.text;
    return item.kind;
  });
}

// ── When it is on ────────────────────────────────────────────────────────────────────────────────

test("the island is on in every one-bot chat; a group chat keeps the old rule (Open on Steps or Thinking)", () => {
  for (const steps of ["show", "folded", "failed"]) for (const thinking of ["show", "folded", "hide"]) assert.equal(islandOn({ steps, thinking, group: false }), true, steps + "/" + thinking);
  assert.equal(islandOn({ steps: "show", thinking: "hide", group: true }), true);
  assert.equal(islandOn({ steps: "folded", thinking: "show", group: true }), true);
  assert.equal(islandOn({ steps: "folded", thinking: "folded", group: true }), false);
  assert.equal(islandOn({ steps: "failed", thinking: "hide", group: true }), false);
});

test("it starts as the card when Steps or Thinking is Open, else the chip; Failed only opens it once a step fails; a tap wins", () => {
  assert.equal(islandExpandedByDefault({ steps: "show", thinking: "folded", failed: false }), true);
  assert.equal(islandExpandedByDefault({ steps: "folded", thinking: "show", failed: false }), true);
  assert.equal(islandExpandedByDefault({ steps: "folded", thinking: "folded", failed: false }), false);
  assert.equal(islandExpandedByDefault({ steps: "folded", thinking: "hide", failed: true }), false, "a failure only opens it on Failed only");
  assert.equal(islandExpandedByDefault({ steps: "failed", thinking: "folded", failed: false }), false);
  assert.equal(islandExpandedByDefault({ steps: "failed", thinking: "folded", failed: true }), true);
  assert.equal(islandOpen(undefined, true), true);
  assert.equal(islandOpen(false, true), false, "closed by a tap stays closed");
  assert.equal(islandOpen(true, false), true, "opened by a tap stays open");
});

// ── Defaults and the migration ───────────────────────────────────────────────────────────────────

test("Folded is the default for both; a saved Thinking without the flag keeps only Hidden", () => {
  assert.equal(settleSteps({}), "folded");
  assert.equal(settleSteps({ steps: "show" }), "folded", "unpicked Open was the old default");
  assert.equal(settleSteps({ steps: "show", stepsPicked: true }), "show", "Open stays a choice");
  assert.equal(settleSteps({ steps: "folded", stepsPicked: true }), "folded");
  assert.equal(settleSteps({ steps: "failed", stepsPicked: true }), "failed");

  assert.equal(settleThinking({}), "folded");
  assert.equal(settleThinking({ thinking: "folded" }), "folded");
  assert.equal(settleThinking({ thinking: "hide" }), "hide", "Hidden was never a default: the person chose it");
  assert.equal(settleThinking({ thinking: "show" }), "folded", "unpicked Open was a default");
  assert.equal(settleThinking({ thinking: "nonsense" }), "folded");
  assert.equal(settleThinking({ thinking: "folded", thinkingPicked: true }), "folded", "a pick made after the flag is kept");
  assert.equal(settleThinking({ thinking: "hide", thinkingPicked: true }), "hide");
  assert.equal(settleThinking({ thinking: "nonsense", thinkingPicked: true }), "show");
});

// ── Lines and the window ─────────────────────────────────────────────────────────────────────────

test("a thought is its heading and a fainter snippet", () => {
  assert.deepEqual(thoughtParts("**Comparing fares**\n\nAlta Air lands at 12:40, early enough."), { heading: "Comparing fares", snippet: "Alta Air lands at 12:40, early enough." });
  assert.deepEqual(thoughtParts("## Checking the shuttle\nThe hotel runs one every 30 minutes."), { heading: "Checking the shuttle", snippet: "The hotel runs one every 30 minutes." });
  assert.deepEqual(thoughtParts("Planning the search. First the outbound legs."), { heading: "Planning the search", snippet: "First the outbound legs." });
  assert.deepEqual(thoughtParts("Short one"), { heading: "Short one", snippet: "" });
  const long = thoughtParts("a very long thought with no stop that keeps going and going well past any heading's length");
  assert.ok(long.heading.endsWith("…") && long.heading.length <= 46, long.heading);
  assert.ok(long.snippet.length > 0);
});

test("steps and thoughts interleave in the order they happened; empty thoughts are left out", () => {
  const r = run({ steps: [step("a", 2), step("b", 5)], reasoning: [thought("t1", 1, "**Planning**"), thought("t2", 5, "**Comparing fares** …"), thought("t3", 6, "  ")] });
  const keys = (lines: ReturnType<typeof islandLines>) => lines.map((line) => line.key);
  assert.deepEqual(keys(islandLines(r, { steps: true, thoughts: true })), ["r:t1", "s:a", "r:t2", "s:b"], "a thought and a step at the same moment read thought first");
  assert.deepEqual(keys(islandLines(r, { steps: true, thoughts: false })), ["s:a", "s:b"]);
  assert.deepEqual(keys(islandLines(r, { steps: false, thoughts: true })), ["r:t1", "r:t2"]);
  assert.deepEqual(islandLines(undefined, { steps: true, thoughts: true }), []);
});

// ── The header ───────────────────────────────────────────────────────────────────────────────────

test("the header: who is working, the thought's heading while only thinking, and who is needed", () => {
  assert.equal(islandLabel({ name: "Gordie", waiting: false }), "Gordie is working");
  assert.equal(islandLabel({ waiting: false }), "Working");
  assert.equal(islandLabel({ name: "Gordie", waiting: false, heading: "Comparing fares" }), "Comparing fares");
  assert.equal(islandLabel({ name: "Gordie", waiting: true, heading: "Comparing fares" }), "Gordie needs you", "waiting wins");
  assert.equal(islandLabel({ name: "Gordie", waiting: false, step: "Ran the build", heading: "Comparing fares" }), "Ran the build", "the running step wins over a thought");
  assert.equal(islandLabel({ name: "Gordie", waiting: true, step: "Ran the build" }), "Gordie needs you");

  const thinking = run({ steps: [step("a", 1)], reasoning: [thought("t1", 3, "**Comparing fares** Alta Air…")] });
  assert.equal(thinkingHeading(thinking), "Comparing fares", "the newest line is a thought and nothing runs");
  assert.equal(thinkingHeading(run({ steps: [step("a", 1, { status: "Running", finished: undefined })], reasoning: [thought("t1", 3, "**Comparing**")] })), undefined, "a running step: the bot is working");
  assert.equal(thinkingHeading(run({ steps: [step("a", 5)], reasoning: [thought("t1", 3, "**Comparing**")] })), undefined, "a step came after the thought");
  assert.equal(thinkingHeading(run({ steps: [] })), undefined);
});

test("the clock and the time come from the run's own timestamps", () => {
  assert.equal(islandClock(0), "0:00");
  assert.equal(islandClock(7_400), "0:07");
  assert.equal(islandClock(75_000), "1:15");
  assert.equal(islandClock(3_729_000), "1:02:09");
  assert.equal(turnElapsed({ time: at(0) }, at(12)), 12_000);
  assert.equal(turnElapsed({ time: at(0), finished: at(40) }, at(900)), 40_000, "a finished turn's time never grows");
  assert.equal(tookText(2_400), "2.4s");
  assert.equal(tookText(14_200), "14s");
  assert.equal(tookText(65_000), "1m 5s");
});

test("the progress bar: one segment per step, sized by its time and colored by its state", () => {
  const steps = [step("a", 0), step("b", 1, { finished: at(4) }), step("c", 4, { status: "Failed", finished: at(4) }), step("d", 5, { status: "Running", finished: undefined })];
  const live = progressSegments(steps, { now: at(7), finished: false });
  assert.deepEqual(live.map((s) => [s.key, s.grow, s.tone]), [["a", 1, "done"], ["b", 3, "done"], ["c", 0.4, "failed"], ["d", 2, "current"]], "a step that took no time still shows");
  assert.equal(progressSegments(steps, { now: at(7), finished: false, waitingStepId: "d" }).at(-1)?.tone, "waiting");
  assert.ok(progressSegments(steps, { now: at(7), finished: true }).every((s) => s.tone === "finished"), "a finished turn is all green");
});

test("the card lists the newest 3 finished steps, newest first", () => {
  const steps = [step("a", 0), step("b", 1), step("c", 2), step("d", 3), step("e", 4, { status: "Running", finished: undefined })];
  assert.deepEqual(recentSteps(steps).map((s) => s.id), ["d", "c", "b"]);
  assert.deepEqual(recentSteps([]), []);
});

test("the inspector's four cells: when it started in the turn, how long it took, its share, its state", () => {
  const s = step("b", 61, { finished: at(63.4) });
  assert.deepEqual(stepFacts(s, { start: at(0), total: 80_000 }), { started: "+1:01", took: "2.4s", share: "3%", state: "Done" });
  assert.deepEqual(stepFacts(step("x", 3, { status: "Running", finished: undefined }), { start: at(0), total: 10_000 }), { started: "+0:03", took: "–", share: "–", state: "Running" });
});

test("the receipt under the answer", () => {
  assert.equal(receiptLine({ took: 42_000, steps: 9, onlyThinking: false }), "Worked 42s · 9 steps");
  assert.equal(receiptLine({ took: 12_000, steps: 0, onlyThinking: true }), "Thought 12s");
  assert.equal(receiptLine({ steps: 3, onlyThinking: false }), "3 steps");
  assert.equal(receiptLine({ steps: 0, onlyThinking: false }), "Show work");
  assert.equal(receiptLine({ took: 42_000, steps: 9, onlyThinking: false, outcome: "Stopped" }), "Stopped after 42s · 9 steps");
  assert.equal(receiptLine({ steps: 9, onlyThinking: false, outcome: "Stopped" }), "Stopped · 9 steps", "no duration: the outcome alone");
  assert.equal(receiptLine({ took: 5_000, steps: 0, onlyThinking: true, outcome: "Timed out" }), "Timed out after 5s", "never \"Thought\" for a turn that ended early");
  assert.equal(outcomeFirst("Stopped", "Stopped after 42s · 9 steps"), "Stopped after 42s · 9 steps", "said once");
  assert.equal(outcomeFirst("Finished", "Worked 42s · 9 steps"), "Finished, Worked 42s · 9 steps");
});

test("a turn that didn't finish is never Finished: stopped, interrupted and timed out are amber, failed is red", () => {
  assert.deepEqual(islandStatus({ live: true, waiting: false }), { key: "run", label: "Running" });
  assert.deepEqual(islandStatus({ live: true, waiting: true, ending: "stopped" }), { key: "wait", label: "Needs you" }, "live wins over a stale ending");
  assert.deepEqual(islandStatus({ live: false, waiting: false }), { key: "done", label: "Finished" });
  assert.deepEqual(islandStatus({ live: false, waiting: false, ending: "stopped" }), { key: "stopped", label: "Stopped" });
  assert.deepEqual(islandStatus({ live: false, waiting: false, ending: "interrupted" }), { key: "stopped", label: "Interrupted" });
  assert.deepEqual(islandStatus({ live: false, waiting: false, ending: "timed-out" }), { key: "stopped", label: "Timed out" });
  assert.deepEqual(islandStatus({ live: false, waiting: false, ending: "failed" }), { key: "failed", label: "Failed" });

  const steps = [step("a", 0), step("b", 1, { status: "Running", finished: undefined })];
  assert.deepEqual(progressSegments(steps, { now: at(9), finished: false, ended: true }).map((s) => s.tone), ["done", "done"], "a stopped turn has no current segment and no green");
});

test("a stopped turn's receipt says how it ended, and a Completed one still says Worked", () => {
  const steps = [step("a", 2), step("b", 3)];
  const answer: Message = { role: "assistant", text: "Partial answer.", runId: "r1", time: at(10) };
  const stopped = run({ status: "Stopped", finished: at(42), steps });
  const items = chatTimeline(input({ messages: [ask, answer], runs: { r1: stopped } }));
  const receipt = items.find((item) => item.kind === "fold");
  assert.ok(receipt?.kind === "fold" && receipt.island);
  assert.equal(receipt.line, "Stopped after 42s · 2 steps");
  assert.equal(receipt.ending, "stopped");

  const old = run({ status: "Interrupted", steps });
  const fromOlder = chatTimeline(input({ messages: [ask, answer], runs: { r1: old } })).find((item) => item.kind === "fold");
  assert.ok(fromOlder?.kind === "fold");
  assert.equal(fromOlder.line, "Interrupted · 2 steps", "no finish time: the outcome alone, read from the status on an older computer");

  const failed = chatTimeline(input({ messages: [ask, answer], runs: { r1: run({ status: "Needs you", ending: "failed", finished: at(8), steps }) } })).find((item) => item.kind === "fold");
  assert.ok(failed?.kind === "fold");
  assert.equal(failed.line, "Failed after 8s · 2 steps");
  assert.equal(failed.ending, "failed");

  const done = chatTimeline(input({ messages: [ask, answer], runs: { r1: run({ status: "Completed", finished: at(42), steps }) } })).find((item) => item.kind === "fold");
  assert.ok(done?.kind === "fold");
  assert.equal(done.line, "Worked 42s · 2 steps");
  assert.equal(done.ending, undefined);
});

test("a one-bot turn whose only activity was an update still folds into its receipt, with the update inside", () => {
  for (const prefs of [OPEN, { ...OPEN, steps: "folded", thinking: "folded" } as TurnPrefs]) {
    const finished = run({ status: "Completed", finished: at(30) });
    const answer: Message = { role: "assistant", text: "All done.", runId: "r1", time: at(29) };
    const items = chatTimeline(input({ messages: [ask, update, answer], runs: { r1: finished }, prefs }));
    assert.deepEqual(shape(items), ["user:" + ask.text, "assistant:" + answer.text, "receipt:Worked 30s"]);
    const receipt = items.at(-1);
    assert.ok(receipt?.kind === "fold");
    assert.deepEqual(receipt.entries.map((entry) => entry.kind), ["text"], "the update is in the receipt, so it reaches the activity view");
  }
});

test("the capsule shows only while scrolled up and the island is out of view", () => {
  assert.equal(capsuleShown({ working: true, island: true, islandInView: true, away: false }), false);
  assert.equal(capsuleShown({ working: true, island: true, islandInView: false, away: false }), false, "never shows while at the bottom, even before the island measures");
  assert.equal(capsuleShown({ working: true, island: true, islandInView: true, away: true }), false);
  assert.equal(capsuleShown({ working: true, island: true, islandInView: false, away: true }), true);
  assert.equal(capsuleShown({ working: true, island: false, islandInView: true, away: false }), false, "without the island it still waits until scrolled up");
  assert.equal(capsuleShown({ working: true, island: false, islandInView: true, away: true }), true, "without the island it shows when scrolled up");
  assert.equal(capsuleShown({ working: false, island: true, islandInView: false, away: true }), false);

  // The list runs on under the message box, so "in view" is worked out from the scroll offset and the island's height.
  assert.equal(islandAboveDock({ offset: 0, height: 160 }), true, "at the latest the island sits right above the message box");
  assert.equal(islandAboveDock({ offset: 100, height: 160 }), true, "scrolled a little: most of it still shows");
  assert.equal(islandAboveDock({ offset: 150, height: 160 }), false, "only a sliver above the message box: away");
  assert.equal(islandAboveDock({ offset: 900, height: 160 }), false);
  assert.equal(islandAboveDock({ offset: 900, height: 0 }), true, "not measured yet: no capsule over it");

  const viewport = createChatViewport();
  assert.equal(viewport.island.getState(), undefined, "not tracking: the list's viewability decides");
  viewport.islandHeight(160);
  viewport.trackIsland(true);
  assert.equal(viewport.island.getState(), true);
  viewport.scrolled(400);
  assert.equal(viewport.island.getState(), false);
  viewport.scrolled(10);
  assert.equal(viewport.island.getState(), true);
  viewport.trackIsland(false);
  assert.equal(viewport.island.getState(), undefined);
});

// ── In the chat's list ───────────────────────────────────────────────────────────────────────────

const working = run({
  steps: [step("a", 2), step("b", 3), step("c", 4), step("d", 5), step("e", 6, { status: "Running", finished: undefined })],
  reasoning: [thought("t1", 1, "**Planning the search** First the outbound legs.")],
});
const update: Message = { role: "assistant", text: "Found three nonstop options under $300.", runId: "r1", time: at(4.5), interim: true };

test("while a turn runs, Open keeps its steps and thoughts out of the chat: the island under the newest text holds them, and updates stay in the chat", () => {
  const items = chatTimeline(input({ messages: [ask, update], running: working, live: { stream: "" } }));
  assert.deepEqual(shape(items), ["user:" + ask.text, "text:" + update.text, "island*:Working… · 5 steps"]);
  const island = items.at(-1);
  assert.ok(island?.kind === "fold" && island.key === "f:r1", "the same key as the receipt it becomes");

  const streaming = chatTimeline(input({ messages: [ask, update], running: working, live: { stream: "Alta Air 214 is the pick" } }));
  assert.deepEqual(shape(streaming).slice(-2), ["live:|Alta Air 214 is the pick", "island*:Working… · 5 steps"], "the island sits under the text being written");
  const live = streaming.find((item) => item.kind === "live");
  assert.ok(live?.kind === "live");
  assert.equal(liveRowVisible(live, { stream: "", thinking: "" }, working, OPEN), false, "no row of its own for thinking: that is in the island");
});

test("updates off: they stay out of the chat and out of the island", () => {
  const items = chatTimeline(input({ messages: [ask, update], running: working, live: { stream: "" }, prefs: { ...OPEN, updates: false } }));
  assert.deepEqual(shape(items), ["user:" + ask.text, "island*:Working… · 5 steps"]);
});

test("a finished turn folds into the receipt under the answer, its updates inside with the thinking, in the order they happened", () => {
  const done = run({ ...working, status: "Completed", finished: at(42), steps: working.steps?.map((s) => ({ ...s, status: "Done", finished: s.started + 1000 })) });
  const steer: Message = { role: "user", text: "Aisle seat please", steeredRunId: "r1", time: at(5.5) };
  const answer: Message = { role: "assistant", text: "Alta Air 214 is the pick.", runId: "r1", time: at(41) };
  const items = chatTimeline(input({ messages: [ask, update, steer, answer], runs: { r1: done } }));
  assert.deepEqual(shape(items), ["user:" + ask.text, "user:Aisle seat please", "assistant:" + answer.text, "receipt:Worked 42s · 5 steps"]);
  const receipt = items.at(-1);
  assert.ok(receipt?.kind === "fold");
  assert.deepEqual(receipt.entries.map((entry) => entry.kind + ":" + entry.key), ["thought:r:t1", "step:s:a", "step:s:b", "step:s:c", "text:i1", "step:s:d", "step:s:e"]);

  // Updates off: they stay out of the receipt too.
  const quiet = chatTimeline(input({ messages: [ask, update, answer], runs: { r1: done }, prefs: { ...OPEN, updates: false } }));
  const quietReceipt = quiet.at(-1);
  assert.ok(quietReceipt?.kind === "fold");
  assert.equal(quietReceipt.entries.some((entry) => entry.kind === "text"), false);

  // "Fold finished steps" off doesn't matter with the island: it always becomes the receipt.
  const unfolded = chatTimeline(input({ messages: [ask, update, answer], runs: { r1: done }, prefs: { ...OPEN, foldFinishedSteps: false } }));
  assert.equal(shape(unfolded).at(-1), "receipt:Worked 42s · 5 steps");
});

test("Folded and Failed only draw as they did: no island", () => {
  const folded = chatTimeline(input({ messages: [ask], running: working, live: { stream: "" }, prefs: { steps: "folded", thinking: "folded", foldFinishedSteps: true } }));
  assert.deepEqual(shape(folded), ["user:" + ask.text, "fold*:Working… · 5 steps"]);
  const failing = run({ ...working, steps: [...(working.steps ?? []).slice(0, 4), step("x", 7, { status: "Failed" })] });
  const failed = chatTimeline(input({ messages: [ask], running: failing, live: { stream: "" }, prefs: { steps: "failed", thinking: "hide", foldFinishedSteps: true } }));
  assert.deepEqual(shape(failed), ["user:" + ask.text, "live:x|", "fold*:Working… · 5 steps"]);
});

test("without the island, a finished turn's updates stay in the chat only where its thinking does", () => {
  const done = run({ ...working, status: "Completed", finished: at(42), steps: working.steps?.map((s) => ({ ...s, status: "Done", finished: s.started + 1000 })) });
  const answer: Message = { role: "assistant", text: "Alta Air 214 is the pick.", runId: "r1", time: at(41) };
  const prefs: TurnPrefs = { steps: "folded", thinking: "folded", foldFinishedSteps: false, updates: true };
  // While it runs the update is in the chat; once it ended it goes with the folded thinking, into the turn's activity.
  const running = chatTimeline(input({ messages: [ask, update], running: working, live: { stream: "" }, prefs }));
  assert.ok(shape(running).includes("text:" + update.text));
  const ended = chatTimeline(input({ messages: [ask, update, answer], runs: { r1: done }, prefs }));
  assert.deepEqual(shape(ended), ["user:" + ask.text, "assistant:" + answer.text, "activity"]);
  // Thinking in the chat: the update stays there with it.
  const open = chatTimeline(input({ messages: [ask, update, answer], runs: { r1: done }, prefs: { ...prefs, thinking: "show" } }));
  assert.ok(shape(open).includes("text:" + update.text));
});

test("Thinking Open with Failed only: failed steps stay in the chat and the thinking is in the island", () => {
  const failing = run({ ...working, steps: [...(working.steps ?? []).slice(0, 4), step("x", 7, { status: "Failed" })] });
  const items = chatTimeline(input({ messages: [ask], running: failing, live: { stream: "" }, prefs: { steps: "failed", thinking: "show", foldFinishedSteps: true, island: true } }));
  assert.deepEqual(shape(items), ["user:" + ask.text, "live:x|", "island*:Working… · 5 steps"]);
});
