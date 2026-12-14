import assert from "node:assert/strict";
import { test } from "node:test";
import { coastArt, coastPose, lightTravel } from "../src/shared/inboxCoastArt.ts";

const clear = {
  sky: ["#83bde4", "#ffb477", "#ffdf98"], water: "#477ca7", ridge: "#455979", shore: "#253e55", light: "#fff9ce",
  sunX: 0.65, sunY: 0.8, daylight: 1, stars: 0, cloud: 0, fog: 0, rain: 0, snow: 0, hail: 0, storm: 0, wind: 0, direction: 0,
};
const rough = { ...clear, cloud: 1, fog: 1, rain: 1, snow: 1, hail: 1, storm: 1, wind: 1 };
const scene = (frame) => coastArt(frame, 402, 238);

test('rain intensifies through density, speed and slant, even without a warning', () => {
  const [light, normal, heavy] = [0.22, 0.55, 1].map(rain => scene({ ...clear, wind: 0.5, direction: 270, rain }).find(l => l.name === 'rain'));
  for (const [a, b] of [[light, normal], [normal, heavy]]) {
    assert.ok(a.paths[0].d.split('M').length < b.paths[0].d.split('M').length);
    assert.ok(a.motion.seconds > b.motion.seconds);
    assert.ok(a.motion.dx < b.motion.dx);
  }
});

test('warning scenes change the coast without relying on a thunderstorm code', () => {
  const layer = (frame, name) => scene({ ...clear, ...frame }).find(l => l.name === name);
  assert.ok(layer({ hazard: 'tornado' }, 'funnel').motion);
  assert.ok(!layer({ storm: 1 }, 'funnel'));
  assert.ok(layer({ hazard: 'flood' }, 'high-water').top < layer({}, 'ripples').top);
  assert.ok(layer({ wind: 1, direction: 0 }, 'gust').motion.dx);
  assert.ok(layer({ wind: 1, hazard: 'hurricane' }, 'whitecaps').motion.seconds < layer({ wind: 1 }, 'whitecaps').motion.seconds);
});

test("a clock change moves both disks to the same point and keeps the reflection underneath", () => {
  const later = { ...clear, sunX: 0.79, sunY: 0.36 };
  const before = lightTravel(clear, later, 1320, 200);
  const after = lightTravel(later, clear, 1320, 200);
  assert.ok(before.sun.x > 0 && before.sun.y < 0);
  assert.equal(before.sun.x, -after.sun.x);
  assert.equal(before.sun.y, -after.sun.y);
  assert.deepEqual(before.glint, { x: before.sun.x, y: 0 });
  assert.equal(lightTravel(clear, clear, 1320, 200), undefined);
});

test("the same sky holds still across renders, with no hidden precipitation in clear weather", () => {
  const layers = scene(clear);
  assert.deepEqual(layers, scene({ ...clear }));
  const weather = scene(rough);
  for (const kind of ["rain", "snow", "hail", "rings", "storm", "fog", "gust"]) {
    assert.ok(!layers.some(l => l.name === kind));
    assert.ok(weather.some(l => l.name === kind && l.motion), kind);
  }
  assert.ok(layers.some(l => l.name === "sun"));
  const night = scene({ ...clear, daylight: 0, sunY: 1.32, stars: 1 });
  assert.ok(!night.some(l => l.name === "sun"));
  assert.ok(night.some(l => l.name === "moon"));
  assert.ok(night.some(l => l.name === "glint"));
});

test("east and west are bearings FROM, with precipitation falling in both directions", () => {
  for (const direction of [90, 270]) {
    const layers = scene({ ...rough, direction });
    for (const name of ["clouds", "gust", "rain", "hail"]) {
      const { motion } = layers.find(l => l.name === name);
      const start = coastPose(motion, 0), next = coastPose(motion, 0.01);
      assert.equal(Math.sign(next.x - start.x), direction === 90 ? -1 : 1, name);
      if (name === "rain" || name === "hail") assert.ok(next.y > start.y);
    }
  }
});

test("a storm has bounded layers and paths at phone and panoramic sizes", () => {
  for (const [width, height] of [[320, 280], [402, 238], [1320, 192], [5120, 230]]) {
    const layers = coastArt(rough, width, height);
    assert.ok(layers.length < 24);
    assert.equal(new Set(layers.map(l => l.name)).size, layers.length);
    assert.ok(layers.flatMap(l => l.paths).length < 100);
    for (const layer of layers) {
      assert.ok(layer.width > 0 && layer.height > 0);
      for (const { d } of layer.paths) assert.doesNotMatch(d, /NaN|Infinity|undefined/);
      if (!layer.motion) continue;
      for (const time of [0, 0.5, 42, 100000]) {
        const { x, y, opacity } = coastPose(layer.motion, time);
        assert.ok(Number.isFinite(x) && Number.isFinite(y) && opacity >= 0 && opacity <= 1);
      }
    }
  }
});

test("the shore viewport contains every visible pine tip on ultrawide headers", () => {
  for (const [width, height] of [[3440, 200], [5120, 230]]) {
    const shore = coastArt(clear, width, height).find(l => l.name === "shore");
    const [left, top, span] = shore.viewBox.split(" ").map(Number);
    const tips = shore.paths.flatMap(({ d }) => [...d.matchAll(/M([\d.]+) (-?[\d.]+)L/g)])
      .filter(([, x]) => +x >= left && +x < left + span);
    assert.ok(tips.length > 10);
    const clipped = tips.filter(([, , y]) => +y < top);
    assert.equal(clipped.length, 0, `${width}px: ${clipped.length} tips cut off within header`);
  }
});

test("snow covers short headers through sway, crosswind and the loop seam", () => {
  for (const [width, height] of [[320, 185], [402, 238], [1320, 160]]) {
    for (const direction of [0, 90, 270]) {
      const snow = coastArt({ ...clear, snow: 1, wind: direction ? 1 : 0, direction }, width, height).find(l => l.name === "snow");
      for (const phase of [0, 0.25, 0.5, 0.75, 0.999999, 1, 1.000001]) {
        const { x, y } = coastPose(snow.motion, phase * snow.motion.seconds);
        const left = snow.left + x, top = snow.top + y;
        assert.ok(left <= 0 && left + snow.width >= width, `phase ${phase}: snow starts at ${left}, ends at ${left + snow.width}`);
        assert.ok(top <= 0 && top + snow.height >= height - 1e-6);
      }
    }
  }
});
