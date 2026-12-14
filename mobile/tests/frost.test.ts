import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BACKDROP_IDS } from "../src/ui/backdrops";
import { buildFrostVeil, FROST_INTENSITY, frostBlurCount, frostBlurHeight } from "../src/ui/frostBands";

test("Clean backdrop mounts no blur view: the canvas veil alone frosts the edge", () => {
  assert.equal(frostBlurCount({ ios: true, reduceTransparency: false, backdrop: "clean" }), 0);
});

test("every other backdrop mounts exactly one blur view per edge, so at most 2 per chat", () => {
  for (const backdrop of BACKDROP_IDS.filter((id) => id !== "clean")) {
    const perEdge = frostBlurCount({ ios: true, reduceTransparency: false, backdrop });
    assert.equal(perEdge, 1, backdrop);
    assert.ok(perEdge * 2 <= 2, "top + bottom frost stays within 2 blur views per chat");
  }
});

test("the Inbox sheet uses only the veil beneath its own glass header", () => {
  for (const backdrop of BACKDROP_IDS) {
    assert.equal(frostBlurCount({ ios: true, reduceTransparency: false, backdrop, veilOnly: true }), 0, backdrop);
  }
});

test("Reduce Transparency and non-iOS mount no blur view on any backdrop", () => {
  for (const backdrop of BACKDROP_IDS) {
    assert.equal(frostBlurCount({ ios: true, reduceTransparency: true, backdrop }), 0, backdrop);
    assert.equal(frostBlurCount({ ios: false, reduceTransparency: false, backdrop }), 0, backdrop);
  }
});

test("the single blur band stays inside the frost span and past its strong zone", () => {
  assert.equal(frostBlurHeight(0, 0), 0);
  assert.equal(frostBlurHeight(10, -5), 0);
  assert.equal(frostBlurHeight(10, Number.NaN), 0);
  for (const [whole, end] of [[97, 140], [0, 44], [6, 40], [100, 100], [120, 80], [2, 5]] as const) {
    const height = frostBlurHeight(whole, end);
    assert.ok(height > 0 && height <= end + 0.001, `${whole},${end}`);
    assert.ok(height >= Math.min(end, whole) * 0.42, "blur covers the strong zone behind the chrome");
  }
  assert.ok(FROST_INTENSITY > 0 && FROST_INTENSITY <= 100);
});

test("frostBlurHeight interpolates continuously across chrome transitions without jumps", () => {
  // Portrait carousel expanded (98, 130) -> tucked pill (56, 81), and landscape (28, 52) -> (0, 19).
  for (const [from, to] of [
    [[98, 130], [56, 81]],
    [[28, 52], [0, 19]],
    [[38, 64], [74, 100]],
  ] as const) {
    let prev = frostBlurHeight(from[0], from[1]);
    for (let step = 1; step <= 20; step++) {
      const t = step / 20;
      const whole = from[0] + (to[0] - from[0]) * t;
      const end = from[1] + (to[1] - from[1]) * t;
      const height = frostBlurHeight(whole, end);
      assert.ok(height > 0 && height <= end + 0.001);
      assert.ok(Math.abs(height - prev) < 4, "no discontinuous jump between adjacent animation frames");
      prev = height;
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

test("Frost mounts one unmasked BlurView per edge, gated by frostBlurCount, and keeps it mounted while resizing", () => {
  const source = readFileSync(new URL("../src/ui/Frost.tsx", import.meta.url), "utf8");
  assert.equal(source.match(/<BlurView\b/g)?.length, 1, "exactly one BlurView element per Frost edge");
  assert.doesNotMatch(source, /FROST_INTENSITIES|FrostBandSlice/, "no stacked blur bands");
  assert.match(source, /frostBlurCount\(/, "the Clean / Reduce Transparency gate decides whether blur mounts");
  assert.doesNotMatch(source, /MaskedView|masked-view/);
  assert.match(source, /useAnimatedStyle\(\(\) => \(\{\s*height: frostBlurHeight/, "height animates on the UI thread");
  assert.match(source, /systemUltraThinMaterialLight/);
  assert.match(source, /systemUltraThinMaterialDark/);
});
