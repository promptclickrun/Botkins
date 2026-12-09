import test from "node:test";
import assert from "node:assert/strict";
import { atLimit, taskLimits, taskLimitField } from "../desktop/task-limits.mjs";
import { changeSettings } from "../desktop/preferences.mjs";

const none = { tasksMax: 0, tasksPerBot: 0, defaults: { tasksMax: 0, tasksPerBot: 0 } };

test("task limits: unlimited (0) by default; the setting wins, then the environment", () => {
  assert.deepEqual(taskLimits({}, {}), none, "no cap on anyone by default");
  const env = { BOTKINS_TASKS_MAX: "10", BOTKINS_TASKS_PER_BOT: "5" };
  assert.deepEqual(taskLimits({}, env), { tasksMax: 10, tasksPerBot: 5, defaults: { tasksMax: 10, tasksPerBot: 5 } });
  assert.deepEqual(taskLimits({ tasksMax: 4, tasksPerBot: 2 }, env), { tasksMax: 4, tasksPerBot: 2, defaults: { tasksMax: 10, tasksPerBot: 5 } });
  assert.deepEqual(taskLimits({ tasksMax: 0, tasksPerBot: 0 }, env), { tasksMax: 0, tasksPerBot: 0, defaults: { tasksMax: 10, tasksPerBot: 5 } }, "a saved unlimited beats an environment cap");
  assert.deepEqual(taskLimits({ tasksMax: 200, tasksPerBot: 50 }, {}).tasksMax, 200, "no low ceiling on a chosen cap");
});

test("task limits: environment values; unlimited, 0 and below are no limit, junk is ignored", () => {
  assert.deepEqual(taskLimits({}, { BOTKINS_TASKS_MAX: "unlimited", BOTKINS_TASKS_PER_BOT: "0" }), none);
  assert.equal(taskLimits({}, { BOTKINS_TASKS_MAX: "-3" }).tasksMax, 0);
  assert.equal(taskLimits({}, { BOTKINS_TASKS_MAX: "999999" }).tasksMax, 9999);
  assert.equal(taskLimits({}, { BOTKINS_TASKS_MAX: "lots" }).tasksMax, 0);
  assert.equal(taskLimits({}, { BOTKINS_TASKS_MAX: "2.5" }).tasksMax, 0);
  assert.equal(taskLimits({ tasksMax: -4 }, {}).tasksMax, 0, "a bad saved value falls back to unlimited");
});

test("task limits: atLimit never stops an unlimited count", () => {
  assert.equal(atLimit(1_000_000, 0), false);
  assert.equal(atLimit(2, 3), false);
  assert.equal(atLimit(3, 3), true);
});

test("task limits: setPreferences takes 0 (unlimited) or whole numbers in range, null clears, anything else is refused", () => {
  assert.equal(changeSettings({}, { tasksMax: 64 }).tasksMax, 64);
  assert.equal(changeSettings({}, { tasksPerBot: 0 }).tasksPerBot, 0);
  assert.equal(Object.hasOwn(changeSettings({ tasksMax: 5 }, { tasksMax: null }), "tasksMax"), false);
  for (const value of [-1, 10000, 2.5, "4", true, undefined]) assert.throws(() => changeSettings({}, { tasksMax: value }), /Choose 0 \(unlimited\) or 1 to 9999 tasks at once/);
  for (const value of [-1, 1.5]) assert.throws(() => taskLimitField("tasksPerBot", value), /Choose 0 \(unlimited\)/);
});
