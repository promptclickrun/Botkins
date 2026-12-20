import assert from "node:assert/strict";
import { test } from "node:test";
import { rippleLift, startRipple } from "../../desktop/src/shared/ripple";

test("Ripple lifts three dots in seven steps, rests without updates and cancels even mid-gesture", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const frames: number[][] = [];
  const stop = startRipple(phase => frames.push([0, 1, 2].map(dot => rippleLift(phase, dot))));
  for (let i = 0; i < 7; i++) t.mock.timers.tick(120);
  assert.deepEqual(frames, [
    [2, 0, 0], [5, 0, 0], [2, 2, 0], [0, 5, 0], [0, 2, 2], [0, 0, 5], [0, 0, 2], [0, 0, 0],
  ]);
  t.mock.timers.tick(1559);
  assert.equal(frames.length, 8);
  t.mock.timers.tick(1);
  assert.deepEqual(frames.at(-1), [2, 0, 0]);
  stop();
  assert.deepEqual(frames.at(-1), [0, 0, 0]);
  t.mock.timers.tick(60_000);
  assert.equal(frames.length, 10);
});

test("hiding during the rest cancels the restart and immediately returning owns just one clock", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const phases: number[] = [];
  const record = (phase: number) => { phases.push(phase); };
  const hide = startRipple(record);
  for (let i = 0; i < 7; i++) t.mock.timers.tick(120);
  hide();
  phases.length = 0;
  const leave = startRipple(record);
  for (let i = 0; i < 20; i++) t.mock.timers.tick(120);
  assert.deepEqual(phases, [1, 2, 3, 4, 5, 6, 7, 0, 1]);
  leave();
});
