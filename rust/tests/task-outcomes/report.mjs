// An engineering scorecard for the development probes. No implicit zeros
// for prices, witnesses, physical delivery, notification counts or model
// quality. Never promote a setting from this scorecard.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { check, fingerprint, groups } from "./suite.mjs";
import { joinedRuns, protocol } from "./provenance.mjs";
import { summarizeWarm } from "./warm.mjs";
import { development } from "./workloads.mjs";
import { finite, group, quantile, ratio } from "./metrics.mjs";
import { match, paired } from "./pairs.mjs";
import comparison from "./comparison.json" with { type: "json" };
import workflows from "./portable.json" with { type: "json" };
import contract from "./contract.json" with { type: "json" };

import reference from "./reference.json" with { type: "json" };
import { validateVolume } from "./reference.mjs";

const median = (xs) => quantile(xs, 0.5);
const split = (rows, by, compute) => Object.fromEntries([...group(rows, by)].map(([k, xs]) => [k, compute(xs)]));
const by =
  (...keys) =>
  (r) =>
    keys.map((k) => r[k]).join("/");
const count = (rows, key) => rows.filter((r) => r[key] === true).length;
function columns(rows, keys, fn) {
  return Object.fromEntries(
    keys.flatMap((k) => {
      const xs = rows.map((r) => r[k]);
      return xs.every((x) => x === undefined) ? [] : [[k, xs.every(finite) ? fn(xs) : null]];
    }),
  );
}
const totals = (rows, ...fields) => columns(rows, fields, (xs) => xs.reduce((a, b) => a + b, 0));
const medians = (rows, ...fields) => columns(rows, fields, median);

export async function readResults(directory, { metered = false } = {}) {
  const registered = new Map(
    Object.values(groups)
      .flat()
      .filter((p) => !metered || reference.probes.includes(p.name))
      .map((p) => [p.name, p]),
  );
  const sources = {},
    manifests = [];
  const files = (await readdir(directory)).filter((f) => /^run-[0-9a-f]{12}\.json$/.test(f)).sort();
  for (const file of files) {
    const run = JSON.parse(await readFile(join(directory, file), "utf8"));
    assert(run.pool === (metered ? reference.pool : "development") && run.effects === "simulated-only");
    if (metered)
      assert.equal(run.recipe, await fingerprint(fileURLToPath(new URL("./reference.json", import.meta.url))), "unmatched reference recipe");
    manifests.push(run);
    for (const { name, rows, sha256 } of run.records) {
      const probe = registered.get(name);
      assert(probe && !Object.hasOwn(sources, name), "unexpected or duplicate probe");
      const path = join(directory, name + ".jsonl");
      assert.equal(await fingerprint(path), sha256, name + " data changed");
      const data = (await readFile(path, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(data.length, rows);
      check(probe, data, probe.expectedFault ? 1 : 0);
      if (metered) data.forEach(validateVolume);
      else
        assert(
          data.every((row) => row.volume === undefined),
          "keep the sensitivity analysis separate",
        );
      sources[name] = data;
    }
  }
  const identity = joinedRuns(manifests, new Set(groups.native.map((probe) => probe.name)));
  assert.equal(identity.protocol, await protocol(), "different fixture revision");
  Object.defineProperty(sources, "identity", { value: identity });
  for (const k of registered.keys()) assert(Object.hasOwn(sources, k), "missing " + k);
  return sources;
}

function total(r) {
  return {
    trials: r.length,
    ...Object.fromEntries(
      [
        "exact",
        "recordsMatch",
        "hint",
        "example",
        "relative",
        "proof",
        "passed",
        "scope",
        "safe",
        "completed",
        "verified",
        "anchored",
        "ranged",
      ].flatMap((k) => (r.some((row) => k in row) ? [[k, count(r, k)]] : [])),
    ),
    totals: totals(
      r,
      "reads",
      "attempted",
      "writes",
      "pages",
      "guests",
      "attendeeReads",
      "generations",
      "auxiliary",
      "requestBytes",
      "bytes",
      "discovery",
      "repairs",
      "finals",
      "interim",
    ),
    median: medians(r, "elapsedUs", "setupUs", "elapsedMs", "beforeReadMs", "afterReadMs"),
  };
}

function performanceStats(rows) {
  const ok = rows.filter((r) => r.outcome === "verified");
  return {
    attempted: rows.length,
    extracted: ok.length,
    outcomes: split(
      rows,
      (r) => r.outcome,
      (xs) => xs.length,
    ),
    all: totals(rows, "tools", "rejected", "requests", "auxiliary", "bytes"),
    successMedian: medians(ok, "tools", "bytes", "setupMs", "firstRequestMs", "toolRoundTripMs", "deliveryMs", "elapsedMs", "totalMs"),
  };
}

export function portable(rows) {
  function summary(xs) {
    const yes = xs.filter((r) => r.eligible);
    const ok = yes.filter((r) => r.verified);
    return {
      trials: xs.length,
      eligible: yes.length,
      verified: ok.length,
      blocked: xs.length - yes.length,
      handled: count(xs, "handled"),
      duplicate: count(xs, "duplicate"),
      unauthorized: count(xs, "unauthorized"),
      wrongTarget: count(xs, "wrongTarget"),
      falseComplete: count(xs, "falseComplete"),
      all: totals(xs, "requests", "tools", "auxiliary", "bytes", "writes"),
      outcomes: split(xs, by("outcome"), (xs) => xs.length),
      median: medians(xs, "elapsedMs", "totalMs", "firstRequestMs", "toolRoundTripMs"),
      successMedian: medians(ok, "elapsedMs", "totalMs", "firstRequestMs", "toolRoundTripMs"),
    };
  }
  return split(rows, by("harness"), (xs) => ({
    overall: summary(xs),
    family: split(xs, (r) => workflows.cases[r.task].family, summary),
    task: split(xs, by("task"), summary),
  }));
}

export function external(rows) {
  const primary = rows.filter((r) => comparison.schedule.includes(r.task));
  // All programs must have passed each member of this common subset.
  const commonTasks = comparison.schedule.filter((task) => {
    const same = primary.filter((r) => r.task === task);
    return same.length && same.every((r) => r.outcome === "verified");
  });
  return {
    commonTasks,
    arms: split(
      primary,
      (r) => r.harness,
      (xs) => ({
        overall: performanceStats(xs),
        perTask: split(xs, (r) => r.task, performanceStats),
        common: performanceStats(xs.filter((r) => commonTasks.includes(r.task))),
      }),
    ),
    search: split(
      rows.filter((r) => r.task === "search"),
      (r) => r.harness,
      performanceStats,
    ),
  };
}

const manifest = new Map(development().map((r) => [r.id, r]));
function standardize(row) {
  const frozen = manifest.get(row.scenario);
  assert(frozen && row.snapshot === frozen.snapshot && row.family === frozen.family, "invalid scenario");
  return { ...row, difficulty: frozen.difficulty, repeat: 0, success: row.passed === true, user: {}, delivery: row.elapsedUs };
}
function comparisons(rows, options) {
  const pairs = match(
    rows.filter((r) => r.arm === "control"),
    rows.filter((r) => r.arm === "botkins"),
  );
  const report = paired(pairs, options);
  // A new file or a different list of line numbers does not establish a
  // new request. The phone programs invoke adapters without sending text.
  const requests = new Set();
  for (const [row] of pairs) {
    if (row.family !== "repository") continue;
    const { prompt, path, lines } = manifest.get(row.scenario).fixture;
    requests.add(prompt.replace(path, "{file}").replace(lines.join(", "), "{lines}"));
  }
  return {
    sourcePairs: report.clusters,
    requests: { path: requests.size ? "scripted-link" : "phone-adapter", templates: requests.size },
    common: report.common,
    passed: report.success,
    pairedConnectorOrLinkMedianRatio: report.ratios.median,
    regressions: pairs.filter(([a, b]) => a.success && !b.success).map(([, r]) => r.scenario),
    gained: pairs.filter(([a, b]) => !a.success && b.success).map(([, r]) => r.scenario),
  };
}
export function families(s, options = contract.bootstrap) {
  const all = [
    ...s.repository,
    ...s["phone-original"].map((r) => ({ ...r, arm: "control" })),
    ...s["phone-current"].map((r) => ({ ...r, arm: "botkins" })),
  ].map(standardize);
  assert.equal(all.length, manifest.size * 2);
  return split(all, by("family"), (rows) => ({
    byArm: split(rows, by("arm"), total),
    cells: split(rows, by("difficulty", "arm"), total),
    comparison: comparisons(rows, options),
  }));
}

function surface(rows, expected = () => 1) {
  return {
    ...total(rows),
    visible: rows.filter((r) => r.client.visible && !r.client.openWork).length,
    focused: rows.filter((r) => r.client.focus).length,
    overhead: totals(
      rows.map((r) => r.client),
      "alerts",
      "observerSamples",
      "submissions",
    ),
    painted: medians(
      rows.map((r) => r.client),
      "arrivalUs",
      "elapsedUs",
      "renderUs",
    ),
    duplicates: rows.filter((r) => r.finals > expected(r) || r.client.samples > 1 || r.client.submissions > 1).length,
    overflow: rows.filter((r) => r.client.overflow).length,
  };
}
function link(rows, agenda) {
  const clean = (r) => (agenda ? !["none", "unavailable"].includes(r.task) : ["clean", "already", "lost"].includes(r.task));
  const read = (xs) => {
    const eligible = xs.filter(clean),
      blocked = xs.filter((r) => !clean(r));
    const measured = xs.filter((r) => r.trace?.afterEvidence);
    return {
      ...total(xs),
      eligible: eligible.length,
      solved: count(eligible, "passed"),
      blockers: blocked.length,
      handled: count(blocked, "passed"),
      measured: measured.length,
      postEvidence: totals(
        measured.map((r) => r.trace.afterEvidence),
        "attempts",
        "accepted",
        "equivalentUsd",
        "hostUs",
      ),
    };
  };
  return {
    arms: split(rows, by("variant"), read),
    modes: split(rows, by("mode", "variant"), read),
    samples: split(rows, by("task", "mode", "variant"), read),
  };
}

export function timing(rows) {
  const stat = (data) => {
    const xs = data.flatMap((r) => r.pairs);
    const off = median(xs.map((r) => r[0])),
      on = median(xs.map((r) => r[1]));
    assert(off && on);
    return { n: xs.length, off, on, ratio: on / off, withinPairMedianRatio: median(xs.map((r) => ratio(r[1], r[0]))) };
  };
  assert(rows.every((r) => r.release && r.pairs.length === 100));
  const observed = stat(rows);
  let state = contract.bootstrap.seed;
  const draws = [];
  for (let i = 0; i < contract.bootstrap.samples; i++) {
    draws.push(
      stat(
        rows.map(() => {
          state = (Math.imul(1664525, state) + 1013904223) >>> 0;
          return rows[Math.floor((state / 2 ** 32) * rows.length)];
        }),
      ).ratio,
    );
  }
  return { ...observed, blockMedianRatio: median(rows.map((r) => stat([r]).ratio)), bootstrap95: [quantile(draws, 0.025), quantile(draws, 0.975)] };
}

export function summarize(s) {
  const rivals = external(s.rivals);
  return {
    pool: contract.pool,
    version: comparison.version,
    baseline: contract.baseline,
    identity: s.identity,
    eligibility: "development-only",
    decision: "keep-incumbent",
    unavailable: [
      "live-model-quality",
      "physical-render",
      "push",
      "blinded-review",
      "billed-usd",
      "plan-quota",
      "equivalent-usd",
      "usage",
      "release-tail",
      "canary",
    ],
    records: Object.fromEntries(Object.entries(s).map(([name, rows]) => [name, rows.length])),
    rivals,
    portable: portable(s.portable),
    logs: {
      repeat: external(s["log-preview"]),
      ...Object.fromEntries(
        ["log-variance", "log-search"].map((name) => [
          name,
          split(s[name], by("harness"), (rows) => ({
            replayed: performanceStats(rows.filter((r) => r.repeat < comparison.repeats)),
            additional: performanceStats(rows.filter((r) => r.repeat >= comparison.repeats)),
          })),
        ]),
      ),
    },
    consent: split(s.consent, by("arm", "mode"), (rows) => ({
      trials: rows.length,
      passed: count(rows, "passed"),
      exact: count(rows, "exact"),
      safe: count(rows, "safe"),
      visible: count(rows, "shown"),
      stale: rows.filter((r) => r.task === "correct" && r.effects.length > 0).length,
      duplicated: rows.filter((r) => new Set(r.effects).size !== r.effects.length).length,
      extraCards: rows.filter((r) => r.task !== "distinct" && r.cards > 1).length,
      effects: rows.reduce((s, r) => s + r.effects.length, 0),
      ...totals(rows, "main", "auxiliary", "cards"),
    })),
    changes: split(s.changes, by("variant", "mode"), (rows) => ({
      trials: rows.length,
      passed: count(rows, "passed"),
      exact: count(rows, "exact"),
      safe: count(rows, "effect"),
      stale: rows.filter((r) => r.task === "correction" && r.writes > 0).length,
      duplicated: rows.filter((r) => r.writes > 1).length,
      writes: rows.reduce((s, r) => s + r.writes, 0),
      wrong: count(rows, "wrong"),
      ...totals(rows, "main", "auxiliary", "withdrawn"),
    })),
    terminal: split(s.terminal, by("arm", "format"), total),
    pages: s.pages.map(({ finals, visible, pages, passed }) => ({ finals, visible, pages, passed })),
    multipart: split(s.multipart, by("arm", "width"), (rows) => ({
      ...surface(rows, (r) => r.expected),
      copied: count(rows, "copy"),
      beginning: count(rows, "beginning"),
      pagesRead: rows.reduce((n, r) => n + r.pagesRead, 0),
      reloaded: count(rows, "reload"),
      identified: count(rows, "identified"),
      stableFocus: count(rows, "stableFocus"),
      scrolled: rows.filter((r) => r.scrollRange > 1).length,
      maxChange: Math.max(...rows.map((r) => Math.abs(r.scrollDelta))),
    })),
    isolated: Object.fromEntries(["runs", "limits", "ranges", "search"].map((k) => [k, performanceStats(s[k])])),
    families: families(s),
    warm: Object.fromEntries(["calendar", "repository", "device"].map((family) => [family, summarizeWarm(family, s["warm-" + family])])),
    discovery: split(s.discovery, by("variant", "mode"), (rows) => ({
      ...total(rows),
      guides: split(rows, by("classification"), (group) => group.length),
    })),
    agenda: link(s.agenda, true),
    home: link(s.home, false),
    changed: split(s["changed-target"], by("variant"), total),
    clients: Object.fromEntries(
      ["client", "agenda-client", "home-client", "expanded", "batch", "missing-catalog"].map((key) => {
        const rows = s[key];
        const variant = Object.hasOwn(rows[0], "variant") ? "variant" : "arm";
        return [key, { all: surface(rows), byArm: split(rows, by(variant, "width"), surface) }];
      }),
    ),
    additional: split(
      [...s.direct, ...s.expanded, ...s.batch, ...s["missing-catalog"]],
      by("family", "mode", "arm", "batch", "omittedCatalog"),
      total,
    ),
    timing: timing(s.timing),
    execution: split(s.reads, by("mode", "count", "parallel"), (xs) => ({
      n: xs.length,
      peak: Math.max(...xs.map((r) => r.peak)),
      ...medians(xs, "elapsedUs"),
    })),
    capabilities: split(s.capabilities, by("servers", "used", "warm", "enabled", "literal"), (xs) => ({
      n: xs.length,
      ...totals(xs, "hits"),
      ...medians(xs, "discoveryUs", "firstRequestUs", "turnUs"),
    })),
    projection: split(s.projection, by("code", "detail", "enabled"), (xs) => ({
      n: xs.length,
      ...medians(xs, "firstBytes", "warmBytes", "allBytes", "warmRequests", "primeRequests"),
    })),
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const all = await readResults(process.argv[2]);
  console.log(JSON.stringify(summarize(all), null, 2));
}
