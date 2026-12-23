// The thinking slider: the five scenes both apps draw (desktop/src/shared/thinkingScene.ts), the
// level a touch means and the Fast switch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fastCanChange, fastFlip, heatOf, isOff, sliderTarget } from "../src/features/models/thinking";
import { SCENE_HEIGHT, type SceneNode, sceneStopAt, sceneStopX, thinkingScene, thinkingStyleOf, thinkingStyles } from "../src/features/models/thinkingScene";

const WIDTHS = [236, 318, 393, 620];
const COUNTS = [2, 3, 4, 5, 6, 7];

/** Every box of a scene where it sits at rest, in the scene's own coordinates, with what clips it. */
function placed(nodes: SceneNode[], x = 0, y = 0, sx = 1, sy = 1, clipped = false): { node: SceneNode; left: number; right: number; top: number; bottom: number; clipped: boolean }[] {
  return nodes.flatMap((node) => {
    const p = node.pose ?? {};
    // A pose scales about the box's middle, then moves it.
    const w = node.w * (p.sx ?? 1), h = node.h * (p.sy ?? 1);
    const left = x + sx * (node.x + (p.x ?? 0) + (node.w - w) / 2), top = y + sy * (node.y + (p.y ?? 0) + (node.h - h) / 2);
    const own = { node, left, right: left + sx * w, top, bottom: top + sy * h, clipped };
    return [own, ...placed(node.children ?? [], left, top, sx * (p.sx ?? 1), sy * (p.sy ?? 1), clipped || !!node.clip)];
  });
}
const faces = (nodes: SceneNode[]) => placed(nodes).filter(({ node }) => node.shape?.kind === "face");
const loops = (nodes: SceneNode[]) => placed(nodes).filter(({ node }) => node.loop);

test("the five styles, and a style saved before them is Bands", () => {
  assert.deepEqual(thinkingStyles.map((s) => s.name), ["Bands", "Peek", "Crew", "Juggle", "Melt"]);
  for (const old of ["coast", "current", "orbit", "nonsense", undefined, null]) assert.equal(thinkingStyleOf(old), "bands");
  for (const { id } of thinkingStyles) assert.equal(thinkingStyleOf(id), id);
});

test("every style has a stop for each of 2 to 7 levels, and a touch on it means it", () => {
  for (const { id } of thinkingStyles) for (const width of WIDTHS) for (const count of COUNTS) {
    let last = -1;
    for (let i = 0; i < count; i++) {
      const x = sceneStopX(id, i, count, width);
      assert.ok(x > last && x > 0 && x < width, `${id} ${count} levels at ${width}: stop ${i}`);
      assert.equal(sceneStopAt(id, x, count, width), i);
      last = x;
    }
    assert.equal(sceneStopAt(id, -40, count, width), 0);
    assert.equal(sceneStopAt(id, width + 40, count, width), count - 1);
  }
  assert.equal(sceneStopAt("peek", 100, 1, 300), 0);
  assert.equal(sceneStopAt("bands", 100, 5, 0), 0);
});

test("every style draws every level with 2 to 7 levels, Off too, with no character cut off at either end", () => {
  for (const { id } of thinkingStyles) for (const width of WIDTHS) for (const count of COUNTS) {
    const pictures = new Set<string>();
    for (let index = 0; index < count; index++) for (const off of index ? [false] : [false, true]) {
      const scene = thinkingScene(id, { width, count, index, off });
      assert.ok(scene.length, id);
      assert.doesNotMatch(JSON.stringify(scene), /null|NaN/, `${id}: numbers only`);
      pictures.add(JSON.stringify(scene));
      for (const { node, left, right } of faces(scene)) {
        // A head's drawing sits inside its box, so its box may hang over by the empty margin.
        const margin = (right - left) * 0.12;
        assert.ok(left >= -margin && right <= width + margin, `${id} ${node.shape && "head" in node.shape ? node.shape.head : ""} at level ${index} of ${count}, ${width} wide: ${left}..${right}`);
      }
    }
    assert.equal(pictures.size, count + 1, `${id}: each level of ${count}, and Off, is its own still picture`);
  }
});

test("Bands: a band for each level, filled up to the level in force; Off is asleep and nothing moves", () => {
  const up = (nodes: SceneNode[]) => placed(nodes).filter(({ node }) => node.key.startsWith("band") && !node.pose?.y).length;
  for (const count of COUNTS) for (let index = 0; index < count; index++) {
    const scene = thinkingScene("bands", { width: 318, count, index });
    assert.equal(placed(scene).filter(({ node }) => /^band\d/.test(node.key)).length, count);
    assert.equal(up(scene), index + 1);
    for (const band of placed(scene).filter(({ node }) => /^band\d/.test(node.key) && !node.pose?.y)) assert.ok(band.bottom >= SCENE_HEIGHT, "no gap under a raised band");
  }
  const off = thinkingScene("bands", { width: 318, count: 4, index: 0, off: true });
  assert.equal(loops(off).length, 0);
});

test("the other four are still at Off and lively above it", () => {
  for (const id of ["peek", "crew", "juggle", "melt"] as const) {
    assert.equal(loops(thinkingScene(id, { width: 318, count: 5, index: 0, off: true })).length, 0, id + " at Off");
    const low = loops(thinkingScene(id, { width: 318, count: 5, index: 1 })), high = loops(thinkingScene(id, { width: 318, count: 5, index: 4 }));
    assert.ok(low.length > 0 && high.length >= low.length, id);
    for (const { node } of high) {
      const { ms, frames } = node.loop!;
      assert.ok(ms >= 100 && frames[0].at === 0 && frames.at(-1)!.at === 1, id + " " + node.key);
    }
  }
});

test("heat runs from the first level to the last", () => {
  assert.equal(heatOf(0, 1), 0);
  assert.equal(heatOf(4, 5), 1);
  assert.ok(isOff("none") && isOff("off") && !isOff("low") && !isOff(undefined));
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
