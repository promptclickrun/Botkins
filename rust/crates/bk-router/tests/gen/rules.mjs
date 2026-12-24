// The owner's delegation rules: checking a list, which rules govern a job, what a delegated step runs on, the preview.
import { activeRules, checkDispatch, checkRules, orchestrationBrief, orchestrationRules, previewOrchestration, resolveDelegation, scopedRules, workTypeField } from "../../../../../desktop/desktop/orchestration.mjs";
import { turnNeeds } from "../../../../../desktop/desktop/providers/failover.mjs";
import { brief, play } from "./run.mjs";

const call = (name, ...args) => ({ call: name, args });

// The workspace a description stands for: settings, bots, the catalog, providers, holds and health.
const wsOf = (d = {}) => {
  const providers = d.providers ?? {};
  const get = (id) => (providers[id] ? { id, ...providers[id] } : undefined);
  return {
    state: { settings: { orchestrationRules: d.rules, model: d.model, subagentModel: d.subagentModel }, bots: d.bots ?? [], tasks: [] },
    models: async () => d.catalog ?? [],
    providers: { byId: new Map(Object.keys(providers).map((id) => [id, get(id)])), for: ({ provider }) => get(provider), isEnabled: (p) => p.enabled !== false, default: { id: d.defaultProvider } },
    holds: { heldFor: ({ provider, model }) => (d.held ?? []).includes(provider + "/" + model) },
    health: { unhealthy: ({ provider, model }) => (d.unhealthy ?? []).includes(provider + "/" + model) },
    router: { resolve: () => d.routed },
  };
};
// What a stamp of "now" is: the clock differs between runs.
const unstamp = (rules) => JSON.parse(JSON.stringify(rules, (key, v) => (key === "updatedAt" && typeof v === "number" && Math.abs(v - Date.now()) < 60000 ? "now" : v)));
const ctxOf = (c) => ({ ...c, ...(c.acceptOnly && { accept: (row) => row.provider + "/" + row.id === c.acceptOnly }) });

const table = {
  world: (d) => d,
  rules: (value, options) => unstamp(orchestrationRules(value, options ?? {})),
  workType: (value) => workTypeField(value) ?? null,
  active: (d) => activeRules(wsOf(d)),
  scoped: (d, ctx) => scopedRules(wsOf(d), ctx),
  brief: (d) => brief(orchestrationBrief(wsOf(d))),
  check: (d, snapshot) => checkRules(wsOf(d), snapshot) ?? null,
  dispatch: async (d, snapshot, selection, needs) => (await checkDispatch(wsOf(d), snapshot, selection, needs)) ?? null,
  resolve: async (d, ctx) => {
    const out = await resolveDelegation(wsOf(d), ctxOf(ctx));
    return { selection: out.selection, trace: out.trace ?? null };
  },
  preview: (d, input) => previewOrchestration(wsOf(d), input),
};

const row = (provider, id, more = {}) => ({ provider, id, name: id, available: true, tools: true, vision: true, efforts: ["low", "medium", "high"], ...more });
const catalog = [
  row("anthropic", "claude-opus-5", { efforts: ["low", "medium", "high", "max"] }), row("anthropic", "claude-sonnet-5"), row("anthropic", "claude-haiku-5", { efforts: [] }), row("openai", "gpt-5.2", { resolvedModel: "gpt-5.2-2026" }),
  row("openai", "gpt-5-mini", { vision: false }), row("openrouter", "google/gemini-2.5-pro"), row("openrouter", "meta/llama-4-scout", { tools: false }), row("codex", "gpt-5.2-codex", { source: "app", efforts: ["minimal", "xhigh", "weird"] }),
  row("local", "tiny", { available: false }), row("openrouter", "decision-1", { api: "decisions" }), row("botkins-router", "router", { efforts: ["lite", "balanced", "ultra"] }), row("anthropic", "claude-off", { disabled: true }),
];
const providers = { anthropic: {}, openai: { capabilities: { files: false } }, openrouter: {}, codex: {}, local: {}, off: { enabled: false }, "botkins-router": {} };
const rule = (id, more) => ({ id, ...more });
const rules = {
  pref: rule("pref", { family: "claude", role: "subagent", preferredModel: "openai/gpt-5.2", defaultEffort: "medium" }),
  cap: rule("cap", { provider: "anthropic", allowedEfforts: ["low", "medium"] }),
  exact: rule("exact", { model: "claude-sonnet-5", defaultEffort: "low" }),
  bot: rule("bot", { botId: "pip", role: "task", allowedEfforts: ["high", "low"] }),
  work: rule("work", { workType: "audit", preferredModel: "anthropic/claude-opus-5", defaultEffort: "high" }),
  off: rule("off", { enabled: false, family: "gpt", defaultEffort: "low" }),
  gpt: rule("gpt", { family: "gpt", allowedEfforts: ["medium"] }),
  gone: rule("gone", { role: "teammate", preferredModel: "nobody/nothing" }),
  local: rule("local", { family: "gemini", preferredModel: "local/tiny" }),
  cascade: rule("cascade", { model: "gpt-5.2", preferredModel: "anthropic/claude-sonnet-5" }),
  codex: rule("codex", { provider: "codex", defaultEffort: "xhigh", allowedEfforts: ["xhigh", "minimal"] }),
};
const world = (more = {}) => ({ $world: more });

export async function steps() {
  const base = { catalog, providers, rules: Object.values(rules), model: { provider: "anthropic", model: "claude-sonnet-5", reasoningEffort: "medium" }, subagentModel: undefined, bots: [{ id: "pip", model: { provider: "openai", model: "gpt-5-mini" } }, { id: "plain" }], defaultProvider: "anthropic" };
  const s = [{ call: "world", id: "world", args: [base] }];
  // Checking a whole list.
  const r = (more) => ({ id: "a", defaultEffort: "low", ...more });
  const lists = [
    [], [r()], [r(), r({ id: "b" })], "x", {}, null, Array.from({ length: 65 }, (_, i) => r({ id: "r" + i })), Array.from({ length: 64 }, (_, i) => r({ id: "r" + i })), [r(), r()], [null], [[]], [r({ id: "" })], [r({ id: "bad id" })], [r({ id: "x".repeat(161) })],
    [r({ unknown: 1 })], [r({ enabled: "yes" })], [r({ enabled: false })], [r({ allowedEfforts: [] })], [r({ allowedEfforts: "low" })], [r({ allowedEfforts: ["low", "low"] })], [r({ allowedEfforts: Array.from({ length: 33 }, (_, i) => "e" + i) })],
    [r({ allowedEfforts: ["x".repeat(21)] })], [r({ role: "boss" })], [r({ role: "task" })], [r({ model: "m", family: "f" })], [r({ preferredModel: "nobar" })], [r({ preferredModel: "a/b" })], [r({ preferredModel: "/b" })], [r({ defaultEffort: "x".repeat(21) })],
    [r({ defaultEffort: "high", allowedEfforts: ["low"] })], [{ id: "a" }], [{ id: "a", provider: "p" }], [r({ botId: 3 })], [r({ workType: "a b" })], [r({ provider: "p", model: "m.1:x@2" })], [r({ by: { kind: "bot", id: "x" }, updatedAt: 5 })], [r({ id: "é" })],
  ];
  for (const list of lists) s.push(call("rules", list));
  const stamped = r({ by: { kind: "bot", id: "bot1", name: "N".repeat(100) }, updatedAt: 1234 });
  s.push(call("rules", [stamped], { restore: true }), call("rules", [stamped]), call("rules", [stamped], { restore: false, author: { id: "me", name: "Me" } }), call("rules", [stamped], { restore: true, author: { id: "me", name: "Me" } }),
    call("rules", [{ ...stamped, by: { kind: "person", id: "x" } }], { restore: true }), call("rules", [{ ...stamped, by: { kind: "bot", id: "bad id" } }], { restore: true }), call("rules", [{ ...stamped, updatedAt: 1.5 }], { restore: true }),
    call("rules", [{ ...stamped, by: { kind: "bot", id: "b" } }], { restore: true }));
  const prior = [{ ...r(), by: { kind: "bot", id: "old", name: "Old" }, updatedAt: 99 }];
  s.push(call("rules", [r()], { previous: prior }), call("rules", [r({ defaultEffort: "high" })], { previous: prior }), call("rules", [r({ defaultEffort: "high" })], { previous: prior, author: { id: "me", name: "Me" } }), call("rules", [r({ id: "z" })], { previous: prior }),
    call("rules", [r()], { previous: prior, author: { id: "me", name: "Me" } }), call("rules", [r()], { previous: [] }));
  for (const value of [undefined, "audit", "a b", "", 3, null, "x".repeat(161), "a/b.c:d@e+f~g-h_i"]) s.push(call("workType", value));
  // Which rules govern.
  const withRules = (list) => world({ rules: list });
  s.push(call("active", world()), call("active", world({ rules: null })), call("active", world({ rules: [] })), call("active", withRules([rules.off])), call("brief", world()), call("brief", world({ rules: [] })), call("brief", world({ rules: [rules.off] })),
    call("brief", world({ rules: [{ ...rules.pref, by: { kind: "bot", id: "x" }, updatedAt: 3 }] })), call("brief", world({ rules: Array.from({ length: 40 }, (_, i) => rule("rule-" + i, { family: "fam" + i, preferredModel: "openai/gpt-5.2", defaultEffort: "medium" })) })));
  const scopes = [{}, { role: "subagent" }, { role: "task", botId: "pip" }, { role: "task", botId: "other" }, { workType: "audit" }, { role: "teammate" }, { role: "review", workType: "audit", botId: "pip" }, { draft: [rules.exact, rules.off] }, { draft: [] }, { draft: null, role: "subagent" }];
  for (const scope of scopes) s.push(call("scoped", world(), scope));
  s.push(call("scoped", world({ rules: null }), {}));
  // Rules that changed under a job.
  const snapshot = Object.values(rules);
  s.push(call("check", world(), snapshot), call("check", world(), [rules.exact]), call("check", world({ rules: null }), []), call("check", world({ rules: [] }), []), call("check", world({ rules: [{ ...rules.exact }] }), [{ ...rules.exact }]));
  const needsPlain = turnNeeds({ tools: ["*"] });
  const sel = (provider, model, more) => ({ provider, model, ...more });
  s.push(call("dispatch", world(), snapshot, sel("anthropic", "claude-sonnet-5"), needsPlain), call("dispatch", world(), [rules.exact], sel("anthropic", "claude-sonnet-5"), needsPlain), call("dispatch", world({ rules: [rules.off] }), [rules.off], sel("x", "y"), needsPlain),
    call("dispatch", world(), snapshot, sel("anthropic", "claude-sonnet-5", { reasoningEffort: "low" }), needsPlain), call("dispatch", world(), snapshot, sel("anthropic", "claude-sonnet-5", { reasoningEffort: "ultra" }), needsPlain), call("dispatch", world(), snapshot, { model: "claude-sonnet-5" }, needsPlain),
    call("dispatch", world(), snapshot, sel("anthropic", "missing"), needsPlain), call("dispatch", world(), snapshot, sel("local", "tiny"), needsPlain), call("dispatch", world(), snapshot, sel("anthropic", "claude-off"), needsPlain), call("dispatch", world(), snapshot, sel("openrouter", "decision-1"), needsPlain),
    call("dispatch", world(), snapshot, sel("botkins-router", "router"), needsPlain), call("dispatch", world(), snapshot, sel("openrouter", "meta/llama-4-scout"), needsPlain), call("dispatch", world(), snapshot, sel("openai", "gpt-5-mini"), turnNeeds({ images: true })),
    call("dispatch", world(), snapshot, sel("openai", "gpt-5.2"), turnNeeds({ files: true })), call("dispatch", world({ providers: { ...providers, anthropic: { enabled: false } } }), snapshot, sel("anthropic", "claude-sonnet-5"), needsPlain), call("dispatch", world({ providers: {} }), snapshot, sel("anthropic", "claude-sonnet-5"), needsPlain),
    call("dispatch", world(), snapshot, sel("codex", "gpt-5.2-codex", { source: "app" }), needsPlain), call("dispatch", world(), snapshot, sel("codex", "gpt-5.2-codex", { source: "other" }), needsPlain));
  // What a delegated step runs on.
  const opus = sel("anthropic", "claude-opus-5"), sonnet = sel("anthropic", "claude-sonnet-5", { reasoningEffort: "medium" }), haiku = sel("anthropic", "claude-haiku-5"), gpt = sel("openai", "gpt-5.2", { reasoningEffort: "high" });
  const ctxs = [
    { role: "subagent", selection: sonnet }, { role: "subagent", selection: sonnet, requestedEffort: "high" }, { role: "subagent", selection: sonnet, requestedEffort: "max" }, { role: "subagent", selection: sonnet, requestedEffort: "bogus" },
    { role: "subagent", selection: sonnet, human: true }, { role: "subagent", selection: sonnet, human: true, requestedEffort: "high" }, { role: "task", botId: "pip", selection: sonnet }, { role: "task", botId: "pip", selection: gpt, requestedEffort: "low" },
    { role: "task", workType: "audit", selection: sonnet }, { role: "task", workType: "audit", selection: sonnet, retry: true }, { role: "task", workType: "audit", selection: sonnet, acceptOnly: "x/y" }, { role: "task", workType: "audit", selection: sonnet, acceptOnly: "anthropic/claude-opus-5" },
    { role: "subagent", selection: haiku }, { role: "subagent", selection: haiku, requestedEffort: "low" }, { role: "subagent", selection: opus }, { role: "subagent", selection: opus, requestedEffort: "max" }, { role: "teammate", selection: sonnet },
    { role: "subagent", selection: sel("openrouter", "google/gemini-2.5-pro") }, { role: "subagent", selection: sel("openrouter", "google/gemini-2.5-pro", { reasoningEffort: "high" }), check: true }, { role: "subagent", selection: { provider: "botkins-router", model: "router", reasoningEffort: "balanced" } },
    { role: "subagent", selection: { provider: "botkins-router", model: "router" }, human: true }, { role: "subagent", selection: sel("codex", "gpt-5.2-codex", { source: "app", reasoningEffort: "weird" }) }, { role: "subagent", selection: sel("codex", "gpt-5.2-codex", { source: "app" }), requestedEffort: "minimal" },
    { role: "pipeline", selection: sonnet, source: "pipeline" }, { role: "review", selection: sonnet, check: true }, { role: "draft", selection: gpt, check: true, source: "plan" }, { role: "revise", selection: sel("openai", "gpt-5.2-2026") }, { role: "subagent", selection: { model: "claude-sonnet-5" } },
    { role: "subagent", selection: sel("anthropic", "nothing"), check: true }, { role: "subagent", selection: sel("local", "tiny"), human: true }, { role: "subagent", selection: undefined, check: true }, { role: "subagent", selection: sonnet, needs: turnNeeds({ images: true, tools: ["x"] }) },
    { role: "subagent", selection: sonnet, attachments: [{ kind: "image", path: "/a.png" }] }, { role: "subagent", selection: gpt, attachments: [{ mime: "image/png" }], draft: [rules.gpt] }, { role: "subagent", selection: sonnet, draft: [] }, { role: "subagent", selection: sonnet, draft: [] , check: true },
    { role: "subagent", selection: sonnet, catalog: catalog.slice(0, 3) },
  ];
  for (const ctx of ctxs) s.push(call("resolve", world(), ctx));
  const quiet = world({ rules: [] });
  s.push(call("resolve", quiet, { role: "subagent", selection: sonnet }), call("resolve", quiet, { role: "subagent", selection: sonnet, human: true }), call("resolve", quiet, { role: "subagent", selection: sonnet, check: true }), call("resolve", world({ rules: [rules.off] }), { role: "subagent", selection: sonnet }));
  for (const more of [{ held: ["openai/gpt-5.2"] }, { unhealthy: ["openai/gpt-5.2"] }, { providers: { ...providers, openai: { enabled: false } } }, { providers: { ...providers, openai: { capabilities: { files: false } } } }, { routed: sonnet }, { routed: null }]) {
    s.push(call("resolve", world(more), { role: "subagent", selection: sonnet }), call("resolve", world(more), { role: "subagent", selection: { provider: "botkins-router", model: "router" } }));
  }
  for (const level of [[rules.cap], [rules.cap, rules.exact], [rules.exact, rules.cap], [rules.gpt, rules.off], [rules.codex]]) for (const selection of [sonnet, sel("codex", "gpt-5.2-codex", { source: "app" }), gpt]) s.push(call("resolve", world({ rules: level }), { role: "subagent", selection, requestedEffort: "high" }), call("resolve", world({ rules: level }), { role: "subagent", selection }));
  // The preview.
  const previews = [undefined, {}, null, [], "x", { role: "task" }, { role: "boss" }, { effort: "x".repeat(21) }, { botId: "pip" }, { botId: "plain" }, { botId: "nobody" }, { provider: "openai" }, { model: "gpt-5.2" }, { provider: "anthropic", model: "claude-opus-5", effort: "high" }, { provider: "anthropic", model: "claude-opus-5", effort: "huge" },
    { workType: "audit" }, { workType: "bad type" }, { extra: 1 }, { botId: 3 }, { rules: [] }, { rules: [rules.exact] }, { rules: "x" }, { rules: [{ id: "a" }] }, { role: "subagent", model: "claude-haiku-5", effort: "low" }, { model: "nothing" }, { provider: "local" }, { provider: "codex", model: "gpt-5.2-codex", effort: "minimal" },
    { role: "teammate", rules: [rules.gone] }, { role: "task", botId: "pip", workType: "audit" }, { rules: [rules.local], model: "gemini" }, { provider: "openrouter", model: "google/gemini-2.5-pro", rules: [rules.local] }];
  for (const input of previews) s.push(call("preview", world(), input));
  s.push(call("preview", world({ subagentModel: { provider: "openai", model: "gpt-5.2" } }), {}), call("preview", world({ rules: [] }), { role: "task" }), call("preview", world({ model: null }), {}), call("preview", world({ catalog: [] }), {}));
  return play(s, table);
}
