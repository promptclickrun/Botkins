// The transcript's window of mounted rows slides (src/transcriptViewport.ts): scrolling up loads
// older rows and, past the cap, lets the newest go, so the oldest message can always be reached;
// scrolling back down brings the newer rows back until the window is pinned to the newest again.
import test from "node:test";
import assert from "node:assert/strict";
import {
  TRANSCRIPT_WINDOW_MAX,
  TRANSCRIPT_WINDOW_MIN,
  TRANSCRIPT_WINDOW_STEP,
  activePin,
  computeTranscriptWindow,
  slideTranscriptWindow,
} from "../src/transcriptViewport.ts";

const at = (total, request, extra = {}) =>
  computeTranscriptWindow({ totalRows: total, stagedFirstFrame: false, requestedWindowSize: request.size, requestedStart: request.start, selectionActive: false, ...extra });

test("a window pinned to the newest has no newer rows", () => {
  const w = at(2000, { size: TRANSCRIPT_WINDOW_MIN, start: null });
  assert.deepEqual(w, { start: 2000 - TRANSCRIPT_WINDOW_MIN, end: 2000, cap: TRANSCRIPT_WINDOW_MAX, hasOlder: true, hasNewer: false });
});

test("scrolling up grows the window to the cap, then slides it, until the oldest row is mounted", () => {
  const total = 2000;
  let request = { size: TRANSCRIPT_WINDOW_MIN, start: null };
  let w = at(total, request);
  let steps = 0;
  while (w.hasOlder) {
    request = slideTranscriptWindow(w, "older", { totalRows: total, cap: w.cap });
    const next = at(total, request);
    assert.ok(next.start < w.start, "each step loads older rows");
    assert.ok(next.end - next.start <= w.cap, "never more than the cap");
    assert.equal(next.start, Math.max(0, w.start - TRANSCRIPT_WINDOW_STEP));
    w = next;
    steps++;
    assert.ok(steps < 100);
  }
  assert.equal(w.start, 0);
  assert.equal(w.end, w.cap);
  assert.equal(w.hasNewer, true);
});

test("scrolling back down slides toward the newest and pins there again", () => {
  const total = 2000;
  let request = { size: TRANSCRIPT_WINDOW_MAX, start: 0 };
  let w = at(total, request);
  while (w.hasNewer) {
    request = slideTranscriptWindow(w, "newer", { totalRows: total, cap: w.cap });
    const next = at(total, request);
    assert.ok(next.end > w.end);
    assert.ok(next.end - next.start <= w.cap);
    w = next;
  }
  assert.equal(request.start, null, "pinned to the newest");
  assert.equal(w.end, total);
});

test("a window at older rows stays on them when new messages arrive", () => {
  const w = at(2000, { size: 240, start: 100 });
  const later = at(2003, { size: 240, start: 100 });
  assert.deepEqual([later.start, later.end], [w.start, w.end]);
});

test("a jump target newer than a slid window moves the window to it", () => {
  const w = at(2000, { size: 240, start: 0 }, { pinnedEntryIndex: 1500 });
  assert.ok(w.start <= 1500 && w.end > 1500);
});


test("a jump holds the window around its row only until the reader moves the window", () => {
  const total = 500;
  const target = { index: 50 };
  const cap = TRANSCRIPT_WINDOW_MAX;
  // The jump: the window is built around row 50.
  let request = { size: TRANSCRIPT_WINDOW_MAX, start: null };
  let released = null;
  const win = () => at(total, request, { pinnedEntryIndex: activePin(50, target, released) });
  const jumped = win();
  assert.ok(jumped.start <= 50 && 50 < jumped.end && jumped.hasNewer, JSON.stringify(jumped));

  // While the jump still held, asking for newer rows or for the latest changed nothing: the newest could not be reached.
  const stuck = at(total, slideTranscriptWindow(jumped, "newer", { totalRows: total, cap }), { pinnedEntryIndex: 50 });
  assert.deepEqual([stuck.start, stuck.end], [jumped.start, jumped.end]);
  assert.deepEqual([at(total, { size: TRANSCRIPT_WINDOW_MIN, start: null }, { pinnedEntryIndex: 50 }).start], [jumped.start]);

  // The reader scrolls toward newer rows: the jump lets go, and the window moves.
  released = { pin: 50, target };
  request = slideTranscriptWindow(jumped, "newer", { totalRows: total, cap });
  const slid = win();
  assert.ok(slid.start > jumped.start, JSON.stringify(slid));
  // Scroll to latest lands on the newest rows.
  request = { size: TRANSCRIPT_WINDOW_MIN, start: null };
  assert.deepEqual([win().end, win().hasNewer], [total, false]);

  // Another jump, or the same row asked for again, holds once more.
  assert.equal(activePin(80, target, released), 80);
  assert.equal(activePin(50, { index: 50 }, released), 50);
  assert.equal(activePin(50, target, released), null);
  assert.equal(activePin(null, target, released), null);
  assert.equal(activePin(50, target, null), 50);
});
