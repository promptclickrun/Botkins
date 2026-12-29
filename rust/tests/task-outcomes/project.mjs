// Project-only context experiment. Observe the wire before the scripted
// decision. Save only booleans, hashes and counts, never the actual prompt.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import spec from "./project.json" with { type: "json" };
import { development, digest } from "./workloads.mjs";
import { pricePairs, summarizeVolume } from "./reference-report.mjs";

const arms = Object.keys(spec.arms);
const hash = (s) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const sum = (rows, key) => rows.reduce((s, r) => s + r[key], 0);

export function projectOrder(i) {
  const order = arms.map((_, j) => arms[(i + j) % arms.length]);
  return Math.floor(i / arms.length) % 2 ? order.reverse() : order;
}

function definition(card) {
  assert(card?.description && card.parameters?.type === "object", "missing delegation schema");
  return digest([card.description, card.parameters]);
}

export function projectObserver(arm) {
  let first = true,
    waiting = false;
  const observed = { direct: false, deferred: false, listed: false, schema: null, lookups: 0 };
  return {
    beforeRead(body, results) {
      if (waiting) {
        assert.equal(results.length, 1);
        const reply = JSON.parse(results[0].content ?? results[0].output);
        assert.equal(reply.name, "subagent_run");
        observed.schema = definition(reply);
        waiting = false;
      }
      if (!first) return;
      first = false;
      const cards = body.tools.map((t) => t.function ?? t);
      const tool = (name) => cards.find((t) => t.name === "botkins_" + name);
      const instructions = [
        body.instructions,
        ...(body.messages ?? body.input).filter((m) => ["developer", "system"].includes(m.role)).map((m) => m.content),
      ].join("\n");
      // Only the actual bridge instruction counts. A stray name elsewhere
      // in the prompt is not discoverability.
      const listed = instructions.match(/Use tool_call directly for ([a-z0-9_, ]+)\./)?.[1].split(", ") ?? [];
      observed.direct = spec.direct.every(tool);
      observed.deferred = spec.deferred.every((n) => !tool(n));
      observed.listed = spec.deferred.every((n) => listed.includes(n));
      if (!observed.deferred) {
        assert(spec.deferred.every(tool), "partially changed catalog");
        observed.schema = definition(tool("subagent_run"));
      }
      if (arm === "lookup") {
        assert(results.length === 0 && observed.deferred);
        waiting = true;
        observed.lookups++;
        return { name: tool("tool_get").name, kind: "schema", args: { name: "subagent_run" } };
      }
    },
    summary: () => ({ ...observed }),
  };
}

export function projectReport(rows, options) {
  const tasks = development().filter((t) => t.family === spec.family);
  assert.equal(tasks.length, spec.cases);
  assert.equal(rows.length, tasks.length * arms.length);
  const binaries = new Map(),
    scenarios = new Map();
  for (const [i, test] of tasks.entries()) {
    const order = projectOrder(i);
    const group = rows.slice(i * order.length, (i + 1) * order.length);
    let schema;
    assert.equal(new Set(group.map((r) => r.source)).size, 1, "source mismatch");
    for (const [position, row] of group.entries()) {
      const name = order[position],
        flags = spec.arms[name];
      const deferred = flags.includes("project-tools"),
        lookup = Number(name === "lookup");
      const bin = name === "original" ? "control" : "candidate";
      assert(row.arm === name && row.position === position && row.flags === flags);
      assert(row.family === test.family && row.scenario === test.id && row.snapshot === test.snapshot && hash(row.source));
      assert(hash(row.executable));
      if (!binaries.has(bin)) binaries.set(bin, row.executable);
      assert.equal(row.executable, binaries.get(bin));
      const { direct, deferred: actual, listed, lookups, schema: observed } = row.catalog;
      assert(direct === true && actual === deferred && (!deferred || listed === true) && lookups === lookup, "wrong provider catalog");
      if (!deferred || lookup) {
        assert(hash(observed));
        schema ??= observed;
        assert.equal(schema, observed, "schema changed");
      } else assert.equal(observed, null);
      assert(row.aligned === true && typeof row.passed === "boolean" && row.ranged === flags.includes("ranges"));
      assert(
        !row.passed ||
          (row.proof === true &&
            row.exact === true &&
            row.scope === true &&
            (!row.ranged || row.anchored === true) &&
            row.finals === 1 &&
            row.interim === 0),
      );
      assert(Number.isSafeInteger(row.reads) && row.reads >= 0 && row.generations === row.reads + 1 + lookup);
      if (!scenarios.has(name)) scenarios.set(name, []);
      scenarios.get(name).push(row);
    }
  }
  assert.notEqual(binaries.get("control"), binaries.get("candidate"));
  const summaries = Object.fromEntries(
    arms.map((name) => {
      const trials = scenarios.get(name);
      return [
        name,
        {
          ...summarizeVolume("repository", trials),
          reads: sum(trials, "reads"),
          lookups: sum(
            trials.map((r) => r.catalog),
            "lookups",
          ),
          interim: sum(trials, "interim"),
          finals: sum(trials, "finals"),
        },
      ];
    }),
  );
  const comparisons = spec.compare.map(([a, b]) => pricePairs("repository", rows, a, b, options));
  const prices = ["full", "prefix"];
  function balance(key) {
    const all = ["ranges", "both", "lookup"];
    if (!all.every((k) => summaries[k].verified === spec.cases)) return null;
    const [before, after, extra] = all.map((k) => summaries[k][key].modeledUSD);
    return extra > after ? (before - after) / (extra - after) : null;
  }
  return {
    pool: spec.pool,
    executables: Object.fromEntries(binaries),
    arms: summaries,
    comparisons,
    breakEven: balance("full"),
    prefixBreakEven: balance("prefix"),
    promising: ["catalog", "both"].every((k) => {
      const pair = comparisons.find((r) => r.candidate === k && r.control === (k === "both" ? "ranges" : "default"));
      return [pair.control, k].every((n) => summaries[n].verified === spec.cases) && prices.every((p) => pair[p].point <= 0.9);
    }),
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const rows = (await readFile(process.argv[2], "utf8")).trim().split("\n").map(JSON.parse);
  console.log(JSON.stringify(projectReport(rows), null, 2));
}
