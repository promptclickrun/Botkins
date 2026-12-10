import test from "node:test";
import assert from "node:assert/strict";
import {
  STOP_LANDED_CLICK_GUARD_MS,
  STOP_PENDING_MAX_MS,
  clicksGuarded,
  settleStopPhase,
  stopDisabled,
  stopPhaseTimer,
} from "../src/composerStop.ts";

test("a Stop waits as pending while the reply still runs, and lands when it ends", () => {
  assert.equal(settleStopPhase(null, true), null);
  assert.equal(settleStopPhase(null, false), null);
  assert.equal(settleStopPhase("pending", true), "pending");
  assert.equal(settleStopPhase("pending", false), "landed");
  assert.equal(settleStopPhase("timedOut", false), "landed");
  assert.equal(settleStopPhase("timedOut", true), "timedOut");
});

test("a landed Stop clears when a new reply starts", () => {
  assert.equal(settleStopPhase("landed", true), null);
  assert.equal(settleStopPhase("landed", false), "landed");
});

test("Stop is disabled only while pending; a stuck Stop comes back after the limit", () => {
  assert.equal(stopDisabled("pending"), true);
  assert.equal(stopDisabled("timedOut"), false);
  assert.equal(stopDisabled("landed"), false);
  assert.equal(stopDisabled(null), false);
  assert.deepEqual(stopPhaseTimer("pending"), { ms: STOP_PENDING_MAX_MS, next: "timedOut" });
  assert.equal(STOP_PENDING_MAX_MS, 10_000);
});

test("the button that takes Stop's place ignores clicks for a moment after the Stop lands", () => {
  assert.equal(clicksGuarded("landed"), true);
  assert.equal(clicksGuarded("pending"), false);
  assert.equal(clicksGuarded(null), false);
  assert.deepEqual(stopPhaseTimer("landed"), { ms: STOP_LANDED_CLICK_GUARD_MS, next: null });
  assert.equal(STOP_LANDED_CLICK_GUARD_MS, 500);
  assert.equal(stopPhaseTimer(null), null);
  assert.equal(stopPhaseTimer("timedOut"), null);
});
