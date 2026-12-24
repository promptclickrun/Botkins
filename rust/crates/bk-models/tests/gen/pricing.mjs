// List prices, billing kinds, the speed ledger, request rows and the backfill.
import { Pricer, SpeedLedger, addRequest, billingOf, overrideRate, parseRateTable, priceInfo, priceKey, rateOf, recordedModel, requestCost, requestRow, setProviderBilling, shippedTable, speedOf } from "../../../../../desktop/desktop/pricing/index.mjs";
import { slimPrices } from "../../../../../desktop/desktop/pricing/refresh.mjs";
import { backfillRunPrices, repairProviderlessBilling } from "../../../../../desktop/desktop/pricing/backfill.mjs";
import { clearModelAliases, noteModelAlias } from "../../../../../desktop/desktop/model-ids.mjs";
import { play } from "./run.mjs";

const M = 1_000_000;
const OPUS = { input_cost_per_token: 4e-6, output_cost_per_token: 2e-5, cache_read_input_token_cost: 2e-7, cache_creation_input_token_cost: 5e-6, cache_creation_input_token_cost_above_1hr: 8e-6, provider_specific_entry: { us: 1.1, fast: 2 }, mode: "chat" };
const ASTRA = {
  input_cost_per_token: 1e-5, output_cost_per_token: 5e-5, cache_read_input_token_cost: 1e-6, cache_creation_input_token_cost: 1.25e-5,
  input_cost_per_token_above_272k_tokens: 2e-5, output_cost_per_token_above_272k_tokens: 7.5e-5, cache_read_input_token_cost_above_272k_tokens: 2e-6,
  input_cost_per_token_priority: 2e-5, output_cost_per_token_priority: 1e-4, cache_read_input_token_cost_priority: 2e-6,
  input_cost_per_token_ultrafast: 6e-5, output_cost_per_token_ultrafast: 3e-4, cache_read_input_token_cost_ultrafast: 6e-6,
  input_cost_per_token_above_272k_tokens_priority: 4e-5, output_cost_per_token_above_272k_tokens_priority: 1.5e-4, mode: "chat",
};
const DOC = {
  "claude-opus-5-5": OPUS, "claude-opus-latest": { alias_of: "claude-opus-5-5" }, "gpt-6-astra": ASTRA,
  "github_copilot/gemini-4-neon": { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, mode: "chat" }, "dall-e": { output_cost_per_image: 0.04, mode: "image_generation" },
};
// A document with the odd cases: tiers of two thresholds and without some fields, fast as a field of its own, resellers that agree and that don't.
const ODD = {
  "Model-A": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, fast: 3, input_cost_per_token_above_200k_tokens: 2e-6, input_cost_per_token_above_1000k_tokens: 4e-6, output_cost_per_token_above_1000k_tokens: 8e-6, cache_read_input_token_cost: 1e-7, cache_creation_input_token_cost: 1.25e-6 },
  "model-b": { input_cost_per_token: 0, output_cost_per_token: 1e-6, cache_read_input_token_cost: 1e-7, cache_creation_input_token_cost_above_1hr: 5e-6, input_cost_per_token_above_8k_tokens_priority: 1e-5 },
  "model-c": { input_cost_per_token: 1e-6 }, "model-d": { output_cost_per_token: 1e-6 }, "model-e": { input_cost_per_token: "1e-6", output_cost_per_token: 1e-6 }, "model-f": { input_cost_per_token: 1e-6, output_cost_per_token: null },
  "model-g": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6, fast: "2", provider_specific_entry: { fast: 5 } }, "model-h": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6, fast: 0, provider_specific_entry: { fast: 5 } },
  "model-i": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6, provider_specific_entry: { fast: -2 }, input_cost_per_token_priority: 3e-6 }, "model-j": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6, provider_specific_entry: "fast" },
  "model-k": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6, input_cost_per_token_above_0200k_tokens: 3e-6, input_cost_per_token_above_200k_tokens: 2e-6 },
  "sample_spec": { input_cost_per_token: 1, output_cost_per_token: 1 }, "": { input_cost_per_token: 1, output_cost_per_token: 1 }, "  Spaced  ": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
  "null-entry": null, "string-entry": "x", "array-entry": [1, 2], "alias-to-nothing": { alias_of: "nothing" }, "Alias-Upper": { alias_of: "MODEL-B" }, "model-b-alias-2": { alias_of: "  model-b " },
  "openai/shared": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 }, "azure/shared": { input_cost_per_token: 9e-6, output_cost_per_token: 9e-6 },
  "azure/agree": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, fast: 2 }, "bedrock/agree": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, fast: 2 },
  "azure/only-azure": { input_cost_per_token: 5e-6, output_cost_per_token: 5e-6 }, "xai/grok-9": { input_cost_per_token: 2e-6, output_cost_per_token: 2e-6 }, "openrouter/xai/grok-9": { input_cost_per_token: 7e-6, output_cost_per_token: 7e-6 },
  "openrouter/third": { input_cost_per_token: 7e-6, output_cost_per_token: 7e-6 }, "openai/third": { input_cost_per_token: 7e-6, output_cost_per_token: 7e-6 }, "azure/third": { input_cost_per_token: 8e-6, output_cost_per_token: 8e-6 },
  "anthropic.claude-x-1": { input_cost_per_token: 3e-6, output_cost_per_token: 3e-6 }, "us.anthropic.claude-x-1": { input_cost_per_token: 4e-6, output_cost_per_token: 4e-6 }, "anthropic.claude-y-2:0": { input_cost_per_token: 3e-6, output_cost_per_token: 3e-6 },
  "claude-opus-latest": { alias_of: "claude-opus-5-5" }, "claude-opus-5-5": OPUS, "claude-sonnet-latest": { alias_of: "claude-sonnet-5-5[1m]" }, "claude-haiku-latest": { alias_of: "haiku" }, "opus-latest": { alias_of: "opus" },
};
const DOCS = { opus: DOC, odd: ODD };

const models = [
  "opus", "sonnet", "haiku", "fable", "claude-opus-5-5", "claude-opus-5.5", "claude-opus-5-5[1m]", "Claude-Opus-5-5", "GPT-6-astra", "gpt-6-astra", "gpt-6-astra-20251001", "gpt-6-astra-2025-10-01", "gpt-6-astra-fast", "gpt-6.1", "github_copilot/gemini-4-neon", "gemini-4-neon", "other/gemini-4-neon", "mystery-model-9",
  "<synthetic>", "synthetic", "default", "auto", "best", "", "   ", "[1m]", "claude/opus", "claude/sonnet", "x/opus", "  OPUS ", "model-a", "MODEL-A", "model-a-fast", "model-a-20250101", "model-a-fast-20250101", "model-a-1.5", "alias-upper", "model-b-alias-2", "shared", "agree", "only-azure", "grok-9", "third", "claude-x-1", "claude-y-2:0", "us.anthropic.claude-x-1",
  "azure/shared", "model-k", "model-a.0", "1.2.3", "model-1.2.3", "model-a-12345678", "model-a-123456789", "a-2025-1-01", "model-a-2025-01-01-02",
];

const call = (name, ...args) => ({ call: name, args });
const rateJson = (rate) => {
  const tokens = (r) => (r ? { input: r.input, output: r.output, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, cacheWrite1h: r.cacheWrite1h } : null);
  const speeds = (r) => ({ ...tokens(r), fast: tokens(r.fast), ultrafast: tokens(r.ultrafast) });
  return rate ? { ...speeds(rate), tiers: rate.tiers.map((tier) => ({ threshold: tier.threshold, rate: speeds(tier.rate) })) } : null;
};
const tableJson = (table) => ({ size: table.size, aliases: [...(table.aliases ?? [])], entries: [...table].map(([key, rate]) => [key, rateJson(rate)]) });
const view = (usage) => (Array.isArray(usage.requests) && usage.requests.length > 5 ? { ...usage, requests: { length: usage.requests.length, first: usage.requests[0], last: usage.requests.at(-1) } } : usage);
const rowJson = (row) => ({ row: { ...row }, parts: row.parts ?? null });

export async function steps() {
  clearModelAliases();
  const list = [];
  for (const [name, doc] of Object.entries(DOCS)) list.push({ call: "table", id: name, args: [doc] });
  list.push({ call: "table", id: "empty", args: [{}] }, { call: "table", id: "array", args: [[{ input_cost_per_token: 1, output_cost_per_token: 2 }]] }, { call: "table", id: "text", args: ["x"] }, { call: "table", id: "none", args: [null] });
  list.push({ call: "table", id: "slim", args: [slimPrices({ ...DOC, ...ODD, "chat-only": { mode: "completion", input_cost_per_token: 1, output_cost_per_token: 1 }, "resp": { mode: "responses", input_cost_per_token: 1, output_cost_per_token: 1, input_cost_per_token_above_128k_tokens_priority: 3, junk: 5, output_cost_per_token_priority: "x", provider_specific_entry: { fast: 1.5 } } })] });
  for (const name of ["odd", "empty", "array", "text", "none"]) list.push(call("tableView", { $obj: name }));
  // Rates read from single entries.
  for (const entry of [...Object.values(DOC), ...Object.values(ODD), undefined, null, 5, "x", [], {}, { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6, cache_read_input_token_cost: 5e-7, cache_creation_input_token_cost: 1e-6, input_cost_per_token_above_1k_tokens: 1, output_cost_per_token_above_1k_tokens_priority: 1 }]) list.push(call("rateOf", entry ?? null));
  // Keys.
  list.push({ call: "const", id: "models", args: [models] });
  for (const name of Object.keys(DOCS)) list.push(call("priceKeys", { $obj: name }, { $obj: "models" }));
  for (const [model, resolved] of [["opus", "claude-opus-5-5"], ["opus", "claude-opus-5.5[1m]"], ["opus", "mystery"], ["mystery", "claude-opus-5-5"], ["gpt-6-astra", ""], ["", "gpt-6-astra"], ["claude-opus-5-5", "opus"], ["x", "Claude-Opus-5-5-20250101"]]) list.push(call("priceKey", { $obj: "opus" }, model, resolved), call("priceKey", { $obj: "odd" }, model, resolved));
  list.push(call("priceKey", { $obj: "empty" }, "opus"), call("priceKey", { $obj: "opus" }, undefined), call("priceKey", { $obj: "opus" }, 5));
  // A provider said what opus stands for.
  list.push(call("note", "opus", "claude-opus-5-5"), call("priceKey", { $obj: "opus" }, "opus"), call("priceKey", { $obj: "odd" }, "claude/opus"), call("priceKey", { $obj: "empty" }, "opus"), call("note", "opus", "claude-opus-77"), call("priceKey", { $obj: "opus" }, "opus"), call("clear"));
  // Costs of a request.
  const requests = [
    { input: M }, { cacheRead: M }, { cacheWrite: M }, { cacheWrite: M, cacheWrite1h: M }, { cacheWrite: 2 * M, cacheWrite1h: M }, { cacheWrite: M, cacheWrite1h: 5 * M }, { output: M }, { input: M, output: M, speed: "fast" }, { cacheWrite: M, cacheWrite1h: M, speed: "fast" }, { input: M, speed: "ultrafast" },
    { input: M / 10, output: M / 10 }, { input: M / 10, output: M / 10, speed: "fast" }, { input: M / 10, output: M / 10, speed: "ultrafast" }, { input: 300_000, output: 10_000 }, { input: 300_000, output: 10_000, speed: "fast" }, { input: 200_000, cacheWrite: 100_000 }, { input: 300_000, speed: "ultrafast" },
    { input: 272_000 }, { input: 272_001 }, { input: 100_000, cacheRead: 172_000 }, { input: 100_000, cacheRead: 172_001 }, { input: 100_000, cacheRead: 100_000, cacheWrite: 72_001 }, {}, { input: -5 }, { input: 1.5, output: 2.5, speed: " FAST " }, { input: 10, speed: "priority" }, { input: 10, speed: "Ultrafast" }, { input: 10, speed: "turbo" },
    { input: 250_000, output: 1000 }, { input: 1_500_000, output: 1000 }, { input: 1_500_000, output: 1000, speed: "fast" }, { input: 9000, speed: "fast" }, { input: 9000, speed: "ultrafast" },
  ];
  list.push({ call: "const", id: "requests", args: [requests] });
  for (const [table, keys] of [["opus", ["claude-opus-5-5", "gpt-6-astra", "github_copilot/gemini-4-neon"]], ["odd", ["model-a", "model-g", "model-i", "agree", "grok-9"]]]) for (const key of keys) list.push(call("requestCosts", { $obj: table }, key, { $obj: "requests" }));
  // Pricers.
  const overrides = { "my-llama": { input: 1, output: 2 }, opus: { input: 10, output: 10, cacheRead: 1 }, "Odd-One": { input: 0, output: 0, cacheWrite: 3 }, bad: { input: -1, output: 1 }, worse: { input: "1", output: 1 }, none: null, text: "x", "  Spaced Out ": { input: 2, output: 4, cacheRead: 0.5, cacheWrite: 6 }, "": { input: 1, output: 1 } };
  list.push({ call: "pricer", id: "plain", args: [{ $obj: "opus" }] }, { call: "pricer", id: "custom", args: [{ $obj: "opus" }, { ...overrides, "": undefined }] }, { call: "pricer", id: "oddp", args: [{ $obj: "odd" }, overrides] }, { call: "pricer", id: "blank", args: [{ $obj: "empty" }, { "": { input: 1, output: 1 } }] });
  const asked = [
    { model: "my-llama", input: M, output: M, cacheRead: M }, { model: "opus", cacheRead: M }, { model: "claude-opus-5-5", cacheRead: M }, { model: "claude-opus-5-5", resolvedModel: "opus", cacheRead: M }, { model: "x", resolvedModel: "my-llama", input: M }, { model: "gpt-6-astra", input: M / 10, output: M / 10, speed: "fast" },
    { model: "gpt-6-astra", input: 300_000, output: 10_000, cacheRead: 5 }, { model: "gpt-6-astra", input: 190_000, cacheRead: 10_000, outputTokens: 1000 }, { model: "mystery", input: 5 }, { model: "odd-one", cacheWrite: M, cacheRead: M }, { model: "spaced out", input: M, output: M, cacheRead: M, cacheWrite: M }, { model: "model-a", input: 2_000_000, cacheRead: 5, output: 3, speed: "fast" },
    { model: "bad", input: 1 }, { model: "worse", input: 1 }, { model: "claude-opus-5-5", cacheRead: 1e6, cacheWrite: 1e6, cacheWrite1h: 1e6, input: 3, output: 7, speed: "ultrafast" }, {}, { model: "" }, { model: "claude-opus-5-5", resolvedModel: "", input: M }, { model: "claude-opus-5-5", resolvedModel: "mystery", input: M },
  ];
  list.push({ call: "const", id: "asked", args: [asked] });
  for (const pricer of ["plain", "custom", "oddp", "blank"]) list.push(call("priced", { $obj: pricer }, { $obj: "asked" }));
  list.push(call("overrideRateOf", { input: 1, output: 2 }), call("overrideRateOf", { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 3 }), call("overrideRateOf", { input: 0, output: 0 }), call("overrideRateOf", { input: -1, output: 1 }), call("overrideRateOf", { input: 1 }), call("overrideRateOf", null), call("overrideRateOf", "x"), call("overrideRateOf", { input: "1", output: "2" }), call("overrideRateOf", { input: 1e-3, output: 2e-3, cacheRead: 0 }));
  for (const value of ["fast", "ultrafast", "priority", " FAST ", "Priority", "turbo", "", null, 5, ["fast"], "standard"]) list.push(call("speedOf", value));
  list.push(call("speedOf", { $undefined: 1 }));
  // The price view.
  for (const model of [undefined, null, "", "opus", "claude-opus-5-5", "gpt-6-astra", "mystery", "my-llama", "model-a", 5]) list.push(call("priceInfo", model, { $obj: "plain" }, {}), ...(["opus", "my-llama", "model-a", "", undefined, null].includes(model) ? [call("priceInfo", model, { $obj: "custom" }, overrides)] : []), ...(["opus", 5, "mystery"].includes(model) ? [call("priceInfo", model, { $obj: "oddp" }, { b: { input: 1, output: 1 }, a: { input: 2, output: 2, cacheRead: 1 }, B: {}, é: {}, "10": {}, "9": {} })] : []));
  list.push(call("priceInfoSourced", { litellm: 1700000000000 }), call("priceInfoSourced", { litellm: 0 }), call("priceInfoSourced", {}), call("priceInfoSourced", { shipped: 5 }));
  // Billing kinds.
  const kinds = [{}, { provider: "claude" }, { provider: "codex" }, { provider: "claude", metered: true }, { provider: "codex", metered: true }, { provider: "copilot" }, { provider: "copilot", metered: true }, { provider: "copilot", local: true }, { provider: "openrouter" }, { provider: "openai-api", local: true }, { provider: "claude", credits: true }, { provider: "openrouter", credits: true }, { provider: "codex", credits: true, metered: true }, { provider: "grok", credits: true }, { credits: true }, { metered: true }, { local: true }, { provider: "ollama" }, { provider: "" }, { provider: "", metered: true }, { provider: "claude", local: true }];
  list.push({ call: "const", id: "kinds", args: [kinds] }, call("billingsOf", { $obj: "kinds" }), call("billingOf"));
  const hints = [["openai-api", { local: true }], ["claude", { metered: true }], ["codex", { metered: true, local: true }], ["ollama", { local: false, metered: false }], ["grok", { metered: true }], ["openai-api", null], ["claude", undefined]];
  for (const [provider, hint] of hints) {
    list.push(call("setProviderBilling", provider, hint));
    list.push(call("billingsOf", { $obj: "kinds" }));
  }
  for (const provider of ["openai-api", "claude", "codex", "ollama", "grok"]) list.push(call("setProviderBilling", provider, null));
  // Recorded models and request rows.
  const datas = [
    { model: "opus", resolvedModel: "claude-opus-5-5", inputTokens: M }, { model: "claude/opus" }, { model: "gpt-6" }, { model: "mystery" }, { model: "opus", resolvedModel: "opus" }, { resolvedModel: "opus" }, { resolvedModel: "claude-opus-5-5" }, {}, null, { model: "" , resolvedModel: "" }, { model: 5 }, { model: "OPUS" }, { model: "claude/sonnet" }, { model: ["x"] },
    { model: "gpt-6-astra", inputTokens: 190_000, cacheReadTokens: 10_000, outputTokens: 1000 }, { model: "gpt-6-astra", inputTokens: 380_000, cacheReadTokens: 20_000, outputTokens: 2000 }, { model: "claude-opus-5-5", inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 50, cacheWrite1hTokens: 20, speed: "fast" },
    { model: "claude-opus-5-5", inputTokens: 10, cacheWriteTokens: 5, cacheWrite1hTokens: 20 }, { model: "claude-opus-5-5", inputTokens: 10, cacheWrite1hTokens: 20 }, { model: "claude-opus-5-5", cacheWrite1hTokens: -3, cacheWriteTokens: 4 }, { model: "claude-opus-5-5", speed: "Priority", inputTokens: 1 }, { model: "claude-opus-5-5", speed: "slow", inputTokens: 1 },
    { model: "<synthetic>", inputTokens: 5 }, { model: "mystery-model-9", inputTokens: 1000 }, { model: "opus", inputTokens: 1000, resolvedModel: "claude-opus-5-5" }, { model: "my-llama", inputTokens: M, outputTokens: M }, { model: "opus", outputTokens: null }, { model: "claude-opus-5-5", inputTokens: 5.5, outputTokens: -2 },
  ];
  list.push({ call: "const", id: "datas", args: [datas] });
  for (const table of ["opus", "empty"]) list.push(call("recordedModels", { $obj: "datas" }, { $obj: table }));
  for (const pricer of ["plain", "custom"]) list.push(call("requestRows", { $obj: "datas" }, { $obj: pricer }));
  // A run's usage, request after request.
  const seq = (name, pricer, rows) => {
    list.push({ call: "usage", id: name, args: [] });
    for (const row of rows) list.push(call("addRequest", { $obj: name }, row, { $obj: pricer }));
    list.push(call("showUsage", { $obj: name }));
  };
  seq("u1", "plain", [{ data: { model: "gpt-6-astra", inputTokens: 190_000, cacheReadTokens: 10_000, outputTokens: 1000 } }, { data: { model: "gpt-6-astra", inputTokens: 190_000, cacheReadTokens: 10_000, outputTokens: 1000 } }]);
  seq("u2", "plain", [{ data: { model: "opus", resolvedModel: "claude-opus-5-5", inputTokens: 1000 } }, { data: { model: "mystery-model-9", inputTokens: 1000 } }, { data: { model: "claude-opus-5-5", inputTokens: 1000, speed: "fast" } }]);
  seq("u3", "plain", [{ data: { model: "<synthetic>", inputTokens: 5 } }]);
  seq("u4", "plain", [{ data: { model: "gpt-6-astra", inputTokens: 300_000, cacheReadTokens: 100, outputTokens: 10, speed: "ultrafast" } }, { data: { model: "gpt-6-astra", inputTokens: 1000, speed: "fast" } }, { data: { model: "gpt-6-astra", inputTokens: 1000, cacheReadTokens: 50_000 } }, { data: { model: "claude-opus-5-5", inputTokens: 10, cacheWriteTokens: 5, cacheWrite1hTokens: 4 } }]);
  seq("u5", "plain", [{ data: { model: "claude-opus-5-5", inputTokens: 1000 } }, { data: { model: "mystery", inputTokens: 1000 } }, { data: { model: "claude-opus-5-5", inputTokens: 1000 } }]);
  // Past 500 requests the rest fold into the last row: 502 of one kind, and 502 of mixed kinds.
  list.push({ call: "usage", id: "fold", args: [] }, call("addMany", { $obj: "fold" }, 502, "same"), call("showUsage", { $obj: "fold" }));
  list.push({ call: "usage", id: "fold2", args: [] }, call("addMany", { $obj: "fold2" }, 502, "mixed"), call("showUsage", { $obj: "fold2" }));
  // A usage that has other things in it already.
  list.push({ call: "usageFrom", id: "u6", args: [{ model: "x", requests: [{ model: "old", cost: 1 }], apiCost: 1.5, priced: true, speed: "fast", requestCount: 4, apiParts: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0.5 }, cacheSaved: 0.25 }] });
  list.push(call("addRequest", { $obj: "u6" }, { data: { model: "gpt-6-astra", inputTokens: 300_000, outputTokens: 10 } }, { $obj: "plain" }), call("showUsage", { $obj: "u6" }));
  list.push({ call: "usageFrom", id: "u7", args: [{ requests: null, priced: false, speed: "ultrafast" }] });
  list.push(call("addRequest", { $obj: "u7" }, { data: { model: "claude-opus-5-5", inputTokens: 5, speed: "fast" } }, { $obj: "plain" }), call("showUsage", { $obj: "u7" }));
  // The speed ledger.
  const ledgerSteps = (name, options, script) => {
    list.push({ call: "ledger", id: name, args: [options] });
    for (const step of script) list.push(call(step[0], { $obj: name }, ...step.slice(1)));
  };
  ledgerSteps("l1", {}, [
    ["record", { provider: "codex", model: "gpt-6-astra" }, 1000], ["used", { provider: "codex", model: "chatgpt/gpt-6-astra", since: 0 }], ["used", { provider: "codex", model: "gpt-6-astra", since: 2000 }],
    ["record", { provider: "claude", model: "opus", session: "a", speed: "fast" }, 1000], ["used", { provider: "claude", model: "opus", session: "b" }], ["used", { provider: "claude", model: "opus", session: "a" }], ["used", { provider: "claude", model: "opus" }], ["used", { provider: "claude", model: "OPUS" }],
    ["record", { provider: "claude", model: "opus", speed: "Priority", resolved: "claude-opus-5-5" }, 2000], ["used", { provider: "claude", model: "opus", session: "zzz" }], ["used", { provider: "claude", model: "claude/opus", session: "a", since: 1500 }],
    ["record", { provider: "claude", model: "opus", session: "c", speed: "turbo", resolved: "" }, 3000], ["used", { provider: "claude", model: "opus" }], ["used", { provider: "claude", model: "opus", since: 3001 }], ["used", { provider: "nobody", model: "opus" }],
    ["record", { provider: "x", model: " Y/Z ", speed: "ultrafast" }, 3_000_000], ["used", { provider: "x", model: "z" }], ["used", { provider: "claude", model: "opus" }], ["used", { provider: "x", model: "z", since: 3_000_001 }],
  ]);
  ledgerSteps("l2", { keepMs: 10, max: 3 }, [["record", { provider: "p", model: "m1" }, 0], ["record", { provider: "p", model: "m2" }, 1], ["record", { provider: "p", model: "m3" }, 2], ["record", { provider: "p", model: "m4" }, 3], ["used", { provider: "p", model: "m1" }], ["used", { provider: "p", model: "m2" }], ["used", { provider: "p", model: "m3" }], ["used", { provider: "p", model: "m4" }], ["record", { provider: "p", model: "m5" }, 12], ["used", { provider: "p", model: "m3" }], ["used", { provider: "p", model: "m4" }], ["used", { provider: "p", model: "m5" }]]);
  ledgerSteps("l3", { keepMs: 1000, max: 1 }, [["record", { provider: "p", model: "m1" }, 0], ["record", { provider: "p", model: "m2" }, 1], ["record", { provider: "p", model: "m3" }, 2], ["used", { provider: "p", model: "m1" }], ["used", { provider: "p", model: "m3" }]]);
  ledgerSteps("l4", { keepMs: 1000, max: 0 }, [["record", { provider: "p", model: "m1" }, 0], ["record", { provider: "p", model: "m2" }, 1], ["record", { provider: "p", model: "m3" }, 2], ["used", { provider: "p", model: "m1" }], ["used", { provider: "p", model: "m2" }], ["used", { provider: "p", model: "m3" }]]);
  ledgerSteps("l5", { keepMs: 1000, max: 2 }, [["record", { provider: "p", model: "m1" }, 0], ["record", { provider: "p", model: "m2" }, 1], ["record", { provider: "p", model: "m3" }, 2], ["used", { provider: "p", model: "m1" }], ["used", { provider: "p", model: "m2" }], ["used", { provider: "p", model: "m3" }]]);
  // Slim prices.
  list.push(call("slimOf", { ...DOC, ...ODD }), call("slimOf", { x: { mode: "chat", input_cost_per_token: 1, output_cost_per_token: 2, cache_read_input_token_cost_above_1hr_above_200k_tokens_ultrafast: 3, cache_creation_input_token_cost_priority: 4, input_cost_per_token_above_k_tokens: 5, provider_specific_entry: { fast: 2.5 }, fast: 9 }, y: { mode: "chat", input_cost_per_token: 1 }, z: { alias_of: "x", mode: "image" }, sample_spec: { alias_of: "q" }, w: { mode: "responses", input_cost_per_token: 1, output_cost_per_token: 2, provider_specific_entry: { fast: 0 } }, v: { mode: "responses", input_cost_per_token: 1, output_cost_per_token: 2, provider_specific_entry: { fast: -1 } }, u: [1], t: null, s: { mode: "chat", input_cost_per_token: 1, output_cost_per_token: 2, extra_cost: 4 } }), call("slimOf", null), call("slimOf", [1]), call("slimOf", "x"));
  // Backfill.
  const run = (model, usage) => ({ model, usage });
  const usage = (extra) => ({ input: 1_000_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 0, ...extra });
  list.push(call("backfill", [
    run({ provider: "claude", model: "opus" }, usage({ model: "claude-opus-5-5" })), run({ provider: "openrouter" }, usage({ model: "claude-opus-5-5" })), run({ provider: "claude" }, usage({ model: "claude-opus-5-5", billing: "plan", apiCost: 1 })), run({ provider: "claude" }, { input: 5, output: 5, model: "claude-opus-5-5" }),
    run({ provider: "codex" }, usage({ model: "mystery-1" })), run(undefined, usage({ model: "claude-opus-5-5" })), { usage: null }, {}, null, run({ provider: "copilot", model: "gpt-6" }, usage({ aiCredits: 5, speed: "fast" })), run({ provider: "openrouter", model: "claude-opus-5-5" }, usage({ cost: 0.5 })),
    run({ provider: "openrouter", model: "claude-opus-5-5" }, usage({ speed: "ultrafast" })), run({ provider: "claude" }, usage({ apiCost: 0 })), run({ provider: "x" }, { cacheWrite: 5 }), run({ provider: "x" }, usage({ cacheWrite: "5" })), run({ provider: "x", model: "opus" }, usage({ cacheWrite: 7 })), run({ provider: "" }, usage({ model: "claude-opus-5-5" })), run("x", usage({ model: "claude-opus-5-5" })),
    run({ provider: "openrouter", model: "gpt-6-astra" }, { input: 300_000, output: 0, cacheRead: 0, cacheWrite: 0 }),
  ], { $obj: "plain" }), call("backfill", [run({ provider: "claude" }, usage({ model: "claude-opus-5-5" }))], { $obj: "oddp" }));
  // Runs billed as an API key with no provider to say so.
  const billed = (billing) => ({ billing, apiCost: 1, cost: 1, input: 5 });
  list.push(call("repair", [
    run({ provider: "openrouter" }, billed("api")), run({ model: "gpt-6" }, billed("api")), run(undefined, billed("api")), run({ provider: "" }, billed("api")), run({ provider: null }, billed("api")),
    run(undefined, billed("plan")), run(undefined, billed("credits")), run(undefined, billed("local")), run(undefined, billed("unknown")), run(undefined, { apiCost: 1, cost: 1 }), run(undefined, { billing: "api" }), { usage: null }, {}, null,
  ]));
  // The shipped table.
  const shipped = ["opus", "sonnet", "haiku", "fable", "claude-opus-5-5", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gemini-4-neon", "mai-code-2", "claude-haiku-4-5-20251001", "claude/opus", "gpt-6.2-astra-fast", "mystery"];
  list.push(call("shippedSize"));
  for (const model of shipped) list.push(call("shippedKey", model), call("shippedCost", model, { input: M / 10, output: 1000, cacheRead: 5000, cacheWrite: 7000 }), call("shippedCost", model, { input: 1_200_000, output: 10, cacheWrite: 5, cacheWrite1h: 5, speed: "ultrafast" }));
  list.push(call("shippedAlias", "claude-opus-latest"), call("shippedAlias", "claude-sonnet-latest"), call("shippedAlias", "claude-haiku-latest"), call("shippedAlias", "claude-fable-latest"), call("shippedAlias", "nothing"));
  list.push(call("clear"));

    return play(list, {
    clear: () => clearModelAliases(),
    note: (a, r) => noteModelAlias(a, r),
    table: (doc) => parseRateTable(doc),
    tableView: (table) => tableJson(table),
    rateOf: (entry) => rateJson(rateOf(entry)),
    priceKey: (table, model, resolved) => priceKey(table, model, { resolved }),
    const: (value) => value,
    priceKeys: (table, models) => models.map((model) => priceKey(table, model)),
    // The numbers of a cost in the order of its keys: `priced` checks the keys.
    requestCosts: (table, key, requests) => requests.map((request) => Object.values(requestCost(table.get(key), request))),
    priced: (pricer, requests) => requests.map((request) => { const found = pricer.lookup(request.model ?? "", request.resolvedModel); return { cost: pricer.cost(request), parts: pricer.parts(request), found: found ? { key: found.key, override: !!found.override } : null }; }),
    billingsOf: (kinds) => kinds.map((facts) => billingOf(facts)),
    recordedModels: (datas, table) => datas.map((data) => recordedModel(data, { table })),
    requestRows: (datas, pricer) => datas.filter(Boolean).map((data) => { const made = rowJson(requestRow(data, pricer)); return { row: Object.values(made.row), parts: made.parts && Object.values(made.parts) }; }),
    pricer: (table, overrides) => new Pricer({ table, overrides }),
    overrideRateOf: (prices) => rateJson(overrideRate(prices)),
    speedOf: (value) => speedOf(value) ?? null,
    priceInfo: (model, pricer, overrides) => priceInfo(model, pricer, overrides),
    priceInfoSourced: (spec) => priceInfo("opus", new Pricer({ table: parseRateTable(DOC), source: "litellm" in spec ? { kind: "litellm", fetchedAt: spec.litellm } : "shipped" in spec ? { kind: "shipped", fetchedAt: spec.shipped } : undefined }), {}),
    billingOf: (facts) => billingOf(facts),
    setProviderBilling: (provider, hint) => setProviderBilling(provider, hint),
    recordedModel: (data, table) => recordedModel(data, { table }),
    requestRow: (data, pricer) => rowJson(requestRow(data, pricer)),
    usage: () => ({}),
    usageFrom: (value) => structuredClone(value),
    addRequest: (usage, spec, pricer) => { addRequest(usage, spec.data ? requestRow(spec.data, pricer) : { ...spec.row }); return view(usage); },
    showUsage: (usage) => view(usage),
    addMany: (usage, count, kind) => {
      for (let i = 0; i < count; i++) {
        if (kind === "same") addRequest(usage, { model: "m", input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.001 });
        else addRequest(usage, i % 7 === 6 ? { model: "m", input: 3, output: 4, cacheRead: 5, cacheWrite: 6, cacheWrite1h: 2, speed: i % 2 ? "fast" : "ultrafast", cost: null } : { model: "m", input: 1, output: 2, cacheRead: 1, cacheWrite: 1, cacheWrite1h: 1, speed: "fast", cost: 0.0003 + i * 1e-5 });
      }
    },
    ledger: ({ keepMs, max } = {}) => { const clock = { t: 0 }; const ledger = new SpeedLedger({ keepMs, max, now: () => clock.t }); ledger.clock = clock; return ledger; },
    record: (ledger, entry, now) => { ledger.clock.t = now; ledger.record(entry); return ledger.entries.length; },
    used: (ledger, query) => ledger.used(query),
    slimOf: (doc) => slimPrices(doc),
    backfill: (runs, pricer) => { const copy = structuredClone(runs); const changed = backfillRunPrices(copy, pricer); return { changed, runs: copy.map((run) => ({ model: run?.model ?? null, usage: run?.usage ?? null })) }; },
    repair: (runs) => { const copy = structuredClone(runs); const changed = repairProviderlessBilling(copy); return { changed, runs: copy.map((run) => ({ model: run?.model ?? null, usage: run?.usage ?? null })) }; },
    shippedSize: () => shippedTable().size,
    shippedKey: (model) => priceKey(shippedTable(), model),
    shippedCost: (model, request) => { const key = priceKey(shippedTable(), model); return key ? { key, ...requestCost(shippedTable().get(key), request) } : null; },
    shippedAlias: (name) => shippedTable().aliases.get(name) ?? null,
  });
}
