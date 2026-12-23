// A turn's work as story lines (src/shared/workStory.ts), shared with the phone: one line for each
// stretch of work between two thoughts, a failed step as a line of its own, the folded line under a
// reply and what a screen reader hears, and Settings › Chat › Work in chat read from the old pair of
// choices (Steps and Thinking). The phone runs these same cases (mobile/tests/desktop-shared.test.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { errorExcerpt, pairOfWork, plainNote, settleWorkSwitches, spokenTime, storyLines, stuckSteps, syncedSwitches, syncedWork, workEvents, workFromPair, workLine, workTime } from "../src/shared/workStory.ts";
import { CHAT_DISPLAY_SWITCHES_CAP, CHAT_WORK, WORK_PAIRS, chatDisplayField, cleanChatDisplay } from "../desktop/link/settings-sync.mjs";

const T0 = 1_700_000_000_000;
const at = (s) => T0 + s * 1000;
const WORDS = {
  read: ["Read a file", "Read %d files"],
  edit: ["Edited a file", "Edited %d files"],
  command: ["Ran a command", "Ran %d commands"],
  "search-files": ["Searched files", "Searched files %d times"],
  "web-page": ["Read a web page", "Read %d web pages"],
};
// The app passes its own words for a run of steps of one kind (activityModel's summarizeSteps).
const words = (steps) => {
  const [one, many] = WORDS[steps[0].kind] ?? ["Used a tool", "Used %d tools"];
  return steps.length === 1 ? one : many.replace("%d", String(steps.length));
};
const step = (id, kind, s, more = {}) => ({ kind: "step", key: "s:" + id, step: { id, kind, status: "Done", started: at(s), finished: at(s + 1), headline: kind + " " + id, ...more } });
const thought = (id, text) => ({ kind: "thought", key: "r:" + id, text });
const shape = (lines) => lines.map((line) => (line.kind === "stretch" ? "stretch:" + line.words : line.kind === "failed" ? "failed:" + line.words : line.kind + ":" + line.text));

test("one line for each stretch of work between two thoughts, with its kinds counted in the app's words", () => {
  const lines = storyLines(
    [
      thought("a", "Coupons apply in cart.total() and again on renewal."),
      step("1", "read", 1), step("2", "read", 2), step("3", "search-files", 3), step("4", "read", 4),
      thought("b", "Renewal should reuse the cart's discounted total."),
      step("5", "edit", 10, { added: 9, removed: 7 }), step("6", "command", 12), step("7", "edit", 14, { added: 6, removed: 6 }), step("8", "command", 16, { finished: at(22) }),
    ],
    words,
  );
  assert.deepEqual(shape(lines), [
    "thought:Coupons apply in cart.total() and again on renewal.",
    "stretch:Read 3 files, searched files",
    "thought:Renewal should reuse the cart's discounted total.",
    "stretch:Edited 2 files +15 −13, ran 2 commands",
  ]);
  const work = lines[3];
  assert.deepEqual(work.stepIds, ["5", "6", "7", "8"], "a stretch's line opens the steps it stands for");
  assert.equal(work.ms, 12_000, "a stretch takes from its first step's start to its last step's end");
  assert.equal(work.time, "12s");
  assert.equal(work.spoken, "Edited 2 files, 15 lines added, 13 removed, ran 2 commands, 12 seconds");
  assert.equal(lines[1].running, false);
});

test("a failed step is never folded into a stretch: it is its own line, with what failed", () => {
  const lines = storyLines(
    [
      thought("a", "Run the tests."),
      step("1", "read", 1),
      step("2", "command", 2, { status: "Failed", headline: "npm test checkout", error: "✕ renewal applies coupon once\nexpected 90.00, received 81.00", finished: at(9) }),
      step("3", "edit", 10, { added: 2, removed: 1 }),
    ],
    words,
  );
  assert.deepEqual(shape(lines), ["thought:Run the tests.", "stretch:Read a file", "failed:npm test checkout", "stretch:Edited a file +2 −1"]);
  const failed = lines[2];
  assert.equal(failed.stepId, "2");
  assert.equal(failed.error, "✕ renewal applies coupon once\nexpected 90.00, received 81.00");
  assert.equal(failed.time, "7s");
  assert.equal(failed.spoken, "Failed: npm test checkout, 7 seconds. ✕ renewal applies coupon once. expected 90.00, received 81.00");
});

test("what the bot said and what the person steered with break a stretch too; thoughts in a row stay apart", () => {
  const lines = storyLines(
    [step("1", "read", 1), { kind: "said", key: "t1", text: "Found it." }, step("2", "read", 2), { kind: "person", key: "p1", text: "Use staging" }, thought("a", "One."), thought("b", "Two.")],
    words,
  );
  assert.deepEqual(shape(lines), ["stretch:Read a file", "said:Found it.", "stretch:Read a file", "person:Use staging", "thought:One.", "thought:Two."]);
  assert.deepEqual(storyLines([], words), []);
});

test("forty steps and three thoughts open to six lines, however the steps fall", () => {
  const entries = [];
  let s = 0;
  for (const [n, count] of [["a", 12], ["b", 20], ["c", 8]]) {
    entries.push(thought(n, "Thought " + n));
    // The app gives an edit its lines; other kinds have none.
    for (let i = 0; i < count; i++) entries.push(step(n + i, i % 3 === 0 ? "edit" : i % 3 === 1 ? "read" : "command", s++, i % 3 === 0 ? { added: 1, removed: 1 } : {}));
  }
  const lines = storyLines(entries, words);
  assert.equal(lines.length, 6);
  assert.equal(lines.filter((line) => line.kind === "stretch").reduce((sum, line) => sum + line.stepIds.length, 0), 40);
  assert.equal(lines[1].words, "Edited 4 files +4 −4, read 4 files, +1 more");
});

test("a long stretch names two kinds and keeps all calls", () => {
  const lines = storyLines([step("1", "read", 1), step("2", "edit", 2), step("3", "command", 3), step("4", "search-files", 4), step("5", "web-page", 5)], words);
  assert.equal(lines[0].words, "Read a file, edited a file, +3 more");
  assert.equal(lines[0].stepIds.length, 5, "every step is still under it");
});

test("read counts use full paths without dropping repeated calls or conflating basenames", () => {
  const [line] = storyLines(["a/index.ts", "a/index.ts", "b/index.ts", undefined, undefined]
    .map((readPath, i) => step(String(i), "read", i, { readPath })), words);
  assert.equal(line.words, "Read 4 files");
  assert.deepEqual(line.stepIds, ["0", "1", "2", "3", "4"]);
});

test("a stretch still running has no time yet", () => {
  const [line] = storyLines([step("1", "command", 1, { status: "Running", finished: undefined })], words);
  assert.equal(line.running, true);
  assert.equal(line.ms, undefined);
  assert.equal(line.time, "");
  assert.equal(line.spoken, "Ran a command, running");
});

test("the folded line: how the turn ended, one count of events, time, and what a screen reader hears", () => {
  const done = workLine({ took: 192_000, events: 22 });
  assert.equal(done.text, "Completed · 22 events · 3m 12s");
  assert.equal(done.spoken, "Completed, 22 events, 3 minutes 12 seconds");
  assert.equal(workLine({ took: 1_000, events: 1 }).text, "Completed · 1 event · 1s");
  assert.equal(workLine({ took: 1_000, events: 0 }).text, "Completed · 1s", "no count without events");
  assert.equal(workLine({ events: 0 }).text, "Completed", "no time when nobody knows it");
  assert.equal(workLine({ took: 190_000, events: 16, ending: "stopped" }).text, "Stopped · 16 events · 3m 10s");
  for (const ending of ["failed", "timed-out", "interrupted"]) assert.equal(workLine({ events: 1, ending }).text, "Failed · 1 event", ending);
  assert.equal(workLine({ events: 1, attention: true }).lead, "Needs attention · 1 event", "work it started waits on the person");
  assert.equal(workLine({ took: 1_000, events: 3, extra: "2 still running" }).text, "Completed · 3 events · 1s · 2 still running");
});

test("events: every call, failed or not, every written update and every row, each once", () => {
  const update = "Looking now.";
  assert.equal(workEvents({ calls: ["a", "b"], updates: [] }), 2, "actions only");
  assert.equal(workEvents({ calls: [], updates: [update, "Nearly there."] }), 2, "updates only");
  assert.equal(workEvents({ calls: ["a", "b"], updates: [update] }), 3, "both, a failed call among them");
  // A helper's row has the id of the call that started it; a background command has a row and no call.
  assert.equal(workEvents({ calls: ["spawn", "a"], updates: [] }, ["spawn", "build"]), 3);
  assert.equal(workEvents({ calls: ["a", "a"], updates: ["MEDIA:/tmp/a.png", "  "] }), 1, "a picture alone is not a written update");
  // A turn saved before its steps were kept: its count, and the updates still in the chat.
  assert.equal(workEvents({ calls: [], updates: [update], older: 7 }), 8);
  assert.equal(workEvents({ calls: [], updates: [] }), 0);
});

test("a failed call stays outside the fold only when the turn stopped on it", () => {
  const steps = ["Failed", "Done", "Failed", "Failed"].map((status, id) => ({ id, status }));
  const ids = (ending, list = steps) => stuckSteps(list, ending).map((step) => step.id);
  assert.deepEqual(ids("failed"), [2, 3], "the first failure was worked around");
  assert.deepEqual(ids("timed-out"), [2, 3]);
  assert.deepEqual(ids(undefined), [], "a completed turn went on past its failures");
  assert.deepEqual(ids("stopped"), [], "the person stopped it");
  assert.deepEqual(ids("failed", steps.slice(0, 2)), []);
});

test("times as shown and as spoken", () => {
  assert.deepEqual([workTime(400), workTime(52_000), workTime(75_000), workTime(3_660_000)], ["1s", "52s", "1m 15s", "1h 1m"]);
  assert.deepEqual([spokenTime(1_000), spokenTime(42_000), spokenTime(60_000), spokenTime(3_720_000)], ["1 second", "42 seconds", "1 minute", "1 hour 2 minutes"]);
});

test("an error excerpt: the lines that say what failed, at most two", () => {
  assert.equal(errorExcerpt("> jest\n\nPASS a.test\n✕ renewal applies coupon once\n  expected 90.00, received 81.00\nTests: 1 failed"), "✕ renewal applies coupon once\nexpected 90.00, received 81.00");
  assert.equal(errorExcerpt("line one\nline two\nline three"), "line two\nline three", "no error words: the last two lines");
  assert.equal(errorExcerpt(""), undefined);
  assert.equal(errorExcerpt("x".repeat(300)).length, 120);
});

test("Work in chat from the old pair: Open steps or Open thinking is Full, everything else Lines, never Off", () => {
  assert.equal(workFromPair("folded", "folded"), "lines");
  assert.equal(workFromPair("show", "folded"), "full");
  assert.equal(workFromPair("open", "hidden"), "full");
  assert.equal(workFromPair("folded", "hide"), "lines", "thinking hidden with folded steps is Lines");
  assert.equal(workFromPair("folded", "show"), "full");
  assert.equal(workFromPair("failed", "folded"), "lines", "Failed only: a failure always shows in the line");
  assert.equal(workFromPair(undefined, undefined), "lines");
});

test("Work in chat as the old pair, for an older computer or phone, and back", () => {
  assert.deepEqual(pairOfWork("off"), { steps: "folded", thinking: "hidden" });
  assert.deepEqual(pairOfWork("lines"), { steps: "folded", thinking: "folded" });
  assert.deepEqual(pairOfWork("full"), { steps: "open", thinking: "open" });
  for (const work of ["lines", "full"]) assert.equal(workFromPair(pairOfWork(work).steps, pairOfWork(work).thinking), work);
  // The computer's copy of the table (link/settings-sync.mjs) says the same.
  assert.deepEqual(CHAT_WORK, ["off", "lines", "full"]);
  for (const work of CHAT_WORK) assert.deepEqual(WORK_PAIRS[work], pairOfWork(work));
});

test("a synced record: its own choice wins, an older device's pair is read, and this device's choice echoed back is kept", () => {
  assert.equal(syncedWork({ work: "off", steps: "folded", thinking: "folded" }, "lines"), "off");
  assert.equal(syncedWork({ steps: "open", thinking: "open" }, "lines"), "full", "an older phone picked Open");
  assert.equal(syncedWork({ steps: "folded", thinking: "hidden" }, "off"), undefined, "Off sent to an older computer comes back as its pair: kept");
  assert.equal(syncedWork({ steps: "folded", thinking: "folded" }, "off"), "lines", "an older device changed it");
  assert.equal(syncedWork({}, "full"), undefined);
  assert.equal(syncedWork({ work: "bogus" }, "full"), undefined);
});

test("the computer keeps Work in chat with the pair an older device reads, and drops it when an older device changes the pair", () => {
  const off = chatDisplayField({ work: "off" });
  assert.deepEqual([off.work, off.steps, off.thinking], ["off", "folded", "hidden"]);
  assert.equal(chatDisplayField({ updates: false }, off).work, "off", "another choice leaves it");
  const older = chatDisplayField({ steps: "open" }, off);
  assert.equal(older.work, undefined, "an older phone opened its steps: each device reads the pair now");
  assert.equal(older.steps, "open");
  assert.equal(chatDisplayField({ steps: "folded", thinking: "hidden" }, off).work, "off", "the same pair again keeps it");
  assert.equal(chatDisplayField({}).work, undefined, "a record from before it has none, and a device reads the pair");
  assert.throws(() => chatDisplayField({ work: "some" }), /off, lines, or full/);
  assert.deepEqual(cleanChatDisplay({ work: "full", steps: "open" }), { work: "full", steps: "open" });
  assert.equal(cleanChatDisplay({ work: "nope" }), null);
});

test("the colourful backdrops: a veil in dark mode only, and the desktop's sheet draws the values the contrast gate measures", async () => {
  const { backdropVeil, veiledColors, VEIL, VEILED_COLORS } = await import("../src/shared/backdropVeil.ts");
  assert.equal(backdropVeil("mesh", true), VEIL);
  assert.equal(backdropVeil("botkins", true), VEIL);
  assert.equal(backdropVeil("mesh", false), null, "light mode: the pale backdrop needs none");
  assert.equal(backdropVeil("clean", true), null, "a plain canvas gets none");
  assert.equal(backdropVeil("grid", true), null);
  const colors = { ink: "#fff", muted: "#a8a8a8", danger: "#ff9e94", success: "#93d6a8", info: "#9fcbe6", canvas: "#000" };
  assert.deepEqual(veiledColors(colors, "mesh", true), { ...colors, ...VEILED_COLORS, info: "#fff" }, "the rail's running count in ink");
  assert.equal(veiledColors(colors, "clean", true), null);
  const { readFileSync } = await import("node:fs");
  const { parseCss } = await import("../scripts/gates/css.mjs");
  const rules = parseCss(readFileSync(new URL("../src/chat.css", import.meta.url), "utf8"));
  const decls = (selector) => Object.fromEntries(rules.filter((rule) => rule.selectors.some((s) => s.includes(selector))).flatMap((rule) => rule.decls.map((d) => [d.prop, d.value.trim()])));
  const main = decls('[data-backdrop="mesh"], [data-backdrop="botkins"]) .chat-main');
  assert.equal(main["--muted"], VEILED_COLORS.muted);
  assert.equal(main["--danger"], VEILED_COLORS.danger);
  assert.equal(main["--success"], VEILED_COLORS.success);
  assert.equal(main["--info"], "var(--ink)");
  assert.equal(decls('[data-backdrop="mesh"], [data-backdrop="botkins"]) .chat-main::before').background, VEIL);
});

test("a thought's line is plain words: its Markdown marks go, its words and line breaks stay", () => {
  assert.equal(plainNote("**Finding where coupons apply**\nThe checkout route calls `applyCoupon` before _renewal_."), "Finding where coupons apply\nThe checkout route calls applyCoupon before renewal.");
  assert.equal(plainNote("## Plan\n> see [the docs](https://example.com/a) and ![a chart](x.png)"), "Plan\nsee the docs and a chart");
  assert.equal(plainNote("2 * 3 * 4 is 24, and snake_case_names stay"), "2 * 3 * 4 is 24, and snake_case_names stay", "a lone star or an underscore inside a word is not a mark");
  assert.equal(plainNote("```ts\nconst a = 1;\n```\n\n\n\nthen ~~this~~ that  "), "const a = 1;\n\nthen this that");
  assert.equal(plainNote(""), "");
});

test("settleWorkSwitches defaults new users to all three on and migrates from each Work in chat choice", () => {
  assert.deepEqual(settleWorkSwitches({}), { updates: true, showThinking: true, tools: true });
  assert.deepEqual(settleWorkSwitches({ work: "off", updates: true }), { updates: true, showThinking: true, tools: true });
  assert.deepEqual(settleWorkSwitches({ work: "off", updates: false }), { updates: false, showThinking: true, tools: true });
  assert.deepEqual(settleWorkSwitches({ work: "lines", updates: false }), { updates: false, showThinking: true, tools: true });
  assert.deepEqual(settleWorkSwitches({ work: "full", updates: true }), { updates: true, showThinking: true, tools: true });
  // Explicit switch choices override Work in chat and stay independent.
  assert.deepEqual(settleWorkSwitches({ work: "off", showThinking: true, tools: false, updates: true }), { updates: true, showThinking: true, tools: false });
  assert.deepEqual(settleWorkSwitches({ work: "full", showThinking: false, tools: true, updates: false }), { updates: false, showThinking: false, tools: true });
  // Legacy record without `work` respects hidden thinking while keeping tools on.
  assert.deepEqual(settleWorkSwitches({ thinking: "hidden" }), { updates: true, showThinking: false, tools: true });
  assert.deepEqual(settleWorkSwitches({}, false), { updates: true, showThinking: false, tools: true });
});

test("chatDisplayField and cleanChatDisplay validate and round-trip showThinking and tools alongside Work in chat", () => {
  assert.equal(CHAT_DISPLAY_SWITCHES_CAP, "chat-display-switches-v1");
  const fullNoThink = chatDisplayField({ work: "full", showThinking: false, tools: true, updates: false });
  assert.deepEqual([fullNoThink.work, fullNoThink.showThinking, fullNoThink.tools, fullNoThink.updates], ["full", false, true, false]);
  assert.deepEqual([fullNoThink.steps, fullNoThink.thinking], ["open", "hidden"], "older devices see hidden thinking with open steps");

  const flipTools = chatDisplayField({ tools: false }, fullNoThink);
  assert.deepEqual([flipTools.work, flipTools.showThinking, flipTools.tools, flipTools.updates], ["full", false, false, false], "toggling tools keeps work, showThinking, and updates intact");
  assert.equal(flipTools.steps, "folded");

  const flipThinkOn = chatDisplayField({ showThinking: true }, flipTools);
  assert.deepEqual([flipThinkOn.work, flipThinkOn.showThinking, flipThinkOn.tools, flipThinkOn.thinking], ["full", true, false, "open"]);

  const offWithLiveThinking = chatDisplayField({ work: "off", showThinking: true, tools: false });
  assert.deepEqual([offWithLiveThinking.work, offWithLiveThinking.showThinking, offWithLiveThinking.tools], ["off", true, false]);

  // Invalid switch values are rejected strictly by chatDisplayField and ignored leniently by cleanChatDisplay.
  assert.throws(() => chatDisplayField({ showThinking: "yes" }), /Choose on or off for showThinking/);
  assert.throws(() => chatDisplayField({ tools: 1 }), /Choose on or off for tools/);
  assert.deepEqual(cleanChatDisplay({ work: "lines", showThinking: false, tools: true, updates: false }), { work: "lines", showThinking: false, tools: true, updates: false });
  assert.deepEqual(cleanChatDisplay({ showThinking: "nope", tools: "nope", updates: true }), { updates: true });

  // Older-host payloads without showThinking/tools/work load cleanly and reconcile via syncedSwitches.
  const olderPayload = cleanChatDisplay({ steps: "folded", thinking: "folded", updates: false });
  assert.deepEqual(olderPayload, { steps: "folded", thinking: "folded", updates: false });
  assert.deepEqual(
    syncedSwitches(olderPayload, { work: "lines", showThinking: true, tools: true, updates: true }),
    { updates: false },
  );
  // Echoed legacy work:"off" pair from an older host does not overwrite an explicit local Thinking=on.
  assert.deepEqual(
    syncedSwitches({ steps: "folded", thinking: "hidden" }, { work: "off", showThinking: true, tools: false, updates: true }),
    {},
  );
});
