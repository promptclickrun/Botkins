import test from "node:test";
import assert from "node:assert/strict";
import {
  anchorIndexToTickIndex,
  cleanTimelineText,
  computeRailLayout,
  computeTickMetrics,
  createTimelineVisibilityController,
  DESKTOP_WAVE_CONFIG,
  extractTimelineAnchors,
  formatAnchorLabel,
  formatTimelineTimestamp,
  pointerYToTickPosition,
  resolveActiveAnchorIndex,
  sampleTimelineTicks,
  TIMELINE_IDLE_HIDE_MS,
} from "../src/scrollTimelineModel.ts";

test("extractTimelineAnchors keeps one anchor per user turn and skips normal assistant replies", () => {
  const messages = [
    { role: "user", text: "First question", runId: "r1", time: 1000 },
    { role: "assistant", text: "Checking...", interim: true, runId: "r1", time: 1100 },
    { role: "assistant", text: "First answer", runId: "r1", time: 1200 },
    { role: "user", text: "Second question", runId: "r2", time: 2000 },
    { role: "assistant", text: " [SILENT] ", runId: "r2", time: 2100 },
    { role: "assistant", text: "Second answer", runId: "r2", time: 2200 },
  ];
  const anchors = extractTimelineAnchors(messages, 10);
  assert.equal(anchors.length, 2);
  assert.deepEqual(
    anchors.map((a) => ({ idx: a.messageIndex, label: a.label, kind: a.kind })),
    [
      { idx: 10, label: "First question", kind: "user" },
      { idx: 13, label: "Second question", kind: "user" },
    ],
  );
});

test("extractTimelineAnchors skips A2UI protocol prompts and answer receipts", () => {
  const messages = [
    { role: "user", text: "Open settings", runId: "r1", time: 1000 },
    { role: "user", text: "Allow once", receipt: true, time: 1050 },
    { role: "user", text: "Yes", answer: { runId: "r1", requestId: "req1", kind: "question", title: "Confirm" }, time: 1060 },
    { role: "user", text: "[A2UI action click surface=s1 component=btn1]", time: 1070 },
    { role: "assistant", text: "Done", runId: "r1", time: 1100 },
    { role: "user", text: "Thanks", runId: "r2", time: 2000 },
  ];
  const anchors = extractTimelineAnchors(messages);
  assert.deepEqual(anchors.map((a) => a.label), ["Open settings", "Thanks"]);
});

test("extractTimelineAnchors captures routine runs, proactive alerts, workflows, and agent messages", () => {
  const messages = [
    { role: "assistant", text: "Morning digest ready", runId: "routine-1", time: 1000 },
    { role: "assistant", text: "Afternoon digest ready", runId: "routine-2", time: 2000 },
    { role: "assistant", text: "Build failed on main", proactiveRunId: "p1", alert: { runId: "p1" }, time: 3000 },
    {
      role: "assistant",
      text: "Deployment finished",
      fromWorkflow: { workflowId: "wf1", workflowName: "Release", runId: "wfr1" },
      actionCard: { title: "Release 1.4 deployed" },
      time: 4000,
    },
    {
      role: "user",
      text: "Check the PR status",
      from: { kind: "bot", botId: "alfie", name: "Alfie", via: "teamwork" },
      runId: "r3",
      time: 5000,
    },
    { role: "assistant", text: "All green", runId: "r3", time: 5100 },
  ];
  const anchors = extractTimelineAnchors(messages);
  assert.deepEqual(
    anchors.map((a) => ({ kind: a.kind, label: a.label })),
    [
      { kind: "assistant", label: "Morning digest ready" },
      { kind: "assistant", label: "Afternoon digest ready" },
      { kind: "alert", label: "Build failed on main" },
      { kind: "workflow", label: "Release 1.4 deployed" },
      { kind: "agent", label: "Check the PR status" },
    ],
  );
});

test("cleanTimelineText and formatAnchorLabel produce clean single-line previews", () => {
  assert.equal(cleanTimelineText("## **Fix** `scroll` [link](https://example.com)\n- item"), "Fix scroll link item");
  assert.equal(
    formatAnchorLabel({ role: "user", text: "", attachments: [{ name: "mockup.png" }] }),
    "mockup.png",
  );
  assert.equal(
    formatAnchorLabel({ role: "user", text: "", attachments: [{ name: "a.png" }, { name: "b.png" }] }),
    "2 attachments",
  );
  const longText = "a".repeat(120);
  const formatted = formatAnchorLabel({ role: "user", text: longText });
  assert.equal(formatted.length, 92);
  assert.ok(formatted.endsWith("…"));
});

test("sampleTimelineTicks preserves endpoints and maps active anchor index accurately", () => {
  const anchors = Array.from({ length: 120 }, (_, i) => ({
    key: `anchor-${i}`,
    messageIndex: i * 2,
    label: `Turn ${i}`,
    kind: "user",
  }));
  const ticks = sampleTimelineTicks(anchors, 40);
  assert.equal(ticks.length, 40);
  assert.equal(ticks[0].anchorIndex, 0);
  assert.equal(ticks.at(-1).anchorIndex, 119);

  assert.equal(anchorIndexToTickIndex(0, ticks), 0);
  assert.equal(anchorIndexToTickIndex(119, ticks), 39);
  assert.ok(anchorIndexToTickIndex(60, ticks) >= 19 && anchorIndexToTickIndex(60, ticks) <= 20);
});

test("computeRailLayout compresses pitch cleanly and respects bounds", () => {
  const small = computeRailLayout(5, 420);
  assert.equal(small.tickCount, 5);
  assert.equal(small.pitch, 12);
  assert.equal(small.railHeight, 48);

  const dense = computeRailLayout(200, 300);
  assert.equal(dense.tickCount, dense.maxTicks);
  assert.ok(dense.pitch >= 6);
  assert.ok(dense.railHeight <= 300);
});

test("computeTickMetrics produces symmetric Gaussian fisheye wave peaking at focusPos", () => {
  const atRest = computeTickMetrics(3, 5, null, DESKTOP_WAVE_CONFIG);
  assert.equal(atRest.width, DESKTOP_WAVE_CONFIG.baseWidth);
  const activeRest = computeTickMetrics(5, 5, null, DESKTOP_WAVE_CONFIG);
  assert.equal(activeRest.width, DESKTOP_WAVE_CONFIG.activeWidth);
  assert.equal(activeRest.opacity, 1);

  const center = computeTickMetrics(10, 2, 10, DESKTOP_WAVE_CONFIG);
  const near = computeTickMetrics(11, 2, 10, DESKTOP_WAVE_CONFIG);
  const nearPrev = computeTickMetrics(9, 2, 10, DESKTOP_WAVE_CONFIG);
  const far = computeTickMetrics(20, 2, 10, DESKTOP_WAVE_CONFIG);

  assert.equal(center.focused, true);
  assert.equal(center.width, DESKTOP_WAVE_CONFIG.peakWidth);
  assert.ok(Math.abs(near.width - nearPrev.width) < 1e-9);
  assert.ok(center.width > near.width && near.width > far.width);
  assert.ok(Math.abs(far.width - DESKTOP_WAVE_CONFIG.baseWidth) < 0.05);
});

test("pointerYToTickPosition clamps pointer coordinates inside tick bounds", () => {
  assert.equal(pointerYToTickPosition(-20, 10, 10), 0);
  assert.equal(pointerYToTickPosition(25, 10, 10), 2.5);
  assert.equal(pointerYToTickPosition(999, 10, 10), 9);
});

test("resolveActiveAnchorIndex finds the last anchor at or above the reading line", () => {
  const tops = [-500, -240, -10, 120, 400];
  assert.equal(resolveActiveAnchorIndex(tops.length, (i) => tops[i], { atBottom: false, atTop: false }), 2);
  assert.equal(resolveActiveAnchorIndex(tops.length, (i) => tops[i], { atBottom: true, atTop: false }), 4);
  assert.equal(resolveActiveAnchorIndex(tops.length, (i) => tops[i], { atBottom: false, atTop: true }), 0);
  // Falls back cleanly when a middle element is absent from DOM.
  const sparse = [-300, null, -5, 150];
  assert.equal(resolveActiveAnchorIndex(sparse.length, (i) => sparse[i], { atBottom: false, atTop: false }), 2);
});

test("formatTimelineTimestamp formats today, yesterday, and earlier dates cleanly", () => {
  const now = new Date(2026, 11, 1, 14, 0, 0).getTime(); // Dec 1, 2026 2:00 PM
  const today = new Date(2026, 11, 1, 9, 5, 0).getTime();
  const yesterday = new Date(2026, 10, 30, 18, 10, 0).getTime();
  const earlier = new Date(2026, 10, 25, 18, 10, 0).getTime();

  assert.equal(formatTimelineTimestamp(today, now, "en-US"), "9:05 AM");
  assert.equal(formatTimelineTimestamp(yesterday, now, "en-US"), "Yesterday, 6:10 PM");
  assert.equal(formatTimelineTimestamp(earlier, now, "en-US"), "Nov 25, 6:10 PM");
  assert.equal(formatTimelineTimestamp(undefined, now, "en-US"), "");
});

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    timers: {
      setTimeout(fn, ms) {
        const id = nextId++;
        tasks.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout(id) {
        tasks.delete(id);
      },
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let nextKey = null;
        let nextTask = null;
        for (const [id, task] of tasks) {
          if (task.at <= target && (!nextTask || task.at < nextTask.at)) {
            nextKey = id;
            nextTask = task;
          }
        }
        if (!nextTask) break;
        tasks.delete(nextKey);
        now = nextTask.at;
        nextTask.fn();
      }
      now = target;
    },
    pending: () => tasks.size,
  };
}

test("createTimelineVisibilityController stays hidden until scrolled, then hides after idle timeout", () => {
  const clock = createFakeTimers();
  const events = [];
  const ctrl = createTimelineVisibilityController({
    onChange: (v) => events.push(v),
    timers: clock.timers,
  });

  assert.equal(TIMELINE_IDLE_HIDE_MS >= 2500 && TIMELINE_IDLE_HIDE_MS <= 3000, true);
  assert.equal(ctrl.isVisible(), false);
  assert.deepEqual(events, []);

  // Releasing an unheld reason while hidden must not wake the rail.
  ctrl.release("hover");
  assert.equal(ctrl.isVisible(), false);
  assert.equal(clock.pending(), 0);

  // Scroll intent reveals the rail and schedules auto-hide.
  ctrl.poke();
  assert.equal(ctrl.isVisible(), true);
  assert.deepEqual(events, [true]);

  // Another scroll resets the idle deadline.
  clock.advance(TIMELINE_IDLE_HIDE_MS - 200);
  assert.equal(ctrl.isVisible(), true);
  ctrl.poke();
  clock.advance(TIMELINE_IDLE_HIDE_MS - 200);
  assert.equal(ctrl.isVisible(), true);

  clock.advance(200);
  assert.equal(ctrl.isVisible(), false);
  assert.deepEqual(events, [true, false]);
});

test("createTimelineVisibilityController respects holds, hide, and StrictMode-safe dispose", () => {
  const clock = createFakeTimers();
  const ctrl = createTimelineVisibilityController({ timers: clock.timers });

  ctrl.hold("hover");
  ctrl.hold("drag");
  clock.advance(TIMELINE_IDLE_HIDE_MS * 3);
  assert.equal(ctrl.isVisible(), true);

  // Still held by hover after drag releases.
  ctrl.release("drag");
  clock.advance(TIMELINE_IDLE_HIDE_MS * 2);
  assert.equal(ctrl.isVisible(), true);

  // Last hold released: hides after idle timeout.
  ctrl.release("hover");
  clock.advance(TIMELINE_IDLE_HIDE_MS - 1);
  assert.equal(ctrl.isVisible(), true);
  clock.advance(1);
  assert.equal(ctrl.isVisible(), false);

  // hide() immediately hides and clears holds/timers.
  ctrl.hold("focus");
  ctrl.hide();
  assert.equal(ctrl.isVisible(), false);
  assert.equal(clock.pending(), 0);

  // dispose() cancels timers without breaking later use after remount.
  ctrl.poke();
  ctrl.dispose();
  assert.equal(clock.pending(), 0);
  ctrl.poke();
  clock.advance(TIMELINE_IDLE_HIDE_MS);
  assert.equal(ctrl.isVisible(), false);
});
