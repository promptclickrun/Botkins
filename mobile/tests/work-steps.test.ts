// The working marks' steps (src/ui/workSteps.ts): a few native updates, then a rest with none at all,
// and nothing left running once stopped. Run by `npm test` (tsx).
import assert from "node:assert/strict";
import { test } from "node:test";
import { BREATH, startSteps, TURN, updatesPerSecond } from "../src/ui/workSteps";

for (const [name, plan] of [["breath", BREATH], ["turn", TURN]] as const) {
  test(`the ${name} rests first, steps through its values, rests again, and stops for good`, (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const values: number[] = [];
    const stop = startSteps({ setValue: (value) => values.push(value) }, plan);

    t.mock.timers.tick(plan.restMs - 1);
    assert.equal(values.length, 0, "a new mark starts at rest");
    t.mock.timers.tick(1);
    for (let i = 1; i < plan.values.length; i++) t.mock.timers.tick(plan.stepMs);
    assert.deepEqual(values, [...plan.values]);

    // The rest: no update at all.
    t.mock.timers.tick(plan.restMs);
    assert.equal(values.length, plan.values.length);
    t.mock.timers.tick(plan.stepMs);
    assert.equal(values.length, plan.values.length + 1, "the next cycle starts after the rest");

    stop();
    for (let i = 0; i < 20; i++) t.mock.timers.tick(plan.restMs + plan.stepMs);
    assert.equal(values.length, plan.values.length + 1, "nothing runs after stop");
  });
}

test("each mark ends a cycle where it started, so a stop mid-rest looks the same as still", () => {
  assert.equal(BREATH.values.at(-1), 1);
  assert.equal(TURN.values.at(-1) % 360, 0);
});

test("a working mark costs a few updates a second, far from a 60 or 120 Hz frame loop", () => {
  assert.ok(updatesPerSecond(BREATH) <= 2, String(updatesPerSecond(BREATH)));
  assert.ok(updatesPerSecond(TURN) <= 4, String(updatesPerSecond(TURN)));
  assert.ok(BREATH.stepMs >= 100 && TURN.stepMs >= 100, "steps, not frames");
});
