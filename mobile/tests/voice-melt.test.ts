import test from "node:test";
import assert from "node:assert/strict";
import { meltCenter, meltStrip, type Flight } from "../src/features/voice/meltGeometry";

const flight: Flight = { home: { x: 160, y: 91, size: 76 }, dock: { x: 201, y: 552, size: 152 } };
const count = 24;
const width = flight.dock.size / count;

test("all of the artwork aligns with both measured faces, including an off-center carousel selection", () => {
  for (const [t, endpoint] of [[0, flight.home], [1, flight.dock]] as const) {
    const center = meltCenter(flight, t);
    assert.equal(center.x, endpoint.x);
    assert.equal(center.y, endpoint.y);
    assert.equal(center.scaleX, endpoint.size / flight.dock.size);
    assert.equal(center.scaleY, endpoint.size / flight.dock.size);
    for (let i = 0; i < count; i++) {
      const strip = meltStrip(flight, t, i, count);
      assert.equal(strip.offset, 0);
      assert.equal(strip.shear, 0);
    }
  }
});

test("two curved fronts travel through the artwork and neighboring strips stay joined throughout the melt", () => {
  for (const t of [.1, .3, .5, .7, .9]) {
    const strips = Array.from({ length: count }, (_, i) => meltStrip(flight, t, i, count));
    for (let i = 1; i < count; i++) {
      const left = strips[i - 1];
      const right = strips[i];
      assert.ok(Math.abs(left.offset + width / 2 * left.shear - (right.offset - width / 2 * right.shear)) < 1e-6);
    }
    if (t === .5) {
      const offsets = strips.map(strip => strip.offset);
      const leading = Math.max(...offsets);
      assert.ok(leading - Math.min(...offsets) > 30);
      assert.ok(leading > offsets[0] + 20 && leading > offsets[count - 1] + 20);
    }
  }
});
