// The Mac window has no title bar: its buttons sit over the page, which makes room while they show.
import test from "node:test";
import assert from "node:assert/strict";
import { titleBarOptions } from "../desktop/title-bar.mjs";
import { followWindowControls } from "../src/windowControls.ts";

const page = () => {
  const attributes = new Set(), styles = new Map();
  return {
    attributes,
    styles,
    toggleAttribute: (name, on) => (on ? attributes.add(name) : attributes.delete(name)),
    style: { setProperty: (name, value) => styles.set(name, value), removeProperty: (name) => styles.delete(name) },
  };
};
const overlay = (visible, x) => Object.assign(new EventTarget(), { visible, x, getTitlebarAreaRect() { return { x: this.x }; } });

test("only macOS drops the title bar", () => {
  const mac = titleBarOptions("darwin");
  assert.equal(mac.titleBarStyle, "hidden");
  assert.equal(mac.titleBarOverlay, true, "the page reads the buttons' place from the overlay");
  assert.ok(mac.trafficLightPosition);
  assert.deepEqual(titleBarOptions("win32"), {});
  assert.deepEqual(titleBarOptions("linux"), {});
});

test("the page makes room for the window buttons, and full screen closes it up", () => {
  const root = page(), controls = overlay(true, 100);
  followWindowControls(root, controls);
  assert.ok(root.attributes.has("data-window-controls"));
  assert.equal(root.styles.get("--window-controls"), "100px");
  Object.assign(controls, { visible: false, x: 0 });
  controls.dispatchEvent(new Event("geometrychange"));
  assert.equal(root.attributes.size, 0);
  assert.equal(root.styles.size, 0);
  Object.assign(controls, { visible: true, x: 100 });
  controls.dispatchEvent(new Event("geometrychange"));
  assert.ok(root.attributes.has("data-window-controls"));
});

test("a window without the overlay is left alone", () => {
  for (const controls of [undefined, overlay(false, 0)]) {
    const root = page();
    followWindowControls(root, controls);
    assert.equal(root.attributes.size, 0);
    assert.equal(root.styles.size, 0);
  }
});
