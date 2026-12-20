// What a turn becomes in the phone's chat (direction C of the work display, 2026-12-09): while it
// runs, no step, island or status row (the rail's live segment has its step and clock) and only its
// newest thought as it streams, then the reply; once it ended, one quiet line under its reply (none
// with Work in chat Off), which says how a turn that didn't finish ended. Also what is left of the
// island's model: a thought's heading, a turn's lines in order, and the live segment's heading.
// src/features/chat/turn.ts and src/features/chat/islandModel.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message, Reasoning, Run, Step } from "../src/link/types";
import { islandLines, liveDoing, thinkingHeading, thoughtParts } from "../src/features/chat/islandModel";
import { chatTimeline, type Item, liveRowVisible, resolveLiveBody, type TimelineInput, type TurnPrefs } from "../src/features/chat/turn";

const T0 = 1_700_000_000_000;
const at = (seconds: number) => T0 + seconds * 1000;
const step = (id: string, seconds: number, more: Partial<Step> = {}): Step => ({ id, name: "bash", label: "Ran " + id, status: "Done", started: at(seconds), finished: at(seconds + 1), ...more });
const thought = (id: string, seconds: number, text: string): Reasoning => ({ id, text, started: at(seconds) });
const run = (more: Partial<Run> = {}): Run => ({ id: "r1", chatId: "c1", title: "Trip", time: at(0), status: "Working", ...more });
const ask: Message = { role: "user", text: "Find the cheapest way to Austin", runId: "r1", time: at(0) };

const LINES: TurnPrefs = { work: "lines" };
const input = (more: Partial<TimelineInput>): TimelineInput => ({ messages: [], from: 0, runs: {}, timeline: true, group: false, prefs: LINES, ...more });

function shape(items: Item[]): string[] {
  return items.map((item) => {
    if (item.kind === "message") return (item.message.interim ? "interim" : item.message.role) + ":" + item.message.text;
    if (item.kind === "fold") return "fold" + (item.open ? "(open)" : "") + ":" + item.line;
    if (item.kind === "live") return "live:" + item.text + (item.thinking ? "+thinking:" + item.thinking : "");
    if (item.kind === "text") return "text:" + item.text;
    if (item.kind === "ended") return "ended:" + item.ending.label + (item.lined ? " (lined)" : "") + (item.retry ? " (try again)" : "");
    return item.kind;
  });
}

const working = run({
  steps: [step("a", 2), step("b", 3), step("c", 4), step("d", 5), step("e", 6, { status: "Running", finished: undefined })],
  reasoning: [thought("t1", 1, "**Planning the search** First the outbound legs.")],
});
const update: Message = { role: "assistant", text: "Found three nonstop options under $300.", runId: "r1", time: at(4.5), interim: true };

// ── While a turn runs ────────────────────────────────────────────────────────────────────────────

test("while a turn runs, no step, island or status row is in the chat: updates where they came, then the text being written", () => {
  for (const work of ["off", "lines", "full"] as const) {
    const items = chatTimeline(input({ messages: [ask, update], running: working, live: { stream: "Alta Air 214 is the pick" }, prefs: { work } }));
    assert.deepEqual(shape(items), ["user:" + ask.text, "text:" + update.text, "live:Alta Air 214 is the pick"], work);
    const kinds = new Set<string>(items.map((item) => item.kind));
    for (const gone of ["work", "thought", "crew", "activity", "fold"]) assert.equal(kinds.has(gone), false, work + ": no " + gone + " row");
  }
});

test("while it only thinks, the live row streams its newest thought (none with Off), which grows in place", () => {
  const thinking = run({ steps: [step("a", 1)], reasoning: [thought("t0", 0.5, "Old thought."), thought("t1", 3, "**Comparing fares** Alta Air lands at 12:40")] });
  const items = chatTimeline(input({ messages: [ask], running: thinking, live: { stream: "" } }));
  assert.deepEqual(shape(items), ["user:" + ask.text, "live:+thinking:**Comparing fares** Alta Air lands at 12:40"]);
  const live = items.at(-1);
  assert.ok(live?.kind === "live");
  assert.deepEqual(live.reasoningIds, ["t1"], "it follows the newest thought only");
  assert.equal(live.reserve, true, "room under the text for the reply's footer and its line");
  // The row gets the thought as written, title and all: LiveTurn takes its one headline from it.
  const titled = chatTimeline(input({ messages: [ask], running: run({ reasoning: [thought("t1", 3, "**Comparing fares**\n\nAlta Air lands at 12:40 \n")] }), live: { stream: "" } })).at(-1);
  assert.ok(titled?.kind === "live");
  assert.equal(titled.thinking, "**Comparing fares**\n\nAlta Air lands at 12:40");
  // The thought grows: the row reads it from the run under way, without being made again.
  const grown = run({ ...thinking, reasoning: [thinking.reasoning![0], { ...thinking.reasoning![1], text: "**Comparing fares** Alta Air lands at 12:40, early enough." }] });
  assert.equal(resolveLiveBody(live, { stream: "", thinking: "" }, grown).thinking, "**Comparing fares** Alta Air lands at 12:40, early enough.");
  assert.equal(liveRowVisible(live, { stream: "", thinking: "" }, grown, LINES), true);
  // Off: nothing in the chat until the reply; the rail says what is happening.
  const off = chatTimeline(input({ messages: [ask], running: thinking, live: { stream: "" }, prefs: { work: "off" } }));
  assert.deepEqual(shape(off), ["user:" + ask.text]);
  // A thought before an update is not the newest part any more.
  const stale = chatTimeline(input({ messages: [ask, { ...update, time: at(5) }], running: thinking, live: { stream: "" } }));
  assert.deepEqual(shape(stale), ["user:" + ask.text, "text:" + update.text]);
});

test("updates off: they stay out of the chat, and the newest thought is still the newest thing drawn", () => {
  const items = chatTimeline(input({ messages: [ask, update], running: working, live: { stream: "" }, prefs: { work: "lines", updates: false } }));
  assert.deepEqual(shape(items), ["user:" + ask.text, "live:+thinking:**Planning the search** First the outbound legs."]);
});

// ── Once it ended ────────────────────────────────────────────────────────────────────────────────

test("a finished turn is one quiet line under its reply; Full starts it open; Off draws none", () => {
  const done = run({ ...working, status: "Completed", finished: at(134), steps: working.steps?.map((s) => ({ ...s, status: "Done", finished: s.started + 1000 })) });
  const steer: Message = { role: "user", text: "Aisle seat please", steeredRunId: "r1", time: at(5.5) };
  const answer: Message = { role: "assistant", text: "Alta Air 214 is the pick.", runId: "r1", time: at(130) };
  const items = chatTimeline(input({ messages: [ask, update, steer, answer], runs: { r1: done } }));
  assert.deepEqual(shape(items), ["user:" + ask.text, "user:Aisle seat please", "assistant:" + answer.text, "fold:Worked 2m 14s · 5 steps"]);
  const fold = items.at(-1);
  assert.ok(fold?.kind === "fold" && fold.key === "f:r1");
  assert.equal(fold.spoken, "Worked 2 minutes 14 seconds, 5 steps");
  assert.deepEqual(fold.entries.map((entry) => entry.kind + ":" + entry.key), ["thought:r:t1", "step:s:a", "step:s:b", "step:s:c", "text:i1", "step:s:d", "person:p2", "step:s:e"]);
  assert.equal(shape(chatTimeline(input({ messages: [ask, update, steer, answer], runs: { r1: done }, prefs: { work: "full" } }))).at(-1), "fold(open):Worked 2m 14s · 5 steps");
  assert.deepEqual(shape(chatTimeline(input({ messages: [ask, update, steer, answer], runs: { r1: done }, prefs: { work: "off" } }))), ["user:" + ask.text, "user:Aisle seat please", "assistant:" + answer.text]);
  // Updates off: they stay out of the line's story too.
  const quiet = chatTimeline(input({ messages: [ask, update, answer], runs: { r1: done }, prefs: { work: "lines", updates: false } })).at(-1);
  assert.ok(quiet?.kind === "fold");
  assert.equal(quiet.entries.some((entry) => entry.kind === "text"), false);
});

test("a failed step is called out in the line", () => {
  const failing = run({ status: "Completed", finished: at(62), steps: [step("a", 2), step("b", 3, { status: "Failed" }), step("c", 4)] });
  const answer: Message = { role: "assistant", text: "Fixed it.", runId: "r1", time: at(60) };
  const fold = chatTimeline(input({ messages: [ask, answer], runs: { r1: failing } })).at(-1);
  assert.ok(fold?.kind === "fold");
  assert.deepEqual([fold.lead, fold.count, fold.failed, fold.line], ["Worked 1m 2s", "3 steps", "1 failed", "Worked 1m 2s · 3 steps · 1 failed"]);
  assert.equal(fold.spoken, "Worked 1 minute 2 seconds, 3 steps, 1 failed");
});

test("a turn that ended badly says so in its line, and its note keeps Try again under it", () => {
  const steps = [step("a", 2), step("b", 3)];
  const answer: Message = { role: "assistant", text: "Partial answer.", runId: "r1", time: at(10) };
  const stopped = run({ status: "Stopped", finished: at(190), steps, detail: "The computer went offline." });
  const items = chatTimeline(input({ messages: [ask, answer], runs: { r1: stopped } }));
  assert.deepEqual(shape(items).slice(-2), ["fold:Stopped after 3m 10s · 2 steps", "ended:Stopped (lined) (try again)"]);
  const fold = items.find((item) => item.kind === "fold");
  assert.ok(fold?.kind === "fold");
  assert.equal(fold.ending, "stopped");
  assert.equal(fold.spoken, "Stopped after 3 minutes 10 seconds, 2 steps");

  const old = run({ status: "Interrupted", steps });
  assert.equal(chatTimeline(input({ messages: [ask, answer], runs: { r1: old } })).find((item) => item.kind === "fold")?.line, "Interrupted · 2 steps", "no finish time: the outcome alone");
  const failed = chatTimeline(input({ messages: [ask, answer], runs: { r1: run({ status: "Needs you", ending: "failed", finished: at(8), steps }) } }));
  assert.equal(failed.find((item) => item.kind === "fold")?.line, "Failed after 8s · 2 steps");
  const done = chatTimeline(input({ messages: [ask, answer], runs: { r1: run({ status: "Completed", finished: at(42), steps }) } })).find((item) => item.kind === "fold");
  assert.ok(done?.kind === "fold");
  assert.equal(done.line, "Worked 42s · 2 steps");
  assert.equal(done.ending, undefined);
  // Off: no line, so the note says how it ended itself.
  assert.deepEqual(shape(chatTimeline(input({ messages: [ask, answer], runs: { r1: stopped }, prefs: { work: "off" } }))).slice(-1), ["ended:Stopped (try again)"]);
});

test("a turn whose only activity was an update still has its line, with the update inside", () => {
  const finished = run({ status: "Completed", finished: at(30) });
  const answer: Message = { role: "assistant", text: "All done.", runId: "r1", time: at(29) };
  const items = chatTimeline(input({ messages: [ask, update, answer], runs: { r1: finished } }));
  assert.deepEqual(shape(items), ["user:" + ask.text, "assistant:" + answer.text, "fold:Worked 30s"]);
  const fold = items.at(-1);
  assert.ok(fold?.kind === "fold");
  assert.deepEqual(fold.entries.map((entry) => entry.kind), ["text"], "the update is in the line, so it reaches the activity view");
});

// ── What is left of the island's model ───────────────────────────────────────────────────────────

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

test("the live segment's words: the running step, else the newest thought's heading (not with Off), else what the computer says", () => {
  const thinking = run({ steps: [step("a", 1)], reasoning: [thought("t1", 3, "**Comparing fares** Alta Air…")] });
  assert.equal(thinkingHeading(thinking), "Comparing fares", "the newest line is a thought and nothing runs");
  assert.equal(thinkingHeading(run({ steps: [step("a", 1, { status: "Running", finished: undefined })], reasoning: [thought("t1", 3, "**Comparing**")] })), undefined, "a running step: the bot is working");
  assert.equal(thinkingHeading(run({ steps: [step("a", 5)], reasoning: [thought("t1", 3, "**Comparing**")] })), undefined, "a step came after the thought");
  assert.equal(thinkingHeading(run({ steps: [] })), undefined);
  const running = run({ steps: [step("a", 1, { status: "Running", finished: undefined, input: JSON.stringify({ command: "npm test" }) })] });
  assert.equal(liveDoing(running, "Coding…", true), "npm test");
  const onlyThinking = run({ steps: [step("a", 1)], reasoning: [thought("t1", 3, "**Comparing fares** Alta Air…")] });
  assert.equal(liveDoing(onlyThinking, "Thinking…", true), "Comparing fares");
  assert.equal(liveDoing(onlyThinking, "Thinking…", false), "Thinking…", "Off: no thought's words");
  assert.equal(liveDoing(undefined, "", true), undefined);
  assert.equal(liveDoing(run({ steps: [step("h", 1, { status: "Running", finished: undefined, agentId: "x" })] }), "Coding…", true), "Coding…", "a helper's step is the Agents segment's");
});

test("phone LiveThought renders the headline it is given as it is: no clamp, fade mask, or ellipsis of its own", async () => {
  const { createElement: el } = await import("react");
  const { mount, phoneModule } = await import("./render-phone");
  const native = { View: "View", Text: "Text" };
  const T = (props: Record<string, unknown>) => el("T", props);
  const { LiveThought } = phoneModule("../src/features/chat/LiveThought", {
    "@/ui/Shimmer": { Shimmer: "Shimmer" },
    "react-native": native,
    "@/ui": { T },
    "./bits": { workWidth: { maxWidth: 600 } },
  }) as { LiveThought: (props: { text: string }) => unknown };

  // LiveTurn takes the headline; this row must not take one of it again.
  const headline = "Checking how a renewal applies the same coupon a second time on plan changes";
  const tree = await mount(el(LiveThought, { text: headline }));
  try {
    const textNode = tree.root.root.findByType("T" as never);
    const shimmer = tree.root.root.findByType("Shimmer" as never);
    assert.equal(shimmer.props.smooth, true);
    assert.equal(shimmer.props.lit.props.children, headline);
    assert.equal(textNode.props.children, headline, "renders the headline whole");
    assert.equal(textNode.props.numberOfLines, undefined, "no line clamp");
    assert.equal(textNode.props.ellipsizeMode, undefined, "no truncation ellipsis");
    for (const view of tree.root.root.findAllByType("View" as never)) {
      const style = view.props.style as Record<string, unknown> | undefined;
      assert.equal(style?.maxHeight, undefined, "no maxHeight clamp");
      assert.equal(style?.overflow, undefined, "no overflow hidden clipping");
    }
    assert.equal(tree.root.root.findAll((node) => String(node.type).includes("Mask") || String(node.type).includes("Svg")).length, 0, "no fade mask");
  } finally {
    await tree.unmount();
  }
});

test("phone LiveTurn shows a thought as one headline, taken once from the whole thought", async () => {
  const { createElement: el } = await import("react");
  const { mount, phoneModule } = await import("./render-phone");
  const state = { parts: {}, running: {}, texts: {} as Record<string, { stream: string; thinking: string }> };
  const { LiveTurn } = phoneModule("../src/features/chat/LiveTurn", {
    "react-native": { View: "View", Text: "Text", StyleSheet: { hairlineWidth: 1 } },
    "@/state/store": { useApp: (select: (s: typeof state) => unknown) => select(state) },
    "@/state/chatPrefs": { useChatPrefs: (select: (p: Record<string, unknown>) => unknown) => select({ work: "lines", showThinking: true, updates: true, markdown: true }) },
    "@/state/prefs": { usePrefs: (select: (p: Record<string, unknown>) => unknown) => select({ agentMessages: "canvas", agentBubbleColor: "theme" }) },
    "@/ui": { BotAvatar: "BotAvatar", Markdown: "Markdown", T: "T", space: { sm: 8 }, useTheme: () => ({ colors: { surface: "#ffffff", ink: "#111111", line: "#e5e5e5" } }) },
    "./Aside": { Aside: "Aside" },
    "./LiveThought": { LiveThought: "LiveThought" },
  }) as { LiveTurn: (props: Record<string, unknown>) => unknown };
  const shown = async (thinking: string) => {
    const item = chatTimeline(input({ messages: [ask], running: run({ reasoning: [thought("t1", 3, thinking)] }), live: { stream: "" } })).at(-1);
    assert.ok(item?.kind === "live");
    const tree = await mount(el(LiveTurn as never, { chatId: "c1", bots: new Map(), group: false, item }));
    try {
      return tree.root.root.findAllByType("LiveThought" as never).map((node) => node.props.text as string);
    } finally {
      await tree.unmount();
    }
  };

  // A model that titles its thoughts: the title holds while its paragraphs stream under it in Activity.
  assert.deepEqual(await shown("**Comparing fares**\n\nAlta Air lands at 12:40.\n\nThe later one is $40 less but lands after the meeting starts."), ["Comparing fares"]);
  // A model that writes prose: one sentence of the newest paragraph, with room for 256 characters.
  // Longer than an Activity heading, so a second, shorter cut would show.
  const sentence = "The renewal path applies the same coupon a second time when a customer changes plans in the middle of a billing cycle";
  assert.ok(sentence.length > 80 && sentence.length <= 256);
  assert.deepEqual(await shown("First I read how checkout totals the cart.\n\n" + sentence + ". Next is the case where a customer changes plans mid-cycle."), [sentence]);
  // The reply takes the thought's place once it starts.
  state.texts = { c1: { stream: "Here is the fix.", thinking: "" } };
  assert.deepEqual(await shown("**Comparing fares**\n\nAlta Air lands at 12:40."), []);
});

test("phone turn timeline filters Updates, Thinking, and Tool calls independently while preserving replies and Activity", () => {
  const mixed = run({
    status: "Completed",
    finished: at(42),
    steps: [step("a", 4), step("b", 12)],
    reasoning: [thought("t1", 2, "Checking route configuration.")],
  });
  const reply: Message = { role: "assistant", text: "Route updated.", runId: "r1", time: at(42) };
  const base = { messages: [ask, update, reply], runs: { r1: mixed } };

  // Thinking off hides only thoughts in the finished fold.
  const noThink = chatTimeline(input({ ...base, prefs: { work: "lines", updates: true, showThinking: false, tools: true } }));
  const foldNoThink = noThink.find((item) => item.kind === "fold");
  assert.ok(foldNoThink?.kind === "fold");
  assert.equal(foldNoThink.entries.some((e) => e.kind === "thought"), false);
  assert.equal(foldNoThink.entries.some((e) => e.kind === "step"), true);
  assert.equal(foldNoThink.entries.some((e) => e.kind === "text"), true);

  // Tool calls off hides only steps and step counts; thoughts still render as Thought for 42s.
  const noTools = chatTimeline(input({ ...base, prefs: { work: "lines", updates: false, showThinking: true, tools: false } }));
  const foldNoTools = noTools.find((item) => item.kind === "fold");
  assert.ok(foldNoTools?.kind === "fold");
  assert.equal(foldNoTools.line, "Thought for 42s");
  assert.equal(foldNoTools.entries.some((e) => e.kind === "step"), false);
  assert.equal(foldNoTools.entries.some((e) => e.kind === "thought"), true);
  assert.equal(foldNoTools.entries.some((e) => e.kind === "text"), false);

  // When a turn only had tool calls and Tool calls is off, no empty fold row appears while the reply stays.
  const toolsOnly = run({ status: "Completed", finished: at(10), steps: [step("a", 2)] });
  const hiddenTools = chatTimeline(input({ messages: [ask, reply], runs: { r1: toolsOnly }, prefs: { work: "lines", updates: true, showThinking: true, tools: false } }));
  assert.deepEqual(shape(hiddenTools), ["user:" + ask.text, "assistant:" + reply.text]);

  // Work in chat Off with Thinking On still shows live thinking while streaming, and omits the finished fold.
  const liveRun = run({ reasoning: [thought("t1", 1, "Para one.\n\nPara two streaming whole")] });
  const liveItems = chatTimeline(input({ messages: [ask], running: liveRun, live: { stream: "" }, prefs: { work: "off", updates: true, showThinking: true, tools: false } }));
  // The live item carries the thought as written; LiveTurn takes its one headline from it.
  assert.deepEqual(shape(liveItems), ["user:" + ask.text, "live:+thinking:Para one.\n\nPara two streaming whole"]);

  // Thinking off hides live thinking even when Work in chat is Lines.
  const noLiveThink = chatTimeline(input({ messages: [ask], running: liveRun, live: { stream: "" }, prefs: { work: "lines", updates: true, showThinking: false, tools: true } }));
  assert.deepEqual(shape(noLiveThink), ["user:" + ask.text]);
});

test("phone RunActivity still shows interim updates, thoughts, and tool calls when all three chat switches are off", async () => {
  const { readFileSync } = await import("node:fs");
  const { storyChapters } = await import("../src/features/chat/activityStory");
  const source = readFileSync(new URL("../src/features/chat/RunActivity.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /!showUpdates/, "RunActivity never gates updates on the Updates switch");
  const r = run({
    status: "Completed",
    finished: at(30),
    reasoning: [thought("t1", 2, "Checking logs.")],
    steps: [step("a", 5)],
  });
  const chapters = storyChapters(r, [{ key: "u1", at: 10, text: "Found the cause." }]);
  assert.ok(chapters.some((chapter) => chapter.thought?.text === "Checking logs."));
  assert.ok(chapters.some((chapter) => chapter.steps.length === 1));
  assert.ok(chapters.some((chapter) => chapter.items.some((item) => item.kind === "update" && item.update.text === "Found the cause.")));
});
