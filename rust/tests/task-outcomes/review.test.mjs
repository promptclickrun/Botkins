import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepare, disagreements, finish } from "./review.mjs";

const data = () => ({
  family: "repository",
  pool: "held-out",
  sanitized: true,
  pairs: Array.from({ length: 55 }, (_, i) => ({
    scenario: "private-" + i,
    task: "Check entry " + i,
    critical: i >= 52,
    control: "Check the issue.",
    candidate: "See line 22.",
    spend: "$123",
    trace: "sensitive",
  })),
});

function vote(ballot, reviewer) {
  const v = structuredClone(ballot);
  v.reviewer = reviewer;
  for (const p of v.pairs)
    for (const [k, d] of Object.entries(p)) {
      if (k === "id") continue;
      d.choice = k === "critical" ? "neither" : "tie";
      d.reason = "Both identify the file.";
    }
  return v;
}

test("a review shows only sanitized examples, covers every critical case and balances position", () => {
  const input = data();
  const { packet, ballot, key } = prepare(input);
  assert.equal(packet.pairs.length, 53);
  assert.equal(key.pairs.filter((p) => p.critical).length, 3);
  assert.equal(new Set(packet.pairs.map((p) => p.id)).size, 53);
  assert(Math.abs(key.pairs.filter((p) => p.candidate === "left").length - 26.5) === 0.5);
  assert.equal(JSON.stringify({ packet, ballot }).match(/private-|sensitive|\$123|candidate|control|held-out|repository/), null);
  assert(packet.pairs.every((p) => p.task && p.left && p.right && !Object.hasOwn(p, "critical")));
  for (const p of key.pairs) assert.equal(packet.pairs.find((x) => x.id === p.id)[p.candidate], "See line 22.");
  const blank = data();
  blank.pairs.forEach((p) => {
    p.control = "";
  });
  assert(
    prepare(blank).packet.pairs.every((p) => [p.left, p.right].includes("")),
    "a missing answer stays visible",
  );
  for (const patch of [
    { sanitized: false },
    { pool: "development" },
    { pairs: input.pairs.slice(0, 49) },
    { pairs: [...input.pairs, input.pairs[3]] },
  ])
    assert.throws(() => prepare({ ...input, ...patch }));
});

test("independent ballots must explain every judgment and settle disagreements before unblinding", () => {
  const { packet, ballot, key } = prepare(data());
  const a = vote(ballot, "first"),
    b = vote(ballot, "second");
  b.pairs.reverse();
  assert.throws(() => disagreements(packet, a, a));
  assert.throws(() => disagreements(packet, a, ballot));
  assert.throws(() => disagreements(packet, a, { ...b, pairs: b.pairs.slice(1) }));
  const dup = structuredClone(b);
  dup.pairs[0].id = dup.pairs[1].id;
  assert.throws(() => disagreements(packet, a, dup));
  const p = key.pairs.find((x) => x.critical);
  const line = (v) => v.pairs.find((x) => x.id === p.id);
  line(b).accuracy.reason = " ";
  assert.throws(() => disagreements(packet, a, b));
  line(b).accuracy = { choice: p.candidate, reason: "Only one answer matches the reference." };
  line(a).critical = { choice: p.candidate, reason: "The location is wrong." };
  const settle = disagreements(packet, a, b);
  assert.equal(settle.conflicts.length, 2);
  assert.deepEqual(settle.conflicts.map((c) => c.dimension).sort(), ["accuracy", "critical"]);
  assert.throws(() => finish(packet, key, a, b));
  assert.throws(() => finish(packet, key, a, b, settle));
  for (const c of settle.conflicts) {
    c.resolution = { choice: p.candidate, reason: "Only one answer gives the requested location. The release status is unsupported." };
  }
  const result = finish(packet, key, a, b, settle);
  assert.equal(result.family, "repository");
  assert.equal(result.review.criticalErrors, 1);
  assert.deepEqual(result.review.accuracy, { wins: 1, losses: 0, ties: 52 });
  assert.deepEqual(result.review.usability, { wins: 0, losses: 0, ties: 53 });
  assert.equal(result.review.pairs, 53);
  assert.equal(result.review.allCritical, true);
  assert.equal(JSON.stringify(result).includes("location"), false);
  const stale = structuredClone(a);
  line(stale).critical.reason = "Changed evidence";
  assert.throws(() => finish(packet, key, stale, b, settle));
  const changed = structuredClone(key);
  changed.pairs[0].candidate = changed.pairs[0].candidate === "right" ? "left" : "right";
  assert.throws(() => finish(packet, changed, a, b, settle));
  const edited = structuredClone(packet);
  edited.pairs[0].left = "new answer";
  assert.throws(() => finish(edited, key, a, b, settle));
});

test("the offline CLI keeps the key separate, rejects overwrite, and emits counts without answers", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "botkins-blind-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const store = (f, v) => writeFileSync(join(cwd, f), JSON.stringify(v));
  const read = (f) => JSON.parse(readFileSync(join(cwd, f)));
  function run(...args) {
    return spawnSync(process.execPath, [fileURLToPath(new URL("./review.mjs", import.meta.url)), ...args], { cwd, encoding: "utf8" });
  }
  store("in.json", data());
  assert.equal(run("prepare", "in.json", "run").status, 0);
  if (process.platform !== "win32") assert.equal(statSync(join(cwd, "run", "key.json")).mode & 0o077, 0);
  assert.notEqual(run("prepare", "in.json", "run").status, 0);
  const ballot = read("run/ballot.json");
  store("one.json", vote(ballot, "one"));
  store("two.json", vote(ballot, "two"));
  const arguments_ = ["run", "one.json", "two.json"];
  const diff = run("compare", ...arguments_);
  assert.equal(diff.status, 0, diff.stderr);
  assert.deepEqual(JSON.parse(diff.stdout).conflicts, []);
  const out = run("finish", ...arguments_);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).review.accuracy.ties, 53);
  assert(!/private-|See line/.test(out.stdout));
});
