import assert from "node:assert/strict";
import test from "node:test";
import { indexLines, observed, compareAvailability, report, arms } from "./loghub.mjs";
import sources from "./loghub.json" with { type: "json" };

test("verbatim availability ignores duplicates and blank lines and preserves original whitespace", () => {
  const file = indexLines("late\r\n duplicate\r\n \n中文\n duplicate\n6\n7\n8\n9\n10\n");
  assert.equal(file.lines, 10);
  assert.equal(file.distinct.length, 8);
  assert.deepEqual(file.targets, [1, 5, 9]);
  const first = observed(file, "1 | late\n2 |duplicate\n3 | 中文\n9\n9");
  assert.equal(first.found, 3);
  assert.equal(first.hits, 2);
  assert.equal(first.unambiguous, false);
  const next = observed(file, "1 | late\n2 |  duplicate\n3 | 中文");
  assert.deepEqual(compareAvailability(first, next), { gained: 1, lost: 1 });
  assert.deepEqual(compareAvailability(null, next), { gained: null, lost: null });
});

function sample() {
  const rows = [];
  for (const [file, digest] of Object.entries(sources)) {
    if (file === "LICENSE") continue;
    for (const [mode, names] of Object.entries(arms))
      for (const name of names)
        rows.push({
          file,
          digest,
          scripts: "e".repeat(64),
          program: (name === "control" ? "a" : "b").repeat(64),
          mode,
          name,
          lines: 2000,
          distinct: 1100,
          found: 3,
          unambiguous: true,
          hits: 3,
          gained: 0,
          lost: 0,
          status: "ok",
          calls: 1,
          requests: 2,
          bytes: 1550,
          results: 1,
        });
  }
  return rows;
}

test("two protocols have separate denominators, losses stay visible and a failed tool earns nothing", () => {
  const rows = sample();
  assert.equal(rows.length, 288);
  const preview = rows.find((r) => r.mode === "preview" && r.name === "outline");
  Object.assign(preview, { gained: 1, lost: 1 });
  const absent = rows.find((r) => r.mode === "positions" && r.name === "pi");
  Object.assign(absent, { status: "timeout", gained: null, lost: null });
  const stats = report(rows);
  assert.equal(stats.preview.outline.more, 1);
  assert.equal(stats.preview.outline.less, 1);
  assert.equal(stats.positions.pi.complete, 15);
  assert.equal(stats.positions.pi.failures.timeout, 1);
  assert.equal(stats.positions.pi.compared, 15);
  assert.equal(stats.positions.pi.files, 16);
  assert.equal(stats.positions.botkins.complete, 16);
  assert(!Object.hasOwn(stats.preview.pi, "complete"));
});

test("reject a missing reader, changed snapshot, extra call or inconsistent outcome", () => {
  const rows = sample();
  assert.throws(() => report(rows.slice(1)));
  assert.throws(() => report([...rows, rows[0]]));
  for (const change of [
    { digest: "wrong" },
    { scripts: "d".repeat(64) },
    { program: "c".repeat(64) },
    { mode: "unknown" },
    { gained: 3 },
    { lost: 1, gained: 1, name: "botkins" },
    { calls: 4, requests: 5 },
    { status: "skip" },
    { hits: 4 },
    { found: 9999 },
  ]) {
    const input = structuredClone(rows);
    Object.assign(
      input.find((r) => r.name === "botkins"),
      change,
    );
    assert.throws(() => report(input));
  }
});

test("the scorecard splits known lines from previews and refuses a mixed build", async () => {
  const { publishedLogs } = await import("./scorecard/tables.mjs");
  const data = report(sample());
  const views = publishedLogs(data.programs, data);
  assert.equal(views["Published logs"].table.length, 10);
  assert.equal(views["Known lines"].table.length, 8);
  assert.equal(views["Known lines"].table[0][1], "16/16");
  assert.throws(() => publishedLogs({ ...data.programs, pi: "2".repeat(64) }, data), /different log study build/);
});
