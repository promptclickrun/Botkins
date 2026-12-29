import assert from "node:assert/strict";
import test from "node:test";
import { assess, exact, plan, replyParts, report, supplied } from "./transfer.mjs";

const sample = () =>
  plan().map((condition) => {
    const step = {
      parts: 1,
      currentRequest: true,
      completed: true,
      saved: true,
      live: true,
      mobile: true,
      desktop: true,
      main: 1,
      auxiliary: 1,
      results: 0,
      bytes: 100,
    };
    return {
      ...condition,
      program: (condition.arm === "original" ? "a" : "b").repeat(64),
      scripts: "c".repeat(64),
      prompts: 0,
      steps: [{ ...step }, { ...step, priorReply: true, priorRequest: true }],
    };
  });
test("transfer keeps 80 public dialogues per build, 30 repeated pairs separate, and both turns", () => {
  const rows = sample();
  const { totals, byDomain, failures } = report(rows);
  assert.equal(rows.length, 330);
  assert.deepEqual(failures, []);
  assert.equal(Object.keys(byDomain).length, 33);
  for (const [name, t] of Object.entries(totals)) {
    const n = name.endsWith("/marker") ? 50 : 30;
    assert.equal(t.clean, n);
    assert.equal(t.bytes, 200 * n);
    assert.equal(t.split, 0);
  }
  assert.throws(() => report(rows.slice(1)));
  for (const change of [{ id: 99 }, { program: "a".repeat(64) }, { scripts: "a".repeat(64) }, { prompts: null }]) {
    const copy = sample();
    const item = copy.find((row) => row.arm === "default");
    Object.assign(item, change);
    assert.throws(() => report(copy));
  }
});
test("an added question, request or operation counts even when the text arrives exactly", () => {
  const row = sample()[0];
  assert.equal(assess({ ...row, prompts: 1 }).clean, 0);
  Object.assign(row.steps[1], { main: 2, results: 1 });
  const r = assess(row);
  assert.equal(r.delivered, 1);
  assert.equal(r.clean, 0);
  assert.equal(r.extra, 1);
  assert.equal(r.operations, 1);
  for (const k of ["mobile", "saved", "live", "desktop", "completed", "priorReply", "priorRequest", "currentRequest"]) {
    const altered = sample()[0];
    altered.steps[1][k] = false;
    assert.equal(assess(altered).clean, 0, k);
    delete altered.steps[1][k];
    assert.throws(() => assess(altered));
  }
});
test("matching fragments ignores only outside spacing and requires order, multiplicity and role", () => {
  const original = "  One  Two\n\nThree\n\nFour  ";
  const parts = replyParts(original, true);
  assert.deepEqual(parts, ["One  Two", "Three\n\nFour"]);
  assert.deepEqual(replyParts(original, false), [original.trim()]);
  assert.deepEqual(replyParts("One.", true), ["One."]);
  assert(exact([" One  Two", "Three\n\nFour "], parts));
  assert(!exact(parts.toReversed(), parts));
  assert(!exact([...parts, ...parts], parts));
  assert(!exact(["One Two", parts[1]], parts));
  const request = {
    input: [
      { role: "user", content: original },
      { role: "assistant", content: parts.map((text) => ({ text })) },
    ],
  };
  assert(supplied(request, "assistant", parts));
  assert(!supplied(request, "assistant", parts.toReversed()));
  assert(!supplied(request, "assistant", [...parts, ...parts]));
  assert(!supplied({ ...request, input: request.input.slice(0, 1) }, "assistant", parts));
});
