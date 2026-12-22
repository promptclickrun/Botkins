// Settings › Chat › Work in chat (Lines, the default): once a turn ends, everything of the bot's but
// the reply rolls up into one quiet line under the reply, which opens to story lines. What goes into
// the line and in which order, its words, the story it opens to with this phone's step words, how
// updates show, and how an older phone's saved Steps and Thinking are read. The plain logic is
// src/features/chat/fold.ts and src/features/chat/turn.ts; the story rule is shared
// (desktop/src/shared/workStory.ts, tested in desktop/test/work-story.test.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message, Run, Step } from "../src/link/types";
import { foldStory, liveLine, runActivityMenuSummary, settleSteps, settleWork, spentTime, statusLead, storyStep } from "../src/features/chat/fold";
import { chatTimeline, inlineFinishedFolds, type Item, reuseItems, type TimelineInput, type TurnPrefs } from "../src/features/chat/turn";

const T0 = 1_700_000_000_000;
const at = (seconds: number) => T0 + seconds * 1000;
const step = (id: string, seconds: number, more: Partial<Step> = {}): Step => ({ id, name: "bash", label: "Ran " + id, status: "Done", started: at(seconds), finished: at(seconds + 1), ...more });
const run = (more: Partial<Run> = {}): Run => ({ id: "r1", chatId: "c1", title: "Do the thing", time: at(0), status: "Working", ...more });
const FOLDED: TurnPrefs = { work: "lines" };

function input(more: Partial<Omit<TimelineInput, "prefs">> & { prefs?: Partial<TurnPrefs> }): TimelineInput {
  const { prefs, ...rest } = more;
  return { messages: [], from: 0, runs: {}, timeline: false, group: false, prefs: { ...FOLDED, ...prefs }, ...rest };
}
/** The chat, oldest first: "user:…", "assistant:…", "text:…" (an interim text), "live:…" (the text being written), "fold:…" (a finished turn's line). */
function shape(items: Item[]): string[] {
  return items.map((item) => {
    switch (item.kind) {
      case "message":
        return (item.message.interim ? "interim" : item.message.role) + ":" + item.message.text;
      case "fold":
        return "fold:" + item.line;
      case "live":
        return "live:" + item.text;
      case "text":
        return "text:" + item.text;
      case "ended":
        return "ended:" + item.ending.label + (item.retry ? " (try again)" : "");
      default:
        return item.kind;
    }
  });
}
/** What a fold holds, in order: "text:…", "thought:…", "step:a", "you:…". */
function inside(items: Item[]): string[] {
  const fold = items.find((item) => item.kind === "fold");
  assert.ok(fold?.kind === "fold", "a fold");
  return fold.entries.map((entry) => (entry.kind === "step" ? "step:" + entry.step.id : entry.kind === "person" ? "you:" + entry.text : entry.kind + ":" + entry.text));
}

const ask: Message = { role: "user", text: "Do the thing", runId: "r1", time: at(0) };

// ── The setting ──────────────────────────────────────────────────────────────────────────────────

test("an older phone's Steps reads as Folded unless the person picked; a picked choice is kept, and the old Summary reads as Folded", () => {
  assert.equal(settleSteps({}), "folded");
  assert.equal(settleSteps({ steps: "show" }), "folded", "Open saved without the flag was the old default, not a pick");
  assert.equal(settleSteps({ steps: "hide" }), "folded");
  assert.equal(settleSteps({ steps: "folded", stepsPicked: true }), "folded", "a person who picked Folded keeps it");
  assert.equal(settleSteps({ steps: "show", stepsPicked: true }), "show");
  assert.equal(settleSteps({ steps: "failed", stepsPicked: true }), "failed");
  assert.equal(settleSteps({ steps: "hide", stepsPicked: true }), "folded");
  assert.equal(settleSteps({ steps: "summary", stepsPicked: true }), "folded");
  assert.equal(settleSteps({ steps: "nonsense", stepsPicked: true }), "folded");
});

test("Work in chat from an older phone's record: its own `work`, else Open steps or Open thinking that was picked is Full, else Lines", () => {
  assert.equal(settleWork({}), "lines");
  assert.equal(settleWork({ work: "off" }), "off");
  assert.equal(settleWork({ work: "off", steps: "show", stepsPicked: true }), "off", "its own choice wins");
  assert.equal(settleWork({ steps: "show" }), "lines", "an unpicked Open was the old default");
  assert.equal(settleWork({ steps: "show", stepsPicked: true }), "full");
  assert.equal(settleWork({ thinking: "show", thinkingPicked: true }), "full");
  assert.equal(settleWork({ steps: "folded", stepsPicked: true, thinking: "hide", thinkingPicked: true }), "lines", "hidden thinking with folded steps is Lines");
  assert.equal(settleWork({ steps: "failed", stepsPicked: true }), "lines");
  assert.equal(settleWork({ work: "every" }), "lines");
});

// ── The line's words ─────────────────────────────────────────────────────────────────────────────

test("times read as the shared line says them", () => {
  assert.equal(spentTime(52_000), "52s");
  assert.equal(spentTime(400), "1s");
  assert.equal(spentTime(75_000), "1m 15s");
  assert.equal(spentTime(3_700_000), "1h 1m");
});

test("the turn's activity in the message menu while it runs: what it says it is doing, else Working…, and its count", () => {
  assert.equal(liveLine(3), "Working… · 3 steps");
  assert.equal(liveLine(0), "Working…");
  assert.equal(statusLead("Reading the logs"), "Reading the logs");
  assert.equal(statusLead("  "), "Working…");
  assert.equal(statusLead(undefined), "Working…");
});

test("a fold opens to story lines in this phone's step words: a stretch per run of steps between thoughts, a failed step on its own", () => {
  const edit = (id: string, seconds: number, more: Partial<Step> = {}) => step(id, seconds, { name: "str_replace", label: "edit", input: JSON.stringify({ path: "src/cart.ts", old_str: "a\nb\nc", new_str: "a\nB" }), ...more });
  const lines = foldStory([
    { kind: "thought", key: "r:1", text: "Coupons apply twice." },
    { kind: "step", key: "s:a", step: step("a", 1, { name: "view", input: JSON.stringify({ path: "src/cart.ts" }) }) },
    { kind: "step", key: "s:b", step: step("b", 2, { name: "grep", input: JSON.stringify({ pattern: "coupon" }) }) },
    { kind: "text", key: "t:1", text: "Found it.\nMEDIA:/tmp/shot.png" },
    { kind: "step", key: "s:c", step: edit("c", 3) },
    { kind: "step", key: "s:d", step: step("d", 4, { status: "Failed", input: JSON.stringify({ command: "npm test" }), output: "PASS a\n✕ renewal applies coupon once\nexpected 90.00, received 81.00" }) },
    { kind: "step", key: "s:e", step: step("e", 9) },
    { kind: "person", key: "p:1", text: "Use staging" },
  ]);
  assert.deepEqual(lines.map((line) => line.kind + ":" + (line.kind === "stretch" || line.kind === "failed" ? line.words : line.text)), [
    "thought:Coupons apply twice.",
    "stretch:Read a file, searched files",
    "said:Found it.",
    "stretch:Edited a file +1 −2",
    "failed:npm test",
    "stretch:Ran a command",
    "person:Use staging",
  ]);
  const failed = lines[4];
  assert.ok(failed.kind === "failed");
  assert.equal(failed.error, "✕ renewal applies coupon once\nexpected 90.00, received 81.00");
  assert.equal(failed.stepId, "d");
  const stretch = lines[1];
  assert.ok(stretch.kind === "stretch");
  assert.deepEqual(stretch.stepIds, ["a", "b"], "a tap opens the activity at its first step");
  // Light steps (no input or output yet): the counts still read, without an edit's lines or an excerpt.
  assert.deepEqual(storyStep(step("x", 1, { name: "str_replace", label: "Edited cart.ts" })), { id: "x", status: "Done", started: at(1), finished: at(2), kind: "edit", headline: "Edited cart.ts" });
});

// ── A finished turn ──────────────────────────────────────────────────────────────────────────────

const worked: Message[] = [
  { role: "user", text: "Check the deploy and fix what's broken", runId: "r1", time: 0 },
  { role: "assistant", text: "I'll look at the last deploy first.", runId: "r1", time: 400, interim: true },
  { role: "user", text: "Only staging, please", steeredRunId: "r1", time: 5200 },
  { role: "assistant", text: "Staging only, then. One question first.", runId: "r1", time: 5600, interim: true },
  { role: "user", text: "Yes", time: 9100, answer: { runId: "r1", requestId: "q1", kind: "question", title: "Restart the staging server?" } },
  { role: "assistant", text: "Restarted. Staging is healthy again.", runId: "r1", time: 14200 },
];
const workedSteps: Step[] = [
  { id: "s1", name: "bash", label: "tail deploy.log", status: "Done", started: 1900, finished: 2600 },
  { id: "h1", name: "task", label: "Check staging's health", status: "Done", started: 2700, finished: 8000 },
  { id: "s2", name: "web_fetch", label: "https://staging.example.com/health", status: "Done", started: 3000, finished: 3400, agentId: "h1" },
  { id: "s3", name: "ask_user", label: "ask_user", status: "Done", started: 6000, finished: 9100 },
  { id: "s4", name: "bash", label: "systemctl restart api", status: "Done", started: 9300, finished: 13800 },
];
const r1: Run = { id: "r1", chatId: "c1", title: "Check the deploy", time: 0, status: "Completed", finished: 52_000, steps: workedSteps, reasoning: [{ id: "t1", text: "Read the deploy log before anything.", started: 100, finished: 350 }] };

test("folded, a finished turn is the person's message, their steers and answers, the reply, and one fold line under it", () => {
  const items = chatTimeline(input({ timeline: true, messages: worked, runs: { r1 } }));
  assert.deepEqual(shape(items), ["user:Check the deploy and fix what's broken", "user:Only staging, please", "user:Yes", "assistant:Restarted. Staging is healthy again.", "fold:Completed · 5 actions · 2 updates · 52s"]);
  // The fold holds everything else, in the order it happened; a helper's own step stays in its sheet.
  assert.deepEqual(inside(items), [
    "thought:Read the deploy log before anything.",
    "text:I'll look at the last deploy first.",
    "step:s1",
    "step:h1",
    "step:s2",
    "you:Only staging, please",
    "text:Staging only, then. One question first.",
    "step:s3",
    "you:Restart the staging server?: Yes",
    "step:s4",
  ]);
  const reply = items.at(-2);
  assert.ok(reply?.kind === "message" && reply.end, "the reply ends the turn; its cards stay with it");
  const fold = items.at(-1);
  assert.ok(fold?.kind === "fold" && fold.key === "f:r1" && fold.lead === "Completed · 5 actions · 2 updates · 52s", "how it ended, what it did, and the time");
});

test("folded, from an older computer: the steps and the steer's place are in the fold, the reply in the chat", () => {
  const older = [worked[0], worked[2], { role: "assistant", text: "Restarted. Staging is healthy again.", runId: "r1" } as Message];
  const plain = { ...r1, reasoning: undefined, steps: workedSteps.map(({ agentId: _agentId, ...rest }) => rest) };
  const items = chatTimeline(input({ messages: older, runs: { r1: plain } }));
  assert.deepEqual(shape(items), ["user:Check the deploy and fix what's broken", "user:Only staging, please", "assistant:Restarted. Staging is healthy again.", "fold:Completed · 5 actions · 52s"]);
  assert.deepEqual(inside(items), ["step:s1", "step:h1", "step:s2", "you:Only staging, please", "step:s3", "step:s4"]);
});

test("the line's story holds the thoughts, whatever Work in chat is", () => {
  const lines = chatTimeline(input({ timeline: true, messages: worked, runs: { r1 } }));
  assert.equal(inside(lines)[0], "thought:Read the deploy log before anything.");
  const full = chatTimeline(input({ timeline: true, messages: worked, runs: { r1 }, prefs: { work: "full" } }));
  assert.equal(inside(full)[0], "thought:Read the deploy log before anything.");
  const off = chatTimeline(input({ timeline: true, messages: worked, runs: { r1 }, prefs: { work: "off" } }));
  assert.deepEqual(inside(off), inside(lines));
});

test("the line holds every call, and calls a failure out", () => {
  const failedRun = { ...r1, steps: workedSteps.map((s) => (s.id === "s4" ? { ...s, status: "Failed" } : s)) };
  const failed = chatTimeline(input({ timeline: true, messages: worked, runs: { r1: failedRun } }));
  assert.deepEqual(shape(failed).at(-1), "fold:Completed · 5 actions · 2 updates · 52s · 1 failed");
  assert.deepEqual(inside(failed), ["thought:Read the deploy log before anything.", "text:I'll look at the last deploy first.", "step:s1", "step:h1", "step:s2", "you:Only staging, please", "text:Staging only, then. One question first.", "step:s3", "you:Restart the staging server?: Yes", "step:s4"]);
  // A single call still has a line.
  const quiet = chatTimeline(input({ messages: [ask, { role: "assistant", text: "Done.", runId: "r1" }], runs: { r1: run({ status: "Completed", steps: [step("a", 1)] }) } }));
  assert.deepEqual(shape(quiet), ["user:Do the thing", "assistant:Done.", "fold:Completed · 1 action"]);
});

test("a turn that ended with no reply: its line says how it ended, then the reason with Try again; what it wrote is in the line", () => {
  const stalled = run({ status: "Needs you", finished: at(700), detail: "Copilot session stalled without an event for 600 seconds.", steps: [step("a", 1), step("b", 2, { status: "Interrupted" })] });
  const items = chatTimeline(input({ messages: [ask], runs: { r1: stalled }, running: stalled, marks: { r1: { marks: { "s:a": 0, "s:b": 0 }, text: "I found three files and" } } }));
  assert.deepEqual(shape(items), ["user:Do the thing", "fold:Needs attention · 2 actions · 1 update · 11m 40s", "ended:Timed out (try again)"]);
  assert.deepEqual(inside(items), ["step:a", "step:b", "text:I found three files and"]);
  const ended = items.at(-1);
  assert.ok(ended?.kind === "ended" && ended.lined, "the line already says how it ended: the note gives the reason");
  // Only tools, no reply, finished: the line and nothing after it.
  const tools = chatTimeline(input({ messages: [ask], runs: { r1: run({ status: "Completed", finished: at(4), steps: [step("a", 1)] }) } }));
  assert.deepEqual(shape(tools), ["user:Do the thing", "fold:Completed · 1 action · 4s"]);
});

test("a call the turn stopped on is kept outside its line; one it worked around is only counted", () => {
  const steps = [step("a", 1, { status: "Failed" }), step("b", 2), step("c", 3, { status: "Failed" })];
  const stuck = (more: Partial<Run>) => chatTimeline(input({ messages: [ask], runs: { r1: run({ finished: at(4), steps, ...more }) } })).find((item) => item.kind === "fold")?.stuck?.map((one) => one.id);
  assert.deepEqual(stuck({ status: "Needs you", ending: "failed" }), ["c"]);
  assert.equal(stuck({ status: "Completed" }), undefined);
  assert.equal(stuck({ status: "Stopped" }), undefined);
});

// ── A turn under way ─────────────────────────────────────────────────────────────────────────────

const interim: Message = { role: "assistant", text: "Let me look at the logs.", runId: "r1", time: at(1), interim: true };
const answer: Message = { role: "user", text: "Staging", time: at(6), answer: { runId: "r1", requestId: "q1", kind: "question", title: "Which environment?" } };
const second: Message = { role: "assistant", text: "Staging it is.", runId: "r1", time: at(7), interim: true };
const liveSteps = [step("a", 2), step("b", 4), step("c", 8, { status: "Running", finished: undefined })];
const liveRun = run({ steps: liveSteps, reasoning: [{ id: "t1", text: "Read the logs first.", started: at(0.5) }] });
const underWay = (prefs: Partial<TurnPrefs>) => chatTimeline(input({ timeline: true, messages: [ask, interim, answer, second], running: liveRun, live: { stream: "Deploying" }, prefs: { ...FOLDED, ...prefs } }));

test("while a turn runs, its steps are the rail's: the chat has what was said, and the text being written", () => {
  for (const work of ["off", "lines", "full"] as const) {
    assert.deepEqual(shape(underWay({ work })), ["user:Do the thing", ...(work === "off" ? ["user:Staging"] : ["text:Let me look at the logs.", "user:Staging", "text:Staging it is."]), "live:Deploying"], work);
  }
  const text = underWay(FOLDED).at(-1);
  assert.ok(text?.kind === "live" && text.reserve, "the text keeps room for the reply's footer and line, so it stays put when it becomes the reply");
  const off = underWay({ work: "off" }).at(-1);
  assert.ok(off?.kind === "live" && off.reserve, "Off also keeps space for the completion");
});

test("from live to finished the reply keeps its place and the line appears under it", () => {
  const steps = [step("a", 1)];
  const working = chatTimeline(input({ timeline: true, messages: [ask], running: run({ steps }), live: { stream: "All done." } }));
  const done = run({ status: "Completed", finished: at(3), steps });
  const finished = chatTimeline(input({ timeline: true, messages: [ask, { role: "assistant", text: "All done.", runId: "r1", time: at(2) }], runs: { r1: done }, running: null }));
  assert.deepEqual(shape(working), ["user:Do the thing", "live:All done."]);
  assert.deepEqual(shape(finished), ["user:Do the thing", "assistant:All done.", "fold:Completed · 1 action · 3s"]);
  // Before anything has come there is no row: the rail's live segment says the bot is working.
  const quiet = chatTimeline(input({ timeline: true, messages: [ask], running: run({ steps: [] }), live: { stream: "" } }));
  assert.deepEqual(shape(quiet), ["user:Do the thing"]);
});

test("from an older computer, a turn under way is cut by the phone's marks", () => {
  const steer: Message = { role: "user", text: "Use staging", steeredRunId: "r1", time: at(5) };
  const marks = { r1: { marks: { "s:a": 0, "s:b": 9, ["p:" + at(5) + ":11"]: 9, "s:c": 22 }, text: "Checking. Now staging. Almost" } };
  const items = chatTimeline(input({ messages: [ask, steer], running: run({ steps: [step("a", 1), step("b", 3), step("c", 7, { status: "Running" })] }), live: { stream: "Checking. Now staging. Almost" }, marks }));
  assert.deepEqual(shape(items), ["user:Do the thing", "text:Checking.", "user:Use staging", "text:Now staging.", "live:Almost"]);
});

// ── Updates ──────────────────────────────────────────────────────────────────────────────────────

test("Updates governs interim texts: in the chat while it runs, and in the line once it ended", () => {
  const hidden = underWay({ updates: false });
  assert.deepEqual(shape(hidden), ["user:Do the thing", "user:Staging", "live:Deploying"]);
  const fold = chatTimeline(input({ timeline: true, messages: worked, runs: { r1 }, prefs: { work: "lines", updates: false } }));
  assert.deepEqual(inside(fold), ["thought:Read the deploy log before anything.", "step:s1", "step:h1", "step:s2", "you:Only staging, please", "step:s3", "you:Restart the staging server?: Yes", "step:s4"]);
  // The reply is never folded or hidden.
  assert.equal(shape(fold).at(-2), "assistant:Restarted. Staging is healthy again.");
});

test("nothing the person said moves above what came before it", () => {
  const items = chatTimeline(input({ timeline: true, messages: worked, runs: { r1 } }));
  const said = items.flatMap((item) => (item.kind === "message" ? [item.index] : []));
  assert.deepEqual(said, [...said].sort((a, b) => a - b));
});

test("a line that didn't change is the same row the next time", () => {
  const make = () => inlineFinishedFolds(chatTimeline(input({ timeline: true, messages: worked, runs: { r1 } })));
  const first = reuseItems(undefined, make());
  const second = reuseItems(first.byKey, make());
  assert.equal(second.items.at(-1), first.items.at(-1));
});

// ── Group chats ──────────────────────────────────────────────────────────────────────────────────

test("a group chat keeps each member's reply in turn, with interim texts in the line under the last reply", () => {
  const note: Message = { role: "assistant", text: "Mira: checking the calendar.", runId: "r1", botId: "mira", time: at(1), interim: true };
  const first: Message = { role: "assistant", text: "Mira here.", runId: "r1", botId: "mira", time: at(3) };
  const second: Message = { role: "assistant", text: "Otto here.", runId: "r1", botId: "otto", time: at(6) };
  const done = run({ status: "Completed", finished: at(8), steps: [step("a", 2)] });
  const items = chatTimeline(input({ group: true, timeline: true, messages: [ask, note, first, second], runs: { r1: done } }));
  assert.deepEqual(shape(items), ["user:Do the thing", "assistant:Mira here.", "assistant:Otto here.", "fold:Completed · 1 action · 1 update · 8s"]);
  assert.deepEqual(inside(items), ["text:Mira: checking the calendar.", "step:a"]);
  const last = items.at(-2);
  assert.ok(last?.kind === "message" && last.end);

  // While it runs: each reply in turn, the interim text in its place, and the text being written.
  const running = run({ steps: [step("a", 2)] });
  const live = chatTimeline(input({ group: true, timeline: true, messages: [ask, note, first], running, live: { stream: "Otto: on it" } }));
  assert.equal(live.find((item) => item.kind === "text")?.botId, "mira", "it reads under its writer's name");
  assert.deepEqual(shape(live), ["user:Do the thing", "text:Mira: checking the calendar.", "assistant:Mira here.", "live:Otto: on it"]);
});

// ── Inline reply footer & the message menu ───────────────────────────────────────────────────────

test("inlineFinishedFolds puts a finished line on its final reply while a reply-less turn keeps its own row", () => {
  const finished = chatTimeline(input({ timeline: true, messages: worked, runs: { r1 } }));
  const inlined = inlineFinishedFolds(finished);
  assert.deepEqual(shape(inlined), ["user:Check the deploy and fix what's broken", "user:Only staging, please", "user:Yes", "assistant:Restarted. Staging is healthy again."]);
  const reply = inlined.at(-1);
  assert.ok(reply?.kind === "message" && reply.fold?.kind === "fold" && reply.fold.run.id === "r1");
  assert.equal(reply.fold.line, "Completed · 5 actions · 2 updates · 52s");

  // A failed step is said in the line, in the danger colour.
  const failedRun = { ...r1, steps: workedSteps.map((s) => (s.id === "s4" ? { ...s, status: "Failed" } : s)) };
  const failedReply = inlineFinishedFolds(chatTimeline(input({ timeline: true, messages: worked, runs: { r1: failedRun } }))).at(-1);
  assert.ok(failedReply?.kind === "message" && failedReply.fold);
  assert.equal(failedReply.fold.failed, "1 failed");

  // Reply-less turn keeps its standalone line row.
  const toolsOnly = inlineFinishedFolds(chatTimeline(input({ messages: [ask], runs: { r1: run({ status: "Completed", finished: at(4), steps: [step("a", 1)] }) } })));
  assert.deepEqual(shape(toolsOnly), ["user:Do the thing", "fold:Completed · 1 action · 4s"]);

  // reuseItems keeps the message when its line is unchanged, and replaces it when the line changes.
  const firstPass = reuseItems(new Map(), inlined);
  const secondPass = reuseItems(firstPass.byKey, inlineFinishedFolds(chatTimeline(input({ timeline: true, messages: worked, runs: { r1 } }))));
  assert.equal(secondPass.items.at(-1), firstPass.items.at(-1), "unchanged inlined line keeps message row identity");
  const changedPass = reuseItems(firstPass.byKey, inlineFinishedFolds(chatTimeline(input({ timeline: true, messages: worked, runs: { r1: failedRun } }))));
  assert.notEqual(changedPass.items.at(-1), firstPass.items.at(-1), "changed inlined line updates message row");
});

test("runActivityMenuSummary summarizes inspectable run activity regardless of display settings", () => {
  assert.equal(runActivityMenuSummary(run({ status: "Completed", finished: at(5) })), undefined);
  assert.deepEqual(runActivityMenuSummary(r1), { detail: "52s · 5 steps", failed: false });
  const failedRun = { ...r1, steps: workedSteps.map((s) => (s.id === "s4" ? { ...s, status: "Failed" } : s)) };
  assert.deepEqual(runActivityMenuSummary(failedRun), { detail: "52s · 5 steps", failed: false });
  assert.deepEqual(
    runActivityMenuSummary(run({ status: "Completed", finished: at(7), reasoning: [{ id: "t1", text: "Comparing options.", started: at(1) }] })),
    { detail: "7s", failed: false },
  );
  assert.deepEqual(
    runActivityMenuSummary(run({ status: "Completed", finished: at(3), usedTools: ["bash", "grep"] })),
    { detail: "3s · 2 steps", failed: false },
  );
});

test("every interim text reads as a reply while the turn works; finished, they settle into the line", () => {
  const liveItems = underWay({ work: "full", updates: true });
  const liveTexts = liveItems.filter((item): item is Extract<typeof item, { kind: "text" }> => item.kind === "text");
  assert.deepEqual(liveTexts.map((t) => t.text), ["Let me look at the logs.", "Staging it is."]);
  // Once the turn finishes, its interim texts are in its line, not the chat.
  const reply: Message = { role: "assistant", text: "Deployed.", runId: "r1", time: at(10) };
  const done = { ...liveRun, status: "Completed", finished: at(11), steps: liveSteps.map((s) => ({ ...s, status: "Done" })) };
  const finishedItems = chatTimeline(input({ timeline: true, messages: [ask, interim, answer, second, reply], runs: { r1: done }, prefs: { work: "full", updates: true } }));
  assert.equal(finishedItems.some((item) => item.kind === "text"), false);
  assert.deepEqual(inside(finishedItems).filter((entry) => entry.startsWith("text:")), ["text:Let me look at the logs.", "text:Staging it is."]);
});
