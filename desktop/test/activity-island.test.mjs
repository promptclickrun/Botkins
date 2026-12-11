// What is left of the activity island's rules (src/island.ts: the turn's lines, a thought's heading,
// the message menu's summary), and how the window reads its chat display (src/chatDisplay.ts): the
// old pair, and Work in chat, which replaced it (direction C of the work display, 2026-12-09).
import assert from "node:assert/strict";
import test from "node:test";
import { settleChatDisplay } from "../src/chatDisplay.ts";
import { clock, islandExpandedByDefault, islandLabel, islandLines, islandStatus, progressSegments, receiptLabel, recentSteps, runActivityMenuSummary, startedOffset, stepShare, thoughtParts } from "../src/island.ts";
import { defaultSettings } from "../desktop/preferences.mjs";

const step = (id, started, status = "Done", name = "bash", finished) => ({ id, name, label: name, status, started, finished });
const thought = (id, started, text) => ({ id, started, text });

test("thoughts are rows between the steps, in the order they happened, and only when shown", () => {
  const run = {
    steps: [step("a", 10), step("b", 30), step("quiet", 35, "Done", "report_intent")],
    reasoning: [thought("t1", 20, "**Comparing fares**\n\nAlta Air lands at 12:40, early enough."), thought("t2", 30, "Checking the shuttle. The hotel runs one every 30 minutes.")],
  };
  const keep = (s) => s.name !== "report_intent";
  const both = islandLines(run, { thoughts: true, keep });
  assert.deepEqual(both.map((line) => line.key), ["step-a", "thought-t1", "thought-t2", "step-b"], "a thought that starts with a step leads it");
  assert.deepEqual([both[1].heading, both[1].snippet], ["Comparing fares", "Alta Air lands at 12:40, early enough."]);
  assert.deepEqual([both[2].heading, both[2].snippet], ["Checking the shuttle", "The hotel runs one every 30 minutes."]);
  assert.deepEqual(islandLines(run, { thoughts: false, keep }).map((line) => line.kind), ["step", "step"]);
});

test("a thought's heading is its bold title, else its first sentence or line", () => {
  assert.deepEqual(thoughtParts("**Reading the plan**\nThe file lists three legs."), { heading: "Reading the plan", snippet: "The file lists three legs." });
  assert.deepEqual(thoughtParts("Looking at dates.\nThen fares."), { heading: "Looking at dates", snippet: "Then fares." });
  assert.equal(thoughtParts("just a few words").heading, "just a few words");
});

test("the label comes from the run: who is waited for, the running step, else the thought's heading", () => {
  const thinking = islandLines({ steps: [step("a", 1)], reasoning: [thought("t", 2, "**Comparing fares**\nmore")] }, { thoughts: true });
  assert.equal(islandLabel({ who: "Gordie", waiting: false, lines: thinking }), "Comparing fares");
  const running = islandLines({ steps: [step("a", 3, "Running", "Reading plan.md")], reasoning: [thought("t", 2, "**Comparing fares**")] }, { thoughts: true });
  assert.equal(islandLabel({ who: "Gordie", waiting: false, lines: running }), "Reading plan.md", "the running step's headline");
  assert.equal(islandLabel({ who: "Gordie", waiting: false, lines: running, headline: () => "" }), "Gordie is working");
  assert.equal(islandLabel({ who: "Gordie", waiting: true, lines: thinking }), "Gordie needs you");
  assert.equal(islandLabel({ who: "Gordie", waiting: false, lines: [] }), "Gordie is working");
  // Thinking Hidden: no thoughts in the lines, so the label never shows one.
  const hidden = islandLines({ steps: [step("a", 1)], reasoning: [thought("t", 2, "**Secret plan**")] }, { thoughts: false });
  assert.equal(islandLabel({ who: "Gordie", waiting: false, lines: hidden }), "Gordie is working");
});

test("the island starts as the card when Steps or Thinking is Open, else as the chip", () => {
  assert.equal(islandExpandedByDefault({ steps: "open", thinking: "folded" }), true);
  assert.equal(islandExpandedByDefault({ steps: "folded", thinking: "open" }), true);
  assert.equal(islandExpandedByDefault({ steps: "folded", thinking: "folded" }), false);
  assert.equal(islandExpandedByDefault({ steps: "failed", thinking: "hidden" }), false, "Failed only starts as the chip");
});

test("the progress bar has a segment per step, sized by its duration and toned by its state", () => {
  const steps = [step("a", 0, "Done", "bash", 2_000), step("b", 2_000, "Failed", "bash", 3_000), step("c", 3_000, "Running")];
  const live = progressSegments(steps, { now: 7_000, waiting: false, finished: false });
  assert.deepEqual(live.map((s) => [s.key, s.grow, s.tone]), [["a", 2_000, "done"], ["b", 1_000, "failed"], ["c", 4_000, "current"]]);
  assert.equal(progressSegments(steps, { now: 7_000, waiting: true, finished: false })[2].tone, "wait");
  assert.ok(progressSegments(steps, { now: 7_000, waiting: false, finished: true }).every((s) => s.tone === "finished"), "a finished turn is all green");
  assert.equal(progressSegments([step("q", 0, "Done", "bash", 10)], { now: 10, waiting: false, finished: false })[0].grow, 400, "a quick step still shows");
  assert.deepEqual(progressSegments([], { now: 0, waiting: false, finished: false }).map((s) => s.tone), ["current"]);
});

test("the card lists the newest three finished steps, newest first", () => {
  const steps = [1, 2, 3, 4].map((n) => step("s" + n, n, "Done")).concat(step("r", 5, "Running"));
  assert.deepEqual(recentSteps(steps).map((s) => s.id), ["s4", "s3", "s2"]);
});

test("the inspector reads a step's start, share and the clock from the run's own times", () => {
  assert.equal(clock(7_400), "0:07");
  assert.equal(clock(102_000), "1:42");
  assert.equal(clock(3_725_000), "1:02:05");
  assert.equal(startedOffset({ started: 1_004_000 }, 1_000_000), "+0:04");
  assert.equal(stepShare({ started: 0, finished: 10_000 }, 40_000, 0), 25);
  assert.equal(stepShare({ started: 0 }, 40_000, 20_000), 50, "a running step counts to now");
  assert.equal(stepShare({ started: 0, finished: 1 }, 0, 0), 0);
});

test("the badge says Running, Needs you, Finished, or how the turn ended", () => {
  assert.deepEqual(islandStatus({ live: true, waiting: false }), { key: "run", label: "Running" });
  assert.deepEqual(islandStatus({ live: true, waiting: true }), { key: "wait", label: "Needs you" });
  assert.deepEqual(islandStatus({ live: false, waiting: false }), { key: "done", label: "Finished" });
  assert.equal(islandStatus({ live: false, waiting: false, ending: "stopped" }).label, "Stopped");
  assert.equal(islandStatus({ live: false, waiting: false, failed: true }).key, "failed");
});

test("the receipt reads as time and steps", () => {
  assert.equal(receiptLabel(42_000, 9), "Worked 42s · 9 steps");
  assert.equal(receiptLabel(95_000, 2), "Worked 1m 35s · 2 steps");
  assert.equal(receiptLabel(undefined, 3), "3 steps");
});

test("Folded is the default for Steps and Thinking unless the person picked", () => {
  // The workspace defaults (foldTools and foldThinking on) are not a pick.
  assert.equal(defaultSettings.foldTools, true);
  assert.equal(defaultSettings.foldThinking, true);
  const fresh = settleChatDisplay({}, defaultSettings.showThinking);
  assert.deepEqual([fresh.steps, fresh.thinking], ["folded", "folded"]);
  // Steps: an unpicked Open, Folded or Every was a default.
  assert.equal(settleChatDisplay({ steps: "folded" }).steps, "folded");
  assert.equal(settleChatDisplay({ steps: "every" }).steps, "folded");
  assert.equal(settleChatDisplay({ steps: "open" }).steps, "folded");
  assert.equal(settleChatDisplay({ steps: "open", stepsPicked: true }).steps, "open", "Open stays a choice");
  assert.equal(settleChatDisplay({ steps: "failed" }).steps, "failed");
  assert.equal(settleChatDisplay({ steps: "folded", stepsPicked: true }).steps, "folded");
  assert.equal(settleChatDisplay({ steps: "failed", stepsPicked: true }).steps, "failed");
  // Thinking: an unpicked Hidden stays; anything else unpicked was a default.
  assert.equal(settleChatDisplay({ thinking: "folded" }).thinking, "folded");
  assert.equal(settleChatDisplay({ thinking: "open" }).thinking, "folded");
  assert.equal(settleChatDisplay({ thinking: "hidden" }).thinking, "hidden");
  assert.equal(settleChatDisplay({ thinking: "folded", thinkingPicked: true }).thinking, "folded");
  // The workspace's explicit showThinking: false still hides it, until the person picks here.
  assert.equal(settleChatDisplay({}, false).thinking, "hidden");
  assert.equal(settleChatDisplay({ thinking: "folded" }, false).thinking, "hidden");
  assert.equal(settleChatDisplay({ thinking: "open", thinkingPicked: true }, false).thinking, "open");
});

test("Work in chat on this computer: its own saved choice, else the settled pair (Open steps or thinking is Full), never Off from the pair", () => {
  assert.equal(settleChatDisplay({}, defaultSettings.showThinking).work, "lines", "Lines is the default");
  assert.equal(settleChatDisplay({ work: "off" }).work, "off");
  assert.equal(settleChatDisplay({ work: "off", steps: "open", stepsPicked: true }).work, "off", "its own choice wins over the pair beside it");
  assert.equal(settleChatDisplay({ steps: "open", stepsPicked: true }).work, "full");
  assert.equal(settleChatDisplay({ thinking: "open", thinkingPicked: true }).work, "full");
  assert.equal(settleChatDisplay({ steps: "open" }).work, "lines", "an unpicked Open was a default");
  assert.equal(settleChatDisplay({ thinking: "hidden" }).work, "lines", "hidden thinking with folded steps is Lines");
  assert.equal(settleChatDisplay({ steps: "failed" }).work, "lines");
  assert.equal(settleChatDisplay({ work: "every" }).work, "lines");
  // Independent switches migrate from Work in chat (off -> both off; lines/full -> both on; new user -> both on).
  const fresh = settleChatDisplay({}, defaultSettings.showThinking);
  assert.deepEqual([fresh.showThinking, fresh.tools], [true, true]);
  const fromOff = settleChatDisplay({ work: "off" });
  assert.deepEqual([fromOff.showThinking, fromOff.tools], [false, false]);
  const fromLines = settleChatDisplay({ work: "lines" }, false);
  assert.deepEqual([fromLines.showThinking, fromLines.tools], [true, true]);
  const fromFull = settleChatDisplay({ work: "full" }, false);
  assert.deepEqual([fromFull.showThinking, fromFull.tools], [true, true]);
  const custom = settleChatDisplay({ work: "off", showThinking: true, tools: false });
  assert.deepEqual([custom.work, custom.showThinking, custom.tools], ["off", true, false]);
});

test("a finished turn's receipt holds its updates with the thinking, in the order they happened", () => {
  const run = { steps: [step("a", 10), step("b", 30)], reasoning: [thought("t1", 5, "**Planning** First the files.")] };
  const updates = [{ key: "u1", at: 20, text: "Found the config.\n\nChecking the tests next." }];
  const lines = islandLines(run, { thoughts: true, updates });
  assert.deepEqual(lines.map((line) => line.key), ["thought-t1", "step-a", "update-u1", "step-b"]);
  assert.equal(lines[2].kind, "update");
  assert.equal(lines[2].text, "Found the config.\n\nChecking the tests next.");
  assert.deepEqual(islandLines(run, { thoughts: false, updates }).map((line) => line.kind), ["step", "update", "step"], "updates follow their own setting");
  assert.deepEqual(islandLines(run, { thoughts: true, updates: [{ key: "blank", at: 1, text: "  " }] }).map((line) => line.kind), ["thought", "step", "step"]);
  assert.deepEqual(islandLines(run, { thoughts: false, updates: [{ key: "tie", at: 30, text: "Next the tests." }] }).map((line) => line.key), ["step-a", "update-tie", "step-b"], "an update that came with a step reads first");
});

test("runActivityMenuSummary summarizes inspectable run activity regardless of display settings", () => {
  assert.equal(runActivityMenuSummary({ time: 0, finished: 5_000 }), undefined);
  assert.deepEqual(
    runActivityMenuSummary({ time: 0, finished: 42_000, steps: [step("a", 10), step("b", 20)] }),
    { detail: "42s · 2 steps", failed: false },
  );
  assert.deepEqual(
    runActivityMenuSummary({ time: 0, finished: 42_000, steps: [step("a", 10), step("b", 20, "Failed")] }),
    { detail: "42s · 2 steps", failed: false },
  );
  assert.deepEqual(
    runActivityMenuSummary({ time: 0, finished: 8_000, reasoning: [thought("t1", 1, "Comparing options.")] }),
    { detail: "8s", failed: false },
  );
  assert.deepEqual(
    runActivityMenuSummary({ time: 0, finished: 6_000 }, true),
    { detail: "6s", failed: false },
  );
});
