import assert from "node:assert/strict";
import test from "node:test";
import { effort, model } from "./fixture.mjs";
import { observe, order, summarize, outcome, carries } from "./ordinary.mjs";

const request = { main: true, received: 115, finished: 116, model, effort, results: 0, bytes: 880 };
const response = { start: 100, setup: 25, end: 155, text: " Text.\r\nRésumé. \n", code: 0 };
const check = (patch = {}, requests = [request]) => observe("Text.\nRésumé.", true, { ...response, ...patch }, { requests });

test("A cold run includes setup and all traffic while keeping auxiliary calls separate", () => {
  const result = check({}, [{ ...request, main: false, bytes: 100 }, request]);
  assert.equal(outcome(result), "delivered");
  assert.deepEqual([result.totalMs, result.firstMs, result.bytes, result.main, result.other], [80, 40, 980, 1, 1]);
  assert.equal(JSON.stringify(result).includes("Résumé"), false);
  assert.equal(carries({ input: [{ role: "user", content: [{ text: "Intro\nMath" }] }] }, "Math"), true);
  assert.equal(
    carries(
      {
        messages: [
          { role: "developer", content: "Math" },
          { role: "user", content: "Mat" },
        ],
      },
      "Math",
    ),
    false,
  );
});

test("A duplicate, different route, incomplete prompt or missing observation cannot pass", () => {
  for (const record of [
    check({ text: response.text.repeat(2) }),
    check({}, [request, request]),
    check({}, [{ ...request, effort: "low" }]),
    check({}, [{ ...request, results: 1 }]),
    check({ code: null }),
    check({ timedOut: true }),
    check({}, []),
    observe("Text.\nRésumé.", false, response, { requests: [request] }),
    observe("Text.", true, undefined, undefined),
  ])
    assert.notEqual(outcome(record), "delivered");
});

test("All 30 questions are paired. Keep failures and reject missing or mixed observations", () => {
  const plan = order();
  assert.equal(plan.length, 210);
  const rows = plan.map((c, i) => ({
    ...c,
    program: (plan.findIndex((x) => x.arm === c.arm) + 1).toString(16).repeat(64),
    scripts: "a".repeat(64),
    ...check(i ? {} : { code: 3 }),
  }));
  const first = summarize(rows).arms.control;
  assert.equal(first.delivered, 29);
  assert.equal(first.requestBytes, 30 * 880);
  assert.equal(first.totalMs.median, 80);
  for (const broken of [
    rows.slice(1),
    [rows[0], ...rows.slice(0, -1)],
    rows.with(0, { ...rows[0], program: "c".repeat(64) }),
    rows.with(2, { ...rows[2], firstMs: 500 }),
  ])
    assert.throws(() => summarize(broken));
});

test("the ordinary reply view rejects a different program and keeps failures visible in the export", async () => {
  const { questions } = await import("./scorecard/tables.mjs");
  const schedule = order();
  const report = summarize(
    schedule.map((entry, i) => ({
      ...entry,
      ...check(i ? {} : { timedOut: true }),
      scripts: "b".repeat(64),
      program: (schedule.findIndex((x) => x.arm === entry.arm) + 1).toString(16).repeat(64),
    })),
  );
  const page = questions(report.programs, report);
  assert.equal(page.table.length, 7);
  assert.deepEqual(page.table[0], ["Botkins baseline", "29/30", "40.0", "80.0", "80.0", "880", 0, "26,400"]);
  assert.match(JSON.stringify(page.details), /timeout/);
  assert.throws(() => questions({ ...report.programs, pi: "a".repeat(64) }, report), /different program/);
});
