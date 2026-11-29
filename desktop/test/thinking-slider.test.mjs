// Pure math for the desktop ThinkingSlider and FastSwitch (src/thinking.ts).
import test from "node:test";
import assert from "node:assert/strict";
import {
  SLIDER,
  bubbles,
  bubbleShows,
  fastCanChange,
  fastFlip,
  heatOf,
  isOff,
  moodAt,
  shortEffort,
  stopAt,
  stopX,
  visualHeat,
} from "../src/thinking.ts";

test("shortEffort formats default, off, named levels, and unknown fallbacks", () => {
  assert.equal(shortEffort(""), "Default");
  assert.equal(shortEffort("none"), "Off");
  assert.equal(shortEffort("off"), "Off");
  assert.equal(shortEffort("minimal"), "Min");
  assert.equal(shortEffort("medium"), "Med");
  assert.equal(shortEffort("xhigh"), "X-High");
  assert.equal(shortEffort("ULTRA"), "Ultra");
  assert.equal(shortEffort("custom"), "Custom");
});

test("isOff recognizes none and off case-insensitively", () => {
  assert.equal(isOff("none"), true);
  assert.equal(isOff("OFF"), true);
  assert.equal(isOff(""), false);
  assert.equal(isOff("low"), false);
});

test("stopX and stopAt round-trip every stop and clamp out-of-range inputs", () => {
  const width = 320;
  const count = 5;
  for (let i = 0; i < count; i++) {
    const x = stopX(i, count, width);
    assert.equal(stopAt(x, count, width), i);
  }
  assert.equal(stopAt(-100, count, width), 0);
  assert.equal(stopAt(width + 100, count, width), count - 1);
  assert.equal(stopAt(150, 1, width), 0);
  assert.equal(stopX(0, 1, width), width / 2);
});

test("heatOf and visualHeat map stops and inherited default effort", () => {
  const stops = ["", "none", "low", "medium", "high"];
  assert.equal(heatOf(0, 1), 0);
  assert.equal(heatOf(0, 5), 0);
  assert.equal(heatOf(4, 5), 1);

  assert.deepEqual(visualHeat(stops, 0), { heat: 0.25, off: false });
  assert.deepEqual(visualHeat(stops, 0, "high"), { heat: 1, off: false });
  assert.deepEqual(visualHeat(stops, 0, "none"), { heat: 0.25, off: true });
  assert.deepEqual(visualHeat(stops, 1), { heat: 0.25, off: true });
  assert.deepEqual(visualHeat(stops, 4), { heat: 1, off: false });
});

test("moodAt transitions from sleeping to idle, thinking, and working", () => {
  assert.equal(moodAt(0.9, true), "sleeping");
  assert.equal(moodAt(0, false), "idle");
  assert.equal(moodAt(0.29, false), "idle");
  assert.equal(moodAt(0.3, false), "thinking");
  assert.equal(moodAt(0.74, false), "thinking");
  assert.equal(moodAt(0.75, false), "working");
  assert.equal(moodAt(1, false), "working");
});

test("bubbles produces a deterministic cloud and bubbleShows scales with heat", () => {
  const first = bubbles();
  const second = bubbles();
  assert.equal(first.length, SLIDER.bubbles);
  assert.deepEqual(first, second);
  assert.equal(bubbleShows(0, first[0]), 0);
  assert.equal(bubbleShows(0.02, first[0]), 0);
  assert.equal(bubbleShows(1, first[0]), 1);
  assert.ok(bubbleShows(0.5, first[first.length - 1]) < bubbleShows(1, first[first.length - 1]));
});

test("fastCanChange allows turning off even when model lacks fast support", () => {
  assert.equal(fastCanChange(true, "off"), true);
  assert.equal(fastCanChange(false, "off"), false);
  assert.equal(fastCanChange(false, "fast"), true);
  assert.equal(fastCanChange(false, "ultrafast"), true);
});

test("fastFlip toggles fast mode and collapses to inherit on non-global scopes", () => {
  assert.equal(fastFlip("off", undefined, "global"), "fast");
  assert.equal(fastFlip("fast", undefined, "global"), "off");
  assert.equal(fastFlip("off", "off", "bot"), "fast");
  assert.equal(fastFlip("fast", "off", "bot"), null);
  assert.equal(fastFlip("fast", "fast", "chat"), "off");
  assert.equal(fastFlip("off", "fast", "chat"), null);
  assert.equal(fastFlip("off", "off", "routines", "ultrafast"), "ultrafast");
});
