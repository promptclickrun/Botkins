// Orchestration rules ("orchestration-rules-v1"): the owner's lasting guidance for the model and
// thinking that delegated work (subagents, teammates, tasks, pipeline stages) runs on. The words,
// checks and edits the computer's Settings, the phone and the command line share
// (src/shared/orchestrationRules.ts). The host resolves them; nothing here decides a dispatch.
import test from "node:test";
import assert from "node:assert/strict";

const rules = await import("../src/shared/orchestrationRules.ts");
const { cleanRule, effortOptions, previewLine, removeRule, ruleProblem, ruleSummary, rulesProblem, upsertRule, ORCHESTRATION_RULES_CAP, MAX_RULES } = rules;

const CATALOG = [
  { id: "gpt-6-astra", name: "GPT-6 Astra", provider: "codex", providerName: "ChatGPT", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" },
  { id: "gpt-6-astra-mini", name: "GPT-6 Astra Mini", provider: "codex", providerName: "ChatGPT", efforts: ["low", "medium", "high"] },
  { id: "claude-opus-5-5", name: "Opus 5.5", provider: "claude", providerName: "Claude", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "auto-model", name: "Auto", provider: "copilot", providerName: "GitHub Copilot", efforts: [] },
];
const names = { models: CATALOG, bots: [{ id: "glory", name: "Glory" }] };

// The example from the request, used only as test data: delegated Astra on High by default, Extra high
// allowed for harder jobs, never Max; Opus 5.5 on High.
const astra = { id: "r_astra", provider: "codex", family: "gpt-6-astra", defaultEffort: "high", allowedEfforts: ["high", "xhigh"] };
const opus = { id: "r_opus", provider: "claude", model: "claude-opus-5-5", defaultEffort: "high" };

test("the capability name is stable", () => {
  assert.equal(ORCHESTRATION_RULES_CAP, "orchestration-rules-v1");
});

test('incomplete exact/family selectors never broaden a rule, and stage rules remain distinguishable', () => {
  assert.match(rules.editorProblem('model', { id: 'a', defaultEffort: 'high' }), /model/);
  assert.match(rules.editorProblem('family', { id: 'a', allowedEfforts: ['high'] }), /family/);
  assert.match(rules.ruleScope({ id: 'stage', role: 'pipeline', workType: 'build' }, names), /build/);
  const rows = [
    { ...CATALOG[0], id: 'novaX' }, { ...CATALOG[0], id: 'code', resolvedModel: 'nova-3' },
    { ...CATALOG[0], id: 'nova-1', available: false }, { ...CATALOG[0], id: 'nova-4', provider: 'botkins-router' },
  ];
  assert.deepEqual(rules.matchedModels({ family: 'nova' }, rows).map(r => r.id), ['code']);
  assert.deepEqual(rules.matchedModels({ model: 'nova-3' }, rows).map(r => r.id), ['code']);
  assert.deepEqual(rules.matchedModels({ family: 'nova', preferredModel: 'codex/nova-1' }, rows), []);
});

test("a rule needs one preference and valid identifiers", () => {
  assert.equal(ruleProblem(astra), null);
  assert.equal(ruleProblem(opus), null);
  assert.match(ruleProblem({ id: "r1", provider: "codex" }), /preferred model, a default thinking level or allowed levels/);
  assert.match(ruleProblem({ id: "r1", model: "a", family: "b", defaultEffort: "high" }), /model or a family/);
  assert.match(ruleProblem({ id: "r1", provider: "has space", defaultEffort: "high" }), /Provider/);
  assert.match(ruleProblem({ id: "r1", model: "x".repeat(161), defaultEffort: "high" }), /Model/);
  assert.match(ruleProblem({ id: "r1", role: "boss", defaultEffort: "high" }), /kind of work/);
  assert.match(ruleProblem({ id: "r1", preferredModel: "no-slash", defaultEffort: "high" }), /provider\/model/);
  assert.match(ruleProblem({ id: "r1", allowedEfforts: Array.from({ length: 33 }, (_, i) => "e" + i) }), /32/);
  assert.match(ruleProblem({ id: "r1", defaultEffort: "max", allowedEfforts: ["high", "xhigh"] }), /default thinking level must be one of the allowed/i);
  assert.match(ruleProblem({ id: "", defaultEffort: "high" }), /id/);
  // The computer's identifier rule (desktop/orchestration.mjs): ASCII letters, digits and _./:@+~-; a level is at most 20.
  assert.equal(ruleProblem({ id: "r1", provider: "open_router", model: "org/model:v1@2+x~y", defaultEffort: "high" }), null);
  assert.match(ruleProblem({ id: "r1", provider: "codex!", defaultEffort: "high" }), /Provider/);
  assert.match(ruleProblem({ id: "r1", model: "modèle", defaultEffort: "high" }), /Model/);
  assert.match(ruleProblem({ id: "r1", defaultEffort: "x".repeat(21) }), /20/);
  assert.match(ruleProblem({ id: "r1", allowedEfforts: ["high", "y".repeat(21)] }), /20/);
});

test("a list holds at most 64 rules with unique ids", () => {
  assert.equal(rulesProblem([astra, opus]), null);
  assert.match(rulesProblem([astra, { ...opus, id: "r_astra" }]), /same id/);
  assert.match(rulesProblem(Array.from({ length: MAX_RULES + 1 }, (_, i) => ({ id: "r" + i, defaultEffort: "high" }))), /64/);
});

test("cleanRule omits unconstrained fields and keeps enabled only when off", () => {
  assert.deepEqual(cleanRule({ id: "r1", provider: " codex ", model: "", family: "gpt-6-astra", role: "", workType: "  ", botId: undefined, preferredModel: "", defaultEffort: "high", allowedEfforts: ["xhigh", "high", "high", ""], enabled: true }),
    { id: "r1", provider: "codex", family: "gpt-6-astra", defaultEffort: "high", allowedEfforts: ["xhigh", "high"] });
  assert.deepEqual(cleanRule({ id: "r2", defaultEffort: "low", enabled: false }), { id: "r2", enabled: false, defaultEffort: "low" });
});

test("upsert replaces by id, drops the old stamp on an edit and keeps it on untouched rules", () => {
  const saved = [{ ...astra, by: { kind: "bot", id: "glory", name: "Glory" }, updatedAt: 5 }, { ...opus, by: { kind: "person", id: "owner" }, updatedAt: 7 }];
  const next = upsertRule(saved, { ...opus, defaultEffort: "xhigh" });
  assert.deepEqual(next[0], saved[0]);
  assert.deepEqual(next[1], { ...opus, defaultEffort: "xhigh" });
  const added = upsertRule(saved, { id: "r_new", role: "review", defaultEffort: "low" });
  assert.equal(added.length, 3);
  assert.equal(added[2].id, "r_new");
  assert.deepEqual(removeRule(saved, "r_astra").map((r) => r.id), ["r_opus"]);
});

test("thinking choices come from the catalog for the preferred model, else the matched models", () => {
  assert.deepEqual(effortOptions({ preferredModel: "claude/claude-opus-5-5" }, CATALOG), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(effortOptions({ provider: "codex", model: "gpt-6-astra-mini" }, CATALOG), ["low", "medium", "high"]);
  // A family covers every model id that starts with it at a separator boundary, case-insensitive.
  assert.deepEqual(effortOptions({ provider: "codex", family: "GPT-6-Astra" }, CATALOG), ["low", "medium", "high", "xhigh", "max"]);
  // A provider-managed model offers no levels.
  assert.deepEqual(effortOptions({ provider: "copilot", model: "auto-model" }, CATALOG), []);
  // Nothing matched: every level any model offers, lowest first.
  assert.deepEqual(effortOptions({}, CATALOG), ["low", "medium", "high", "xhigh", "max"]);
});

test("a rule reads as a sentence", () => {
  assert.equal(ruleSummary(astra, names), "ChatGPT GPT-6 Astra family · High by default · Allows High, Extra high");
  assert.equal(ruleSummary(opus, names), "Claude Opus 5.5 · High by default");
  assert.equal(ruleSummary({ id: "r3", role: "subagent", botId: "glory", preferredModel: "claude/claude-opus-5-5" }, names), "Subagents for Glory · Use Claude Opus 5.5");
  assert.equal(ruleSummary({ id: "r4", workType: "review", defaultEffort: "low", enabled: false }, names), "Stage review · Low by default · Off");
});

test("the preview says what a dispatch would run on and why", () => {
  assert.equal(previewLine({ provider: "codex", model: "gpt-6-astra", effort: "high", matched: ["r_astra"] }, names), "Runs on ChatGPT GPT-6 Astra · High · 1 rule applies");
  assert.equal(previewLine({ provider: "codex", model: "gpt-6-astra", effort: "high", matched: ["r_astra"], fallback: "Max isn't allowed here" }, names), "Runs on ChatGPT GPT-6 Astra · High · 1 rule applies · Max isn't allowed here");
  assert.equal(previewLine({ matched: [] }, names), "No rule applies: it follows the usual model defaults");
});
