// Pure math for the desktop ThinkingSlider and FastSwitch (src/thinking.ts).
import test from "node:test";
import assert from "node:assert/strict";
import {
  fastCanChange,
  fastFlip,
  heatOf,
  isOff,
  moodAt,
  shortEffort,
  stopAt,
  stopX,
  sliderIndex,
} from "../src/thinking.ts";
import { coastLight, sceneSpeed, ribbonPath } from "../src/shared/thinkingScene.ts";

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

test("default lands on a real model stop without adding an effort to the scale", () => {
  const stops = ["lite", "balanced", "ultra"];
  assert.equal(sliderIndex(stops, "", "balanced"), 1);
  assert.equal(sliderIndex(stops, "ultra", "balanced"), 2);
  assert.equal(sliderIndex(stops, "unknown", "missing"), 0);
  assert.equal(sliderIndex(["low", "medium", "high"], "", "high"), 2);
  assert.equal(heatOf(0, 1), 0);
  assert.deepEqual(stops.map((_, i) => heatOf(i, stops.length)), [0, 0.5, 1]);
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

test("still frames follow effort and both moving scenes accelerate without changing phase", () => {
  const [day, dusk, night] = [0, 0.5, 1].map(coastLight);
  assert.ok(day.sunY < dusk.sunY && dusk.sunY < night.sunY);
  assert.deepEqual([day.dusk, dusk.dusk, dusk.night, night.night], [0, 1, 0, 1]);
  for (const style of ["current", "orbit"]) assert.ok(sceneSpeed(style, 1) > sceneSpeed(style, 0));
  const height = (effort) => Math.max(...[...ribbonPath(0, effort, 0, 0).matchAll(/,(-?[\d.]+)/g)].map((m) => Math.abs(Number(m[1]) - 35)));
  assert.ok(height(1) > height(0) * 2);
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
