import assert from "node:assert/strict";
import test from "node:test";
import { ACTIVITY_MIN_INTERVAL_MS, ACTIVITY_QUIET_MS, createCoalescedPacer, WIDGET_MIN_INTERVAL_MS, WIDGET_QUIET_MS } from "../src/state/activityPace";

test("createCoalescedPacer coalesces rapid bursts and enforces minIntervalMs", async () => {
  let runs = 0;
  let clock = 1000;
  const pacer = createCoalescedPacer({
    quietMs: 15,
    minIntervalMs: 80,
    now: () => clock,
    run: () => {
      runs += 1;
    },
  });

  // Burst of 10 rapid schedule calls collapses into a single run after quietMs.
  for (let i = 0; i < 10; i++) pacer.schedule();
  assert.equal(pacer.pending(), true);
  assert.equal(runs, 0);

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runs, 1);
  assert.equal(pacer.pending(), false);

  // Another burst right after respects minIntervalMs (80 ms from lastRun).
  clock += 10;
  pacer.schedule();
  pacer.schedule();
  assert.equal(pacer.pending(), true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runs, 1);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(runs, 2);
  assert.equal(pacer.pending(), false);
});

test("createCoalescedPacer flushNow runs immediately and leaves no pending timer", () => {
  let runs = 0;
  const pacer = createCoalescedPacer({
    quietMs: WIDGET_QUIET_MS,
    minIntervalMs: WIDGET_MIN_INTERVAL_MS,
    run: () => {
      runs += 1;
    },
  });

  pacer.schedule();
  assert.equal(pacer.pending(), true);
  pacer.flushNow();
  assert.equal(runs, 1);
  assert.equal(pacer.pending(), false);

  // Sanity check exported pacing constants for widgets and Live Activities.
  assert.ok(WIDGET_MIN_INTERVAL_MS >= 10_000);
  assert.ok(ACTIVITY_MIN_INTERVAL_MS >= 1000);
  assert.ok(ACTIVITY_QUIET_MS > 0);
});

test("a leading pacer runs the first change after a quiet spell at once, then paces the rest", () => {
  let runs = 0;
  let clock = 10_000;
  const pacer = createCoalescedPacer({ quietMs: 250, minIntervalMs: 2000, leading: true, now: () => clock, run: () => { runs += 1; } });
  pacer.schedule();
  assert.equal(runs, 1, "the first change starts the card at once");
  assert.equal(pacer.pending(), false);
  clock += 100;
  pacer.schedule();
  assert.equal(runs, 1, "a change right after waits for the interval");
  assert.equal(pacer.pending(), true);
  pacer.cancel();
  clock += 5000;
  pacer.schedule();
  assert.equal(runs, 2, "after another quiet spell it runs at once again");
});

test("in front, a Live Activity changes only for a milestone: a new phase or a chat added or gone", async () => {
  const { activityMilestone, cardMarks } = await import("../src/state/activityPace");
  assert.equal(activityMilestone(undefined, { phase: "working" }), true, "a card not drawn yet");
  assert.equal(activityMilestone({ phase: "working" }, { phase: "working" }), false, "a new step or label");
  assert.equal(activityMilestone({ phase: "working" }, { phase: "needs-you" }), true);
  assert.equal(activityMilestone({ phase: "needs-you" }, { phase: "working" }), true);
  assert.equal(activityMilestone({ phase: "working" }, { phase: "done" }), true);
  assert.equal(activityMilestone({ phase: "thinking" }, { phase: "failed" }), true);
  const card = (phases: string[], more = 0) => ({ chats: phases.map((phase, i) => ({ id: "c" + i, phase })), more });
  assert.equal(cardMarks(card(["working"])), cardMarks(card(["working"])));
  assert.notEqual(cardMarks(card(["working"])), cardMarks(card(["needs-you"])));
  assert.notEqual(cardMarks(card(["working"])), cardMarks(card(["working", "thinking"])));
  assert.notEqual(cardMarks(card(["working"])), cardMarks(card(["working"], 1)));
  assert.equal(cardMarks(card(["working"])), cardMarks(card(["thinking"])), "thinking and working are one mark: no urgent push for the flip");
  const titled = (t: string) => ({ c: [{ id: "c0", t, l: "Thinking…" }] });
  assert.notEqual(cardMarks(card(["working"]), titled("Old")), cardMarks(card(["working"]), titled("New")), "a rename is a milestone");
});
