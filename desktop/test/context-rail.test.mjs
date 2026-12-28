// The rail over the message box (src/shared/contextRail.ts), shared with the phone: one glass
// capsule with a segment for each thing attached to the chat now. Which segments show, in what
// order, the words each carries and what a screen reader hears. The phone runs these same cases
// (mobile/tests/desktop-shared.test.ts imports this file).
import test from "node:test";
import assert from "node:assert/strict";
import { RAIL_ORDER, agentsRailSegment, clock, liveRailSegment, paneRailSegment, railFit, railProgress, railSegments, teammateThreads } from "../src/shared/contextRail.ts";
import { chatPullRequests, pullRequestPill } from "../src/shared/pullRequest.ts";

const T0 = 1_700_000_000_000;
test("crowded composer gives up counts and clock before losing a readable action", () => {
  const segments = [liveRailSegment({ since: T0, steps: 1 }, T0 + 3_729_000),
    paneRailSegment([{ kind: 'device' }], false), { key: 'agents', text: '10/12' }, { key: 'extra', text: '3' }];
  assert.equal(segments[1].icon, 'device');
  assert.equal(railFit(390, segments, 13).counts.has('agents'), true);
  const compact = railFit(260, segments, 13);
  assert.equal(compact.brain, false);
  assert.equal(compact.showClock, false);
  for (const em of [12, 14, 18, 24]) for (let width = 140; width <= 500; width++) {
    const fit = railFit(width, segments, em);
    const required = 44 + segments.slice(1).reduce((sum, s) => sum + (fit.counts.get(s.key) ?? 44), 0);
    assert.equal(fit.scroll, width < 176);
    assert.ok(fit.scroll || required <= width);
  }
});

test("tool progress, silence and reconnect are distinct; a successful probe never resets the age", () => {
  const step = { id: 'tests', status: 'Running', started: T0, lastActivity: T0 + 235_000, progress: '32 of 40\nsuites done' };
  const run = { steps: [step, { ...step, background: true, progress: 'background' }, { ...step, agentId: 'helper', progress: 'child' }] };
  const turn = { since: T0, steps: 1, doing: 'Tests', progress: railProgress(run) };
  const live = liveRailSegment(turn, T0 + 240_000);
  assert.equal(live.detail, '32 of 40 suites done');
  assert.match(live.spoken, /32 of 40 suites done/);
  assert.equal(liveRailSegment(turn, T0 + 265_000).detail, 'Quiet for 30s');
  run.liveCheck = { status: 'connected', at: T0 + 355_000 };
  turn.progress = railProgress(run);
  assert.equal(liveRailSegment(turn, T0 + 360_000).detail, 'Quiet for 2m · Connected');
  assert.match(liveRailSegment(turn, T0 + 480_000).detail, /Status unknown/);
  assert.equal(liveRailSegment({ ...turn, waiting: true }, T0 + 360_000).detail, undefined);
  assert.equal(liveRailSegment({ ...turn, disconnected: true }, T0 + 360_000).text, 'Reconnecting');
  run.lastProgressAt = T0 + 361_000;
  delete step.progress;
  turn.progress = railProgress(run);
  assert.equal(liveRailSegment(turn, T0 + 366_000).detail, 'Updated 5s ago');
});
const row = (over) => ({ kind: "subagent", label: over.id, chatId: "c1", runId: "r1", status: "running", started: T0, steps: 0, ...over });

test("Agents: hidden with no workers, or with only finished ones of an earlier turn (the notch's own rule)", () => {
  assert.equal(agentsRailSegment([]), null);
  assert.equal(agentsRailSegment([row({ id: "a", status: "done", finished: T0 + 1 })]), null);
  assert.equal(agentsRailSegment([row({ id: "a", status: "done", finished: T0 + 1 })], "r2"), null, "the running turn ran none");
});

test("Agents: running of this turn's workers, with what a tap does", () => {
  const rows = [
    row({ id: "a" }),
    row({ id: "b", status: "done", finished: T0 + 1 }),
    row({ id: "c", runId: "r0", status: "done", finished: T0 + 1 }),
  ];
  const seg = agentsRailSegment(rows, "r1");
  assert.deepEqual(
    { key: seg.key, order: seg.order, icon: seg.icon, text: seg.text, tone: seg.tone, busy: seg.busy },
    { key: "agents", order: RAIL_ORDER.agents, icon: "agents", text: "1/2", tone: "active", busy: true },
    "an earlier turn's finished worker isn't counted",
  );
  assert.equal(seg.spoken, "Agents, 1 of 2 working");
  assert.equal(seg.hint, "Opens this chat's agents");
  // Without a running turn, a worker still running counts with the others of its own turn.
  assert.equal(agentsRailSegment(rows).text, "1/2");
  assert.equal(agentsRailSegment([row({ id: "solo" })]).spoken, "Agents, 1 of 1 working");
});

test("Agents: one waiting on the person is called out; a turn whose workers all finished says how many", () => {
  const waiting = agentsRailSegment([row({ id: "a", status: "waiting" }), row({ id: "b" })], "r1");
  assert.deepEqual({ text: waiting.text, tone: waiting.tone, spoken: waiting.spoken }, { text: "2/2", tone: "attention", spoken: "Agents, 2 of 2 working, 1 needs you" });
  const idle = agentsRailSegment([row({ id: "a", status: "done", finished: T0 + 1 }), row({ id: "b", status: "failed", finished: T0 + 1 })], "r1");
  assert.deepEqual({ text: idle.text, tone: idle.tone, busy: idle.busy, spoken: idle.spoken }, { text: "2 done", tone: "muted", busy: false, spoken: "Agents, 2 finished" });
  assert.equal(agentsRailSegment([row({ id: "a", status: "done", finished: T0 + 1 })], "r1").spoken, "Agents, 1 finished");
});

test("Side pane: shown when the chat's pane has something; the icon follows the newest tab; a count past one", () => {
  assert.equal(paneRailSegment(undefined, false), null);
  assert.equal(paneRailSegment([], false), null);
  const screen = paneRailSegment([{ id: "p1", kind: "rich_ui", title: "Plan" }, { id: "p2", kind: "screen", title: "Screen" }], false);
  assert.deepEqual(
    { key: screen.key, order: screen.order, icon: screen.icon, text: screen.text, selected: screen.selected },
    { key: "pane", order: RAIL_ORDER.pane, icon: "screen", text: "2", selected: false },
  );
  assert.equal(screen.spoken, "Side pane, 2 tabs");
  assert.equal(screen.hint, "Opens the side pane");
  const one = paneRailSegment([{ id: "p1", kind: "rich_ui", title: "Trip plan" }], false);
  assert.deepEqual({ icon: one.icon, text: one.text, spoken: one.spoken }, { icon: "panel", text: undefined, spoken: "Side pane, Trip plan" });
  assert.equal(paneRailSegment([{ id: "s", kind: "screen", title: "" }], false).spoken, "Side pane, your computer's screen");
  const open = paneRailSegment([{ id: "p1", kind: "table", title: "Costs" }], true);
  assert.deepEqual({ selected: open.selected, hint: open.hint }, { selected: true, hint: "The side pane is open" });
});

test("segments: left out when absent, in their order, each key once", () => {
  const a = { key: "agents", order: RAIL_ORDER.agents };
  const p = { key: "pane", order: RAIL_ORDER.pane };
  const later = { key: "files", order: 40 };
  assert.deepEqual(railSegments([a, null, later, undefined, p]).map((s) => s.key), ["pane", "agents", "files"]);
  assert.deepEqual(railSegments([a, { ...a, order: 1 }]).map((s) => s.order), [RAIL_ORDER.agents], "the first one with a key wins");
  assert.deepEqual(railSegments([]), []);
  assert.ok(RAIL_ORDER.pane < RAIL_ORDER.agents, "what is attached comes before the workers, as T3's device before agents");
});

test("The separate PR pill counts the latest turn's distinct links and keeps the full spoken label", () => {
  assert.equal(pullRequestPill(0), null);
  const url = n => `https://github.com/example/app/pull/${n}`;
  const messages = [{ role: "user", text: url(1) }, { role: "user", text: url(2) }, { role: "assistant", text: `${url(2)} ${url(3)} ${url(4)}` }];
  assert.deepEqual(chatPullRequests(messages), [url(4), url(3), url(2)]);
  assert.deepEqual(chatPullRequests([...messages, { role: "user", text: "Next turn" }]), []);
  const one = pullRequestPill(1);
  assert.equal(one.label, "PR");
  assert.equal(one.spoken, "Pull request");
  assert.equal(one.hint, "Opens this chat's pull request", "a tap opens it");
  const three = pullRequestPill(3);
  assert.equal(three.label, "3 PRs");
  assert.equal(three.spoken, "Pull requests, 3");
  assert.equal(three.hint, "Shows this chat's pull requests", "several show as a list first");
});

test("Live: the turn under way, first in the rail: what it is doing and its clock; nothing once it ended", () => {
  assert.equal(liveRailSegment(null, T0), null);
  const seg = liveRailSegment({ since: T0, steps: 2, doing: "Running tests", who: "Patch" }, T0 + 42_000);
  assert.deepEqual(
    { key: seg.key, order: seg.order, icon: seg.icon, text: seg.text, clock: seg.clock, tone: seg.tone, busy: seg.busy },
    { key: "live", order: RAIL_ORDER.live, icon: "live", text: "Running tests", clock: "0:42", tone: "active", busy: true },
  );
  assert.equal(seg.spoken, "Patch is running tests, 42 seconds, 2 steps");
  assert.equal(seg.hint, "Opens this turn's activity");
  const pane = paneRailSegment([{ id: "p", kind: "screen" }], false);
  const agents = agentsRailSegment([row({ id: "a" })], "r1");
  assert.deepEqual(railSegments([agents, pane, seg]).map((segment) => segment.key), ["live", "pane", "agents"], "the live segment comes first");
  assert.ok(RAIL_ORDER.live < RAIL_ORDER.pane);
});

test("Live: no words yet says Working; waiting on the person says so; no name, no steps", () => {
  const plain = liveRailSegment({ since: T0, steps: 0 }, T0 + 1_000);
  assert.deepEqual({ text: plain.text, spoken: plain.spoken }, { text: "Working", spoken: "Working, 1 second" });
  const waiting = liveRailSegment({ since: T0, steps: 1, waiting: true, who: "Patch", doing: "Running tests" }, T0 + 61_000);
  assert.deepEqual(
    { text: waiting.text, tone: waiting.tone, busy: waiting.busy, spoken: waiting.spoken },
    { text: "Needs you", tone: "attention", busy: false, spoken: "Patch needs you, 1 minute 1 second, 1 step" },
  );
  assert.equal(liveRailSegment({ since: T0, steps: 3, doing: "Reading cart.ts…" }, T0).text, "Reading cart.ts", "trailing dots go");
});

test("Live: the clock", () => {
  assert.deepEqual([clock(0), clock(42_000), clock(725_000), clock(3_729_000)], ["0:00", "0:42", "12:05", "1:02:09"]);
});

test("named threads stay reachable from the primary chat after completion", () => {
  const first = { id: "one", label: "Scout", status: "done", delegated: true };
  const other = { ...first, id: "two", status: "waiting" };
  assert.equal(teammateThreads([{ ...first, delegated: false }]), null);
  const single = teammateThreads([first]);
  assert.equal(single.id, first.id);
  assert.equal(single.words.text, first.label);
  assert.equal(single.words.busy, false);
  const several = teammateThreads([first, other]);
  assert.equal(several.id, undefined);
  assert.equal(several.words.text, "2 agents");
  assert.equal(several.words.tone, "attention");
});
