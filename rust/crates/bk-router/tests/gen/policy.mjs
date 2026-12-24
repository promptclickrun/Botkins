// The policy tables and the pool: levels, checks of a table, keep and leg budgets, the router setting, roles, families.
import {
  BUILTIN_POLICY, LEVELS, childPolicy, entryRoles, hasRole, inferTier, isRouterChoice, keepOf, legBudget, levelOf, loadPolicies, modelFamily, normalizeRoles, policyField, poolKey, routerChoice, routerField,
  routerReady, taskDomain, topTier, validatePolicy, withRoles, workflowDepthOf,
} from "../../../../../desktop/desktop/router.mjs";
import { play } from "./run.mjs";

const call = (name, ...args) => ({ call: name, args });
const base = (level, set, del) => ({ $base: level, ...(set && { set }), ...(del && { del }) });

// A source of policy files, as the JavaScript reads them (a text, or nothing for a missing file).
function load(files) {
  const log = [];
  const tables = loadPolicies("/p", {
    // The words of a parse error are the engine's own (V8's here), so only the fact is kept.
    log: (line) => log.push(line.replace(/doesn't parse \(.*\); using/, "doesn't parse; using")),
    read: (path) => {
      const text = files[path.split("/").at(-1).replace(".json", "")];
      if (text === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return text;
    },
  });
  return { tables, log };
}
const text = (level, change = (t) => t) => JSON.stringify(change(structuredClone(LEVELS[level])));

const table = {
  levels: () => LEVELS,
  builtin: (level) => BUILTIN_POLICY[level],
  validate: (policy, level) => validatePolicy(policy, level),
  keep: (policy) => keepOf(policy),
  leg: (policy, leg) => legBudget(policy, leg),
  depth: (policy) => workflowDepthOf(policy),
  load: (files) => load(files),
  isRouter: (choice) => isRouterChoice(choice),
  levelOf: (choice) => levelOf(choice),
  choice: (level) => routerChoice(level),
  poolKey: (entry) => poolKey(entry),
  roles: (entry) => entryRoles(entry),
  hasRole: (entry, tier) => hasRole(entry, tier),
  top: (entry) => topTier(entry),
  normalize: (entry) => normalizeRoles(entry),
  withRoles: (entry, roles) => withRoles(entry, roles),
  infer: (model) => inferTier(model),
  field: (value) => routerField(value),
  ready: (settings) => routerReady(settings),
  policyField: (value) => policyField(value),
  child: (value) => childPolicy(value),
  domain: (scores) => taskDomain(scores),
  family: (model) => modelFamily(model),
};

export async function steps() {
  const s = [];
  for (const level of ["lite", "balanced", "ultra"]) {
    s.push(call("builtin", level), call("validate", base(level), level), call("keep", base(level)), call("depth", base(level)));
    for (const leg of ["critic", "judge", "repair", "nothing"]) s.push(call("leg", base(level), leg));
  }
  s.push(call("levels"));
  // Every check a table can fail, one at a time.
  const edits = [
    ["wrong level", { level: "lite" }], ["version empty", { version: " " }], ["version long", { version: "v".repeat(65) }], ["version number", { version: 2 }], ["parent bad", { parent: "reviewer" }],
    ["parent number", { parent: 1 }], ["frontierAt high", { frontierAt: 2 }], ["balancedAt text", { balancedAt: "0.5" }], ["accept negative", { accept: -0.1 }], ["hardFrontierAt nan", { hardFrontierAt: null }],
    ["typo", { frontierat: 1 }], ["keep array", { keep: [] }], ["keep flag", { "keep.skipDecision": "yes" }], ["keep range", { "keep.shortFollowUp": 5000 }], ["keep gain", { "keep.switchGainUsd": -1 }],
    ["keep typo", { "keep.skipDecison": true }], ["keep context", { "keep.unpricedContext": 1e9 }], ["legs array", { legs: [] }], ["leg timeout", { "legs.critic.timeoutMs": 10 }], ["leg tokens", { "legs.judge.maxTokens": 10 }],
    ["repair tokens", { "legs.repair.maxTokens": 1000 }], ["leg unknown", { "legs.other": {} }], ["depth zero", { maxWorkflowDepth: -1 }], ["depth high", { maxWorkflowDepth: 99 }], ["depth float", { maxWorkflowDepth: 1.5 }],
    ["notes", { notes: "text" }], ["notes number", { notes: 3 }], ["efforts array", { efforts: [] }], ["efforts role", { "efforts.stranger": {} }], ["efforts bad", { "efforts.parent.low": ["warp"] }],
    ["efforts shape", { "efforts.parent.low": "low" }], ["rules object", { rules: {} }], ["rule id", { "rules.0.id": "" }], ["rule pattern", { "rules.0.pattern": "swarm" }], ["rule critics", { "rules.0.critics": 9 }],
    ["rule when", { "rules.0.when": 1 }], ["rule when key", { "rules.0.when.wat": true }], ["rule min", { "rules.0.when.min": { nothing: 0.5 } }], ["rule minRequired", { "rules.0.when.minRequired": "huge" }],
    ["rule extra", { "rules.0.surprise": 1 }], ["rule second id", { "rules.1.id": "balanced.critique-multi-file" }],
  ];
  const patched = (set) => {
    // "rules.0.id" goes through an index: the generator and the Rust test both walk objects and arrays by key.
    return base("balanced", set);
  };
  for (const [, set] of edits) s.push(call("validate", patched(set), "balanced"));
  s.push(call("validate", base("balanced", {}, ["version"]), "balanced"), call("validate", base("balanced", {}, ["rules"]), "balanced"), call("validate", base("balanced", {}, ["efforts"]), "balanced"));
  s.push(call("validate", [], "balanced"), call("validate", null, "balanced"), call("validate", "x", "lite"));
  for (const level of ["lite", "ultra"]) s.push(call("validate", base(level, { frontierAt: -1, accept: 3 }), level));
  s.push(call("keep", { keep: { shortFollowUp: 5 } }), call("keep", null), call("keep", {}), call("leg", { legs: { judge: { maxTokens: 99 } } }, "judge"), call("leg", null, "critic"));
  s.push(call("depth", { maxWorkflowDepth: 3 }), call("depth", { maxWorkflowDepth: 50 }), call("depth", {}), call("depth", null));
  // Files that are missing, broken or invalid keep the built-in table, and say why.
  s.push(call("load", {}), call("load", { lite: text("lite"), balanced: text("balanced"), ultra: text("ultra") }));
  s.push(call("load", { lite: "{", balanced: text("balanced", (t) => ({ ...t, level: "ultra" })), ultra: text("ultra") }));
  s.push(call("load", { lite: text("lite", (t) => ({ ...t, a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 })), balanced: "[]", ultra: "" }));

  const router = (id) => ({ provider: "openai", model: id });
  for (const choice of [{ provider: "botkins-router", model: "router", reasoningEffort: "ultra" }, { provider: "botkins-router" }, { provider: "openai" }, null, {}, { provider: "botkins-router", reasoningEffort: "max" }]) {
    s.push(call("isRouter", choice), call("levelOf", choice));
  }
  for (const level of ["lite", "balanced", "ultra", "max", undefined, 3]) s.push(call("choice", level));
  s.push(call("poolKey", { provider: "a", model: "b" }), call("poolKey", { provider: "a", id: "c" }), call("poolKey", {}), call("poolKey", null), call("poolKey", { model: "m" }));
  const entries = [
    { provider: "a", model: "m", tier: "fast" }, { provider: "a", model: "m", roles: ["frontier", "reviewer", "frontier"] }, { provider: "a", model: "m", roles: ["reviewer"] },
    { provider: "a", model: "m", roles: ["x"], tier: "balanced" }, { provider: "a", model: "m", roles: [], tier: "fast" }, { provider: "a", model: "m" }, { provider: "a", model: "m", tier: "huge" },
    { provider: "a", model: "m", roles: "fast" }, null, { roles: ["balanced", "fast"], tier: "fast" }, { roles: ["fast", "balanced"], tier: "balanced" },
  ];
  for (const entry of entries) s.push(call("roles", entry), call("top", entry), call("hasRole", entry, "reviewer"), call("hasRole", entry, "fast"), call("normalize", entry));
  for (const roles of [["fast"], ["balanced", "reviewer"], ["frontier", "fast", "balanced"]]) s.push(call("withRoles", { provider: "a", model: "m", tier: "x", roles: ["y"], source: "s" }, roles));
  for (const [id, name] of [["claude-opus-5", ""], ["gpt-5.2", ""], ["gpt-5-mini", ""], ["gpt-5.1-nano", ""], ["gpt-4o", ""], ["gemini-2.5-flash", ""], ["claude-haiku-4", ""], ["llama-405b", ""], ["llama-70b", ""], ["o3", ""], ["o3-mini", ""],
    ["foo-pro", ""], ["qwen-8b", ""], ["qwen-14b", ""], ["qwen-32b", ""], ["mistral-small", "Mistral Small"], ["x", "Ultra Thing"], ["sol", ""], ["max", ""], ["gpt-6", "GPT 6"], ["gpt-5-terra", ""], ["gpt5", ""], ["nova_lite", ""], ["deepseek-r1", ""], ["", ""]]) {
    s.push(call("infer", { id, name }));
  }
  s.push(call("infer", { model: "claude-opus-5" }), call("infer", null), call("infer", {}));
  const fields = [
    undefined, null, [], "x", 5, { enabled: true, pool: [router("a")] }, { enabled: "yes" }, { preferPlan: 1 }, { pool: "a" }, { extra: 1, other: 2 }, { pool: Array.from({ length: 49 }, (_, i) => router("m" + i)) },
    { pool: [null] }, { pool: [{ provider: "", model: "m" }] }, { pool: [{ provider: "botkins-router", model: "router" }] }, { pool: [{ provider: "a", model: "m\u0001" }] }, { pool: [{ provider: "a".repeat(65), model: "m" }] },
    { pool: [{ provider: "a", model: "m", source: 3 }] }, { pool: [{ provider: " a ", model: " m ", source: "s", tier: "frontier" }, { provider: "a", model: "m" }] }, { pool: [{ provider: "a", model: "claude-opus-5" }, { provider: "b", model: "gpt-5-mini", roles: ["fast", "reviewer"] }], preferPlan: true, enabled: true },
    { pool: [{ provider: "a", model: "m", roles: [] }] }, { pool: [{ provider: "a", model: "m", tier: "wow" }] }, { pool: [{ provider: "a", model: "m", roles: "fast" }] }, { enabled: true, pool: [] },
  ];
  for (const value of fields) s.push(call("field", value));
  for (const settings of [undefined, {}, { router: { enabled: true, pool: [] } }, { router: { enabled: true, pool: [1] } }, { router: { enabled: 1, pool: [1] } }, { router: { pool: [1] } }]) s.push(call("ready", settings));
  const policies = [
    { level: "lite", job: "j1", depth: 2 }, { level: "ultra", job: "j", depth: 99 }, { level: "ultra", job: "j", depth: -1 }, { level: "ultra", job: "j", depth: 1.5 }, { level: "max", job: "j" },
    { level: "lite", job: "" }, { level: "lite", job: "j".repeat(81) }, { level: "lite", job: 3 }, [], null, "x", { level: "balanced", job: "j", depth: 8, more: 1 }, { level: "balanced", job: "j", depth: 7 },
  ];
  for (const value of policies) s.push(call("policyField", value), call("child", value));
  const scores = [
    undefined, null, {}, { domain: "frontend" }, { domain: "frontend", domainP: { frontend: 0.2 } }, { domain: "frontend", domainP: { frontend: 0.35 } }, { domain: "general", debugging: 0.5 }, { domain: "nope", debugging: 0.5 },
    { debugging: 0.45 }, { reasoning: 0.5, complexity: 0.45 }, { reasoning: 0.5, complexity: 0.45, debugging: 0.44 }, { code: 0.5, debugging: 0.3 }, { code: 0.5, debugging: 0.29 }, { domain: "architecture", code: 0.1 },
    { domain: "debug_review" }, { domain: "frontend", domainP: {} }, { domain: "architecture", domainP: { architecture: 0.3 }, code: 0.6, debugging: 0.31 }, { domain: "nope" }, { domain: "general", reasoning: 0.6, complexity: 0.5 },
  ];
  for (const value of scores) s.push(call("domain", value));
  const models = [
    "claude-opus-5", "anthropic/claude-sonnet-5", "gpt-5.2", "o3-mini", "o1", "gemini-2.5-pro", "gemma-3", "grok-4", "x-ai/grok-code", "deepseek-r1", "qwen3-coder", "alibaba/qwen-max", "llama-3.1-405b", "meta-llama/llama-4", "mistral-large",
    "mixtral-8x7b", "codestral", "devstral", "phi-4 mini", "mai-1", "kimi-k2", "moonshot-v1", "glm-4.6", "my-own-model", "Fable 5.2", "codex-max", "chatgpt-4o", "o4-mini",
  ];
  for (const model of models) s.push(call("family", { model, provider: "openrouter" }));
  s.push(call("family", { model: "plain", provider: "claude" }), call("family", { model: "plain", provider: "OpenAI" }), call("family", { model: "plain", provider: "openrouter" }), call("family", { id: "Plain-Thing", provider: "gemini" }),
    call("family", { model: "x", name: "Claude helper", provider: "foundry" }), call("family", null), call("family", {}), call("family", { model: "ÀB", provider: "xai" }), call("family", { model: "plain", provider: "grok" }), call("family", { model: "plain", provider: "mistral" }), call("family", { model: "plain", provider: "deepseek" }));
  return play(s, table);
}
