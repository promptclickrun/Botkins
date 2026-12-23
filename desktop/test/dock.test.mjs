// The dock's rules (desktop/dock.mjs): the setting, where its window stands and where a dragged dock
// comes to rest. The golden cases are shared with the Rust host: contracts/dock-v1.json.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as Dock from "../desktop/dock.mjs";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";

const golden = JSON.parse(readFileSync(new URL("../../contracts/dock-v1.json", import.meta.url), "utf8"));
const plain = (value) => JSON.parse(JSON.stringify(value));
const screens = [
  { x: 0, y: 33, width: 1512, height: 889 },
  { x: -1440, y: -120, width: 1440, height: 875 },
  { x: 0, y: 25, width: 1024, height: 640 },
];
const every = function* () {
  for (const area of screens) for (const style of Dock.DOCK_STYLES) for (const place of Dock.DOCK_PLACES) for (const along of [0, 0.31, 0.5, 1]) for (const bots of [1, 6, 14]) yield { area, bots, setting: { style, place, along, spot: null } };
  for (const area of screens) for (const x of [0, 0.2, 0.5, 0.9, 1]) for (const y of [0, 0.4, 0.6, 1]) yield { area, bots: 3, setting: { style: "droplet", place: "top", along: 0.5, spot: { x, y } } };
};

test("the contract holds what the code says", () => {
  assert.deepEqual([golden.capability, golden.platforms, golden.styles, golden.places, golden.default, golden.calls], [Dock.DOCK_CAPABILITY, Dock.DOCK_PLATFORMS, Dock.DOCK_STYLES, Dock.DOCK_PLACES, Dock.defaultDock(), [...Dock.DOCK_CALLS]]);
  for (const { value, current, out, error } of golden.fields) {
    if (error) assert.throws(() => Dock.dockField(value, current), { message: error }, JSON.stringify(value));
    else assert.deepEqual(Dock.dockField(value, current), out, JSON.stringify(value));
  }
  for (const { value, out } of golden.saved) assert.deepEqual(Dock.savedDock(value), out, JSON.stringify(value));
  for (const { setting, area, bots, out } of golden.layouts) assert.deepEqual(plain(Dock.dockLayout(setting, area, bots)), out, JSON.stringify(setting));
  for (const { style, box, area, bots, out } of golden.drops) assert.deepEqual(Dock.dockDrop(style, box, area, bots), out, JSON.stringify(box));
});

test("a new dock is off, a droplet, and at the top center", () => {
  assert.deepEqual(defaultSettings.dock, { enabled: false, style: "droplet", place: "top", along: 0.5, spot: null, display: null });
  for (const area of screens) {
    const box = Dock.dockBox(defaultSettings.dock, area);
    assert.ok(Math.abs(box.x + box.width / 2 - (area.x + area.width / 2)) <= 1);
    assert.equal(box.y, area.y + Dock.DOCK_EDGE);
  }
});

test("the glass is always on the screen, open or not, and opening never moves it", () => {
  for (const { area, bots, setting } of every()) {
    const { rest, open } = Dock.dockLayout(setting, area, bots);
    const say = JSON.stringify({ setting, area, bots });
    for (const { window, bar } of [rest, open]) {
      const x = window.x + bar.x, y = window.y + bar.y;
      assert.deepEqual([x, y], [rest.window.x + rest.bar.x, rest.window.y + rest.bar.y], say);
      assert.ok(x >= area.x && y >= area.y && x + bar.width <= area.x + area.width && y + bar.height <= area.y + area.height, say);
      // What the open window holds, without the clear room round it, is on the screen as well.
      if (window !== open.window) continue;
      assert.ok(window.x + Dock.DOCK_PAD >= area.x && window.x + window.width - Dock.DOCK_PAD <= area.x + area.width, say);
      assert.ok(window.y + Dock.DOCK_PAD >= area.y && window.y + window.height - Dock.DOCK_PAD <= area.y + area.height, say);
    }
  }
});

test("a bar never rests at the bottom center, wherever it is let go", () => {
  for (const area of screens) for (const style of ["composer", "roster"]) for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) {
    const size = Dock.dockSize(style, "top", 6);
    const box = { x: area.x + (area.width - size.width) * (i / 10), y: area.y + (area.height - size.height) * (j / 10), ...size };
    const next = Dock.dockField(Dock.dockDrop(style, box, area, 6), { ...Dock.defaultDock(), style });
    const at = Dock.dockBox(next, area, 6);
    const bottom = at.y + at.height >= area.y + area.height - Dock.DOCK_EDGE - 1;
    const middle = Math.abs(at.x + at.width / 2 - (area.x + area.width / 2)) < area.width * 0.12;
    assert.ok(!(bottom && middle && next.place.startsWith("bottom")), JSON.stringify({ box, next }));
    if (j === 0 && i > 0 && i < 10) assert.equal(next.place, "top");
  }
});

test("a bar slides along the top and stays where it was put", () => {
  const area = screens[0];
  for (const x of [40, 300, 700, 1000]) {
    const { place, along } = Dock.dockDrop("composer", { x, y: 45, ...Dock.dockSize("composer", "top") }, area);
    assert.equal(place, "top");
    assert.ok(Math.abs(Dock.dockBox({ style: "composer", place, along }, area).x - x) <= 1);
  }
});

test("a droplet stays exactly where it is put, and a chosen place takes it back", () => {
  const area = screens[0];
  for (const [x, y] of [[612, 407], [10, 43], [1300, 800]]) {
    const next = Dock.dockField(Dock.dockDrop("droplet", { x, y, width: 88, height: 88 }, area));
    const at = Dock.dockBox(next, area);
    assert.ok(Math.abs(at.x - x) <= 1 && Math.abs(at.y - y) <= 1, JSON.stringify(at));
    assert.equal(Dock.dockField({ place: "right" }, next).spot, null);
  }
});

test("the setting is kept like the computer's other settings", () => {
  const settings = { ...defaultSettings };
  const on = changeSettings(settings, { dock: { enabled: true, style: "roster" } });
  assert.deepEqual(on.dock, { ...Dock.defaultDock(), enabled: true, style: "roster" });
  assert.throws(() => changeSettings(settings, { dock: { place: "bottom" } }), /Choose where the dock sits/);
});

test("with Keep running off, the dock and a hidden helper are nothing to come back to", () => {
  const shown = { isVisible: () => true }, hidden = { isVisible: () => false }, dock = { isVisible: () => true };
  assert.equal(Dock.dockLeftAlone([dock], dock), true);
  // Quick Chat and dictation hide once used, and a hidden one keeps nothing open.
  assert.equal(Dock.dockLeftAlone([dock, hidden], dock, [hidden]), true);
  assert.equal(Dock.dockLeftAlone([dock, shown], dock, [shown]), false);
  // Another window of the app's counts, also while it is minimized.
  assert.equal(Dock.dockLeftAlone([dock, hidden], dock, []), false);
  // Without a dock the host's own rule stands.
  assert.equal(Dock.dockLeftAlone([hidden], null, [hidden]), false);
});
