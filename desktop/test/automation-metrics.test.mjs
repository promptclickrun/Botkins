import assert from "node:assert/strict";
import { test } from "node:test";
import { AutomationMetrics } from "../desktop/automation-metrics.mjs";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { benchmark } from "../scripts/automation-bench.mjs";

const context = { botId: "private-bot", chatId: "private-chat" };
const other = { ...context, botId: "other" };

test("instrumentation preserves results and exceptions and only emits aggregate counters", async () => {
  const metrics = new AutomationMetrics();
  const args = { action: "type_text", text: "private-text", url: "https://private.invalid" };
  const result = { ok: true, verified: false, takeoverReason: "private-message" };
  let calls = 0;
  assert.equal(await metrics.wrap("computer", "computer_act", args, (...params) => {
    assert.deepEqual(params, []);
    calls++;
    return result;
  }, context), result);
  assert.equal(calls, 1);
  const err = new Error("private-error");
  await assert.rejects(metrics.wrap("browser", "private-tool", args, () => { throw err; }, other), e => e === err);
  const scoped = metrics.snapshot(context);
  assert.equal(scoped.calls, 1);
  assert.equal(scoped.byAction.type_text, 1);
  assert.equal(scoped.falseSuccesses, 1);
  assert.equal(scoped.proofFailures, 1);
  assert.deepEqual(scoped.takeoverReasons, { other: 1 });
  scoped.byAction.type_text++;
  assert.equal(metrics.snapshot(context).byAction.type_text, 1);
  assert.equal(metrics.snapshot({}).calls, 0);
  assert.equal(metrics.snapshot().failures, 2);
  assert.doesNotMatch(JSON.stringify(metrics.snapshot()), /private|https/);
  assert.equal(JSON.stringify(metrics), "{}");
});

test("computer sequences stop counting at the failed check and separate host pauses", async () => {
  const m = new AutomationMetrics();
  const steps = [{ action: "click" }, { action: "set_value" }, { action: "hotkey" }];
  await m.wrap("computer", "computer_sequence", { steps }, () => ({ ok: false,
    results: [{ verified: true }, { verified: false }] }), context);
  m.recordTakeover("manual", context);
  const t = m.snapshot(context);
  assert.deepEqual(t.byAction, { click: 1, set_value: 1 });
  assert.equal(t.proofFailures, 1);
  assert.equal(t.takeoverReasons.manual, 1);
  assert.equal(t.falseSuccesses, 0);
});

test("partial batches count attempted operations and distinguish detected misses from false successes", async () => {
  const m = new AutomationMetrics();
  const steps = [{ action: "fill", fields: [{ text: "private" }, { value: "private" }] }, { action: "click" }, { action: "press" }];
  await m.wrap("browser", "browser_batch", { steps }, () => ({ ok: false, verified: false,
    results: [{ ok: true }, { ok: false }], takeover: { reason: "approval" } }), context);
  await m.wrap("browser", "browser_batch", { steps }, () => ({ ok: true, verified: true }), context);
  m.recordGoal({ met: false, claimed: true, elapsedMs: 123 }, context);
  const t = m.snapshot(context);
  assert.equal(t.operations, 7);
  assert.equal(t.byTool.browser_batch.calls, 2);
  assert.equal(t.byTool.browser_batch.failures, 1);
  assert.equal(t.byAction.press, 1);
  assert.equal(t.verified, 1);
  assert.equal(t.falseSuccesses, 0);
  assert.equal(t.takeoverReasons.approval, 1);
  assert.deepEqual(t.tasks, { checked: 1, met: 0, falseSuccesses: 1, totalMs: 123 });
});

test("only verified form shapes bind to fresh unambiguous non-secret targets in the same scope", async () => {
  const m = new AutomationMetrics();
  const field = { role: "textbox", autocomplete: "postal-code", ref: "e1", inputType: "text" };
  const step = { action: "type", ref: "e1", text: "private" };
  const result = { ok: true, verified: true, completedSteps: 1 };
  for (const invalid of [{ submit: true }, { key: "Enter" }, { action: "press" }, { action: "click" }, { selector: "input" }]) {
    assert.equal(m.rememberForm([{ ...step, ...invalid }], [field], result, context), false);
  }
  for (const autocomplete of ["cc-number", "one-time-code", "current-password", "username", "private"]) {
    assert.equal(m.rememberForm([step], [{ ...field, autocomplete }], result, context), false);
  }
  assert.equal(m.rememberForm([step], [field], { ...result, verified: false }, context), false);
  assert(m.rememberForm([step], [field], result, context));
  const fresh = { ...field, ref: "e4" };
  const read = async () => ({ elements: [fresh] });
  assert.equal(await m.resolveForm(read, other), null);
  assert.deepEqual(await m.resolveForm(read, context), [{ action: "type", field: "postal-code", ref: "e4" }]);
  for (const elements of [[], [field, fresh], [{ ...fresh, inputType: "password" }], [{ ...fresh, disabled: true }]]) {
    assert.equal(await m.resolveForm(async () => ({ elements }), context), null);
  }
});

test("local Chromium checks serial and batched outcomes, changed refs, ignored input and delayed Add", {
  skip: !findChromiumExecutable() && "Install Chromium or set BOTKINS_CHROMIUM_PATH",
}, async () => {
  const { trials, driver } = await benchmark(1);
  assert.deepEqual(trials.map(t => t.toolCalls), [9, 3, 3, 3, 2]);
  assert.deepEqual(trials.map(t => t.goalMet), [true, true, true, false, true]);
  assert(trials.every(t => t.cdpRequests > 0 && t.jsonBytes > 0));
  assert.equal(driver.tasks.checked, 5);
  assert.equal(driver.tasks.met, 4);
  assert.equal(driver.tasks.falseSuccesses, Number(trials[3].claimed));
  assert.equal(driver.calls, 20);
});
