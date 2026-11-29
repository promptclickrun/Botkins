import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildFrostBands, buildFrostVeil } from "../src/ui/frostBands";

test("progressive frost builds strictly decreasing overlapping blur bands with increasing intensity", () => {
  const bands = buildFrostBands(97, 140);
  assert.equal(bands.length, 7);
  assert.equal(bands[0].height, 140, "outermost band starts at full reach");
  assert.ok(bands[0].intensity <= 3, "outermost onset is sub-pixel gentle so there is no hard line");
  for (let i = 1; i < bands.length; i++) {
    assert.ok(bands[i].height < bands[i - 1].height, "each tighter band steps closer to the screen edge");
    assert.ok(bands[i].intensity > bands[i - 1].intensity, "blur compounds progressively toward the edge");
  }
  assert.ok(bands.at(-1)!.height < 40 && bands.at(-1)!.height > 0);
});

test("progressive frost handles zero, tiny, and collapsed whole/end ranges without duplicate or zero heights", () => {
  assert.deepEqual(buildFrostBands(0, 0), []);
  assert.deepEqual(buildFrostBands(0, -10), []);
  for (const [whole, end] of [[0, 44], [6, 40], [100, 100], [120, 80], [2, 5]] as const) {
    const bands = buildFrostBands(whole, end);
    assert.ok(bands.length > 0);
    for (let i = 0; i < bands.length; i++) {
      assert.ok(bands[i].height >= 1 && bands[i].height <= end);
      if (i > 0) assert.ok(bands[i].height < bands[i - 1].height);
    }
  }
});

test("frost veil mirrors stops cleanly between top and bottom edges and stays translucent with live blur", () => {
  const topLive = buildFrostVeil("top", false, true);
  const bottomLive = buildFrostVeil("bottom", false, true);
  assert.equal(topLive.locations[0], 0);
  assert.equal(topLive.locations.at(-1), 1);
  assert.equal(topLive.alphas.at(-1), 0, "top veil fades to transparent at inner edge");
  assert.ok(topLive.alphas[0] > 0.4 && topLive.alphas[0] < 0.65, "live blur keeps an airy veil instead of an opaque slab");

  assert.equal(bottomLive.locations[0], 0);
  assert.equal(bottomLive.locations.at(-1), 1);
  assert.equal(bottomLive.alphas[0], 0, "bottom veil fades to transparent at its upper inner edge");
  assert.equal(bottomLive.alphas.at(-1), topLive.alphas[0]);

  const fallback = buildFrostVeil("top", true, false);
  assert.ok(fallback.alphas[0] >= 0.9, "fallback without live blur stays legible");
  assert.equal(fallback.alphas.at(-1), 0);
});

test("Frost does not wrap BlurView inside MaskedView (CALayer.mask breaks UIVisualEffectView on iOS)", () => {
  const source = readFileSync(new URL("../src/ui/Frost.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /MaskedView|masked-view/);
  assert.match(source, /systemUltraThinMaterialLight/);
  assert.match(source, /systemUltraThinMaterialDark/);
});
