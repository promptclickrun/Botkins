#!/usr/bin/env node
// Botkins Router replay: scores a router policy offline against saved routed runs.
//
//   node test/router-replay.mjs [--db <workspace.db>] [--policy legacy|builtin|shipped|<dir>] [--until <ISO time>] [--json]
//   node test/router-replay.mjs --fixture <runs.json> [--policy ...] [--json]
//   add --engine one-root to estimate the v2.2 engine (one root, tool-less legs after it) instead of pre-turn workers
//   add --keep to replay the v2.3 keep-by-default model (switch cost, keep-plan, decision timeouts) on the policy's own
//   `keep` settings; without it the root follows the pre-v2.3 streak and scope-jump rule
//
// It opens workspace.db read-only, loads every run whose `runs.data` has a `router` trace, and replays the
// policy's decision on the saved decision scores. Nothing is called: no model, no decision endpoint, no network.
// The same input always gives the same output (runs are sorted, medians are fixed, numbers are rounded).
//
// What it reports, per level and overall: the pattern mix (Single, Cascade, Critique), the estimated API cost
// (pricing/index.mjs list prices of the saved requests), the estimated wall time, cache breaks (the sticky parent
// moving to another tier inside a chat) and cold worker legs (each workflow leg opens a fresh session).
//
// The estimate (docs/router-replay-baseline.md has the full method):
// - A run replayed on the pattern it really ran keeps its saved cost and wall time.
// - A workflow run replayed as Single keeps only its parent: the requests without `agent`, and its wall time less
//   the span its workers ran.
// - A run replayed as a workflow it didn't run gets its parent plus the median legs of that workflow from the
//   saved runs (Cascade: draft, plus escalate at the saved escalation rate; Critique: draft, one review per critic,
//   revise; reviews run in parallel, so they add one review's wall time).
//
// `verifiable` and `long` are not on saved runs. They are rebuilt from the saved scores with ruleInputs()
// (router.mjs), the same rule a live turn uses when the decision model doesn't answer `verifiable`, and each is
// marked recorded or derived.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pricer } from "../desktop/pricing/index.mjs";
import * as R from "../desktop/router.mjs";

const RANK = { fast: 0, balanced: 1, frontier: 2 };
const WORKER_KINDS = new Set(["draft", "escalate", "frontier", "review", "revise", "judge"]);
const LEG_ROLES = ["draft", "escalate", "review", "revise"];

// ── Loading ─────────────────────────────────────────────────────────────────────────────────────────

/** Saved routed runs and the router pool, from workspace.db opened read-only. */
export function loadDb(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("SELECT id, chat_id, created_at, data FROM runs WHERE data LIKE '%\"router\":%' ORDER BY created_at, id").all();
    // Each turn's own message length (keep-plan reads it), never its text.
    const lengths = new Map();
    for (const m of db.prepare("SELECT run_id, length(json_extract(data, '$.text')) AS len FROM messages WHERE role = 'user' AND run_id IS NOT NULL").all()) lengths.set(m.run_id, m.len ?? 0);
    const settings = db.prepare("SELECT value FROM kv WHERE key = 'settings'").get();
    const pool = settings ? (JSON.parse(settings.value)?.router?.pool ?? []) : [];
    const runs = [];
    for (const row of rows) {
      let data;
      try {
        data = JSON.parse(row.data);
      } catch {
        continue;
      }
      const id = data.id ?? row.id;
      runs.push({ ...data, id, chatId: data.chatId ?? row.chat_id, time: data.time ?? row.created_at, ...(lengths.has(id) && { promptLength: lengths.get(id) }) });
    }
    return { runs, pool };
  } finally {
    db.close();
  }
}

/** The same shape from a fixture file: `{ pool, runs }`. */
export const loadFixture = (path) => JSON.parse(readFileSync(path, "utf8"));

/**
 * The runs a replay can score, and why the rest were skipped. A run it can't score is counted and reported, never
 * scored as Single: no router level, no decision scores (the decision call failed), or no saved usage.
 */
export function usable(runs, { timeouts = false } = {}) {
  const kept = [];
  const skipped = {};
  const skip = (why) => (skipped[why] = (skipped[why] ?? 0) + 1);
  for (const run of runs) {
    if (!R.ROUTER_LEVELS.includes(run.router?.level)) skip("no-level");
    // A decision timeout has no scores; v2.3 keeps its plan, so --keep replays it (as the turn it was, on Single).
    else if (!run.router.scores && !(timeouts && /timeout/.test(run.router.fallback ?? ""))) skip("no-scores");
    else if (!run.usage?.requests?.length) skip("no-usage");
    else kept.push(run);
  }
  kept.sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || String(a.id).localeCompare(String(b.id)));
  return { kept, skipped, loaded: runs.length };
}

// ── What a saved run cost ──────────────────────────────────────────────────────────────────────────

const round = (n, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const median = (list) => {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** A request's list price. Saved `cost` first (it is the list price at the time), else the current table. */
function costOf(row, price) {
  if (Number.isFinite(row.cost)) return row.cost;
  const c = price.cost(row);
  return Number.isFinite(c) ? c : 0;
}

/** One saved run, measured: parent cost and wall time, each worker leg's cost and wall time, the recorded pattern. */
export function measure(run, price = pricer()) {
  const requests = run.usage?.requests ?? [];
  let parentCost = 0;
  const legCost = new Map();
  for (const row of requests) {
    const c = costOf(row, price);
    if (row.agent) legCost.set(row.agent, (legCost.get(row.agent) ?? 0) + c);
    else parentCost += c;
  }
  const steps = (run.route ?? []).filter((s) => WORKER_KINDS.has(s.kind) && Number.isFinite(s.started) && Number.isFinite(s.finished));
  const workerWall = steps.length ? (Math.max(...steps.map((s) => s.finished)) - Math.min(...steps.map((s) => s.started))) / 1000 : 0;
  const total = Number.isFinite(run.finished) && Number.isFinite(run.time) ? Math.max(0, (run.finished - run.time) / 1000) : 0;
  const legs = [];
  for (const w of run.router?.workers ?? []) {
    if (!LEG_ROLES.includes(w.role)) continue;
    const step = w.id ? steps.find((s) => s.agentId === w.id) : undefined;
    legs.push({ role: w.role, cost: w.id ? legCost.get(w.id) ?? 0 : 0, wall: step ? (step.finished - step.started) / 1000 : 0 });
  }
  const workerCost = [...legCost.values()].reduce((a, b) => a + b, 0);
  return {
    pattern: run.router?.pattern ?? "single",
    cost: parentCost + workerCost,
    parentCost,
    wall: total,
    parentWall: Math.max(0, total - workerWall),
    legs,
    parentRequests: requests.filter((r) => !r.agent).length,
  };
}

/** Median legs of each role from the saved runs, per level and overall, and how often a Cascade escalated. */
export function legModel(measured) {
  const by = {};
  let cascades = 0;
  let escalated = 0;
  for (const { run, m } of measured) {
    if (m.pattern === "cascade") {
      cascades++;
      if (m.legs.some((l) => l.role === "escalate")) escalated++;
    }
    for (const leg of m.legs) {
      for (const key of [run.router.level + "/" + leg.role, "*/" + leg.role]) {
        (by[key] ??= { cost: [], wall: [] }).cost.push(leg.cost);
        by[key].wall.push(leg.wall);
      }
    }
  }
  const leg = (level, role) => {
    const found = by[level + "/" + role] ?? by["*/" + role];
    return found ? { cost: median(found.cost), wall: median(found.wall) } : { cost: 0, wall: 0 };
  };
  return { leg, escalateRate: cascades ? escalated / cascades : 0.5 };
}

/**
 * The v2.2 engine (one root): a workflow turn is the root's own turn (the saved parent: the turn it did anyway, now
 * without a worker note to verify), then bounded tool-less legs after it. Assumptions, all upper bounds:
 * - a critic or judge leg reads at most ONE_ROOT.legInput tokens and writes at most its cap, priced on the saved
 *   review legs' model (else the parent's), and takes ONE_ROOT.legWall seconds (critics in parallel: one leg's time);
 * - Critique: every turn changed files and a critic found a problem, so one revise always runs, at ONE_ROOT.revise of
 *   the root turn's cost and time (same warm session, cached prefix);
 * - Cascade: the judge rejects at the saved escalation rate, and the repair costs the saved median escalate leg.
 */
export const ONE_ROOT = Object.freeze({ legInput: 12000, legWall: 30, revise: 0.5 });
export function estimateOneRoot(m, level, pattern, critics, model, price = pricer(), legModelId) {
  if (pattern === "single") return { cost: m.parentCost, wall: m.parentWall, legs: 0 };
  const legPrice = (cap) => {
    const c = legModelId ? price.cost({ model: legModelId, input: ONE_ROOT.legInput, output: cap }) : null;
    return Number.isFinite(c) ? c : model.leg(level, "review").cost * 0.25;
  };
  if (pattern === "cascade") {
    const up = model.leg(level, "escalate");
    const p = model.escalateRate;
    return { cost: m.parentCost + legPrice(R.JUDGE_MAX_TOKENS) + p * up.cost, wall: m.parentWall + ONE_ROOT.legWall + p * up.wall, legs: 1 + p };
  }
  const k = critics || 2;
  return {
    cost: m.parentCost * (1 + ONE_ROOT.revise) + k * legPrice(R.CRITIC_MAX_TOKENS),
    wall: m.parentWall * (1 + ONE_ROOT.revise) + ONE_ROOT.legWall,
    legs: k,
  };
}

/** The replayed cost and wall time of a run on `pattern` with `critics` reviewers. */
export function estimate(m, level, pattern, critics, model) {
  const reviews = m.legs.filter((l) => l.role === "review").length;
  if (pattern === m.pattern) {
    if (pattern !== "critique" || !critics || critics === reviews) return { cost: m.cost, wall: m.wall, legs: m.legs.length };
    const review = model.leg(level, "review");
    return { cost: m.cost + (critics - reviews) * review.cost, wall: m.wall, legs: m.legs.length + critics - reviews };
  }
  if (pattern === "single") return { cost: m.parentCost, wall: m.parentWall, legs: 0 };
  const draft = model.leg(level, "draft");
  if (pattern === "cascade") {
    const up = model.leg(level, "escalate");
    const p = model.escalateRate;
    return { cost: m.parentCost + draft.cost + p * up.cost, wall: m.parentWall + draft.wall + p * up.wall, legs: 1 + p };
  }
  const review = model.leg(level, "review");
  const revise = model.leg(level, "revise");
  const k = critics || 2;
  return { cost: m.parentCost + draft.cost + k * review.cost + revise.cost, wall: m.parentWall + draft.wall + review.wall + revise.wall, legs: 2 + k };
}

// ── Policies ───────────────────────────────────────────────────────────────────────────────────────

/**
 * A policy, as replay reads it: `{ name, version, parent(level), required(scores, level), promote(level, needed,
 * scores), plan(scores, level, parentTier, inputs) -> { pattern, rule?, critics? } }`.
 */
const promote = (level, needed) => level === "ultra" && needed === "frontier";

/**
 * The policy on main before Router v2.1 (commit 9e93ff94), frozen here so every later table is compared with the
 * same baseline: the same Route bars as today, and `choosePattern`'s Critique bars (`critiqueAt`, `critiqueNeeds`)
 * with two reviewers and no verifiable or long gate.
 */
const LEGACY = {
  lite: { critiqueAt: 0.8, critiqueNeeds: "frontier" },
  balanced: { critiqueAt: 0.68, critiqueNeeds: "balanced" },
  ultra: { critiqueAt: 0.48, critiqueNeeds: "balanced" },
};
export function legacyPolicy() {
  const table = R.BUILTIN_POLICY;
  return {
    name: "legacy",
    version: "main 9e93ff94 (pre-v2.1)",
    table: (level) => table[level],
    parent: (level) => table[level].parent,
    required: (scores, level) => R.requiredTier(scores, level, table[level]),
    promote,
    plan: (scores, level, parentTier) => {
      const required = R.requiredTier(scores, level, table[level]);
      const bar = LEGACY[level];
      const trivial = R.ruleInputs(scores).trivial;
      if (!trivial && R.hardness(scores) >= bar.critiqueAt && RANK[required] >= RANK[bar.critiqueNeeds]) return { pattern: "critique", rule: "hard-work", critics: 2 };
      if (RANK[required] > RANK[parentTier]) return { pattern: "cascade", rule: "needs-" + required, critics: 0 };
      return { pattern: "single", rule: "parent-fits", critics: 0 };
    },
  };
}

/** A policy from rule tables (`{ lite, balanced, ultra }`, as loadPolicies returns them). */
export function tablePolicy(tables, name) {
  return {
    name,
    version: R.ROUTER_LEVELS.map((l) => tables[l].version).join(" / "),
    table: (level) => tables[level],
    parent: (level) => tables[level].parent,
    required: (scores, level) => R.requiredTier(scores, level, tables[level]),
    promote,
    plan: (scores, level, parentTier) => {
      const chosen = R.orchestrate(scores, level, parentTier, { policy: tables[level] });
      return { pattern: chosen.pattern, rule: chosen.rule, critics: chosen.critics };
    },
  };
}
/** The built-in fallback table in router.mjs. */
export const builtinPolicy = () => tablePolicy(R.BUILTIN_POLICY, "builtin");

/**
 * The rule inputs a run is replayed with: router.mjs ruleInputs, the same rule a live turn uses. Saved runs have no
 * `verifiable` or `long`, so both are rebuilt from the saved scores: verifiable = tools >= 0.5 and max(code,
 * debugging) >= 0.5; long = tools >= 0.5 and complexity >= 0.5. A run whose scores carry `verifiable` (a decision
 * model that answered it) uses that probability instead, and is marked recorded.
 */
export const inputsOf = (scores) => R.ruleInputs(scores);

// ── Replay ─────────────────────────────────────────────────────────────────────────────────────────

/** The hard boundaries a saved run recorded: the root is picked again whatever the policy (v2.3 stickyBreak). */
const HARD = new Set(["new", "level", "compacted", "restart", "pool", "held", "off", "missing", "capability", "context", "unhealthy"]);
/** The parent's prompt tokens on a request: what a cache can serve. */
const promptTokens = (r) => (r.input || 0) + (r.cacheRead || 0) + (r.cacheWrite || 0);
/** The root's own requests (no worker's). */
const rootRequests = (run) => (run.usage?.requests ?? []).filter((r) => !r.agent);
/** The context a turn started with: its root's first prompt, less the new message (rough, in tokens). */
const contextAt = (run) => Math.max(0, promptTokens(rootRequests(run)[0] ?? {}) - Math.ceil((run.promptLength ?? 0) / 4));

/**
 * A follow-up's root cache hit (cached prompt tokens over all prompt tokens), replayed. A turn whose replayed root
 * moves when the recorded one didn't loses its first request's cache (all of it billed fresh); a turn whose recorded
 * root moved when the replayed one stays gets its first request's prompt from cache (all but the new message).
 * Otherwise the saved split stands. Returns `{ cached, total }` in tokens.
 */
export function followUpCache(run, { replayedSwitch, recordedSwitch }) {
  const rows = rootRequests(run);
  let cached = 0;
  let total = 0;
  rows.forEach((r, i) => {
    const p = promptTokens(r);
    total += p;
    if (i === 0 && replayedSwitch && !recordedSwitch) return;
    if (i === 0 && !replayedSwitch && recordedSwitch) return void (cached += Math.max(0, p - Math.ceil((run.promptLength ?? 0) / 4)));
    cached += r.cacheRead || 0;
  });
  return { cached, total };
}

/**
 * Replays `policy` over `runs` chat by chat, in time order. Each chat keeps a simulated sticky root (its tier and a
 * model of that tier: the run's own parent when it is of that tier, else the pool's first). It is picked at a
 * recorded hard boundary (a new chat, a compaction, a level change, a model gone).
 *
 * Between boundaries the root moves (a root switch, a cache break) by one of two rules:
 * - `keep: false` (before v2.3): when the work needs a higher tier two turns running, at once on an explicit scope
 *   jump, or on an Ultra turn that needs frontier and is hard;
 * - `keep: true` (v2.3): only when the policy's expected gain beats the switch cost (router.mjs switchPays, on the
 *   turn's starting context at list prices), on a turn that would run Single. A short follow-up after a Single turn
 *   with no tier gap keeps its plan without a decision call (`keep-plan`), and so does a decision timeout.
 */
export function replay(runs, policy, { price = pricer(), engine = "workers", keep = false, pool = [] } = {}) {
  const { kept, skipped, loaded } = usable(runs, { timeouts: keep });
  const measured = kept.map((run) => ({ run, m: measure(run, price) }));
  const model = legModel(measured);
  const sticky = new Map();
  const lastModel = new Map();
  const out = [];
  const modelOf = (tier, run) => {
    const own = run.router?.parent;
    const entry = (pool ?? []).find((e) => e.model === own?.model);
    if (own?.model && (!entry || R.entryRoles(entry).includes(tier))) return { provider: own.provider, model: own.model };
    const first = (pool ?? []).find((e) => R.entryRoles(e).includes(tier));
    return first ? { provider: first.provider, model: first.model } : own ?? null;
  };
  for (const { run, m } of measured) {
    const { level } = run.router;
    const scores = run.router.scores ?? null;
    const table = policy.table?.(level) ?? R.LEVELS[level];
    const settings = R.keepOf(table);
    const needed = scores ? policy.required(scores, level) : policy.parent(level);
    let s = sticky.get(run.chatId);
    const followUp = !!s && s.level === level;
    let broke = false;
    let keptPlan = null;
    let plan = null;
    const pickTier = (shift) => (shift || policy.promote(level, needed, scores) || (run.router.inherited && run.taskId) ? needed : policy.parent(level));
    const boundary = run.router.boundary;
    const hardBoundary = !s || s.level !== level || (boundary && (keep ? HARD.has(boundary) : boundary !== "complexity-shift"));
    if (hardBoundary) {
      const tier = pickTier(false);
      broke = !!s && s.tier !== tier;
      s = { level, tier, model: modelOf(tier, run), streak: 0, last: null };
    } else if (keep) {
      const short = (run.promptLength ?? Infinity) < settings.shortFollowUp && !(run.attachments?.length > 0);
      if (!scores && settings.timeoutKeepsPlan) keptPlan = "decision-timeout";
      else if (settings.skipDecision && short && s.last?.pattern === "single" && !(s.last.gap > 0)) keptPlan = "short-follow-up";
      if (keptPlan) plan = { pattern: "single", rule: "keep-plan", critics: 0, gap: 0 };
      else {
        plan = policy.plan(scores, level, s.tier, inputsOf(scores));
        const gap = (RANK[needed] ?? 1) - (RANK[s.tier] ?? 1);
        if (plan.pattern === "single" && gap > 0) {
          const next = modelOf(needed, { router: {} });
          const pays = R.switchPays({ gap, current: s.model, next, contextTokens: contextAt(run), table, price });
          if (pays.switch) {
            broke = true;
            s = { ...s, tier: needed, model: next };
            plan = policy.plan(scores, level, s.tier, inputsOf(scores));
          }
        }
      }
    } else if ((RANK[needed] ?? 1) > (RANK[s.tier] ?? 1)) {
      s.streak += 1;
      if (s.streak >= 2 || (scores.scopeShift ?? 0) >= 0.65 || (level === "ultra" && needed === "frontier" && R.isHardTurn(scores))) {
        broke = true;
        s = { ...s, tier: needed, model: modelOf(needed, { router: {} }), streak: 0 };
      }
    } else s.streak = 0;
    const inputs = scores ? inputsOf(scores) : R.ruleInputs(null);
    plan ??= scores ? policy.plan(scores, level, s.tier, inputs) : { pattern: "single", rule: "no-scores", critics: 0 };
    s.last = { pattern: plan.pattern, gap: Math.max(0, (RANK[needed] ?? 1) - (RANK[s.tier] ?? 1)) };
    sticky.set(run.chatId, s);
    // The recorded root moved on this follow-up when its parent model differs from the chat's last one.
    const prev = lastModel.get(run.chatId);
    const recordedSwitch = followUp && !!prev && !!run.router.parent?.model && prev !== run.router.parent.model;
    if (run.router.parent?.model) lastModel.set(run.chatId, run.router.parent.model);
    const cache = followUp ? followUpCache(run, { replayedSwitch: broke, recordedSwitch }) : null;
    const reviewModel = (run.router.workers ?? []).find((w) => w.role === "review")?.model ?? run.router.parent?.model;
    const est = engine === "one-root" ? estimateOneRoot(m, level, plan.pattern, plan.critics, model, price, reviewModel) : estimate(m, level, plan.pattern, plan.critics, model);
    out.push({ id: run.id, chatId: run.chatId, time: run.time, level, recorded: m.pattern, pattern: plan.pattern, rule: plan.rule, critics: plan.critics ?? 0, inputs, cost: est.cost, wall: est.wall, legs: est.legs, cacheBreak: broke, followUp, recordedSwitch, keptPlan, cache, parentCost: m.parentCost, parentWall: m.parentWall });
  }
  return { policy: { name: policy.name, version: policy.version }, engine, keep, loaded, skipped, scored: out.length, results: out };
}

/**
 * Follow-up turns (a turn in a chat that already had a root at this level): how often the root moved (replayed and as
 * recorded), the token-weighted root cache hit on them, and how many skipped the decision call (keep-plan).
 */
function followUpTotals(list) {
  const fu = list.filter((r) => r.followUp);
  const rate = (k) => (fu.length ? round(k / fu.length, 3) : 0);
  const cached = fu.reduce((a, r) => a + (r.cache?.cached ?? 0), 0);
  const total = fu.reduce((a, r) => a + (r.cache?.total ?? 0), 0);
  return {
    followUps: fu.length,
    rootSwitchRate: rate(fu.filter((r) => r.cacheBreak).length),
    recordedRootSwitchRate: rate(fu.filter((r) => r.recordedSwitch).length),
    followUpCacheHit: total ? round(cached / total, 3) : 0,
    keptPlan: fu.filter((r) => r.keptPlan).length,
    keptOnTimeout: fu.filter((r) => r.keptPlan === "decision-timeout").length,
  };
}

/** Totals for a set of replayed runs. */
function totals(list) {
  const n = list.length;
  const count = (p) => list.filter((r) => r.pattern === p).length;
  const share = (k) => (n ? round((100 * k) / n, 1) : 0);
  return {
    runs: n,
    single: share(count("single")),
    cascade: share(count("cascade")),
    critique: share(count("critique")),
    workflow: share(n - count("single")),
    costUsd: round(list.reduce((a, r) => a + r.cost, 0), 2),
    medianCostUsd: round(median(list.map((r) => r.cost)) ?? 0, 3),
    wallMin: round(list.reduce((a, r) => a + r.wall, 0) / 60, 1),
    medianWallS: round(median(list.map((r) => r.wall)) ?? 0, 1),
    cacheBreaks: list.filter((r) => r.cacheBreak).length,
    coldLegs: round(list.reduce((a, r) => a + r.legs, 0), 1),
    recordedWorkflow: share(list.filter((r) => r.recorded !== "single").length),
    workflowMedianWallS: round(median(list.filter((r) => r.pattern !== "single").map((r) => r.wall)) ?? 0, 1),
    singleMedianWallS: round(median(list.filter((r) => r.pattern === "single").map((r) => r.wall)) ?? 0, 1),
    workflowCostUsd: round(list.filter((r) => r.pattern !== "single").reduce((a, r) => a + r.cost, 0), 2),
    agreement: share(list.filter((r) => r.recorded === r.pattern).length),
    ...followUpTotals(list),
  };
}

/** The report: per level and overall, plus input provenance and the rules that fired. */
export function summarize(result) {
  const by = {};
  for (const level of R.ROUTER_LEVELS) {
    const list = result.results.filter((r) => r.level === level);
    if (list.length) by[level] = totals(list);
  }
  const rules = {};
  for (const r of result.results) rules[r.level + ":" + r.rule] = (rules[r.level + ":" + r.rule] ?? 0) + 1;
  const inputs = { verifiable: 0, long: 0, both: 0, recordedVerifiable: 0 };
  for (const r of result.results) {
    if (r.inputs.verifiable) inputs.verifiable++;
    if (r.inputs.long) inputs.long++;
    if (r.inputs.verifiable && r.inputs.long) inputs.both++;
    if (r.inputs.source.verifiable === "recorded") inputs.recordedVerifiable++;
  }
  const times = result.results.map((r) => r.time).filter(Number.isFinite);
  const day = (t) => new Date(t).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const range = times.length ? { from: day(Math.min(...times)), to: day(Math.max(...times)) } : null;
  return { policy: result.policy, engine: result.engine ?? "workers", keep: !!result.keep, loaded: result.loaded, skipped: result.skipped, scored: result.scored, range, levels: by, overall: totals(result.results), inputs, rules: Object.fromEntries(Object.entries(rules).sort()) };
}

/** The summary as Markdown tables. */
export function markdown(s) {
  const head = "| Level | Runs | Single | Cascade | Critique | Workflow | Est. cost | Median cost | Est. wall | Median wall | Cache breaks | Cold legs | Recorded workflow | Agrees with recorded |";
  const line = (name, t) => `| ${name} | ${t.runs} | ${t.single}% | ${t.cascade}% | ${t.critique}% | ${t.workflow}% | $${t.costUsd.toFixed(2)} | $${t.medianCostUsd.toFixed(3)} | ${t.wallMin} min | ${t.medianWallS} s | ${t.cacheBreaks} | ${t.coldLegs} | ${t.recordedWorkflow}% | ${t.agreement}% |`;
  const rows = [head, "|" + "---|".repeat(14), ...Object.entries(s.levels).map(([k, t]) => line(k, t)), line("**all**", s.overall)];
  const skipped = Object.entries(s.skipped).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
  return [
    `Policy: ${s.policy.name} (${s.policy.version}), engine: ${s.engine}, root: ${s.keep ? "keep-by-default (v2.3)" : "streak and scope jump (pre-v2.3)"}`,
    `Loaded ${s.loaded} routed runs, scored ${s.scored}, skipped ${s.loaded - s.scored} (${skipped}).` + (s.range ? ` Runs from ${s.range.from} to ${s.range.to}.` : ""),
    `Inputs (derived unless recorded): verifiable ${s.inputs.verifiable}, long ${s.inputs.long}, both ${s.inputs.both}, verifiable recorded ${s.inputs.recordedVerifiable}.`,
    "",
    ...rows,
    "",
    `Workflow turns: median wall ${s.overall.workflowMedianWallS} s vs Single ${s.overall.singleMedianWallS} s; workflow-turn cost $${s.overall.workflowCostUsd.toFixed(2)}.`,
    "",
    `Follow-ups (${s.keep ? "v2.3 keep-by-default" : "pre-v2.3 streak and scope jump"}): ${s.overall.followUps} turns; root switch rate ${s.overall.rootSwitchRate} (recorded ${s.overall.recordedRootSwitchRate}); root cache hit ${s.overall.followUpCacheHit}; plan kept without a decision call ${s.overall.keptPlan} (${s.overall.keptOnTimeout} on a decision timeout).`,
    "",
    "| Level | Follow-ups | Root switch rate | Recorded | Cache hit | Kept plan |",
    "|---|---|---|---|---|---|",
    ...Object.entries(s.levels).map(([k, t]) => `| ${k} | ${t.followUps} | ${t.rootSwitchRate} | ${t.recordedRootSwitchRate} | ${t.followUpCacheHit} | ${t.keptPlan} |`),
    "",
    "Rules fired: " + Object.entries(s.rules).map(([k, v]) => `${k} ${v}`).join(", "),
  ].join("\n");
}

// ── CLI ────────────────────────────────────────────────────────────────────────────────────────────

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") out.json = true;
    else if (a === "--keep") out.keep = true;
    else if (a.startsWith("--")) out[a.slice(2)] = argv[++i];
  }
  return out;
}

/** `legacy`, `builtin`, `shipped` (router-policy/*.json, the default) or a folder of <level>.json files. */
export function policyFrom(spec = "shipped") {
  if (spec === "legacy") return legacyPolicy();
  if (spec === "builtin") return builtinPolicy();
  const dir = spec === "shipped" ? R.POLICY_DIR : resolve(spec);
  const problems = [];
  const tables = R.loadPolicies(dir, { log: (line) => problems.push(line) });
  if (problems.length) throw new Error(problems.join("\n"));
  return tablePolicy(tables, spec === "shipped" ? "router-policy" : dir);
}

async function main() {
  const a = args(process.argv.slice(2));
  const until = a.until ? Date.parse(a.until) : Infinity;
  if (Number.isNaN(until)) throw new Error("--until takes an ISO time, such as 2026-12-08T03:24Z.");
  const source = a.fixture ? loadFixture(a.fixture) : loadDb(a.db ?? join(process.env.BOTKINS_DATA ?? join(homedir(), ".local/share/botkins/data"), "workspace.db"));
  const policy = policyFrom(a.policy);
  const engine = a.engine ?? "workers";
  if (!["workers", "one-root"].includes(engine)) throw new Error("--engine is workers or one-root.");
  const result = replay(source.runs.filter((r) => !(r.time > until)), policy, { engine, keep: a.keep === true, pool: source.pool });
  const summary = summarize(result);
  process.stdout.write(a.json ? JSON.stringify({ ...summary, runs: result.results }, null, 2) + "\n" : markdown(summary) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.message ?? error);
    process.exit(1);
  });
}
