// Scoring a turn and planning it (levels, rules, effort, the price of a switch), and picking pool models:
// candidates, reviewers, critics from other vendors, the sticky parent and the model a router choice stands for.
import {
  LEVELS, ROUTER_QUESTIONS, candidates, crossFamilyCritics, effortFor, expectedGain, fallbackChoice, forcedCritics, hardness, isHardTurn, orchestrate, pick, requiredTier, reviewers, route, routerContextWindow,
  routerState, ruleInputs, ruleMatches, rolesEfforts, scoresOf, selectionOf, stickyBreak, switchCost, switchPays,
} from "../../../../../desktop/desktop/router.mjs";
import { turnNeeds } from "../../../../../desktop/desktop/providers/failover.mjs";
import { brief, play } from "./run.mjs";

const call = (name, ...args) => ({ call: name, args });

// What the host says of providers, holds and health, from a description.
const envOf = (d) => {
  const providers = d.providers ?? {};
  const get = (id) => (providers[id] ? { id, ...providers[id] } : undefined);
  return {
    catalog: d.catalog,
    providers: { for: (entry) => get(entry.provider), byId: new Map(Object.keys(providers).map((id) => [id, get(id)])), isEnabled: (p) => p.enabled !== false },
    holds: { heldFor: ({ provider, model }) => (d.held ?? []).includes(provider + "/" + model) },
    health: { unhealthy: ({ provider, model }) => (d.unhealthy ?? []).includes(provider + "/" + model), stats: ({ provider, model }) => ({ rate: (d.rates ?? {})[provider + "/" + model] ?? 0 }) },
    skipped: new Map(),
  };
};
const needsOf = (n) => (n == null ? undefined : n);
// A candidate as the test compares it: the entry, the catalog row and the provider by name, and what ranks it.
const shown = (list) => list.map((c) => ({ entry: c.entry, offered: c.offered.provider + "/" + c.offered.id, provider: c.provider.id, billing: c.billing, price: c.price, order: c.order, ...(c.tier && { tier: c.tier }), ...(c.family && { family: c.family }) }));

// The sum of a text over its UTF-16 units (djb2), the same on both sides.
const sum = (text) => {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((Math.imul(h, 33) ^ text.charCodeAt(i)) >>> 0);
  return h.toString(16);
};

const table = {
  state: (input) => brief(routerState(input)),
  questions: () => ROUTER_QUESTIONS,
  scores: (answers) => scoresOf(answers),
  hardness: (scores) => hardness(scores),
  required: (scores, level, policy) => requiredTier(scores, level, policy),
  hard: (scores) => isHardTurn(scores),
  inputs: (scores) => ruleInputs(scores),
  matches: (when, ctx) => ruleMatches(when, ctx),
  efforts: (policy, rule) => rolesEfforts(policy, rule),
  // The effort lists of a plan are long: they are checked by their sum (`efforts` checks the lists themselves).
  orchestrate: (scores, level, parent, options) => {
    const plan = orchestrate(scores, level, parent, options);
    return { ...plan, efforts: sum(JSON.stringify(plan.efforts)) };
  },
  forced: (level) => forcedCritics(level),
  effort: (level, offered, options) => effortFor(level, offered, options),
  cost: (current, next, tokens) => switchCost(current, next, tokens),
  gain: (gap, policy, rule) => expectedGain(gap, policy, rule),
  pays: (input) => switchPays(input),
  candidates: (d) => shown(candidates(d.router, d.tier, envOf(d), { needs: needsOf(d.needs), exclude: d.exclude ?? [], minContext: d.minContext ?? 0 })),
  skipped: (d) => {
    const env = envOf(d);
    candidates(d.router, d.tier, env, {});
    return [...env.skipped];
  },
  route: (d) => {
    const out = route(d.scores, d.level, d.router, envOf(d), { needs: needsOf(d.needs), minContext: d.minContext ?? 0, exclude: d.exclude ?? [] });
    return { required: out.required, eligible: Object.fromEntries(Object.entries(out.eligible).map(([tier, list]) => [tier, list.map((c) => c.entry)])) };
  },
  world: (d) => d,
  pick: (d) => {
    const found = pick(d.router, d.tier, envOf(d), { needs: needsOf(d.needs), exclude: d.exclude ?? [], minContext: d.minContext ?? 0 });
    return found ? shown([found])[0] : null;
  },
  reviewers: (d) => {
    const env = envOf(d);
    const drafter = d.drafter ? pick(d.router, d.drafter, env, {}) : undefined;
    return shown(reviewers(d.router, env, { drafter, count: d.count, needs: needsOf(d.needs) }));
  },
  critics: (d) => {
    const env = envOf(d);
    const root = d.root ? pick(d.router, d.root, env, {}) : undefined;
    return shown(crossFamilyCritics(d.router, env, { root, count: d.count, needs: needsOf(d.needs) }));
  },
  rootFamily: (d) => {
    // A root named by its pool entry alone (no catalog row).
    return shown(crossFamilyCritics(d.router, envOf(d), { root: d.entry, count: d.count }));
  },
  sticky: (d) => stickyBreak(d.chat, d.level, d.router, envOf(d), needsOf(d.needs), { minContext: d.minContext ?? 0 }),
  fallback: (d) => {
    const env = envOf(d);
    return fallbackChoice(d.router, d.level, { chat: d.chat, ...(d.seams && { providers: env.providers, holds: env.holds, health: env.health }) });
  },
  window: (d) => routerContextWindow(d.router, d.catalog) ?? null,
  selection: (d) => selectionOf(pick(d.router, d.tier, envOf(d), {}), d.effort),
};

// A catalog and a pool to pick from.
const row = (provider, id, more = {}) => ({ provider, id, name: id, available: true, tools: true, vision: true, efforts: ["low", "medium", "high"], contextWindow: 200000, ...more });
const catalog = [
  row("anthropic", "claude-opus-5"), row("anthropic", "claude-sonnet-5"), row("anthropic", "claude-haiku-5", { efforts: [] }), row("openai", "gpt-5.2"), row("openai", "gpt-5-mini", { contextWindow: 32000 }),
  row("openrouter", "google/gemini-2.5-pro", { vision: false }), row("openrouter", "meta/llama-4-scout", { tools: false, contextWindow: 8000 }), row("openrouter", "qwen3-coder"), row("codex", "gpt-5.2-codex", { source: "app" }),
  row("local", "tiny", { available: false }), row("openrouter", "decision-1", { api: "decisions" }),
];
const pool = [
  { provider: "anthropic", model: "claude-opus-5", tier: "frontier", roles: ["frontier", "reviewer"] }, { provider: "anthropic", model: "claude-sonnet-5", tier: "balanced" },
  { provider: "anthropic", model: "claude-haiku-5", tier: "fast" }, { provider: "openai", model: "gpt-5.2", tier: "frontier" }, { provider: "openai", model: "gpt-5-mini", tier: "fast", roles: ["fast", "reviewer"] },
  { provider: "openrouter", model: "google/gemini-2.5-pro", tier: "balanced", roles: ["balanced", "frontier", "reviewer"] }, { provider: "openrouter", model: "meta/llama-4-scout", tier: "fast" }, { provider: "openrouter", model: "qwen3-coder", tier: "balanced" },
  { provider: "codex", model: "gpt-5.2-codex", tier: "frontier", source: "app" }, { provider: "local", model: "tiny", tier: "fast" }, { provider: "gone", model: "missing", tier: "balanced" },
];
const providers = { anthropic: { capabilities: {} }, openai: { capabilities: { files: false } }, openrouter: { capabilities: { mcp: false } }, codex: {}, local: {}, off: {} };
const base = { catalog, providers, router: { enabled: true, pool, preferPlan: false } };
const world = (more = {}) => ({ $world: more });

export async function steps() {
  const s = [{ call: "world", id: "world", args: [base] }];
  const answers = (more = {}) => ({
    tier: { choice: "frontier", probabilities: { fast: 0.05, balanced: 0.2, frontier: 0.75 } },
    domain: { choice: "architecture", probabilities: { frontend: 0.1, architecture: 0.6, debug_review: 0.2, general: 0.1 } },
    reasoning: { p: 0.62 }, code: { p: 0.31 }, debugging: { p: 0.08 }, tools: { p: 0.7 }, complexity: { p: 0.4 }, verifiable: { p: 0.55 }, scopeShift: { p: 0.2 }, ...more,
  });
  for (const a of [answers(), {}, null, undefined, answers({ verifiable: undefined, scopeShift: undefined }), answers({ domain: { choice: "weird", probabilities: {} } }), answers({ domain: undefined, tier: undefined }),
    answers({ reasoning: { p: "0.1234567" }, code: { p: NaN }, debugging: { p: -3 }, tools: {}, complexity: { p: 1.0005 } }), answers({ tier: { choice: "fast", probabilities: { fast: 0.9996 } } }), answers({ verifiable: null })]) s.push(call("scores", a));
  s.push(call("questions"));
  const long = { $repeat: ["word ", 2000] };
  s.push(call("state", { level: "lite", message: "hi" }), call("state", { level: "ultra", message: long, project: { $repeat: ["P", 200] }, attachments: 3, recent: [1, 2, 3, 4, 5, 6].map((n) => ({ from: { $repeat: ["User", 20] }, text: { $repeat: ["x", 100 * n] } })) }),
    call("state", { level: "balanced", message: "", recent: [], attachments: 0 }), call("state", { level: "balanced", message: { $repeat: ["é", 5000] }, project: "" }));
  const scoreSets = [
    undefined, null, {}, { tier: "fast", tierP: { fast: 0.9 }, code: 0.1, debugging: 0.1, reasoning: 0.1 }, { tier: "fast", tierP: { fast: 0.5 }, code: 0.19, debugging: 0.19, reasoning: 0.39 }, { tier: "frontier", tierP: { frontier: 0.8 }, reasoning: 0.7 },
    { tierP: { frontier: 0.36, balanced: 0.2 }, reasoning: 0.95, complexity: 0.2 }, { tierP: { frontier: 0.3 }, complexity: 0.95 }, { tierP: {}, code: 0.5, debugging: 0.2, reasoning: 0.45, complexity: 0.41, tools: 0.6 },
    { tierP: { balanced: 0.3 }, code: 0.2 }, { tierP: { frontier: 0.1, balanced: 0.2 }, hardness: 1, complexity: 0.5, reasoning: 0.3 }, { tierP: { frontier: 0.9 }, code: 0.9, debugging: 0.9, reasoning: 0.9, complexity: 0.9, tools: 0.9, verifiable: 0.8 },
    { tierP: { balanced: 0.5 }, complexity: 0.9, tools: 0.8, code: 0.2, verifiable: 0.2 }, { tierP: {}, tools: 0.6, complexity: 0.6, code: 0.6, debugging: 0.1, reasoning: 0.1 }, { tierP: {}, code: 0.46, reasoning: 0.4 }, { tierP: {}, reasoning: 0.86 },
    { tierP: {}, reasoning: 0.76, tools: 0.1 }, { tierP: { balanced: 0.46 } }, { tierP: { balanced: 0.25 }, tools: 0.4 }, { tierP: { balanced: 0.2, frontier: 0.2 }, complexity: 0.5, tools: 0.5, code: 0.5, verifiable: 0.5 },
  ];
  for (const sc of scoreSets) {
    s.push(call("hardness", sc), call("hard", sc), call("inputs", sc));
    for (const level of ["lite", "balanced", "ultra"]) {
      s.push(call("required", sc, level));
      for (const parent of [3, 6, 11, 12].some((i) => scoreSets[i] === sc) ? ["fast", "balanced", "frontier"] : ["balanced"]) s.push(call("orchestrate", sc, level, parent, {}));
    }
  }
  s.push(call("required", {}, "nope"), call("required", { tierP: { frontier: 1 } }, "ultra", { frontierAt: 2, balancedAt: 2, hardFrontierAt: 2, hardBalancedAt: 2, parent: "balanced" }), call("required", null, "lite", { parent: "frontier" }));
  for (const level of ["lite", "balanced", "ultra"]) for (const depth of [0, 1, 2, 3, 8, 9]) s.push(call("orchestrate", scoreSets[11], level, "fast", { depth }), call("orchestrate", scoreSets[6], level, "frontier", { depth }));
  s.push(call("orchestrate", scoreSets[11], "none", "fast", {}), call("orchestrate", scoreSets[11], "ultra", "huge", {}), call("orchestrate", scoreSets[11], "ultra", undefined, undefined));
  const rules = LEVELS.ultra.rules;
  for (const rule of rules) for (const sc of [scoreSets[11], scoreSets[12]]) {
    const inputs = ruleInputs(sc);
    for (const required of ["fast", "frontier"]) s.push(call("matches", rule.when, { scores: sc, inputs, required, parentTier: "balanced" }));
  }
  const whens = [undefined, null, {}, { verifiable: true }, { long: false }, { trivial: true }, { needsAboveRoot: true }, { needsAboveRoot: false }, { rootBelow: "frontier" }, { rootBelow: "fast" }, { minRequired: "frontier" }, { minRequired: "fast" }, { min: { hardness: 0.5 } }, { min: { tools: 0.5, code: 0.9 } }, { min: { nothing: 0 } }];
  for (const when of whens) for (const parentTier of ["fast", "frontier", "other"]) s.push(call("matches", when, { scores: scoreSets[11], inputs: ruleInputs(scoreSets[11]), required: "balanced", parentTier }));
  for (const level of ["lite", "balanced", "ultra"]) {
    s.push(call("forced", level));
    for (const rule of [undefined, {}, { efforts: { parent: { low: ["minimal"] } } }, { efforts: { child: { high: ["max"] }, review: {} } }]) s.push(call("efforts", { $base: level }, rule));
  }
  s.push(call("forced", "other"), call("forced", undefined));
  const offered = [{ efforts: ["low", "medium", "high"] }, { efforts: ["minimal", "xhigh"] }, { efforts: [] }, {}, null, { efforts: "high" }];
  for (const o of offered) for (const level of ["lite", "ultra"]) for (const hard of [false, true]) for (const role of ["parent", "escalate", "review", "other"]) s.push(call("effort", level, o, { hard, role }));
  s.push(call("effort", "balanced", offered[0], undefined), call("effort", "balanced", offered[0], { efforts: { parent: { low: ["high"], high: ["medium"] } }, hard: true }), call("effort", "balanced", offered[0], { efforts: { parent: { low: ["zzz"] } } }));
  // What a switch costs and gains, with prices the shipped list knows and prices it doesn't.
  const opus = { provider: "anthropic", model: "claude-opus-5" }, sonnet = { provider: "anthropic", model: "claude-sonnet-5" }, unknown = { provider: "x", model: "mystery" }, local = { provider: "local", model: "tiny" };
  for (const [a, b] of [[sonnet, opus], [opus, sonnet], [unknown, opus], [sonnet, unknown], [local, opus], [opus, opus], [null, opus], [sonnet, null]]) {
    for (const tokens of [0, 5000, 150000, undefined, "x"]) s.push(call("cost", a, b, tokens));
  }
  for (const level of ["lite", "balanced", "ultra"]) for (const gap of [0, 1, 2, -1, 0.5]) {
    for (const rule of [undefined, {}, { switchGainUsd: 0.3 }, { switchGainUsd: "x" }, { switchGainUsd: 0 }]) s.push(call("gain", gap, { $base: level }, rule));
    if (gap < 0 || gap === 0.5) continue;
    for (const [a, b] of [[sonnet, opus], [unknown, opus]]) s.push(call("pays", { gap, current: a, next: b, contextTokens: 40000, table: { $base: level }, rule: { switchGainUsd: 0.01 } }));
  }
  s.push(call("pays", { gap: 2, current: unknown, next: unknown, contextTokens: 0, table: { $base: "ultra" } }), call("pays", { gap: 2, current: opus, next: sonnet, contextTokens: 2e6, table: { keep: { switchGainUsd: 0, unpricedContext: 10 } } }));
  // Pool models: who can run a tier, ranked, and who is left out and why.
  const needsList = [undefined, { tools: true, files: true }, { files: true, images: true }, { mcpServers: ["gh"], files: true }, { browser: true, files: false }, { computer: true }, turnNeeds({ images: true, tools: ["browser_open"], mcpServers: ["gh", "gh"] })];
  for (const tier of ["fast", "balanced", "frontier", "reviewer", "nothing"]) {
    for (const needs of tier === "nothing" ? needsList.slice(0, 1) : needsList) s.push(call("candidates", world({ tier, needs })));
    s.push(call("candidates", world({ tier, minContext: 100000 })), call("candidates", world({ tier, router: { pool, preferPlan: true } })), call("candidates", world({ tier, exclude: [pool[0], pool[3]] })));
    s.push(call("candidates", world({ tier, held: ["anthropic/claude-opus-5", "openai/gpt-5.2"], unhealthy: ["openrouter/qwen3-coder"] })), call("skipped", world({ tier, held: ["anthropic/claude-opus-5", "openai/gpt-5.2"], unhealthy: ["openrouter/qwen3-coder"] })));
    s.push(call("candidates", world({ tier, providers: { ...providers, openai: { enabled: false }, anthropic: { enabled: false } } })), call("candidates", world({ tier, router: null })), call("candidates", world({ tier, router: { pool: [] } })));
  }
  s.push(call("candidates", world({ tier: "frontier", catalog: catalog.map((r) => ({ ...r, source: undefined, contextWindow: undefined, meter: { limit: 50000 } })) })));
  for (const scores of [undefined, scoreSets[5], scoreSets[11], scoreSets[3]]) for (const level of ["lite", "ultra"]) s.push(call("route", world({ scores, level })), call("route", world({ scores, level, needs: { images: true, files: true }, minContext: 100000, exclude: [pool[1]] })));
  for (const tier of ["fast", "balanced", "frontier", "reviewer", "other"]) {
    for (const needs of needsList.slice(0, 3)) s.push(call("pick", world({ tier, needs })));
    s.push(call("pick", world({ tier, held: ["anthropic/claude-opus-5", "anthropic/claude-sonnet-5", "anthropic/claude-haiku-5", "openai/gpt-5.2", "openai/gpt-5-mini"] })), call("pick", world({ tier, router: { pool: [] } })), call("pick", world({ tier, exclude: [pool[0]], minContext: 150000 })));
  }
  for (const drafter of [undefined, "fast", "balanced", "frontier"]) for (const count of [0, 1, 2, 5, undefined]) s.push(call("reviewers", world({ drafter, count })));
  s.push(call("reviewers", world({ drafter: "frontier", count: 3, needs: { images: true, files: true } })), call("reviewers", world({ drafter: "balanced", count: 3, held: ["openai/gpt-5.2"] })), call("reviewers", world({ count: 2, router: { pool: pool.slice(0, 2) } })));
  for (const root of [undefined, "fast", "balanced", "frontier"]) for (const count of [1, 2, 3, 6]) s.push(call("critics", world({ root, count })));
  s.push(call("critics", world({ root: "frontier", count: 2, needs: { images: true, files: true } })), call("rootFamily", world({ entry: { provider: "anthropic", model: "claude-opus-5" }, count: 2 })), call("rootFamily", world({ entry: { provider: "x", model: "" }, count: 2 })), call("rootFamily", world({ entry: null, count: 1 })));
  // The sticky parent and the model a router choice stands for.
  const sticky = (more = {}) => ({ router: { choice: { provider: "anthropic", model: "claude-sonnet-5" }, level: "balanced", boundary: 0, ...more } });
  const chats = [undefined, {}, { router: {} }, sticky(), sticky({ level: "lite" }), sticky({ boundary: 3 }), { ...sticky(), compacted: { through: 3 } }, { ...sticky({ boundary: 3 }), compacted: { through: 3 } }, { ...sticky(), restartSession: true },
    sticky({ choice: { provider: "anthropic", model: "gone" } }), sticky({ choice: { provider: "gone", model: "missing" } }), sticky({ choice: { provider: "local", model: "tiny" } }), sticky({ choice: { provider: "openrouter", model: "meta/llama-4-scout" } }),
    sticky({ choice: { provider: "openrouter", model: "google/gemini-2.5-pro" } }), sticky({ choice: { provider: "openai", model: "gpt-5-mini" } })];
  for (const chat of chats) {
    s.push(call("sticky", world({ chat, level: "balanced" })), call("sticky", world({ chat, level: "balanced", needs: { tools: true, files: true, images: true } })), call("sticky", world({ chat, level: "balanced", minContext: 100000 })));
  }
  s.push(call("sticky", world({ chat: sticky(), level: "balanced", held: ["anthropic/claude-sonnet-5"] })), call("sticky", world({ chat: sticky(), level: "balanced", unhealthy: ["anthropic/claude-sonnet-5"] })),
    call("sticky", world({ chat: sticky(), level: "balanced", providers: { ...providers, anthropic: { enabled: false } } })), call("sticky", world({ chat: sticky(), level: "balanced", catalog: [] })), call("sticky", world({ chat: sticky(), level: "balanced", providers: {}, needs: { mcpServers: ["gh"], files: true } })));
  for (const level of ["lite", "balanced", "ultra", "weird"]) {
    for (const chat of [undefined, sticky(), sticky({ level })]) {
      s.push(call("fallback", world({ level, chat })), call("fallback", world({ level, chat, seams: true })), call("fallback", world({ level, chat, seams: true, held: ["anthropic/claude-sonnet-5", "anthropic/claude-haiku-5", "openai/gpt-5-mini"] })));
    }
    s.push(call("fallback", world({ level, seams: true, unhealthy: pool.map((e) => e.provider + "/" + e.model), rates: { "openai/gpt-5.2": 0.2, "openai/gpt-5-mini": 0.1 } })), call("fallback", world({ level, router: { pool: [] }, seams: true })), call("fallback", world({ level, seams: true, providers: {} })));
  }
  s.push(call("window", world()), call("window", world({ router: { pool: [] } })), call("window", world({ router: null })), call("window", world({ catalog: [] })), call("window", world({ router: { pool: [pool[8]] } })),
    call("window", world({ router: { pool: [{ provider: "codex", model: "gpt-5.2-codex", source: "other" }] } })));
  for (const effort of [undefined, "", "high"]) for (const tier of ["frontier", "balanced"]) s.push(call("selection", world({ tier, effort })));
  s.push(call("selection", world({ tier: "frontier", effort: "low", router: { pool: [pool[8]] } })));
  return play(s, table);
}
