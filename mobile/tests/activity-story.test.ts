// The turn as a story, its crew and the crew's lanes (src/features/chat/activityStory.ts, the same
// file as the desktop app's src/activityStory.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { activeThoughtHeadline, activityView, crewLanes, crewLine, crewOf, storyChapters, thoughtHeading, thoughtBody, thoughtHeadline, type StoryRun, type StoryStep } from "../src/features/chat/activityStory";

const T0 = 1_700_000_000_000;
const at = (seconds: number) => T0 + seconds * 1000;
const step = (id: string, seconds: number, more: Partial<StoryStep> = {}): StoryStep => ({ id, name: "view", label: "view", status: "Done", started: at(seconds), finished: at(seconds + 1), ...more });
const thought = (id: string, seconds: number, text: string) => ({ id, text, started: at(seconds) });

test("each thought opens a chapter with the steps and updates after it, in order", () => {
  const run: StoryRun = {
    time: at(0),
    reasoning: [thought("t1", 2, "**Finding where coupons apply**\nThe route calls applyCoupon before tax."), thought("t2", 20, "Why the test fails. The discount runs twice.")],
    steps: [
      step("early", 1, { name: "grep", label: "grep" }),
      step("a", 3),
      step("b", 5, { name: "grep", label: "grep" }),
      step("c", 21, { name: "bash", label: "bash", status: "Failed" }),
      step("d", 25, { status: "Running", finished: undefined }),
    ],
  };
  const chapters = storyChapters(run, [{ key: "u1", at: at(22), text: "Found it: the coupon runs twice." }]);
  assert.deepEqual(
    chapters.map((c) => [c.heading, c.items.map((item) => item.key)]),
    [
      ["Searched files", ["step-early"]],
      ["Finding where coupons apply", ["step-a", "step-b"]],
      ["Why the test fails", ["step-c", "update-u1", "step-d"]],
    ],
    "what came before the first thought is a chapter of its own, headed by what it did",
  );
  assert.equal(chapters[1].thought?.snippet, "The route calls applyCoupon before tax.");
  assert.deepEqual(chapters[1].counts, [{ kind: "read", count: 1 }, { kind: "search-files", count: 1 }]);
  assert.deepEqual([chapters[2].failed, chapters[2].running], [1, true]);
  assert.equal(chapters[0].thought, undefined);
});

test("Activity pins parallel work once and reverses only the inspector history", () => {
  const running = { status: "Running", finished: undefined };
  const run = {
    time: T0, status: "Working", reasoning: [thought("t", 2, "Checking the result")],
    agents: [{ id: "helper", name: "Reviewer", started: at(3), ...running }],
    steps: [step("old", 1), step("helper", 3, running), step("a", 4, running), step("b", 6, running),
      step("child", 7, { ...running, agentId: "helper" }), step("cmd", 8, { ...running, background: true })],
  };
  const chapters = storyChapters(run, [{ key: "u", at: at(5), text: "Update" }]);
  const crew = crewOf(run);
  const view = activityView(run, chapters, crew);
  assert.deepEqual(view.active.map(s => s.id), ["b", "a"]);
  assert.deepEqual(view.members.map(m => m.id), ["helper", "cmd"]);
  assert.deepEqual(view.recent.map(c => c.items.map(i => i.key)), [["step-b", "update-u", "step-a", "step-helper"], ["step-old"]]);
  assert.equal(chapters[0].items[0].key, "step-old");
  assert.equal(chapters[1].items[0].key, "step-helper");
  assert.equal(view.thought, undefined);
  assert.equal(activityView(run, [], null).thought?.id, "t");
  const ended = activityView({ ...run, finished: at(9) }, chapters, crew);
  assert.deepEqual([ended.active, ended.members, ended.thought], [[], [], undefined]);
});

test("thoughts with nothing between them make one chapter", () => {
  const run: StoryRun = { time: at(0), reasoning: [thought("t1", 1, "**Planning**\nFirst the files."), thought("t2", 2, "**Still planning**\nThen the tests."), thought("t3", 9, "Done reading.")], steps: [step("a", 3)] };
  const chapters = storyChapters(run);
  assert.deepEqual(chapters.map((c) => [c.heading, c.thought?.ids]), [["Planning", ["t1", "t2"]], ["Done reading", ["t3"]]]);
  assert.equal(chapters[0].thought?.snippet, "First the files. Still planning Then the tests.");
  assert.equal(chapters[1].items.length, 0, "a last thought with no steps is still a chapter");
});

test("a helper's steps, background commands and quiet bookkeeping stay out of the story", () => {
  const run: StoryRun = {
    time: at(0),
    reasoning: [thought("t1", 0, "Look around.")],
    steps: [step("a", 1), step("h1", 2, { agentId: "task-1" }), step("bg", 3, { name: "bash", background: true }), step("q", 4, { name: "report_intent" }), step("q2", 5, { name: "report_intent", status: "Failed" })],
  };
  assert.deepEqual(storyChapters(run)[0].items.map((item) => item.key), ["step-a", "step-q2"], "a failed bookkeeping step still shows");
});

test("with no thinking, each update closes a chapter and the heading says what was done", () => {
  const run: StoryRun = { time: at(0), steps: [step("a", 1), step("b", 2), step("c", 6, { name: "bash", label: "bash" })] };
  const chapters = storyChapters(run, [{ key: "u1", at: at(4), text: "Read both files." }]);
  assert.deepEqual(chapters.map((c) => [c.heading, c.items.map((item) => item.key)]), [["Read 2 files", ["step-a", "step-b", "update-u1"]], ["Ran a command", ["step-c"]]]);
  assert.deepEqual(storyChapters({ time: at(0) }), [], "an empty turn has no chapters");
  assert.deepEqual(storyChapters({ time: at(0) }, [{ key: "u", at: at(1), text: "Hello" }]).map((c) => c.heading), ["Update"]);
});

test("a thought's heading is its bold or Markdown title, else its first sentence", () => {
  assert.deepEqual(thoughtHeading("**Reading the plan**\nThe file lists three legs."), { heading: "Reading the plan", snippet: "The file lists three legs." });
  assert.deepEqual(thoughtHeading("## Checking fares\nCheapest first."), { heading: "Checking fares", snippet: "Cheapest first." });
  assert.deepEqual(thoughtHeading("Looking at the dates. Then fares."), { heading: "Looking at the dates", snippet: "Then fares." });
  assert.equal(thoughtHeading("short words").heading, "short words");
  assert.ok(thoughtHeading("word ".repeat(40)).heading.endsWith("…"));
});

test("the chat's one line for a thought as it streams: the heading over its newest paragraph", () => {
  // A title alone, as ChatGPT's summaries come: the title, without its marks.
  assert.equal(thoughtHeadline("**Inspecting the files**"), "Inspecting the files");
  // A title and then its body, as Copilot's come: the title stays while the body streams, and reads once.
  const body = "I am going through the three legs of the trip to see which of them is the cheapest one to move to Friday.";
  assert.equal(thoughtHeadline("**Reading the plan**\n\n" + body), "Reading the plan");
  assert.equal(thoughtHeadline("**Reading the plan**\n\n" + body + "\n\nA second paragraph under the same title, as long as the first one was and then some more."), "Reading the plan");
  assert.equal(thoughtHeadline("**Reading the plan** " + body), "Reading the plan", "a title and its body in one paragraph");
  // The next title takes over once it is whole. Until then the one before it holds.
  assert.equal(thoughtHeadline("**Reading the plan**\n\n" + body + "\n\n**Checking fa"), "Reading the plan");
  assert.equal(thoughtHeadline("**Reading the plan**\n\n" + body + "\n\n**Checking fares**"), "Checking fares");
  assert.equal(thoughtHeadline("**Reading the plan**\n\n" + body + "\n\n**Checking fares**\r\n \r\nCheapest first.\n\n  \n"), "Checking fares");
  assert.equal(thoughtHeadline("## Checking fares\n\nCheapest first."), "Checking fares", "a Markdown heading is a title too");
  // A first title still on its way shows its words so far, never its marks.
  assert.equal(thoughtHeadline("**Reading the pl"), "Reading the pl");
  // No titles, as Claude's summaries come: the newest paragraph's first sentence or clause.
  assert.equal(thoughtHeadline("Looked at the dates. They are fine.\n\nI'm checking the edge cases now: an empty cart gives NaN even in Oregon, since 0/0 is NaN."), "I'm checking the edge cases now");
  // The line has room for 200 characters, so a sentence too long for an Activity heading reads whole here.
  const long = "The kettle's sale price is wrong because the catalog leaves out the sale's last day, so the kettle shows 39.99 on the 30th.";
  assert.ok(long.length > 80 && thoughtHeading(long).heading.endsWith("…"), "Activity still cuts its heading short");
  assert.equal(thoughtHeadline("Looked at the dates.\n\n" + long + " The mug is fine."), long.slice(0, -1));
  // A sentence still on its way shows its words so far, with nothing put after them.
  assert.equal(thoughtHeadline(long.slice(0, 100)), long.slice(0, 100));
  // Past 200 it is cut at a word, with the mark that says so.
  const endless = Array.from({ length: 60 }, (_, i) => "leg" + i).join(" and ");
  const cut = thoughtHeadline(endless);
  assert.ok(endless.length > 200 && cut.length <= 200 && cut.length > 180 && cut.endsWith("…"), cut);
  assert.ok(endless.startsWith(cut.slice(0, -1) + " "), "cut between words");
  const fits = "word ".repeat(39) + "words";
  assert.equal(fits.length, 200);
  assert.equal(thoughtHeadline(fits), fits, "200 characters fit whole");
  assert.ok(thoughtHeadline(fits + "s").endsWith("…"), "one more does not");
  assert.equal(thoughtHeadline("**" + endless + "**").length, 200);
  assert.equal(thoughtHeadline("Read [the guide](https://example.org). More detail."), "Read the guide");
  for (const none of [undefined, "", "   \n\n  "]) assert.equal(thoughtHeadline(none), "");
});

test("the newest thought with words in it gives the chat's line; an older computer's live text stands in", () => {
  assert.equal(activeThoughtHeadline([{ text: "**Planning**\n\nFirst the files." }, { text: "**Comparing fares**" }, { text: "   " }]), "Comparing fares");
  assert.equal(activeThoughtHeadline([{ text: "**Planning**\n\nFirst the files." }, { text: "Why the test fails. The discount runs twice." }]), "Why the test fails", "a title belongs to its own thought only");
  assert.equal(activeThoughtHeadline([{ text: "  " }], "Live text."), "", "listed thoughts with no words: no line, and no stand-in");
  assert.equal(activeThoughtHeadline(undefined, "**Legacy title**\n\nIts body, which an older computer sends as live text."), "Legacy title");
  assert.equal(activeThoughtHeadline([], "Old live text. More of it."), "Old live text");
  assert.equal(activeThoughtHeadline(undefined), "");
});

test("a chapter's thought as written, without the title its heading already says", () => {
  const run: StoryRun = {
    time: at(0),
    reasoning: [
      thought("t1", 1, "**Reading the plan**\n\nThe file lists three legs.\n\n**Checking fares**\n\nCheapest first."),
      thought("t2", 9, "**Inspecting the files**"),
      thought("t3", 20, "## Planning\nFirst the files."),
      thought("t4", 30, "Why the test fails. The discount runs twice."),
    ],
    steps: [step("a", 3), step("b", 12), step("c", 22)],
  };
  const [first, second, third, fourth] = storyChapters(run);
  assert.equal(first.heading, "Reading the plan");
  assert.equal(first.thought?.body, "The file lists three legs.\n\n**Checking fares**\n\nCheapest first.", "the title is said once, and a later title stays in the text");
  assert.equal(first.thought?.text.startsWith("**Reading the plan**"), true, "the whole text is still there");
  assert.equal(second.heading, "Inspecting the files");
  assert.equal(second.thought?.body, "", "a title with nothing after it leaves nothing to say again");
  assert.deepEqual([third.heading, third.thought?.body], ["Planning", "First the files."]);
  assert.equal(fourth.thought?.body, "Why the test fails. The discount runs twice.", "a thought with no title reads whole");
  // The same rule for a thought under way, which the phone opens under its title in Working now.
  assert.equal(thoughtBody(" **Reading the plan** \n\nThe file lists three legs. "), "The file lists three legs.");
  assert.equal(thoughtBody("**Inspecting the files**"), "");
  assert.equal(thoughtBody("Why the test fails."), "Why the test fails.");
});

test("the crew: helpers and background commands in the order they started, with what each is doing", () => {
  const run: StoryRun = {
    time: at(0),
    agents: [
      { id: "task-2", name: "Docs reader", status: "Done", started: at(12), finished: at(33), result: "## Notes\n\n**Stripe applies a coupon once per invoice.** It never stacks.\n- one\n- two" },
      { id: "task-1", name: "Code searcher", status: "Running", started: at(11), intent: "Reading subscription.ts", stoppable: true },
    ],
    steps: [
      step("bg", 5, { name: "bash", input: JSON.stringify({ command: "npm run dev", run_in_background: true }), background: true, status: "Running", finished: undefined, progress: "starting\n  ready on localhost:3000\n", stoppable: true }),
      step("s1", 13, { agentId: "task-1" }),
      step("s2", 14, { agentId: "task-1" }),
      step("d1", 15, { agentId: "task-2" }),
    ],
  };
  const crew = crewOf(run);
  assert.ok(crew);
  assert.deepEqual(
    crew.members.map((m) => [m.kind, m.name, m.doing ?? null, m.kind === "helper" ? (m.done ?? null) : null, m.stoppable]),
    [
      ["command", "npm run dev", "ready on localhost:3000", null, true],
      ["helper", "Code searcher", "Reading subscription.ts", null, true],
      ["helper", "Docs reader", null, "Stripe applies a coupon once per invoice.", false],
    ],
  );
  assert.deepEqual([crew.at, crew.running, crew.failed, crew.steps], [at(5), 2, 0, 3]);
  assert.equal(crewLine(crew), "2 helpers · 1 command · 2 working");
  assert.equal(crewOf({ time: at(0), steps: [step("a", 1)] }), null, "no helpers, no crew");
  // A saved run from before the flag says "background" only in its input.
  const old = crewOf({ time: at(0), steps: [step("o", 1, { name: "bash", label: "bash", input: JSON.stringify({ command: "npm run dev", run_in_background: true }) })] });
  assert.deepEqual(old?.members.map((m) => [m.kind, m.name]), [["command", "npm run dev"]]);
  assert.deepEqual(storyChapters({ time: at(0), steps: [step("o", 1, { name: "bash", label: "bash", input: JSON.stringify({ command: "x", mode: "async" }) })] }), [], "and stays out of the story");
});

test("the crew's folded line once it ended, and Stop only for one still running that the computer can stop", () => {
  const run: StoryRun = {
    time: at(0),
    agents: [
      { id: "h1", name: "A", status: "Done", started: at(1), finished: at(5), stoppable: true },
      { id: "h2", name: "B", status: "Failed", started: at(2), finished: at(3), detail: "Couldn't open CHANGELOG.md" },
    ],
    steps: [step("x", 2, { agentId: "h1" })],
  };
  const crew = crewOf(run);
  assert.ok(crew);
  assert.equal(crewLine(crew), "2 helpers · 1 step · 1 failed");
  assert.equal(crew.members[0].stoppable, false, "a finished helper is never stoppable");
  assert.equal(crew.members[1].kind === "helper" && crew.members[1].done, "Couldn't open CHANGELOG.md");
  assert.equal(crewLine(crewOf({ time: 0, agents: [{ id: "h", name: "A", status: "Done", started: 1, finished: 2 }] })!), "1 helper");
});

test("lanes: the bot waits while a step that started a helper runs, and each member spans its own time", () => {
  const run: StoryRun = {
    time: at(0),
    agents: [{ id: "task-1", name: "Code searcher", status: "Running", started: at(20) }],
    steps: [step("task-1", 20, { name: "task", label: "task", finished: at(60) }), step("bg", 10, { name: "bash", label: "bash", background: true, status: "Done", finished: at(30) })],
  };
  const { lanes, start, end } = crewLanes(run, at(100), "Pip");
  assert.deepEqual([start, end], [at(0), at(100)]);
  assert.deepEqual(lanes.map((lane) => [lane.kind, lane.label, lane.live]), [["bot", "Pip", true], ["command", "bash", false], ["helper", "Code searcher", true]]);
  assert.deepEqual(lanes[0].segments, [{ from: 0, to: 0.2, state: "work" }, { from: 0.2, to: 0.6, state: "wait" }, { from: 0.6, to: 1, state: "work" }]);
  assert.deepEqual(lanes[1].segments, [{ from: 0.1, to: 0.3, state: "work" }]);
  assert.deepEqual(lanes[2].segments, [{ from: 0.2, to: 1, state: "work" }]);
  const done = crewLanes({ time: at(0), finished: at(50), steps: [] }, at(100));
  assert.deepEqual([done.end, done.lanes[0].live, done.lanes[0].segments], [at(50), false, [{ from: 0, to: 1, state: "work" }]]);
});
