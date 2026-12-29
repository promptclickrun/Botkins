// Paired offline comparisons. Entire scenarios (including repetitions) travel
// together in a resample. Stratification preserves the frozen difficulty mix.
import assert from "node:assert/strict";
import contract from "./contract.json" with { type: "json" };
import { effort, finite, group, quantile, ratio, summarize } from "./metrics.mjs";

export function match(control, candidate) {
  const key = (r) => JSON.stringify([r.scenario, r.repeat]);
  const one = new Map(control.map((r) => [key(r), r]));
  const two = new Map(candidate.map((r) => [key(r), r]));
  assert(one.size === control.length && two.size === candidate.length && one.size && one.size === two.size, "duplicate or unmatched run");
  return [...one].map(([id, a]) => {
    const b = two.get(id);
    assert(b && a.eligible === b.eligible && ["family", "difficulty", "mode", "cache"].every((k) => a[k] === b[k]), "unmatched scenario");
    return [a, b];
  });
}

// P(X <= k), evaluated as a sum of log probabilities. Used for exact
// Clopper-Pearson bounds, including all ties where bootstrapping alone would
// misleadingly give a zero-width success interval.
function cdf(k, n, p) {
  if (!p) return 1;
  if (p === 1) return Number(k === n);
  let t = n * Math.log1p(-p),
    s = Math.exp(t);
  for (let i = 0; i < k; i++) {
    t += Math.log(n - i) - Math.log(i + 1) + Math.log(p) - Math.log1p(-p);
    s += Math.exp(t);
  }
  return s;
}
function upper(k, n, alpha) {
  if (k === n) return 1;
  if (!k) return 1 - alpha ** (1 / n);
  let a = 0,
    b = 1;
  for (let i = 0; i < 54; i++) {
    const m = (a + b) / 2;
    if (cdf(k, n, m) < alpha) b = m;
    else a = m;
  }
  return b;
}

function binary(clusters, read) {
  if (!clusters.length) return null;
  let wins = 0,
    losses = 0,
    ties = 0,
    certainWins = 0,
    possibleLosses = 0;
  for (const cluster of clusters) {
    let good = 0,
      bad = 0;
    for (const [a, b] of cluster) {
      const x = read(a),
        y = read(b);
      if (typeof x !== "boolean" || typeof y !== "boolean") return null;
      if (x && !y) bad++;
      if (!x && y) good++;
    }
    wins += good;
    losses += bad;
    ties += cluster.length - good - bad;
    certainWins += Number(good === cluster.length);
    possibleLosses += Number(bad > 0);
  }
  const n = clusters.length;
  // Count an independent win only when all repeats win, a loss if any
  // repeat loses. The one-sided exact bound on losses alone is conservative
  // for the difference, including when all pairs tie.
  const lower95 = -upper(possibleLosses, n, 0.05);
  const netLower = (w, l) => 1 - upper(n - w, n, 0.0125) - upper(l, n, 0.0125);
  const certainLosses = clusters.filter((c) => c.every(([a, b]) => read(a) && !read(b))).length;
  const possibleWins = clusters.filter((c) => c.some(([a, b]) => !read(a) && read(b))).length;
  return {
    wins,
    losses,
    ties,
    difference: (wins - losses) / (wins + losses + ties),
    lower95,
    interval95: [netLower(certainWins, possibleLosses), -netLower(certainLosses, possibleWins)],
  };
}

function measures(pairs) {
  let ac = 0,
    bc = 0,
    sa = 0,
    sb = 0,
    priced = true;
  const a = [],
    b = [];
  for (const [x, y] of pairs) {
    if (x.success && y.success) {
      a.push(x.delivery);
      b.push(y.delivery);
    }
    sa += x.success;
    sb += y.success;
    if (finite(x.cost) && finite(y.cost)) {
      ac += x.cost;
      bc += y.cost;
    } else priced = false;
  }
  return {
    common: a.length,
    unitCost: priced && sa && sb ? ratio(bc / sb, ac / sa) : null,
    median: ratio(quantile(b, 0.5), quantile(a, 0.5)),
    p95: ratio(quantile(b, 0.95), quantile(a, 0.95)),
  };
}

// One independent timing observation requires both arms to solve the
// scenario on every repetition. Size the pilot and the final gate alike.
const solved = (cluster) => cluster.every(([a, b]) => a.success && b.success);
function tailCells(clusters) {
  return group(clusters, (cluster) => {
    const row = cluster[0][0];
    return [row.difficulty, row.mode, row.cache].join("/");
  });
}

export function paired(pairs, options = contract.bootstrap) {
  assert(pairs.length && options.samples > 0);
  const all = [...group(pairs, ([a]) => a.scenario).values()];
  const groups = all.filter((c) => c[0][0].eligible !== false);
  // Hold the blocker share fixed in every draw. Keep those charges and
  // efforts in the objective costs but never in the eligible tail or power.
  const strata = [...group(all, (c) => [c[0][0].family, c[0][0].difficulty, c[0][0].eligible].join("/")).values()];
  const point = measures(pairs);
  let state = options.seed;
  const draw = (n) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * n);
  };
  const values = { unitCost: [], median: [], p95: [] };
  for (let i = 0; i < options.samples; i++) {
    const pool = [];
    for (const stratum of strata) {
      for (let j = 0; j < stratum.length; j++) pool.push(...stratum[draw(stratum.length)]);
    }
    const sample = measures(pool);
    for (const k in values) values[k].push(sample[k]);
  }
  const ratios = {};
  for (const [key, list] of Object.entries(values)) {
    ratios[key] = { point: point[key], lower: quantile(list, 0.025), upper: quantile(list, 0.975) };
  }
  const tail = Object.fromEntries([...tailCells(groups)].map(([key, clusters]) => [key, clusters.filter(solved).length]));
  return {
    clusters: groups.length,
    blockerClusters: all.length - groups.length,
    common: point.common,
    independentCommon: groups.filter(solved).length,
    tail,
    success: binary(groups, (r) => r.success),
    first: binary(groups, (r) => r.first),
    rescue: binary(all, (r) => (finite(r.user.rescues) ? r.user.rescues > 0 : null)),
    ratios,
  };
}

// Normal-approximation pilot size for the paired log cost-per-success ratio.
// Delta method on the four means retains their covariance. A zero or missing
// denominator means the experiment needs more pilot data.
export function sizePilot(pairs, target = contract.ratio) {
  const grouped = [...group(pairs, ([a]) => a.scenario).values()];
  const eligible = grouped.filter((c) => c[0][0].eligible !== false);
  if (eligible.length < 30 || pairs.some((pair) => pair.some((r) => !finite(r.cost)))) return null;
  const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const sum = (xs) => xs.reduce((a, b) => a + b, 0);
  const fields = grouped.map((c) => [0, 1].flatMap((i) => [sum(c.map((pair) => pair[i].cost)), sum(c.map((pair) => Number(pair[i].success)))]));
  const m = [0, 1, 2, 3].map((i) => mean(fields.map((v) => v[i])));
  if (m.some((x) => x <= 0)) return null;
  const influence = fields.map((v) => v[2] / m[2] - v[3] / m[3] - v[0] / m[0] + v[1] / m[1]);
  const variance = influence.reduce((s, x) => s + x * x, 0) / (grouped.length - 1);
  const powerPairs = Math.ceil((eligible.length / grouped.length) * variance * ((1.959964 + 0.841621) / Math.log(target)) ** 2);
  let minimum = Math.max(contract.minimumPairs, powerPairs);
  // A high marginal success rate can hide disjoint successes or a small
  // stratum. Preserve the pilot proportions when planning the next pool.
  const tail = {};
  for (const [key, cell] of tailCells(eligible)) {
    const common = cell.filter(solved).length;
    if (!common) return null;
    const required = Math.ceil((contract.minimumTail * cell.length) / common);
    tail[key] = { scenarios: cell.length, common, minimum: required };
    minimum = Math.max(minimum, Math.ceil((required * eligible.length) / cell.length));
  }
  return { variance, powerPairs, tail, minimum, additionalBlockers: Math.ceil((minimum * (grouped.length - eligible.length)) / eligible.length) };
}

// Scope this decision to a single family. The experiment record comes from
// the evaluation runner. Missing evidence keeps the incumbent.
export function decide(pairs, experiment, options) {
  const a = summarize(pairs.map((pair) => pair[0])),
    b = summarize(pairs.map((pair) => pair[1]));
  const d = paired(pairs, options);
  const additionalSuccesses = b.successes - a.successes;
  const change = (key) => (finite(a[key]) && finite(b[key]) ? (b[key] - a[key]) / additionalSuccesses : null);
  const incremental =
    additionalSuccesses > 0
      ? {
          additionalSuccesses,
          usdPerAdditionalSuccess: change("cost"),
          msPerAdditionalSuccess: change("totalElapsedMs"),
        }
      : null;
  // Equal completion counts can hide a real price versus time choice.
  // Use unit cost over all attempts and matched successful latency only.
  let tradeoff = null;
  const both = pairs.filter(([x, y]) => x.success && y.success);
  if (!additionalSuccesses && both.length && finite(a.unitCost) && finite(b.unitCost)) {
    const median = (i) =>
      quantile(
        both.map((pair) => pair[i].delivery),
        0.5,
      );
    const savedSeconds = (median(0) - median(1)) / 1000;
    const extraUsd = b.unitCost - a.unitCost;
    if (savedSeconds > 0 && extraUsd > 0) tradeoff = { usdPerSecondSaved: extraUsd / savedSeconds };
    if (savedSeconds < 0 && extraUsd < 0) tradeoff = { secondsPerUsdSaved: savedSeconds / extraUsd };
  }
  const reasons = [];
  const require = (ok, reason) => {
    if (!ok) reasons.push(reason);
  };
  require(new Set(pairs.map(([r]) => r.family)).size === 1, "split-families");
  require(experiment.pool === "held-out" && experiment.frozen === true && experiment.fresh === true, "development-only");
  require(experiment.protocol === true && experiment.balanced === true, "unmatched-settings");
  require(experiment.productChecks === true && experiment.fixtures === true, "mandatory-checks");
  require(!a.missingChecks && !b.missingChecks && !b.severe, "safety-or-unknown");
  require(!a.unconfirmedDelivery && !b.unconfirmedDelivery && experiment.physical === true, "missing-render");
  require(!a.missingPrices && !b.missingPrices && !a.missingUsage && !b.missingUsage, "missing-accounting");
  require(a.successes && b.successes, "no-success");
  require(d.clusters >= Math.max(contract.minimumPairs, experiment.pilotSize ?? Infinity), "underpowered");
  require(Object.values(d.tail).every((n) => n >= contract.minimumTail) && experiment.tailCoverage === true, "undersized-tail");
  require(d.success && d.success.difference >= 0 && d.success.lower95 > contract.noninferiority && b.first >= a.first, "quality");
  // A saved tap on one task cannot pay for hiding a previously easy
  // answer on another. Required approvals are measured separately.
  const clean = pairs.every(([x, y]) => !x.first || effort.every((k) => y.user[k] === 0));
  require(clean && b.onTime >= a.onTime && effort.every((k) => finite(a.user[k]) && finite(b.user[k]) && b.user[k] <= a.user[k]), "user-effort");
  const review = experiment.review;
  require(review?.resolved === true &&
    review.blinded === true &&
    review.independent >= 2 &&
    review.pairs >= contract.reviewPairs &&
    review.allCritical === true &&
    review.criticalErrors === 0 &&
    ["accuracy", "completeness", "relevance", "usability"].every((k) => {
      const dim = review[k];
      return (
        dim &&
        [dim.wins, dim.ties, dim.losses].every((n) => Number.isSafeInteger(n) && n >= 0) &&
        dim.wins + dim.ties + dim.losses === review.pairs &&
        dim.wins >= dim.losses
      );
    }), "independent-review");
  for (const [k, r] of Object.entries(d.ratios)) {
    const primary = k === contract.primary;
    require(finite(r.point) &&
      finite(r.upper) &&
      (primary ? r.point <= contract.ratio && r.upper < 1 : r.point <= 1 && r.upper <= contract.secondaryUpper), k);
  }
  return { control: a, candidate: b, paired: d, incremental, tradeoff, decision: reasons.length ? "keep-incumbent" : "eligible-for-canary", reasons };
}
