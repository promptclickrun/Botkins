// Focused unit tests for the desktop transcript viewport engine (src/transcriptViewport.ts):
// 1. Two-state Follow FSM transitions & streaming content-growth immunity
// 2. Interruptible rAF exponential chase (decay, dt clamp, 75% snap, reduced motion, 120-frame cap, frame-1 cancel)
// 3. Word-boundary secret hold & grapheme/ZWJ/surrogate-safe burst pacer
// 4. Staged first-frame paint (20 rows), 150 ms thread-switch hold, and selection-safe windowing (120..240 -> 480)
// 5. Press-down menu pointer classification & timing constants
import assert from "node:assert/strict";
import test from "node:test";
import {
  BOTTOM_FOLLOW_THRESHOLD,
  CHASE_DT_MAX_MS,
  CHASE_DT_MIN_MS,
  CHASE_MAX_FRAMES,
  CHASE_RATE,
  CHASE_SNAP_SHARE,
  FIRST_FRAME_ROWS,
  PACE_BURST_CHARS,
  PACE_CATCHUP_MS,
  PACE_MIN_CHARS_PER_SEC,
  PACE_STALE_FRAME_MS,
  PRESS_DOWN_MENU_ENTER_MS,
  PRESS_DOWN_MENU_EXIT_MS,
  SWITCH_HOLD_MS,
  TRANSCRIPT_WINDOW_MAX,
  TRANSCRIPT_WINDOW_MIN,
  TRANSCRIPT_WINDOW_SELECTION_MAX,
  chaseInterrupted,
  computeChaseStep,
  computeTranscriptWindow,
  createScrollChaser,
  isAtScrollEnd,
  isPrimaryPointerPress,
  nextPacedLength,
  opensDisclosure,
  redactStreamingSecrets,
  resolveSwitchHold,
  safeStreamingText,
  transitionFollow,
  wordBoundary,
} from "../src/transcriptViewport.ts";

/* ----------------------------------------------------------- 1. Follow FSM */

test("Follow FSM ignores streaming content growth and never falsely unsticks", () => {
  let state = { mode: "following" };
  for (let i = 0; i < 10; i++) {
    state = transitionFollow(state, { type: "content-growth" });
    assert.deepEqual(state, { mode: "following" });
  }
  state = transitionFollow(state, { type: "user-scroll", atEnd: false });
  assert.deepEqual(state, { mode: "released", atEnd: false });
  state = transitionFollow(state, { type: "content-growth" });
  assert.deepEqual(state, { mode: "released", atEnd: false });
});

test("Follow FSM re-locks only after leaving and returning to atEnd (<= 4 px), or on jump/reset", () => {
  assert.equal(BOTTOM_FOLLOW_THRESHOLD, 4);
  assert.equal(isAtScrollEnd(1000, 496, 500), true);
  assert.equal(isAtScrollEnd(1000, 495.9, 500), false);

  let state = { mode: "following" };
  state = transitionFollow(state, { type: "user-scroll", atEnd: false });
  assert.deepEqual(state, { mode: "released", atEnd: false });
  state = transitionFollow(state, { type: "user-scroll", atEnd: true });
  assert.deepEqual(state, { mode: "following" });

  // Released while already atEnd (e.g. scroll key before moving) stays released until moving away.
  const heldAtEnd = transitionFollow({ mode: "released", atEnd: true }, { type: "user-scroll", atEnd: true });
  assert.deepEqual(heldAtEnd, { mode: "released", atEnd: true });

  // Jump-to-latest and reset-to-bottom always re-lock follow.
  assert.deepEqual(transitionFollow({ mode: "released", atEnd: false }, { type: "jump-to-latest" }), { mode: "following" });
  assert.deepEqual(transitionFollow({ mode: "released", atEnd: true }, { type: "reset-to-bottom" }), { mode: "following" });
});

test("sending from the message box is not opening a row: only a real disclosure holds the view still", () => {
  // A stand-in for Element.closest over a chain of selectors the target sits in.
  const at = (...matches) => ({ closest: (selector) => (selector.split(",").some((one) => matches.includes(one.trim())) ? {} : null) });
  // The message box is a combobox with aria-expanded: pressing Enter or clicking in it must not release follow.
  assert.equal(opensDisclosure(at("textarea", "[role=combobox]", "[aria-expanded]")), false);
  assert.equal(opensDisclosure(at("input")), false);
  assert.equal(opensDisclosure(at("[contenteditable] *", "[aria-expanded]")), false);
  // A fold, a card head, a chip still hold the view where it is.
  assert.equal(opensDisclosure(at("summary")), true);
  assert.equal(opensDisclosure(at("[aria-expanded]")), true);
  assert.equal(opensDisclosure(at(".canvas-chip")), true);
  assert.equal(opensDisclosure(at()), false);
  assert.equal(opensDisclosure(null), false);
});

/* ---------------------------------------------------------- 2. rAF Chase */

test("rAF chase uses unrounded exponential decay with dt clamped 4..64 ms and snaps on 75% / reduced motion / 120 frames", () => {
  assert.equal(CHASE_RATE, 40);
  assert.equal(CHASE_DT_MIN_MS, 4);
  assert.equal(CHASE_DT_MAX_MS, 64);
  assert.equal(CHASE_SNAP_SHARE, 0.75);
  assert.equal(CHASE_MAX_FRAMES, 120);

  // Smooth exponential decay for delta <= 75% of viewport height (600 * 0.75 = 450).
  const step16 = computeChaseStep({ cursorTop: 100, targetTop: 300, viewportHeight: 600, dtMs: 16, frame: 1 });
  assert.equal(step16.done, false);
  assert.equal(step16.snapped, false);
  const expected16 = 100 + 200 * (1 - Math.exp(-40 * 0.016));
  assert.ok(Math.abs(step16.nextTop - expected16) < 1e-6);
  // Value stays unrounded float.
  assert.notEqual(step16.nextTop, Math.round(step16.nextTop));

  // dt below 4 ms clamps to 4 ms; dt above 64 ms clamps to 64 ms.
  const stepTiny = computeChaseStep({ cursorTop: 0, targetTop: 200, viewportHeight: 600, dtMs: 0.5, frame: 1 });
  const stepMin = computeChaseStep({ cursorTop: 0, targetTop: 200, viewportHeight: 600, dtMs: 4, frame: 1 });
  assert.equal(stepTiny.nextTop, stepMin.nextTop);

  const stepHuge = computeChaseStep({ cursorTop: 0, targetTop: 200, viewportHeight: 600, dtMs: 500, frame: 1 });
  const stepMax = computeChaseStep({ cursorTop: 0, targetTop: 200, viewportHeight: 600, dtMs: 64, frame: 1 });
  assert.equal(stepHuge.nextTop, stepMax.nextTop);

  // Snap immediately when delta > 75% viewport height.
  const snapDist = computeChaseStep({ cursorTop: 0, targetTop: 460, viewportHeight: 600, dtMs: 16, frame: 1 });
  assert.deepEqual(snapDist, { nextTop: 460, done: true, snapped: true });

  // Snap immediately on prefers-reduced-motion.
  const snapReduced = computeChaseStep({ cursorTop: 0, targetTop: 100, viewportHeight: 600, dtMs: 16, frame: 1, reducedMotion: true });
  assert.deepEqual(snapReduced, { nextTop: 100, done: true, snapped: true });

  // Snap immediately at frame 120.
  const snapCap = computeChaseStep({ cursorTop: 0, targetTop: 100, viewportHeight: 600, dtMs: 16, frame: 120 });
  assert.deepEqual(snapCap, { nextTop: 100, done: true, snapped: true });
});

test("rAF scroll chaser cancels on frame 1 when user scroll diverges by > 1 px", () => {
  assert.equal(chaseInterrupted(101.5, 100), true);
  assert.equal(chaseInterrupted(100.8, 100), false);

  let nextId = 1;
  let clock = 1000;
  const queued = new Map();
  let interrupted = 0;

  const chaser = createScrollChaser({
    onInterrupt: () => { interrupted++; },
    scheduler: {
      requestFrame: (cb) => { const id = nextId++; queued.set(id, cb); return id; },
      cancelFrame: (id) => { queued.delete(id); },
      now: () => clock,
      reducedMotion: () => false,
    },
  });

  // Simulate an element with integer scrollTop rounding (like real DOM).
  let top = 100;
  const el = {
    get scrollTop() { return top; },
    set scrollTop(v) { top = Math.round(v); },
    scrollHeight: 900,
    clientHeight: 600, // target = 300, diff = 200 <= 450
  };

  chaser.chase(el);
  assert.equal(chaser.isActive(), true);
  // Before frame 1 fires, user scrolls upward by 5 px (> 1 px).
  top = 95;
  clock += 16;
  const [id, cb] = [...queued.entries()][0];
  queued.delete(id);
  cb(clock);

  assert.equal(interrupted, 1);
  assert.equal(chaser.isActive(), false);
  assert.equal(top, 95, "interrupted chase must not overwrite the user's scroll position");

  // Layout can temporarily shrink the page between two frames, clamping scrollTop
  // to the end. The next token arrives before the queued scroll event is delivered.
  top = 100;
  chaser.chase(el);
  el.scrollHeight = 680;
  top = 80;
  chaser.observeClamp(el);
  el.scrollHeight = 706;
  assert.ok(chaser.isProgrammaticScroll(top));
  clock += 16;
  const [id2, cb2] = [...queued.entries()][0];
  queued.delete(id2);
  cb2(clock);
  assert.equal(interrupted, 1, "browser clamping is not a second user scroll");
  assert.ok(top > 80 && top < 100, "follow resumes from the clamped position");
  chaser.cancel();
  el.scrollHeight = 900;

  // Uninterrupted chase converges to bottom.
  top = 100;
  chaser.chase(el);
  let guard = 0;
  while (chaser.isActive() && guard++ < 150) {
    clock += 16;
    const [fid, fcb] = [...queued.entries()][0];
    queued.delete(fid);
    fcb(clock);
  }
  assert.equal(chaser.isActive(), false);
  assert.equal(top, 300);
});

/* ------------------- 3. Word-Boundary Secret Hold & Grapheme Burst Pacer */

test("ordinary reply fragments display as they arrive, including spaceless text and paths", () => {
  for (const value of ["/workspace/replies/streaming.txt", "**unfinished**", "42.76", "日本語の文章です", "ordinary", "`foo.bar()`", "🪴"]) {
    let text = "See ";
    for (const char of value) {
      text += char;
      assert.equal(safeStreamingText(text, false), text);
    }
  }
  assert.equal(safeStreamingText("See \ud83e", false), "See ");
  assert.equal(safeStreamingText("See https://example.org/a/b", false), "See https://example.org/a/b");
});

test("sensitive values stay hidden at every split, including within Markdown and assignments", () => {
  for (const prefix of ["`sk-", "(ghp_", "API_KEY=", "password :", "password: ", "token=\"", "Authorization: Bearer ", "[link](https://user:", "?token="]) {
    let text = "See " + prefix;
    for (const char of "sensitive123456") {
      text += char;
      assert.ok(!safeStreamingText(text, false).includes(prefix + "s"), prefix);
    }
  }
});

test("sensitive tails stay hidden while streaming and completed secrets are redacted", () => {
  const partial = "Use token sk-live-1234567890abcd";
  // Still streaming: trailing word has no terminating whitespace, so it is withheld completely.
  assert.equal(wordBoundary(partial, false), "Use token ");
  assert.equal(safeStreamingText(partial, false), "Use token ");
  assert.equal(safeStreamingText("sk-live-partial", false), "");

  // Once trailing whitespace lands, the full token is evaluated and redacted before ever flashing raw.
  const withSpace = partial + " now";
  assert.equal(wordBoundary(withSpace, false), withSpace);
  assert.equal(safeStreamingText(withSpace, false), "Use token [redacted] now");

  // When done=true, trailing text is released and redacted.
  assert.equal(wordBoundary(partial, true), partial);
  assert.equal(safeStreamingText(partial, true), "Use token [redacted]");

  // Also redacts vendor prefixes with real separators/shapes, JWTs, Authorization headers, explicit assignments, and URL credentials.
  assert.equal(redactStreamingSecrets("Authorization: Bearer supersecretvalue123"), "Authorization: Bearer [redacted]");
  assert.equal(redactStreamingSecrets("Authorization: Basic dXNlcjpwYXNzMTIz"), "Authorization: Basic [redacted]");
  assert.equal(redactStreamingSecrets("Authorization: Token abcdef123456"), "Authorization: Token [redacted]");
  assert.equal(redactStreamingSecrets("https://alice:hunter2@example.com/repo"), "https://[redacted]@example.com/repo");
  assert.equal(redactStreamingSecrets("ghp_1234567890abcdef1234"), "[redacted]");
  assert.equal(redactStreamingSecrets("github_pat_1234567890abcdef"), "[redacted]");
  assert.equal(redactStreamingSecrets("glpat-1234567890abcdef"), "[redacted]");
  assert.equal(redactStreamingSecrets("xoxb-1234567890abcdef"), "[redacted]");
  assert.equal(redactStreamingSecrets("AKIAIOSFODNN7EXAMPLE"), "[redacted]");
  assert.equal(redactStreamingSecrets("AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe"), "[redacted]");
  assert.equal(redactStreamingSecrets("npm_1234567890abcdef"), "[redacted]");
  assert.equal(redactStreamingSecrets("hf_1234567890abcdef"), "[redacted]");
  assert.equal(redactStreamingSecrets("sk_live_1234567890abcdef"), "[redacted]");

  // Explicit [: =] assignment holds trailing punctuated value until whitespace/done, then redacts preserving separator.
  assert.equal(safeStreamingText("password: mysecret.", false), "password: ");
  assert.equal(safeStreamingText("password: mysecret.", true), "password: [redacted]");
  assert.equal(safeStreamingText("api_key=supersecret123", true), "api_key=[redacted]");
  // Normal prose ending with sentence punctuation releases cleanly while streaming.
  assert.equal(safeStreamingText("The last observation.", false), "The last observation.");
  // Bare whitespace after a keyword does NOT hold a normal sentence-ending word.
  assert.equal(wordBoundary("the password is long.", false), "the password is long.");
  assert.equal(safeStreamingText("the password is long.", false), "the password is long.");
});

test("secret redaction leaves ordinary prose unchanged while streaming and when done", () => {
  const safeProse = [
    "Use a password manager for this.",
    "The token budget is large.",
    "The secret ingredient is love.",
    "skeletonization of the image",
    "skeleton",
    "hfield",
    "pkg",
    "npm install works fine, and hf models run locally, while rk4 and pkcs12 are algorithms.",
    "The password is long.",
  ];
  for (const sentence of safeProse) {
    assert.equal(redactStreamingSecrets(sentence), sentence, `redactStreamingSecrets mangled: ${sentence}`);
    assert.equal(safeStreamingText(sentence, true), sentence, `safeStreamingText(done=true) mangled: ${sentence}`);
    // Streaming with a trailing space must match the final text prefix identically (no flash on commit).
    assert.equal(safeStreamingText(sentence + " ", false), sentence + " ", `safeStreamingText(streaming) mangled: ${sentence}`);
  }
});

test("grapheme-safe burst pacer paces > 96 chars at >= 140 ch/s, never splits combining marks, ZWJ, or surrogates, and flushes on stale/hidden/reduced", () => {
  assert.equal(PACE_BURST_CHARS, 96);
  assert.equal(PACE_CATCHUP_MS, 90);
  assert.equal(PACE_MIN_CHARS_PER_SEC, 140);
  assert.equal(PACE_STALE_FRAME_MS, 250);

  // Small bursts (<= 96 chars) flush immediately.
  assert.equal(nextPacedLength(0, "a".repeat(96), 16), 96);

  // Reduced motion, hidden tab, or dt > 250 ms flush immediately.
  const longProse = "word ".repeat(60);
  assert.equal(nextPacedLength(0, longProse, 16, { reduced: true }), longProse.length);
  assert.equal(nextPacedLength(0, longProse, 16, { hidden: true }), longProse.length);
  assert.equal(nextPacedLength(0, longProse, 251), longProse.length);

  // Normal frame paces forward at whitespace boundaries and finishes smoothly.
  let shown = 0;
  let steps = 0;
  while (shown < longProse.length && steps++ < 100) {
    const next = nextPacedLength(shown, longProse, 16);
    assert.ok(next > shown, "pacer must make forward progress");
    if (next < longProse.length) {
      assert.ok(longProse[next - 1] === " " || longProse[next - 1] === "\n", "must cut after whitespace");
    }
    shown = next;
  }
  assert.equal(shown, longProse.length);
  assert.ok(steps >= 2 && steps < 40);

  // Grapheme / combining mark / ZWJ / surrogate-pair stress test across every possible starting offset.
  const combining = "cafe\u0301"; // e + combining acute accent
  const family = "👨\u200d👩\u200d👧\u200d👦"; // surrogate pairs joined by ZWJ
  const tricky = `${"prefix ".repeat(18)}${combining} ${family} ${combining.repeat(35)} ${family.repeat(20)} end`;

  let cursor = 0;
  let guard = 0;
  while (cursor < tricky.length && guard++ < 500) {
    const next = nextPacedLength(cursor, tricky, 16);
    assert.ok(next > cursor, "must advance even on long spaceless grapheme runs");
    if (next < tricky.length) {
      const code = tricky.charCodeAt(next);
      assert.equal(code >= 0xdc00 && code <= 0xdfff, false, "must never split a UTF-16 surrogate pair");
      assert.equal(code === 0x200d || tricky.charCodeAt(next - 1) === 0x200d, false, "must never split adjacent to ZWJ");
      assert.equal(/\p{M}/u.test(tricky[next]), false, "must never split before a combining mark");
    }
    cursor = next;
  }
  assert.equal(cursor, tricky.length);
});

/* ------- 4. Staged First-Frame Paint, Switch Hold & Selection-Safe Window */

test("staged first-frame paint renders newest 20 rows and selection-safe windowing enforces 120..240 and widens to 480", () => {
  assert.equal(FIRST_FRAME_ROWS, 20);
  assert.equal(TRANSCRIPT_WINDOW_MIN, 120);
  assert.equal(TRANSCRIPT_WINDOW_MAX, 240);
  assert.equal(TRANSCRIPT_WINDOW_SELECTION_MAX, 480);

  // Frame 1 on thread open with 500 rows: synchronously paint only newest 20 rows.
  const frame1 = computeTranscriptWindow({
    totalRows: 500,
    stagedFirstFrame: true,
    requestedWindowSize: 120,
    selectionActive: false,
  });
  assert.deepEqual(frame1, { start: 480, end: 500, cap: 240, hasOlder: true, hasNewer: false });

  // After backfill: minimum window is 120 rows, capped at 240 rows when no selection is active.
  const steadyMin = computeTranscriptWindow({
    totalRows: 500,
    stagedFirstFrame: false,
    requestedWindowSize: 50,
    selectionActive: false,
  });
  assert.deepEqual(steadyMin, { start: 380, end: 500, cap: 240, hasOlder: true, hasNewer: false });

  const steadyMax = computeTranscriptWindow({
    totalRows: 500,
    stagedFirstFrame: false,
    requestedWindowSize: 400,
    selectionActive: false,
  });
  assert.deepEqual(steadyMax, { start: 260, end: 500, cap: 240, hasOlder: true, hasNewer: false });

  // Active text selection widens the cap up to 480 rows and keeps the selected range mounted.
  const withSelection = computeTranscriptWindow({
    totalRows: 600,
    stagedFirstFrame: false,
    requestedWindowSize: 120,
    selectionActive: true,
    selectionRange: { start: 200, end: 595 },
  });
  assert.equal(withSelection.cap, 480);
  assert.equal(withSelection.start, 200);
  assert.equal(withSelection.end, 600);
  assert.equal(withSelection.end - withSelection.start, 400);

  // Selection spanning > 480 rows still respects the 480 hard cap anchored at selection start.
  const hugeSelection = computeTranscriptWindow({
    totalRows: 700,
    stagedFirstFrame: false,
    requestedWindowSize: 240,
    selectionActive: true,
    selectionRange: { start: 50, end: 690 },
  });
  assert.equal(hugeSelection.start, 50);
  assert.equal(hugeSelection.end - hugeSelection.start, 480);

  // Pinned earlier target (e.g. search/timeline jump) bypasses the 20-row first-frame slice so the target mounts.
  const jumped = computeTranscriptWindow({
    totalRows: 300,
    stagedFirstFrame: true,
    requestedWindowSize: 120,
    selectionActive: false,
    pinnedEntryIndex: 40,
  });
  assert.ok(jumped.start <= 40 && jumped.end > 40);
});

test("thread-switch hold keeps previous thread up to 150 ms to avoid a 1-frame stale flash", () => {
  assert.equal(SWITCH_HOLD_MS, 150);
  const prev = { id: "chat-a" };
  const next = { id: "chat-b" };

  // Target already ready: immediate switch, no hold.
  assert.deepEqual(resolveSwitchHold(prev, next, "chat-b", 0), { shown: next, holding: false });

  // Target pending (< 150 ms): hold previous thread.
  assert.deepEqual(resolveSwitchHold(prev, undefined, "chat-b", 50), { shown: prev, holding: true });
  assert.deepEqual(resolveSwitchHold(prev, undefined, "chat-b", 149), { shown: prev, holding: true });

  // Hold expired (>= 150 ms): release hold.
  assert.deepEqual(resolveSwitchHold(prev, undefined, "chat-b", 150), { shown: undefined, holding: false });
});

/* ----------------------------------------------------- 5. Press-Down Menu */

test("press-down menu constants and primary pointer trigger checks preserve keyboard and touch behavior", () => {
  assert.equal(PRESS_DOWN_MENU_ENTER_MS, 100);
  assert.equal(PRESS_DOWN_MENU_EXIT_MS, 0);
  assert.equal(isPrimaryPointerPress({ button: 0, pointerType: "mouse", isPrimary: true }), true);
  assert.equal(isPrimaryPointerPress({ button: 0, pointerType: "pen", isPrimary: true }), true);
  assert.equal(isPrimaryPointerPress({ button: 2, pointerType: "mouse", isPrimary: true }), false);
  assert.equal(isPrimaryPointerPress({ button: 0, pointerType: "touch", isPrimary: true }), false);
  assert.equal(isPrimaryPointerPress({ button: 0, pointerType: "mouse", isPrimary: false }), false);
});
