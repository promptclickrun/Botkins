import { test } from "node:test";
import assert from "node:assert/strict";
import { projectOrder, projectObserver, projectReport } from "./project.mjs";
import spec from "./project.json" with { type: "json" };
import { development, digest } from "./workloads.mjs";

const job = { name: "subagent_run", description: "Inspect the source", parameters: { type: "object", properties: { task: { type: "string" } } } };
const wire = (defer, shown = spec.deferred) => ({
  messages: [{ role: "system", content: "Use tool_call directly for " + shown.join(", ") + "." }],
  tools: [...spec.direct, ...(defer ? [] : spec.deferred)].map((name) => ({
    function: { ...(name === job.name ? job : {}), name: "botkins_" + name },
  })),
});
const results = (details = job) => [{ role: "tool", content: JSON.stringify(details) }];
const names = Object.keys(spec.arms);
test("every project variant is first, last and in each other position ten times", () => {
  const order = Array.from({ length: spec.cases }, (_, i) => projectOrder(i));
  for (const position of names.keys()) for (const arm of names) assert.equal(order.filter((v) => v[position] === arm).length, 10);
});
test("a schema lookup is real, uses an offered tool once and retains the complete definition", () => {
  const a = projectObserver("default"),
    b = projectObserver("lookup");
  assert.equal(a.beforeRead(wire(false), []), undefined);
  assert.deepEqual(b.beforeRead(wire(true), []), { name: "botkins_tool_get", kind: "schema", args: { name: job.name } });
  assert.equal(b.beforeRead(wire(true), results()), undefined);
  assert.equal(b.beforeRead(wire(true), results()), undefined);
  assert.equal(b.summary().schema, a.summary().schema);
  assert.equal(b.summary().schema, digest([job.description, job.parameters]));
  assert.equal(b.summary().lookups, 1);
  assert.equal(b.summary().direct, true);
  assert.equal(b.summary().deferred, true);
  assert.equal(b.summary().listed, true);
  const c = projectObserver("catalog");
  c.beforeRead(wire(true, ["memory_save_later", ...spec.deferred.filter((n) => n !== "memory_save")]), []);
  assert.equal(c.summary().listed, false);
});
const trials = () =>
  development()
    .filter((t) => t.family === spec.family)
    .flatMap((test, i) =>
      projectOrder(i).map((arm, position) => {
        const flags = spec.arms[arm],
          deferred = flags.includes("project-tools"),
          ranged = flags.includes("ranges");
        const observer = projectObserver(arm);
        observer.beforeRead(wire(deferred), []);
        if (arm === "lookup") observer.beforeRead(wire(true), results());
        const reads = ranged ? 1 : 3,
          generations = reads + 1 + Number(arm === "lookup");
        const volume = Array.from({ length: generations }, () => ({
          main: true,
          rejected: false,
          sent: deferred ? 800 : 1000,
          cached: 0,
          output: 2,
        }));
        return {
          scenario: test.id,
          family: test.family,
          arm,
          position,
          snapshot: test.snapshot,
          source: digest(test.id),
          flags,
          catalog: observer.summary(),
          passed: true,
          aligned: true,
          scope: true,
          exact: true,
          proof: true,
          anchored: ranged,
          ranged,
          finals: 1,
          interim: 0,
          generations,
          reads,
          auxiliary: 0,
          volume,
          executable: digest(arm === "original" ? "a" : "b"),
        };
      }),
    );
test("project report pairs identical sources and includes every lookup, miss and output", () => {
  const rows = trials();
  const r = projectReport(rows, { samples: 20, seed: 3 });
  assert.equal(r.arms.both.verified, 60);
  assert.equal(r.arms.lookup.accepted, 180);
  assert(r.breakEven > 0.4 && r.breakEven < 0.6);
  assert.equal(r.comparisons.length, spec.compare.length);
  const row = rows.find((r) => r.arm === "both");
  row.passed = false;
  row.exact = false;
  const losses = projectReport(rows, { samples: 20, seed: 3 });
  assert.equal(losses.arms.both.verified, 59);
  assert.equal(losses.arms.both.accepted, 120);
  assert.equal(losses.breakEven, null);
});
test("incomplete, repeated, unmatched or mislabeled project trials never qualify", () => {
  const rows = trials();
  for (const mutation of [
    (r) => r.pop(),
    (r) => r.push(r[0]),
    (r) => (r[0].source = digest("elsewhere")),
    (r) => (r[0].flags = "project-tools"),
    (r) => (r[1].executable = digest("other")),
    (r) => (r.find((t) => t.arm === "lookup").catalog.schema = digest("incomplete")),
    (r) => (r.find((t) => t.arm === "catalog").catalog.listed = false),
    (r) => (r.find((t) => t.arm === "default").catalog.direct = false),
    (r) => r[0].volume.pop(),
    (r) => (r[3].proof = false),
    (r) => (r[2].position = 5),
    (r) => (r.find((t) => t.arm === "lookup").catalog.lookups = 0),
  ]) {
    const bad = structuredClone(rows);
    mutation(bad);
    assert.throws(() => projectReport(bad, { samples: 2, seed: 1 }));
  }
});
