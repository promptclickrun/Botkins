// Router v2.1: policy-as-data (router-policy/<level>.json), its startup validation and fallback, the ordered rule
// table (Orchestrate), the verifiable/long workflow gate, rule labels on traces, critic counts from the rule, and the
// offline replay harness on a fixture. Pure functions only, plus one fake critique run.
import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_POLICY,
  LEVELS,
  effortFor,
  POLICY_DIR,
  ROUTER_LEVELS,
  Router,
  loadPolicies,
  orchestrate,
  route,
  routerTrace,
  ruleInputs,
  ruleMatches,
  validatePolicy,
} from "../desktop/router.mjs";
import { loadFixture, legacyPolicy, policyFrom, replay, summarize } from "./router-replay.mjs";

const scores = (o = {}) => ({ tier: "balanced", tierP: { fast: 0.2, balanced: 0.6, frontier: 0.2 }, reasoning: 0.2, code: 0.2, debugging: 0.1, tools: 0.2, complexity: 0.1, ...o });
const LONG_CODE = scores({ tierP: { fast: 0, balanced: 0.1, frontier: 0.9 }, tools: 0.9, code: 0.9, reasoning: 0.9, complexity: 0.95 });
const clone = (o) => structuredClone(o);

// ── Validation ────────────────────────────────────────────────────────────────────────────────

test("the shipped policy files are valid, versioned, and are what LEVELS holds", () => {
  const problems = [];
  const tables = loadPolicies(POLICY_DIR, { log: (l) => problems.push(l) });
  assert.deepEqual(problems, []);
  for (const level of ROUTER_LEVELS) {
    assert.deepEqual(validatePolicy(tables[level], level), [], level);
    assert.match(tables[level].version, /\S/);
    assert.deepEqual(LEVELS[level], tables[level], level + ": LEVELS is the shipped file");
    assert.deepEqual(validatePolicy(BUILTIN_POLICY[level], level), [], level + ": the built-in fallback is valid too");
    // The shipped files and the built-in table route the same way (only `version` differs).
    const { version: _a, ...file } = tables[level];
    const { version: _b, ...builtin } = BUILTIN_POLICY[level];
    assert.deepEqual(JSON.parse(JSON.stringify(file)), JSON.parse(JSON.stringify(builtin)), level + ": file and built-in agree");
  }
});

test("validation names the field: unknown dim, pattern, tier, role, effort, range, gate, catch-all, Lite Critique", () => {
  const base = BUILTIN_POLICY.ultra;
  const cases = [
    [(p) => (p.rules[0].when.min = { cleverness: 0.5 }), /rules\[0\]\.when\.min\.cleverness: is not a capability dim/],
    [(p) => (p.rules[0].pattern = "swarm"), /rules\[0\]\.pattern: is one of single, cascade, critique/],
    [(p) => (p.parent = "huge"), /parent: is fast, balanced or frontier/],
    [(p) => (p.rules[1].when.rootBelow = "galaxy"), /rules\[1\]\.when\.rootBelow/],
    [(p) => (p.efforts.judge = p.efforts.draft), /efforts\.judge: is not a role/],
    [(p) => delete p.efforts.review, /efforts\.review: is missing/],
    [(p) => (p.efforts.draft.low = ["turbo"]), /efforts\.draft\.low\[0\]: "turbo" is not one of/],
    [(p) => (p.frontierAt = 1.5), /frontierAt: is a number from 0 to 1/],
    [(p) => (p.rules[0].critics = 4), /rules\[0\]\.critics: is 1 to 3 for Critique/],
    [(p) => delete p.rules[0].when.long, /rules\[0\]\.when: a critique rule needs verifiable: true and long: true/],
    [(p) => p.rules.pop(), /the last rule is a catch-all Single/],
    [(p) => (p.rules[1].id = p.rules[0].id), /is used twice/],
    [(p) => (p.rules[0].when.verifyable = true), /rules\[0\]\.when\.verifyable: is not a rule input/],
    [(p) => delete p.version, /version: is a short non-empty string/],
    [(p) => (p.critiqueAt = 0.5), /critiqueAt: is not a policy field/],
  ];
  for (const [change, error] of cases) {
    const p = clone(base);
    change(p);
    const errors = validatePolicy(p, "ultra");
    assert.ok(errors.some((e) => error.test(e)), String(error) + " in " + JSON.stringify(errors));
  }
  const lite = clone(BUILTIN_POLICY.lite);
  lite.rules.unshift({ id: "lite.critique", when: { verifiable: true, long: true }, pattern: "critique", critics: 1 });
  assert.ok(validatePolicy(lite, "lite").includes("rules: Lite never runs Critique"));
  assert.ok(validatePolicy(clone(base), "balanced").some((e) => /^level:/.test(e)), "a file for another level is refused");
});

test("a missing, unparsable or invalid file falls back to the built-in table with one error naming file and field", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "router-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ultra = clone(BUILTIN_POLICY.ultra);
  ultra.version = "ultra-test";
  ultra.rules[0].critics = 9;
  writeFileSync(join(dir, "ultra.json"), JSON.stringify(ultra));
  writeFileSync(join(dir, "balanced.json"), "{ not json");
  const good = clone(BUILTIN_POLICY.lite);
  good.version = "lite-test";
  // lite.json is missing, then written good below.
  const log = [];
  const tables = loadPolicies(dir, { log: (l) => log.push(l) });
  assert.equal(log.length, 3, "one line per bad level: " + log.join("\n"));
  assert.match(log.find((l) => l.includes("ultra.json")), /rules\[0\]\.critics: is 1 to 3 for Critique; using the built-in ultra table/);
  assert.match(log.find((l) => l.includes("balanced.json")), /doesn't parse/);
  assert.match(log.find((l) => l.includes("lite.json")), /missing/);
  for (const level of ROUTER_LEVELS) assert.equal(tables[level], BUILTIN_POLICY[level], level + " fell back");
  writeFileSync(join(dir, "lite.json"), JSON.stringify(good));
  const again = loadPolicies(dir, { log: () => {} });
  assert.equal(again.lite.version, "lite-test", "a valid file is used");
  assert.ok(Object.isFrozen(again.lite.rules[0].when), "loaded tables are frozen");
});

test("a corrupt tier rejects only its level without coercing the value", () => {
  for (const [key, value] of [["parent", "toString"], ["parent", { toString: 1 }], ["rootBelow", "constructor"], ["minRequired", { toString: null }]]) {
    const problems = [];
    const tables = loadPolicies(POLICY_DIR, { log: (line) => problems.push(line), read: (file) => {
      const level = ROUTER_LEVELS.find((l) => file.endsWith(l + ".json"));
      const policy = clone(BUILTIN_POLICY[level]);
      policy.version = "from-file";
      if (level === "ultra") (key === "parent" ? policy : policy.rules[1].when)[key] = value;
      return JSON.stringify(policy);
    } });
    assert.equal(tables.ultra, BUILTIN_POLICY.ultra);
    assert.equal(tables.lite.version, "from-file");
    assert.equal(tables.balanced.version, "from-file");
    assert.equal(problems.length, 1);
    assert.match(problems[0], /ultra\.json/);
    assert.ok(problems[0].includes(key + ":"));
  }
});

// ── Orchestrate ───────────────────────────────────────────────────────────────────────────────

test("rule inputs: verifiable and long rebuilt from scores, or verifiable from the decision model's own answer", () => {
  assert.deepEqual(ruleInputs(LONG_CODE), { verifiable: true, long: true, trivial: false, source: { verifiable: "derived", long: "derived" } });
  assert.equal(ruleInputs(scores({ tools: 0.9, code: 0.2, debugging: 0.6, complexity: 0.2 })).verifiable, true, "debugging counts as checkable");
  assert.equal(ruleInputs(scores({ tools: 0.3, code: 0.9, complexity: 0.9 })).verifiable, false, "no tools, nothing to check");
  const answered = ruleInputs(scores({ tools: 0.9, code: 0.1, complexity: 0.9, verifiable: 0.8 }));
  assert.equal(answered.verifiable, true);
  assert.equal(answered.source.verifiable, "recorded");
  assert.equal(ruleInputs(null).verifiable, false);
});

test("ruleMatches: every input narrows, an empty when matches", () => {
  const ctx = { scores: LONG_CODE, inputs: ruleInputs(LONG_CODE), required: "frontier", parentTier: "balanced" };
  assert.equal(ruleMatches({}, ctx), true);
  assert.equal(ruleMatches({ verifiable: true, long: true }, ctx), true);
  assert.equal(ruleMatches({ trivial: true }, ctx), false);
  assert.equal(ruleMatches({ needsAboveRoot: true }, ctx), true);
  assert.equal(ruleMatches({ needsAboveRoot: true }, { ...ctx, parentTier: "frontier" }), false);
  assert.equal(ruleMatches({ rootBelow: "frontier" }, ctx), true);
  assert.equal(ruleMatches({ rootBelow: "balanced" }, ctx), false);
  assert.equal(ruleMatches({ minRequired: "frontier" }, { ...ctx, required: "balanced" }), false);
  assert.equal(ruleMatches({ min: { complexity: 0.9, hardness: 0.9 } }, ctx), true);
  assert.equal(ruleMatches({ min: { complexity: 0.99 } }, ctx), false);
});

test("first matching rule wins, labeled with its id and the table's version", () => {
  const table = clone(BUILTIN_POLICY.ultra);
  table.version = "ultra-order";
  // Cascade first: on a balanced root, long verifiable work now cascades even when it would clear the Critique bar.
  table.rules = [table.rules[1], table.rules[0], table.rules[2]];
  assert.deepEqual(validatePolicy(table, "ultra"), []);
  const a = orchestrate(LONG_CODE, "ultra", "balanced", { policy: table });
  assert.deepEqual([a.pattern, a.rule, a.policyVersion], ["cascade", "ultra.cascade-below-frontier", "ultra-order"]);
  const b = orchestrate(LONG_CODE, "ultra", "frontier", { policy: table });
  assert.deepEqual([b.pattern, b.rule, b.critics], ["critique", "ultra.critique-verifiable", 2], "a frontier root skips the Cascade rule");
  const none = orchestrate(null, "ultra", "balanced");
  assert.deepEqual([none.pattern, none.reason, none.rule], ["single", "no-scores", "ultra.single"]);
});

test("gate: no tools is Single at every level; short verifiable work is Single; Lite never critiques", () => {
  for (const level of ROUTER_LEVELS) {
    const root = LEVELS[level].parent;
    assert.equal(orchestrate({ ...LONG_CODE, tools: 0 }, level, root).pattern, "single", level + " no tools");
    assert.equal(orchestrate({ ...LONG_CODE, complexity: 0.2, reasoning: 0.2 }, level, root).pattern, "single", level + " short");
    for (const parent of ["fast", "balanced", "frontier"]) assert.notEqual(orchestrate(LONG_CODE, "lite", parent).pattern, "critique");
    for (const rule of LEVELS[level].rules) if (rule.pattern !== "single") assert.ok(rule.when.verifiable && rule.when.long, rule.id);
  }
});

test("Route is pure: eligible models per tier respect capability (a picture gets vision models only)", () => {
  const pool = { enabled: true, pool: [{ provider: "p", model: "text-1", tier: "balanced" }, { provider: "p", model: "see-1", tier: "balanced" }, { provider: "p", model: "big-1", tier: "frontier" }] };
  const catalog = [
    { id: "text-1", provider: "p", name: "Text", available: true, vision: false },
    { id: "see-1", provider: "p", name: "See", available: true, vision: true },
    { id: "big-1", provider: "p", name: "Big", available: true, vision: true },
  ];
  const env = { catalog, providers: { for: (e) => ({ id: e.provider }), isEnabled: () => true }, holds: { heldFor: () => null }, price: { cost: () => 1 } };
  const plain = route(LONG_CODE, "balanced", pool, env, { needs: { images: false } });
  assert.equal(plain.required, "frontier");
  assert.deepEqual(plain.eligible.balanced.map((c) => c.entry.model), ["text-1", "see-1"]);
  const pictured = route(LONG_CODE, "balanced", pool, env, { needs: { images: true } });
  assert.deepEqual(pictured.eligible.balanced.map((c) => c.entry.model), ["see-1"]);
  assert.deepEqual(route(LONG_CODE, "balanced", pool, env, { needs: { images: true } }), pictured, "same input, same answer");
});

test("traces carry rule and policyVersion", () => {
  const t = routerTrace({ level: "ultra", pattern: "single", rule: "ultra.single", policyVersion: "v9", reason: "parent-fits" });
  assert.equal(t.rule, "ultra.single");
  assert.equal(t.policyVersion, "v9");
});

test("a rule can name its root tier and per-role efforts; orchestrate returns them, else the level's", () => {
  const table = clone(BUILTIN_POLICY.balanced);
  table.version = "balanced-root";
  Object.assign(table.rules[0], { root: "frontier", efforts: { review: { high: ["xhigh"] }, parent: { low: ["high"] } } });
  assert.deepEqual(validatePolicy(table, "balanced"), []);
  const hit = orchestrate(LONG_CODE, "balanced", "balanced", { policy: table });
  assert.deepEqual([hit.pattern, hit.root, hit.rootSet, hit.critics], ["critique", "frontier", true, 1]);
  assert.deepEqual(hit.efforts.review, { low: BUILTIN_POLICY.balanced.efforts.review.low, high: ["xhigh"] }, "only the named half changes");
  assert.deepEqual(hit.efforts.parent.low, ["high"]);
  assert.deepEqual(hit.efforts.draft, BUILTIN_POLICY.balanced.efforts.draft, "unnamed roles keep the level's lists");
  assert.equal(effortFor("balanced", { efforts: ["medium", "high", "xhigh"] }, { role: "review", hard: true, efforts: hit.efforts }), "xhigh");
  assert.equal(effortFor("balanced", { efforts: ["medium", "high", "xhigh"] }, { role: "review", hard: true }), "medium", "the level's list without the rule");
  const plain = orchestrate(scores(), "balanced", "balanced", { policy: table });
  assert.deepEqual([plain.pattern, plain.root, plain.rootSet], ["single", "balanced", undefined], "no rule root: the parent stays");
  for (const [change, error] of [
    [(r) => (r.root = "toString"), /rules\[0\]\.root: is fast, balanced or frontier/],
    [(r) => (r.efforts = { judge: { low: ["low"] } }), /rules\[0\]\.efforts\.judge: is not a role/],
    [(r) => (r.efforts = { review: { high: ["turbo"] } }), /rules\[0\]\.efforts\.review\.high\[0\]: "turbo"/],
    [(r) => (r.efforts = { review: {} }), /rules\[0\]\.efforts\.review: is an object with low and\/or high/],
    [(r) => (r.efforts = []), /rules\[0\]\.efforts: is an object of roles/],
  ]) {
    const p = clone(BUILTIN_POLICY.balanced);
    change(p.rules[0]);
    const errors = validatePolicy(p, "balanced");
    assert.ok(errors.some((e) => error.test(e)), String(error) + " in " + JSON.stringify(errors));
  }
});

test("a rule's root and efforts drive a real routed turn: the parent moves tier and workers run at the rule's efforts", (t) => {
  const script = fileURLToPath(new URL("./fixtures/router-rule-root.mjs", import.meta.url));
  const turn = (policyDir) => JSON.parse(execFileSync(process.execPath, [script], { encoding: "utf8", env: { ...process.env, ...(policyDir && { BOTKINS_ROUTER_POLICY_DIR: policyDir }) }, timeout: 120_000 }));
  // Shipped tables: Balanced critiques this on its balanced root, at the level's efforts.
  const shipped = turn();
  assert.equal(shipped.trace.rule, "balanced.critique-multi-file");
  assert.equal(shipped.trace.parent.model, "mid-1");
  assert.notEqual(shipped.trace.boundary, "rule-root");
  assert.equal(shipped.workers.find((w) => w.role === "critic").effort, BUILTIN_POLICY.balanced.efforts.review.high[0], "critics run at the level's review effort");
  // The same rule naming a frontier root, a parent effort and a review effort.
  const dir = mkdtempSync(join(tmpdir(), "router-rule-root-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const level of ROUTER_LEVELS) {
    const table = clone(BUILTIN_POLICY[level]);
    table.version = level + "-rule-root";
    if (level === "balanced") Object.assign(table.rules[0], { root: "frontier", efforts: { parent: { high: ["xhigh", "high"] }, review: { high: ["xhigh"] } } });
    writeFileSync(join(dir, level + ".json"), JSON.stringify(table));
  }
  const ruled = turn(dir);
  assert.deepEqual([ruled.trace.rule, ruled.trace.policyVersion, ruled.trace.pattern], ["balanced.critique-multi-file", "balanced-rule-root", "critique"]);
  assert.equal(ruled.trace.boundary, "rule-root");
  assert.deepEqual([ruled.trace.parent.model, ruled.trace.parent.reasoningEffort], ["big-1", "xhigh"], "the parent runs on the rule's root at the rule's effort");
  assert.equal(ruled.parentSent.model, "big-1");
  assert.equal(ruled.workers.find((w) => w.role === "critic").effort, "xhigh", "the critic runs at the rule's effort");
});

// ── Critics from the rule ─────────────────────────────────────────────────────────────────────

function critiqueRig(poolModels) {
  const pool = { enabled: true, pool: poolModels };
  const catalog = poolModels.map((e) => ({ id: e.model, provider: e.provider, name: e.model, available: true, vision: true }));
  const env = { catalog, providers: { for: (e) => ({ id: e.provider }), byId: new Map(poolModels.map((e) => [e.provider, { id: e.provider }])), isEnabled: () => true }, holds: { heldFor: () => null }, price: { cost: () => 1 } };
  const router = new Router({ state: { settings: { router: pool } }, scrubOutput: (s) => s });
  const ran = [];
  const run1 = async (c, _body, role) => (ran.push([c.entry.model, role]), role === "review" ? "No problems." : "draft text");
  run1.live = () => true;
  run1.run = {};
  const record = () => ({ workers: [], spend: { input: 0, output: 0 }, pattern: "single" });
  return { router, pool, env, ran, run1, record };
}

test("Critique asks reviewers() for the rule's critics: Balanced with 1 critic does not fall back", async () => {
  const r = critiqueRig([{ provider: "a", model: "big-1", tier: "frontier" }, { provider: "b", model: "rev-1", tier: "reviewer" }]);
  const rec = r.record();
  const out = await r.router.critique(r.pool, r.env, { chosen: { pattern: "critique", required: "frontier", critics: 1 }, ctx: "x", run1: r.run1, record: rec });
  assert.equal(out, "draft text");
  assert.equal(rec.pattern, "critique");
  assert.equal(rec.fallback, undefined);
  assert.deepEqual(r.ran.filter(([, role]) => role === "review").length, 1);
  // With too few reviewers, Critique returns control to the fallback policy.
  const rec2 = r.record();
  assert.equal(await r.router.critique(r.pool, r.env, { chosen: { pattern: "critique", required: "frontier", critics: 2 }, ctx: "x", run1: r.run1, record: rec2 }), null);
  assert.equal(rec2.fallback, "too-few-reviewers");
});

test("too few reviewers: only a matching Cascade rule or explicit dispatch starts another worker", async () => {
  for (const [level, parentTier, forced, expectWorker] of [
    ["ultra", "frontier", false, false], ["balanced", "frontier", false, false],
    ["ultra", "balanced", false, true], ["ultra", "frontier", true, true],
  ]) {
    const r = critiqueRig([{ provider: "a", model: "big-1", tier: "frontier" }]);
    const chosen = orchestrate(LONG_CODE, level, parentTier);
    assert.equal(chosen.pattern, "critique");
    if (forced) chosen.reason = "dispatch-pattern";
    const record = r.record();
    const roles = [];
    r.router.work = async (_chat, _bot, _run, _task, spec) => (roles.push(spec.role), "fallback draft");
    const result = await r.router.runPattern({}, {}, {}, {}, { router: r.pool, env: r.env, chosen, ctx: "x", prompt: "x", level, parentTier, scores: LONG_CODE, record, live: () => true });
    assert.equal(record.fallback, "too-few-reviewers");
    assert.equal(record.pattern, expectWorker ? "cascade" : "single");
    assert.deepEqual(roles, expectWorker ? ["draft"] : []);
    assert.equal(result, expectWorker ? "fallback draft" : null);
  }
});

// ── Replay ────────────────────────────────────────────────────────────────────────────────────

const FIXTURE = fileURLToPath(new URL("./fixtures/router-replay-runs.json", import.meta.url));

test("--json includes each scored run's rule and input provenance", () => {
  const cli = fileURLToPath(new URL("./router-replay.mjs", import.meta.url));
  const output = JSON.parse(execFileSync(process.execPath, [cli, "--fixture", FIXTURE, "--json"], { encoding: "utf8" }));
  assert.deepEqual(output.runs, replay(loadFixture(FIXTURE).runs, policyFrom("shipped")).results);
  assert.equal(output.runs.length, output.scored);
  assert.ok(output.runs.every((r) => r.rule && r.inputs.source.verifiable && r.inputs.source.long));
});

test("replay on a fixture: counts skipped runs, scores both policies on the same runs, and is deterministic", () => {
  const { runs } = loadFixture(FIXTURE);
  const legacy = summarize(replay(runs, legacyPolicy()));
  const shipped = summarize(replay(runs, policyFrom("shipped")));
  assert.equal(legacy.loaded, 5);
  assert.equal(legacy.scored, 3);
  assert.deepEqual(legacy.skipped, { "no-scores": 1, "no-usage": 1 }, "unscorable runs are reported, never Single");
  assert.equal(shipped.scored, legacy.scored, "both policies score the same runs");
  // r2 is a chat-style Critique (tools but little code): the gate makes it Single; r3 is long, verifiable work.
  assert.equal(legacy.overall.critique, 66.7);
  assert.equal(shipped.overall.critique, 33.3);
  assert.equal(shipped.overall.workflow, 33.3);
  assert.ok(shipped.overall.costUsd < legacy.overall.costUsd);
  // r2 replayed as Single keeps only its parent: $0.50, and its wall time less the 500 s its workers ran.
  const r2 = replay(runs, policyFrom("shipped")).results.find((r) => r.id === "r2");
  assert.deepEqual([r2.pattern, r2.rule, r2.cost, r2.wall], ["single", "ultra.single", 0.5, 71]);
  assert.equal(r2.inputs.source.verifiable, "derived");
  assert.deepEqual(summarize(replay(runs, policyFrom("shipped"))), shipped, "same input, same output");
});
