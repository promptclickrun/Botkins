// The thinking slider's numbers (src/features/models/thinking.ts): stops, touches and the Fast switch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fastCanChange, fastFlip, heatOf, isOff, moodAt, shortEffort, SLIDER, sliderTarget, stopAt, stopLabels, stopX } from "../src/features/models/thinking";

const WIDTH = 294;

test("the knob's stops run from one end of the track to the other, evenly", () => {
  const first = stopX(0, 8, WIDTH);
  const last = stopX(7, 8, WIDTH);
  assert.equal(first, SLIDER.pad + SLIDER.knob / 2);
  assert.equal(last, WIDTH - SLIDER.pad - SLIDER.knob / 2);
  const step = stopX(1, 8, WIDTH) - first;
  for (let i = 1; i < 8; i++) assert.ok(Math.abs(stopX(i, 8, WIDTH) - stopX(i - 1, 8, WIDTH) - step) < 1e-9);
  // One level alone sits in the middle; an index past either end is held at the end.
  assert.equal(stopX(0, 1, WIDTH), WIDTH / 2);
  assert.equal(stopX(99, 8, WIDTH), last);
  assert.equal(stopX(-3, 8, WIDTH), first);
});

test("a touch means the nearest stop, and every stop is its own", () => {
  for (const count of [2, 3, 5, 8]) for (let i = 0; i < count; i++) assert.equal(stopAt(stopX(i, count, WIDTH), count, WIDTH), i);
  assert.equal(stopAt(-40, 5, WIDTH), 0);
  assert.equal(stopAt(WIDTH + 40, 5, WIDTH), 4);
  const between = (stopX(1, 5, WIDTH) + stopX(2, 5, WIDTH)) / 2;
  assert.equal(stopAt(between - 1, 5, WIDTH), 1);
  assert.equal(stopAt(between + 1, 5, WIDTH), 2);
  // No stops to tell apart, or a track with no width yet.
  assert.equal(stopAt(100, 1, WIDTH), 0);
  assert.equal(stopAt(100, 5, 0), 0);
});

test("the folded Duo's seven effort labels follow their own notches through resize and larger text", () => {
  const widths = [26, 28, 29, 42, 27, 32, 64];
  for (const [width, scale, rows] of [[356, 1, 1], [296, 1, 2], [356, 1.2, 2], [648, 1.2, 1]]) {
    const { labels, height } = stopLabels(width, widths.map(w => ({ width: w * scale, height: 17 * scale })));
    assert.equal(new Set(labels.map(l => l.top)).size, rows);
    assert.equal(labels.length, 7);
    for (const [i, label] of labels.entries()) {
      const center = label.left + label.width / 2;
      assert.ok(Math.abs(center - stopX(i, 7, width)) < 0.01);
      assert.equal(stopAt(center, 7, width), i);
      assert.ok(label.width >= 44 && label.height >= 44 && label.top + label.height <= height);
      const previous = labels[i - rows];
      if (previous) assert.ok(previous.left + previous.width <= label.left + 0.01, "adjacent targets do not overlap");
    }
  }
});

test("a single long level stays centered and reserves its wrapped text height", () => {
  const { labels: [label], height } = stopLabels(224, [{ width: 132, height: 52 }]);
  assert.equal(label.left + label.width / 2, 112);
  assert.ok(height >= 52);
});

test("the bot is asleep with thinking off and hard at work at the top", () => {
  assert.equal(moodAt(0, true), "sleeping");
  assert.equal(moodAt(heatOf(0, 4), false), "idle");
  assert.equal(moodAt(heatOf(2, 5), false), "thinking");
  assert.equal(moodAt(heatOf(4, 5), false), "working");
  assert.equal(heatOf(0, 1), 0);
  assert.ok(isOff("none") && isOff("off") && !isOff("low") && !isOff(undefined));
});

test("level names under the track are short", () => {
  assert.deepEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].map(shortEffort), ["Off", "Min", "Low", "Med", "High", "X-High", "Max", "Ultra"]);
  assert.equal(shortEffort("balanced"), "Balanced");
  assert.equal(shortEffort("some-new-level"), "Some-new-level");
});

test("a removed effort falls back to the current catalog's real default", () => {
  const router = { id: "router", efforts: ["lite", "balanced", "ultra"], defaultEffort: "balanced" };
  assert.equal(sliderTarget({ reasoningEffort: "high" }, router, undefined, undefined)?.level, "balanced");
});

test("the Fast switch saves the model's fast mode or off, and flipping back changes nothing", () => {
  assert.equal(fastFlip(true, { fast: "x" }, "off"), "fast");
  assert.equal(fastFlip(true, { fast: "x", ultrafast: "y" }, "off"), "fast");
  assert.equal(fastFlip(true, { ultrafast: "y" }, "off"), "ultrafast");
  assert.equal(fastFlip(false, { fast: "x" }, "fast"), "off");
  assert.equal(fastFlip(false, { fast: "x" }, "ultrafast"), "off");
  // Back to how it was saved: no edit, so what it follows is kept.
  assert.equal(fastFlip(false, { fast: "x" }, "off"), undefined);
  assert.equal(fastFlip(true, { fast: "x" }, "ultrafast"), undefined);
  // A model with no fast mode: the switch is fixed unless fast mode is on, when it can be turned off.
  assert.ok(!fastCanChange(undefined, "off"));
  assert.ok(fastCanChange(undefined, "fast"));
  assert.ok(fastCanChange({ ultrafast: "y" }, "off"));
});

test("sliderTarget resolves the thinking slider for both explicit and inherited (Use default) models", () => {
  const opus = { id: "claude-opus-5", provider: "claude", efforts: ["low", "medium", "high"], defaultEffort: "medium" };
  const plain = { id: "plain-model", provider: "openai", efforts: [] as string[] };
  // Chat on "Use default" (choice === null) inherits bot/global model -> still gets the slider!
  const inherited = sliderTarget(null, undefined, { reasoningEffort: "high" }, opus);
  assert.deepEqual(inherited, { model: opus, levels: opus.efforts, level: "high", inherited: true });
  // Chat on "Use default" with no inherited effort falls back to model's defaultEffort.
  const inheritedDefault = sliderTarget(null, undefined, {}, opus);
  assert.deepEqual(inheritedDefault, { model: opus, levels: opus.efforts, level: "medium", inherited: true });
  // Explicit model choice uses its own reasoningEffort (or defaultEffort).
  const explicit = sliderTarget({ reasoningEffort: "low" }, opus, { reasoningEffort: "high" }, opus);
  assert.deepEqual(explicit, { model: opus, levels: opus.efforts, level: "low", inherited: false });
  // Model with no thinking levels returns null.
  assert.equal(sliderTarget(null, undefined, {}, plain), null);
  assert.equal(sliderTarget({}, plain, {}, opus), null);
});
