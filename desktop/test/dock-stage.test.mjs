// The dock's frame loop (src/dock/stage.ts): one frame at a time however much a frame moves, and none
// at all once everything is where it belongs. A dock is always on the screen, so a loop that never
// ends would cost the computer all day, and one that doubles stops the page.
import assert from "node:assert/strict";
import test from "node:test";

function page({ less = false } = {}) {
  const queue = [];
  let time = 0;
  const listeners = new Map();
  const target = { addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: (name) => listeners.delete(name) };
  const element = () => ({ style: {}, dataset: {}, querySelector: () => element() });
  Object.assign(globalThis, {
    window: { matchMedia: () => ({ matches: less, addEventListener() {}, removeEventListener() {} }), innerWidth: 200, innerHeight: 200, devicePixelRatio: 1 },
    document: { hidden: false, ...target },
    CSS: { escape: (text) => text },
    requestAnimationFrame: (fn) => queue.push(fn),
    cancelAnimationFrame: (id) => (queue[id - 1] = null),
  });
  const canvas = { getContext: () => null, addEventListener() {}, removeEventListener() {} };
  return {
    root: element(),
    canvas,
    listeners,
    /** Runs what is due, and says how many callbacks that was. */
    frame(ms = 16) {
      const due = queue.splice(0).filter(Boolean);
      time += ms;
      for (const fn of due) fn(time);
      return due.length;
    },
    waiting: () => queue.filter(Boolean).length,
  };
}
const { Stage } = await import("../src/dock/stage.ts");

test("everything comes to rest, says so once, and then no frame is asked for", () => {
  const view = page();
  const stage = new Stage(view.root, view.canvas);
  const drop = stage.piece("drop", { x: 0, y: 0, w: 80, h: 80 });
  const face = stage.face("bot", 60, { x: 0, y: 0 });
  let still = 0;
  drop.to({ x: 200, w: 120 });
  face.hop();
  stage.whenStill(() => still++);
  let frames = 0;
  while (view.waiting() && frames < 600) {
    assert.equal(view.frame(), 1);
    frames++;
  }
  assert.ok(frames > 5 && frames < 300, frames + " frames");
  assert.deepEqual([drop.p.x.v, drop.p.w.v, face.p.y.v, still, view.waiting()], [200, 120, 0, 1, 0]);
});

test("a window that is hidden draws no frame, and what waits for the last one still happens", () => {
  const view = page();
  const stage = new Stage(view.root, view.canvas);
  const drop = stage.piece("drop", { x: 0, y: 0, w: 80, h: 80 });
  let closed = 0;
  drop.to({ x: 200 });
  stage.whenStill(() => closed++);
  view.frame();
  document.hidden = true;
  view.listeners.get("visibilitychange")();
  assert.deepEqual([drop.p.x.v, closed, view.waiting()], [200, 1, 0]);
  drop.to({ x: 0 });
  stage.whenStill(() => closed++);
  assert.deepEqual([drop.p.x.v, closed], [0, 2]);
  // A style that goes away on the way to rest doesn't keep the dock open either.
  document.hidden = false;
  drop.to({ x: 90 });
  stage.whenStill(() => closed++);
  stage.end();
  assert.equal(closed, 3);
});

test("a frame that moves things asks for one more frame, not two", () => {
  const view = page();
  const stage = new Stage(view.root, view.canvas);
  const drop = stage.piece("drop", { w: 10, h: 10 });
  const tail = stage.piece("tail", { w: 10, h: 10 });
  let left = 40;
  stage.tick = () => {
    if (left > 0) tail.to({ x: left, y: -left });
    return --left > 0;
  };
  drop.to({ x: 50 });
  for (let i = 0; i < 40; i++) assert.equal(view.frame(), 1, "frame " + i);
  for (let i = 0; i < 600 && view.waiting(); i++) view.frame();
  assert.equal(view.waiting(), 0);
});

test("a slow computer sees the same end, and never a runaway", () => {
  for (const ms of [8, 50, 400]) {
    const view = page();
    const stage = new Stage(view.root, view.canvas);
    const drop = stage.piece("drop", { x: 0 });
    drop.to({ x: 300 }, { time: 0.16, damp: 0.3 });
    for (let i = 0; i < 2000 && view.waiting(); i++) {
      view.frame(ms);
      assert.ok(Math.abs(drop.p.x.v) < 700, String(drop.p.x.v));
    }
    assert.equal(drop.p.x.v, 300);
  }
});

test("with less motion everything is there in one frame", () => {
  const view = page({ less: true });
  const stage = new Stage(view.root, view.canvas);
  const drop = stage.piece("drop", { x: 0 });
  drop.to({ x: 300 });
  view.frame();
  assert.equal(drop.p.x.v, 300);
});

test("a hidden window stops the loop, and coming back shows where things are", () => {
  const view = page();
  const stage = new Stage(view.root, view.canvas);
  stage.piece("drop", { x: 0 }).to({ x: 300 });
  assert.equal(view.waiting(), 1);
  document.hidden = true;
  view.listeners.get("visibilitychange")();
  assert.equal(view.waiting(), 0);
  document.hidden = false;
  view.listeners.get("visibilitychange")();
  assert.equal(view.waiting(), 1);
});
