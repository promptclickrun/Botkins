// Model ids, names, details and engine names.
import { aliasFamily, canonicalModelId, clearModelAliases, isFamilyAlias, modelFamily, noteModelAlias, resolveAlias } from "../../../../../desktop/desktop/model-ids.mjs";
import { friendlyModel, friendlyName } from "../../../../../desktop/desktop/modelnames.mjs";
import { claudeModelId, claudePublished, meterLimit, modelDetails } from "../../../../../desktop/desktop/modeldetails.mjs";
import { normalizeHarnessEngine } from "../../../../../desktop/desktop/harness/engines.mjs";
import { parseRateTable } from "../../../../../desktop/desktop/pricing/index.mjs";
import { play } from "./run.mjs";


const OPUS9 = { "claude-opus-9": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 }, "claude-opus-latest": { alias_of: "claude-opus-9" } };
const FAMILIES = { "claude-opus-latest": { alias_of: "claude-opus-5-5" }, "claude-opus-5-5": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 }, "claude-sonnet-latest": { alias_of: "claude-sonnet-5.5[1m]" }, "claude-haiku-latest": { alias_of: "haiku" } };

const aliasIds = ["opus", "claude/opus", "Sonnet", "anthropic/haiku[1m]", "claude-fable-latest", "mythos", "claude-opus", "  OPUS  ", "claude-opus-latest[1m]", "a/b/opus", "opus[1m][2m]", "opus-latest", "claude-claude-opus", "/opus", "opus/", "ｏｐｕｓ"];
const concreteIds = ["claude-opus-5-5", "gpt-6.2-sol", "default", "", "opus-5-5", "claude-3-5-sonnet-20241022", "claude-3-sonnet", "claude-3-5-sonnet", "claude-35-sonnet", "claude-3-5-sonnet-latest", "claude-opus-4.8", "anthropic/claude-opus-5.5[1m]", "claude-haiku-4-5-20251001", "claude-haiku-4-5-2025-10-01", "claude-sonnet-x", "claude-3-opusx", "claude-3-opus_x", "claude-3-opus.x", "claude-3-opus-é", "claude-3-4-5-opus", "CLAUDE-OPUS-5", "openrouter/qwen/qwen3-coder", "claude-mythos-5-2", "claude-fable-5-2[1m]", "claude-٣-opus", "gpt-6", "claude-opus-5-5\n", "x[1m]"];

const ids = [...aliasIds, ...concreteIds];
const friendly = [
  "gpt-6.2-sol", "gpt-6-astra", "GPT-6-Luna", "gpt-4o-mini", "chatgpt/gpt-6-astra", "claude/opus", "opus", "claude-opus-5-5", "claude-3-5-sonnet", "claude-haiku-5-5[1m]", "claude-haiku-4-5-20251001", "gemini-2.5-pro", "auto", "AUTO", "",
  "   ", "sonnet", "haiku-latest", "fable", "mythos", "claude-opus-5.5", "claude-5-opus", "claude-5.5-opus", "claude-3-5-sonnet-20241022", "claude-unknown-5", "claude-5-unknown", "gpt-6", "gpt-6.2", "gpt-6.2-sol_pro", "gpt-6--x", "gpt-6-a-b-oss-api-xl",
  "gpt-", "gpt", "gpt-x", "gpt-6-constructor", "constructor", "claude-constructor-5", "toString", "valueOf", "__proto__", "gpt-6-hasOwnProperty", "gpt-6.2\nsol", "llama-3.1-70b-instruct", "meta/llama-3-8b", "GLM-4.5", "qwen3-coder-480b-a35b", "deepseek-r1", "mistral-large-2411", "kimi-k2", "grok-4",
  "openrouter/anthropic/claude-opus-5.5", "o3-mini", "o4-mini-high", "text-embedding-3-large", "my_model_v2", "my model  v2", "claude-opus-5-5@20251101", "claude-opus-5-5_20251101", "claude-opus-latest", "model-LATEST", "Model_latest", "x-y-z-1", "a--b__c", "1-2-3", "ab1-cd", "ünïcode-model", "-lead", "trail-", "gpt-6-é", "Claude-Sonnet-5", "CLAUDE-3-5-HAIKU", "a/b/c", "a/b[1m]", "[1m]", "gpt-5\u2028x", "x\u00a0y\u3000z",
];
const names = [["Claude Opus 5.5", "claude-opus-5-5"], ["Auto", "auto"], [undefined, "claude-opus-5-5"], [null, "gpt-6-astra"], ["   ", "gpt-6-astra"], ["gpt-6-astra", "gpt-6-astra"], ["GPT-6-Luna", "luna-id"], ["chatgpt/gpt-6-astra", "x"], [5, "gpt-6-astra"], ["Fine Name", "fine-name"], [" Padded name ", "id"], ["two words-x", "id"], ["a/b", "id"], ["Name", ""], ["", ""], ["x_y", "x_y"], ["Claude Opus", "opus"]];

const details = [
  { contextWindow: 200000, maxPrompt: 128000, maxOutput: 16000, vision: true, tools: false, effortNotes: { low: "Fast", high: "Careful" }, description: "A good model", knowledge: "Jun 2026", vendor: "Example Labs", tier: "premium" },
  {}, { contextWindow: 8000, maxPrompt: 0, maxOutput: "4000" }, { vision: false, tools: false }, { vision: "true", tools: 1 }, { vision: null }, { description: "", knowledge: "   ", vendor: "\n\t", tier: 5 }, { description: ["a"], vendor: { name: "x" } },
  { description: "  Hello  ", vendor: "\tAcme\n" }, { description: "d".repeat(500), knowledge: "k".repeat(100), vendor: "v".repeat(100), tier: "t".repeat(100) },
  { effortNotes: { low: "Fast", mid: "", high: "  ", xhigh: 3, max: null, odd: ["x"] } }, { effortNotes: { low: "n".repeat(300) } }, { effortNotes: { low: "", high: 4 }, description: "x" },
  { effortNotes: ["first", " second ", ""] }, { effortNotes: "fast" }, { effortNotes: 5 }, { effortNotes: true }, { effortNotes: null }, { contextWindow: 1000, name: "Pip", id: "x", price: 3 },
  { contextWindow: 5.0 }, { contextWindow: 1e21 }, { contextWindow: -5 }, { contextWindow: 1.5 }, { contextWindow: [100] }, { contextWindow: {} }, { maxPrompt: 2 ** 53, maxOutput: 9007199254740993 }, { description: "é".repeat(450) }, { description: "😀".repeat(250) }, { knowledge: "😀".repeat(25) },
  [], "text", 5, undefined, { effortNotes: { __proto__: null, a: "b" } }, { description: "\u00a0 nbsp \u00a0" }, { description: "\ufeffbom\ufeff" }, { description: "\u0085x\u0085" }, { vendor: "line\nbreak" },
];
const meters = [{ maxPrompt: 128000, contextWindow: 200000 }, { contextWindow: 200000 }, { maxPrompt: 0, contextWindow: 200000 }, {}, { maxOutput: 4000 }, null, undefined, { maxPrompt: 1.5, contextWindow: 200000 }, { maxPrompt: "128000", contextWindow: "200000" }, { maxPrompt: NaN, contextWindow: -1 }, { maxPrompt: 7 }, "x", [], { contextWindow: 1e21 }];
const claudeIds = ["claude-opus-5-5[1m]", "claude-opus-4-5-20251101", "Claude-Sonnet-5-5", "claude-haiku-5-5", undefined, null, "claude-opus-5-5", "claude-fable-5-2", "claude-mythos-5-2", "claude-fable-5-1", "claude-mythos-5-1", "claude-fable-5", "claude-mythos-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-5", "claude-sonnet-4-6", "claude-sonnet-5-5", "claude-opus-4-5", "claude-sonnet-4-5", "claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-sonnet-4", "claude-opus-4-1", "claude-opus-4", "claude-opus-4-1[1m]", "gpt-6", "constructor", "__proto__", "toString", "claude-opus-5-5-2025", "claude-opus-5-5-123456789", "CLAUDE-OPUS-5-5-20251101[1M]", "", "claude-haiku-4-5-20251001[x]"];
const engines = ["next", "botkins", "standard", "legacy", "pi", "", "Next", "codex", null, undefined, 5, "claude", "opencode"];

const call = (name, ...args) => ({ call: name, args });

export async function steps() {
  const list = [];
  list.push(call("clear"), { call: "table", id: "opus9", args: [OPUS9] }, { call: "table", id: "families", args: [FAMILIES] });
  for (const id of ids) list.push(call("isFamilyAlias", id), call("aliasFamily", id), call("modelFamily", id));
  // What a family alias stands for, with nothing known, with a table, with a catalog, with what a provider said.
  const opus = { $obj: "opus9" };
  const fam = { $obj: "families" };
  const catalog = { $obj: "catalog" };
  const catalogValue = [{ id: "opus", provider: "claude", resolvedModel: "claude-opus-10" }, { id: "claude/sonnet", resolvedModel: "sonnet" }, null, { id: "haiku", resolvedModel: "claude-haiku-4.5-20251001" }, { id: 5, resolvedModel: "x" }, { id: "fable", resolvedModel: 0 }, { id: "mythos", resolvedModel: "claude-mythos-5-2[1m]" }];
  list.push({ call: "const", id: "catalog", args: [catalogValue] });
  const asks = ["opus", "claude/opus", "Sonnet", "haiku", "claude-haiku-latest", "fable", "mythos", "  opus  ", "claude-opus-5.5", "anthropic/claude-opus-5.5[1m]", "claude-haiku-4-5-20251001", "gpt-6.2-sol", "openrouter/qwen/qwen3-coder", "", "   ", "Opus-5"];
  for (const id of asks) {
    list.push(call("canonicalModelId", id), call("canonicalModelId", id, { table: opus }), call("canonicalModelId", id, { table: fam }), call("canonicalModelId", id, { catalog, table: opus }), call("canonicalModelId", id, { catalog }));
    list.push(call("canonicalModelId", id, { resolved: "claude-opus-5.5" }), call("canonicalModelId", id, { resolved: "opus" }), call("canonicalModelId", id, { resolved: "claude-haiku-4-5-20251001", catalog }), call("resolveAlias", id), call("resolveAlias", id, { table: opus }), call("resolveAlias", id, { table: fam }));
  }
  list.push(call("canonicalModelId", "", { resolved: "opus" }), call("canonicalModelId", undefined, { resolved: "sonnet" }), call("canonicalModelId", null), call("canonicalModelId", 5), call("canonicalModelId", "", { resolved: "" }), call("canonicalModelId", "opus", { catalog: [] }), call("canonicalModelId", "opus", { catalog: "x" }));
  // What a provider said wins over the table; the latest answer wins; an answer of another family is not kept.
  const script = [
    ["note", "opus", "claude-opus-11"], ["resolveAlias", "claude/opus", { table: opus }], ["canonicalModelId", "opus"], ["canonicalModelId", "opus", { table: opus, catalog }], ["friendlyModel", "opus"], ["friendlyModel", "claude/opus"], ["friendlyModel", "opus-latest"],
    ["note", "sonnet", "claude-opus-11"], ["resolveAlias", "sonnet"], ["note", "sonnet", "sonnet"], ["note", "sonnet", ""], ["note", "sonnet", "claude-sonnet-5.5[1m]"], ["resolveAlias", "sonnet"], ["friendlyModel", "sonnet"],
    ["note", "claude-haiku-latest", "anthropic/claude-haiku-4-5-20251001"], ["resolveAlias", "haiku"], ["note", "gpt-6", "claude-opus-5"], ["note", "fable", "claude-fable-5-2"], ["resolveAlias", "fable"],
    ["note", "mythos", "claude-3-5-mythos"], ["resolveAlias", "mythos"], ["note", "opus", "claude-opus-12"], ["canonicalModelId", "claude/opus"], ["clear"], ["resolveAlias", "opus"], ["friendlyModel", "opus"],
  ];
  for (const [name, ...args] of script) list.push(call(name === "note" ? "noteModelAlias" : name === "clear" ? "clear" : name, ...args));
  list.push(call("clear"));
  for (const id of friendly) list.push(call("friendlyModel", id));
  for (const id of [undefined, null, 5, true]) list.push(call("friendlyModel", id));
  for (const [name, id] of names) list.push(call("friendlyName", name, id));
  for (const raw of details) list.push(call("modelDetails", raw));
  for (const model of meters) list.push(call("meterLimit", model));
  for (const id of claudeIds) list.push(call("claudeModelId", id), call("claudePublished", id));
  for (const value of engines) list.push(call("normalizeHarnessEngine", value));
  return play(list, {
    table: (doc) => parseRateTable(doc),
    const: (value) => value,
    clear: () => clearModelAliases(),
    isFamilyAlias: (id) => isFamilyAlias(id),
    aliasFamily: (id) => aliasFamily(id),
    modelFamily: (id) => modelFamily(id),
    canonicalModelId: (id, opts) => canonicalModelId(id, opts),
    resolveAlias: (id, opts) => resolveAlias(id, opts),
    noteModelAlias: (a, r) => noteModelAlias(a, r),
    // A lookup such as WORDS["constructor"] finds what an object inherits, so a name can come back as such a value: its text is compared.
    friendlyModel: (id) => String(friendlyModel(id)),
    friendlyName: (name, id) => friendlyName(name, id),
    modelDetails: (raw) => modelDetails(raw),
    meterLimit: (model) => meterLimit(model),
    claudeModelId: (id) => claudeModelId(id),
    claudePublished: (id) => claudePublished(id),
    normalizeHarnessEngine: (value) => normalizeHarnessEngine(value),
  });
}
