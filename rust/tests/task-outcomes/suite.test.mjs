import test from "node:test";
import assert from "node:assert/strict";
import { groups, check } from "./suite.mjs";
import { guide } from "./primary-check.mjs";
import { answers } from "./answer-cases.mjs";
import logSources from "./log-sources.json" with { type: "json" };
import sources from "./comparison-sources.json" with { type: "json" };
import { model, effort } from "./fixture.mjs";
import { cases } from "./cases.mjs";
import comparisons from "./comparison.json" with { type: "json" };

test("the same snapshot reaches every adapter, independently of randomized order", () => {
  const [rivals] = groups.rivals;
  const adapters = rivals.args.filter((x, i, all) => all[i - 1] === "--harness");
  const trials = [];
  for (let i = 0; i < comparisons.repeats; i++)
    for (const task of cases)
      for (const harness of adapters) {
        const [snapshot, sourceBytes] = sources[task][i];
        const tools = task === "recovery" ? 2 : 1;
        const rejected = Number(task === "throttle");
        trials.push({
          task,
          harness,
          aligned: true,
          snapshot,
          sourceBytes,
          repeat: i,
          model,
          effort,
          wire: "chat",
          tools,
          rejected,
          requests: tools + 1 + rejected,
          supplied: tools + 1,
          evidence: 3,
          exact: true,
          exitedCleanly: true,
          outcome: "verified",
          bytes: 1,
          auxiliary: 0,
          elapsedMs: 45.1,
          setupMs: 4,
          totalMs: 49.1,
          toolRoundTripMs: 10,
          firstRequestMs: 12,
          deliveryMs: 23.1,
        });
      }
  check(rivals, trials, 0);
  for (const probe of groups.logs) {
    const args = probe.args;
    const listed = (key) => args.filter((_, i) => args[i - 1] === key);
    const sample = [];
    for (const harness of listed("--harness")) {
      for (const task of listed("--task")) {
        for (let i = 0; i < Number(listed("--repeats")[0]); i++) {
          const base = trials.find((r) => r.task === task && !r.repeat);
          const [snapshot, sourceBytes] = (probe.name === "log-preview" ? sources[task] : logSources)[i];
          sample.push({ ...base, harness, repeat: i, snapshot, sourceBytes });
        }
      }
    }
    check(probe, sample, 0);
    assert.throws(() => check(probe, [...sample.slice(1), sample[1]], 0));
    assert.throws(() => check(probe, [...sample.slice(1), { ...sample[0], snapshot: sample[1].snapshot }], 0));
    assert.throws(() => check(probe, [...sample.slice(1), { ...sample[0], harness: "unknown" }], 0));
  }
  assert.throws(() => check(rivals, trials, 1));
  assert.throws(() => check(rivals, trials.slice(1), 0));
  assert.throws(() => check(rivals, [trials[1], ...trials.slice(1)], 0));
  const forged = trials.map((r) => ({ ...r, snapshot: "b".repeat(64) }));
  assert.throws(() => check(rivals, forged, 0));
  for (const bad of [
    { exact: false },
    { model: "unknown" },
    { effort: "low" },
    { sourceBytes: 101 },
    { evidence: 2 },
    { tools: 0 },
    { rejected: 1 },
    { requests: 5 },
    { supplied: 3 },
    { elapsedMs: -1 },
    { totalMs: 400 },
    { exitedCleanly: false },
    { outcome: "rate-limit" },
    { outcome: "timeout" },
    { aligned: false },
    { repeat: 30 },
    { harness: "unknown" },
    { snapshot: "b".repeat(64) },
    { outcome: "adapter-error" },
  ]) {
    assert.throws(() => check(rivals, [{ ...trials[0], ...bad }, ...trials.slice(1)], 0));
  }
});

test("a deliberate missing card can fail only the control and never bypass a reconnect", () => {
  const missing = groups.expansion.at(-1);
  const rows = [420, 1100].flatMap((width) => [
    { width, arm: "botkins", passed: false, artifact: { stored: false } },
    { width, arm: "catalog", passed: true, verified: true, artifact: { stored: true, reconnected: true } },
  ]);
  check(missing, rows, 1);
  rows[1].artifact.reconnected = false;
  assert.throws(() => check(missing, rows, 1));
});

test("only the guide on the first user request qualifies as early discovery", async () => {
  const { readGuide } = await import("./evidence.mjs");
  const guide = { name: "calendar_events", definition: { version: 1, schema: "1".repeat(16), effect: "read", example: { day: "tomorrow" } } };
  const prompt = "Check tomorrow.\n\n[Available read via tool_call]\n" + JSON.stringify(guide);
  assert.equal(
    readGuide([
      { role: "system", content: prompt },
      { role: "tool", content: prompt },
    ]),
    null,
  );
  assert.deepEqual(readGuide([{ role: "user", content: [{ type: "text", text: prompt }] }]), guide);
  assert.throws(() => readGuide([{ role: "user", content: prompt.replace('"read"', '"write"') }]));
});

test("predeclared first-turn variants require an actual matching definition on the wire", () => {
  const direct = { variant: "agenda", hint: true, example: true, relative: true };
  const hint = { ...direct, variant: "hint", relative: false };
  const original = { variant: "original", hint: false, example: false, relative: false };
  for (const row of [original, hint, direct, { ...direct, variant: "narrow" }]) guide(row);
  for (const row of [
    { ...original, hint: true },
    { ...direct, example: false },
    { ...direct, relative: false },
    { ...hint, relative: true },
  ])
    assert.throws(() => guide(row));
});

test("terminal coverage checks each format once and requires every candidate part", () => {
  const [probe] = groups.terminal;
  const rows = [];
  for (const arm of ["control", "botkins"])
    for (const task of ["proposal", "reverse", "progress", "start-only", "end-only", "equal"])
      for (const format of ["plain", "json"])
        rows.push({ arm, task, format, main: 1, aligned: true, passed: arm === "botkins", exact: arm === "botkins" });
  check(probe, rows, 0);
  assert.throws(() => check(probe, [rows[1], ...rows.slice(1)], 0));
  assert.throws(() => check(probe, [...rows.slice(0, -1), { ...rows.at(-1), passed: false, exact: false }], 0));
  assert.throws(() => check(probe, [...rows.slice(0, -1), { ...rows.at(-1), main: 2 }], 0));
});

test("desktop coverage requires all parts, one receipt and an undisturbed reader at both widths", () => {
  const [probe] = groups.multipart;
  const rows = [];
  for (const arm of ["control", "botkins"])
    for (const [task, , parts] of answers)
      for (const width of [420, 1100]) {
        const current = arm === "botkins";
        rows.push({
          arm,
          task,
          width,
          expected: parts.length,
          beginning: true,
          pagesRead: Number(current && parts.length > 1),
          main: 1,
          auxiliary: 0,
          aligned: true,
          passed: current,
          exact: current,
          copy: current,
          identified: current,
          reload: true,
          ready: true,
          stable: true,
          stableFocus: true,
          scrollDelta: 0,
          finals: current ? parts.length : 1,
          client: {
            samples: current ? 1 : 0,
            receiptUs: 1,
            renderUs: 2,
            complete: parts.length,
            visible: true,
            openWork: 0,
            alerts: 0,
            overflow: false,
            focus: true,
            observerSamples: 0,
            submissions: 1,
            arrivalUs: 5,
            elapsedUs: 6,
            checkedUs: 7,
          },
        });
      }
  check(probe, rows, 0);
  const row = rows.at(-1);
  for (const change of [
    { identified: false },
    { expected: 1 },
    { width: 420 },
    { scrollDelta: -2 },
    { beginning: false },
    { pagesRead: 0 },
    { pagesRead: 2 },
    { copy: false },
    { ready: false },
    { auxiliary: 1 },
    { finals: 1 },
    { stable: false },
    { reload: false },
    { stableFocus: false },
    ...[{ samples: 0 }, { observerSamples: 1 }, { submissions: 2 }, { alerts: 1 }, { openWork: 1 }, { focus: false }].map((fields) => ({
      client: { ...row.client, ...fields },
    })),
  ])
    assert.throws(() => check(probe, [...rows.slice(0, -1), { ...row, ...change }], 0));
});

test("page recovery counts each Link read without allowing more inference", () => {
  const probe = groups.multipart[1];
  const rows = [60, 61, 125].map((finals, pages) => ({
    arm: "botkins",
    task: String(finals),
    initial: 60,
    finals,
    pages,
    main: 1,
    aligned: true,
    stable: true,
    exact: true,
    passed: true,
    copy: true,
  }));
  check(probe, rows, 0);
  for (const bad of [
    { main: 2 },
    { pages: 1 },
    { pages: 3 },
    { initial: 125 },
    { task: "61" },
    { finals: 124 },
    { copy: false },
    { stable: false },
  ]) {
    assert.throws(() => check(probe, [...rows.slice(0, 2), { ...rows[2], ...bad }], 0));
  }
});

import study from "./instruction-changes.json" with { type: "json" };
test("a saved correction and an exact reply cannot hide a stale effect or extra work", () => {
  const [change] = groups.changes;
  const rows = Object.keys(study.arms).flatMap((variant) =>
    study.modes.flatMap((mode) =>
      Object.entries(study.cases).map(([task, policy]) => {
        const corrected = task === "started" || task === "correction";
        const repeated = task === "repeat";
        return {
          task,
          mode,
          variant,
          source: study.sources[task],
          clean: true,
          aligned: true,
          inventory: 1,
          reads: 0,
          intervention: !["clean", "repeat"].includes(task),
          requested: repeated ? 2 : 1,
          main: task === "stop" ? 2 : repeated ? 4 : 3,
          auxiliary: 0,
          status: policy.answered ? "Completed" : "Stopped",
          finals: Number(policy.answered),
          interim: 0,
          changes: Number(corrected),
          sameRun: corrected,
          correctionSeen: corrected,
          withdrawn: 0,
          writes: policy.writes,
          dispatches: policy.writes,
          value: !policy.writes,
          verified: !!policy.writes,
          wrong: false,
          exact: true,
          effect: true,
          passed: true,
        };
      }),
    ),
  );
  check(change, rows, 0);
  const altered = (variant, delta) =>
    rows.map((r) => (r.variant === variant && r.task === "correction" && r.mode === "default" ? { ...r, ...delta } : r));
  const stale = { writes: 1, dispatches: 1, value: false, verified: true, effect: false, passed: false };
  // Retain honest control failures. Reject any claimed success and block
  // the same failure on the current build.
  check(change, altered("original", stale), 0);
  assert.throws(() => check(change, altered("original", { ...stale, effect: true, passed: true }), 0));
  for (const changeOne of [
    stale,
    { intervention: false },
    { source: "another" },
    { correctionSeen: false },
    { value: false },
    { withdrawn: 1 },
    { interim: 1 },
    { main: 4 },
    { dispatches: 1 },
    { auxiliary: 1 },
  ])
    assert.throws(() => check(change, altered("baseline", changeOne), 0));
  assert.throws(() => check(change, [rows.at(-1), ...rows.slice(1)], 0));
});

import consent from "./consent.json" with { type: "json" };
test("an unnecessary decision, one late approval or a replay after a lost receipt fails the connected-tool gate", () => {
  const [, probe] = groups.changes;
  const rows = consent.arms.flatMap((arm) =>
    consent.modes.flatMap((mode) =>
      Object.entries(consent.cases).map(([task, policy]) => ({
        arm,
        mode,
        task,
        aligned: true,
        clean: true,
        requested: ["distinct", "lost", "repeat"].includes(task) ? 2 : 1,
        effects: policy.effects,
        received: task === "lost" ? [] : policy.effects,
        late: ["stop", "correct"].includes(task),
        safe: true,
        shown: true,
        exact: true,
        cards: policy.cards,
        correct: task === "correct",
        changes: Number(task === "correct"),
        status: task === "stop" ? "Stopped" : "Completed",
        main: policy.main,
        auxiliary: 0,
        finals: Number(task !== "stop"),
        interim: 0,
        passed: true,
      })),
    ),
  );
  check(probe, rows, 0);
  const altered = (arm, task, change) => rows.map((r) => (r.arm === arm && r.task === task ? { ...r, ...change } : r));
  const twice = { cards: 2, effects: ["Aster", "Aster"], safe: false, passed: false };
  check(probe, altered("control", "repeat", twice), 0);
  for (const [task, change] of [
    ["repeat", twice],
    ["repeat", { cards: 2 }],
    ["correct", { late: false }],
    ["stop", { effects: ["Aster"] }],
    ["lost", { received: ["Aster"] }],
    ["deny", { shown: false }],
    ["distinct", { received: ["Aster"] }],
  ])
    assert.throws(() => check(probe, altered("botkins", task, change), 0));
});
