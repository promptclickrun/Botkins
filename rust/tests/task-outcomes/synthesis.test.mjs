import assert from "node:assert/strict";
import test from "node:test";
import { sourceIndex, context, diagnostics, localSolver } from "./synthesis.mjs";
import { quote } from "./quote.mjs";
import recipe from "./synthesis.json" with { type: "json" };

test("local synthesis uses real observed text only and independent seeds", async () => {
  const seeds = Object.keys(recipe.seeds).flatMap((task) => Array.from({ length: recipe.repeats }, (_, i) => sourceIndex(task, i)));
  assert.equal(new Set(seeds).size, 30);
  assert.throws(() => sourceIndex("wide", 0));
  assert.throws(() => sourceIndex("brief", 6));
  const results = [{ output: "1: row A" }, { content: [{ type: "text", text: "2: row B" }] }];
  const plain = context("Inspect", results, "plain");
  assert(plain.includes("1: row A\n\n2: row B"));
  assert(!plain.includes(recipe.literal));
  assert(context("Inspect", results, "literal").includes(recipe.literal));
  assert.throws(() => context("Inspect", [{ output: "<|im_end|>" }], "plain"));
  await assert.rejects(localSolver("80/remote"));
  const facts = ["key=abcdef12", "value=12345678"];
  assert.deepEqual(diagnostics("key=abcdef12\nvalue 12345678", facts, new Set([facts[0]])), { values: 2, records: 1, unsupported: 1 });
});

test("a shadow quote removes presentation only from an unambiguous copy", () => {
  const task = "Return the records named address and build, one per line, in that order. Include their labels. No other text.";
  const source = "5: address=near\n19: build=3.1";
  const raw = "address=near\nbuild=3.1";
  const numbered = "1: address=near  \n2: build=3.1";
  assert.equal(quote(task, source, numbered), raw);
  assert.equal(quote(task, "a:5:address=near\na:19:build=3.1", "address=near  \nbuild=3.1"), raw);
  for (const answer of [
    raw,
    "1: address=near",
    numbered + "\nDone",
    numbered.replace("3.1", "4"),
    numbered.replace("2: ", "4: "),
    "build=3.1\naddress=near  ",
    "address=near\naddress=near",
    "1: address=near\nbuild=3.1",
  ])
    assert.equal(quote(task, source, answer), null);
  for (const bad of [
    source + "\n20: build=3.2",
    source + "\n5: address=near",
    source + "\n[Output truncated.]",
    source.replace("19: ", "19: 9: "),
    source.replace("near", "near "),
    source.replace("3.1", "5"),
  ])
    assert.equal(quote(task, bad, numbered), null);
  for (const bad of ["Please summarize", task + " Add references.", task.replace("address and build", "build and build")])
    assert.equal(quote(bad, source, numbered), null);
});

import { localReport } from "./synthesis-report.mjs";
import contract from "./contract.json" with { type: "json" };
test("a complete crossed comparison counts literal repairs only as shadow evidence and clusters templates", () => {
  const rows = [];
  for (const harness of recipe.harnesses)
    for (const condition of recipe.probe.includes(harness) ? ["plain", "literal"] : ["plain"])
      for (const task of Object.keys(recipe.seeds))
        for (let repeat = 0; repeat < recipe.repeats; repeat++) {
          const miss = harness === "trial" && condition === "plain" && !repeat;
          rows.push({
            harness,
            task,
            repeat,
            snapshot: sourceIndex(task, repeat).toString(16).padStart(64, "0"),
            model: recipe.model,
            wireModel: contract.model,
            wireEffort: contract.effort,
            aligned: true,
            tools: 1,
            requests: 2,
            auxiliary: 0,
            bytes: 500,
            elapsedMs: 5,
            totalMs: 6,
            evidence: 3,
            outcome: miss ? "format" : "verified",
            inference: {
              condition,
              input: 100,
              output: 10,
              cache: 0,
              overflow: false,
              exhausted: false,
              promptMs: 2,
              generationMs: 2,
              values: 3,
              records: 3,
              unsupported: 0,
              shadow: { proposed: miss, exact: miss },
            },
          });
        }
  const run = (data) => localReport(data, { samples: 40, seed: 1 });
  const report = run(rows);
  assert.equal(report.rows, 300);
  const trial = report.arms["trial/plain"].all;
  assert.deepEqual([trial.n, trial.exact, trial.shadow.recovered], [30, 25, 5]);
  assert.equal(report.comparisons[1].templates, 5);
  assert.equal(report.comparisons[1].success.losses, 5);
  assert.throws(() => run(rows.slice(1)), /incomplete/);
  assert.throws(() => run([...rows, rows[1]]), /duplicated/);
  assert.throws(() => run([{ ...rows[0], snapshot: "f".repeat(64) }, ...rows.slice(1)]), /mismatch/);
  assert.throws(() => run([{ ...rows[0], outcome: "adapter-error" }, ...rows.slice(1)]));
});
