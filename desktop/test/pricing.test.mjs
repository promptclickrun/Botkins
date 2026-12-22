// The pricing engine (desktop/pricing): API list price per model request, billing kinds and speed.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordCanvas } from "../desktop/canvas.mjs";
import { Pricer, SpeedLedger, addRequest, billingOf, parseRateTable, priceKey, requestCost, requestRow, setProviderBilling, shippedTable, speedLedger } from "../desktop/pricing/index.mjs";
import { PriceRefresh, slimPrices } from "../desktop/pricing/refresh.mjs";
import { runApiCost, runCost, usageReport } from "../desktop/usage.mjs";
import { copilotUsageData } from "../desktop/providers/copilot/index.mjs";
import { claudeRequests } from "../desktop/providers/claude/index.mjs";

const M = 1_000_000;
const near = (actual, expected, why) => assert.ok(Math.abs(actual - expected) < 1e-9, `${why}: ${actual} != ${expected}`);

// LiteLLM's entries as they are today (list prices per token).
const OPUS = {
  input_cost_per_token: 4e-6,
  output_cost_per_token: 2e-5,
  cache_read_input_token_cost: 2e-7,
  cache_creation_input_token_cost: 5e-6,
  cache_creation_input_token_cost_above_1hr: 8e-6,
  provider_specific_entry: { us: 1.1, fast: 2 },
  mode: "chat",
};
const ASTRA = {
  input_cost_per_token: 1e-5,
  output_cost_per_token: 5e-5,
  cache_read_input_token_cost: 1e-6,
  cache_creation_input_token_cost: 1.25e-5,
  input_cost_per_token_above_272k_tokens: 2e-5,
  output_cost_per_token_above_272k_tokens: 7.5e-5,
  cache_read_input_token_cost_above_272k_tokens: 2e-6,
  input_cost_per_token_priority: 2e-5,
  output_cost_per_token_priority: 1e-4,
  cache_read_input_token_cost_priority: 2e-6,
  input_cost_per_token_ultrafast: 6e-5,
  output_cost_per_token_ultrafast: 3e-4,
  cache_read_input_token_cost_ultrafast: 6e-6,
  input_cost_per_token_above_272k_tokens_priority: 4e-5,
  output_cost_per_token_above_272k_tokens_priority: 1.5e-4,
  mode: "chat",
};
const DOC = {
  "claude-opus-5-5": OPUS,
  "claude-opus-latest": { alias_of: "claude-opus-5-5" },
  "gpt-6-astra": ASTRA,
  "github_copilot/gemini-4-neon": { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, mode: "chat" },
  "dall-e": { output_cost_per_image: 0.04, mode: "image_generation" },
};
const table = parseRateTable(slimPrices(DOC));
const price = new Pricer({ table });
const opus = table.get("claude-opus-5-5");
const astra = table.get("gpt-6-astra");

test("Opus 5.5 at list price: $4 in, $0.20 cache read, $5 5-minute write, $8 1-hour write, $20 out per 1M", () => {
  near(requestCost(opus, { input: M }).total, 4, "input");
  near(requestCost(opus, { cacheRead: M }).total, 0.2, "cache read");
  near(requestCost(opus, { cacheWrite: M }).total, 5, "5-minute write");
  near(requestCost(opus, { cacheWrite: M, cacheWrite1h: M }).total, 8, "1-hour write");
  near(requestCost(opus, { cacheWrite: 2 * M, cacheWrite1h: M }).total, 13, "mixed writes");
  near(requestCost(opus, { output: M }).total, 20, "output");
});

test("Opus fast mode is base x provider_specific_entry.fast (2x), 1-hour writes included", () => {
  near(requestCost(opus, { input: M, output: M, speed: "fast" }).total, 48, "fast in + out");
  near(requestCost(opus, { cacheWrite: M, cacheWrite1h: M, speed: "fast" }).total, 16, "fast 1-hour write");
  // Opus has no ultrafast: it keeps the standard rate, never a made-up one.
  near(requestCost(opus, { input: M, speed: "ultrafast" }).total, 4, "no ultrafast");
});

test("GPT-6-astra: $10 / $1 / $50, the _priority and _ultrafast fields, and the above-272k tier", () => {
  near(requestCost(astra, { input: M / 10, output: M / 10 }).total, 6, "base");
  near(requestCost(astra, { cacheRead: M / 10 }).total, 0.1, "cache read");
  near(requestCost(astra, { input: M / 10, output: M / 10, speed: "fast" }).total, 12, "priority");
  near(requestCost(astra, { input: M / 10, output: M / 10, speed: "ultrafast" }).total, 36, "ultrafast");
  // A 300k prompt bills every token at the tier, its output too.
  near(requestCost(astra, { input: 300_000, output: 10_000 }).total, 300_000 * 2e-5 + 10_000 * 7.5e-5, "above 272k");
  near(requestCost(astra, { input: 300_000, output: 10_000, speed: "fast" }).total, 300_000 * 4e-5 + 10_000 * 1.5e-4, "above 272k priority");
  // The cache write rate has no tier field: it keeps the base's ratio to input (1.25x).
  near(requestCost(astra, { input: 200_000, cacheWrite: 100_000 }).total, 200_000 * 2e-5 + 100_000 * 2.5e-5, "tier cache write by ratio");
  // A tier without an ultrafast rate falls back to the base ultrafast.
  near(requestCost(astra, { input: 300_000, speed: "ultrafast" }).total, 300_000 * 6e-5, "ultrafast tier fallback");
});

test("tiers are per request: two 200k requests stay at base, though their sum is 400k", () => {
  const usage = {};
  for (let i = 0; i < 2; i++) addRequest(usage, requestRow({ model: "gpt-6-astra", inputTokens: 190_000, cacheReadTokens: 10_000, outputTokens: 1000 }, price));
  near(usage.apiCost, 2 * (190_000 * 1e-5 + 10_000 * 1e-6 + 1000 * 5e-5), "per request");
  const whole = requestRow({ model: "gpt-6-astra", inputTokens: 380_000, cacheReadTokens: 20_000, outputTokens: 2000 }, price).cost;
  assert.ok(whole > usage.apiCost * 1.5, "the summed turn would have hit the tier");
  assert.equal(usage.requests.length, 2);
  assert.equal(usage.priced, true);
});

test("aliases resolve to the price key; Claude Code's resolved model wins over the alias", () => {
  assert.equal(priceKey(table, "opus"), "claude-opus-latest");
  assert.equal(priceKey(table, "opus", { resolved: "claude-opus-5-5" }), "claude-opus-5-5");
  assert.equal(priceKey(table, "claude-opus-5.5"), "claude-opus-5-5");
  assert.equal(priceKey(table, "claude-opus-5-5[1m]"), "claude-opus-5-5");
  // A reseller's entry gives its bare name, when the table has no first-party one.
  assert.equal(priceKey(table, "gemini-4-neon"), "gemini-4-neon");
  assert.equal(priceKey(table, "github_copilot/gemini-4-neon"), "github_copilot/gemini-4-neon");
  assert.equal(priceKey(table, "GPT-6-astra"), "gpt-6-astra");
  // A family without a "-latest" alias in the table stays unpriced.
  assert.equal(priceKey(table, "sonnet"), null);
  const row = requestRow({ model: "opus", resolvedModel: "claude-opus-5-5", inputTokens: M }, price);
  assert.equal(row.model, "claude-opus-5-5");
  near(row.cost, 4, "resolved price");
});

test("the shipped snapshot prices the models Botkins runs, and its aliases", () => {
  const shipped = shippedTable();
  for (const model of ["opus", "sonnet", "fable", "claude-opus-5-5", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gemini-4-neon", "mai-code-2"]) assert.ok(priceKey(shipped, model), model);
  near(requestCost(shipped.get("gpt-6.2-astra"), { input: M / 10 }).total, 0.8, "gpt-6.2-astra input");
  near(requestCost(shipped.get("gpt-6.2-astra"), { input: 300_000 }).total, 300_000 * 1.6e-5, "gpt-6.2-astra above 272k");
  near(requestCost(shipped.get(priceKey(shipped, "opus")), { output: M }).total, 20, "opus output");
  // Only chat models and token prices are shipped.
  const raw = JSON.parse(readFileSync(new URL("../desktop/pricing/prices.json", import.meta.url), "utf8"));
  assert.ok(Object.values(raw).every((entry) => entry.alias_of || Object.keys(entry).every((key) => key === "fast" || /_cost/.test(key))));
});

test("an unknown model is unpriced: cost null and priced false, never $0", () => {
  const usage = {};
  addRequest(usage, requestRow({ model: "opus", resolvedModel: "claude-opus-5-5", inputTokens: 1000 }, price));
  addRequest(usage, requestRow({ model: "mystery-model-9", inputTokens: 1000 }, price));
  assert.equal(usage.requests[1].cost, null);
  assert.equal(usage.priced, false);
  assert.equal(runApiCost({ usage }), null);
  const none = {};
  addRequest(none, requestRow({ model: "<synthetic>", inputTokens: 5 }, price));
  assert.equal(none.apiCost, undefined);
  assert.equal(none.priced, false);
});

test("overrides price a model per 1M tokens, ahead of the table", () => {
  const custom = new Pricer({ table, overrides: { "my-llama": { input: 1, output: 2 }, opus: { input: 10, output: 10, cacheRead: 1 } } });
  near(custom.cost({ model: "my-llama", input: M, output: M, cacheRead: M }), 4, "cache read falls back to input");
  near(custom.cost({ model: "opus", cacheRead: M }), 1, "override wins");
});

test("billing kinds: plan via any harness, api on a key, Copilot credits, local", () => {
  assert.equal(billingOf({ provider: "claude" }), "plan");
  assert.equal(billingOf({ provider: "codex" }), "plan");
  assert.equal(billingOf({ provider: "claude", metered: true }), "api");
  assert.equal(billingOf({ provider: "copilot" }), "credits");
  assert.equal(billingOf({ provider: "openrouter" }), "api");
  assert.equal(billingOf({ provider: "openai-api", local: true }), "local");
  for (const provider of [undefined, null, ""]) assert.equal(billingOf({ provider }), "unknown", "no provider is never an API key");
  assert.equal(billingOf(), "unknown");
  assert.equal(billingOf({ metered: true }), "unknown");
  setProviderBilling("openai-api", { local: true });
  setProviderBilling("claude", { metered: true });
  try {
    assert.equal(billingOf({ provider: "openai-api" }), "local");
    assert.equal(billingOf({ provider: "claude" }), "api");
  } finally {
    setProviderBilling("openai-api", null);
    setProviderBilling("claude", null);
  }
});

const turn = (model) => ({ id: "r1", chatId: "c1", time: Date.now() - 1000, status: "Done", model });
const usageEvent = (data) => ({ type: "assistant.usage", data });

test("a plan turn run by the Copilot harness through the gateway records no credits and no cost", () => {
  const run = turn({ model: "opus", provider: "claude", harness: "copilot" });
  // What the Copilot runtime reports for a request it sent to the gateway's Claude plan.
  const data = copilotUsageData({ model: "claude/opus", inputTokens: 700_000, outputTokens: 10_000, cacheReadTokens: 600_000, cacheWriteTokens: 50_000, copilotUsage: { totalNanoAiu: 52_690_762_500 } });
  assert.ok(data.aiCredits > 0, "the runtime does report credits");
  speedLedger.record({ provider: "claude", model: "opus", session: "c1", speed: "fast", resolved: "claude-opus-5-5" });
  recordCanvas(run, { id: "c1" }, null, usageEvent(data));
  const u = run.usage;
  assert.equal(u.billing, "plan");
  assert.equal(u.aiCredits, undefined);
  assert.equal(u.cost, undefined);
  assert.equal(runCost(run), null);
  // Priced at API price, at the model and the speed the plan really used.
  assert.equal(u.requests[0].model, "claude-opus-5-5");
  assert.equal(u.speed, "fast");
  near(u.apiCost, 2 * (50_000 * 4e-6 + 600_000 * 2e-7 + 50_000 * 5e-6 + 10_000 * 2e-5), "fast plan request at API price");
});

test("a Copilot model API turn keeps aiCredits = nanoAiu / 1e9 and cost = credits x $0.01", () => {
  const run = turn({ model: "gemini-4-neon", provider: "copilot", harness: "copilot" });
  const data = copilotUsageData({ model: "gemini-4-neon", inputTokens: 100_000, outputTokens: 1000, cacheReadTokens: 80_000, copilotUsage: { totalNanoAiu: 4_100_000_000 } });
  recordCanvas(run, { id: "c2" }, null, usageEvent(data));
  assert.equal(run.usage.billing, "credits");
  near(run.usage.aiCredits, 4.1, "credits");
  near(run.usage.cost, 0.041, "cost");
  near(runCost(run), 0.041, "runCost");
  // Priced by the shipped table, where Google's own entry has a cache read rate.
  near(run.usage.apiCost, 20_000 * 3e-6 + 80_000 * 1.5e-7 + 1000 * 1.5e-5, "API price");
});

test("an API-key turn's cost is the provider's figure, else its API price", () => {
  setProviderBilling("claude", { metered: true });
  try {
    const run = turn({ model: "opus", provider: "claude", harness: "claude" });
    recordCanvas(run, { id: "c3" }, null, usageEvent({ inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0.5, model: "opus", requests: [{ model: "claude-opus-5-5", inputTokens: 10, outputTokens: 10 }] }));
    assert.equal(run.usage.billing, "api");
    near(run.usage.cost, 0.5, "reported");
    const keyed = turn({ model: "gpt-6-astra", provider: "openrouter", harness: "pi" });
    recordCanvas(keyed, { id: "c4" }, null, usageEvent({ inputTokens: M, outputTokens: 0, model: "gpt-6-astra" }));
    assert.equal(keyed.usage.billing, "api");
    assert.equal(keyed.usage.cost, keyed.usage.apiCost);
  } finally {
    setProviderBilling("claude", null);
  }
});

test("Claude Code's stream gives one row per request with 1-hour writes and speed", () => {
  const rows = claudeRequests([
    { model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 20 }, speed: "fast" } },
    { model: "claude-opus-5-5", usage: { input_tokens: 3, output_tokens: 1 } },
  ]);
  assert.deepEqual(rows[0], { model: "claude-opus-5-5", inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 50, cacheWrite1hTokens: 20, speed: "fast" });
  assert.equal(rows.length, 2);
  const fallback = claudeRequests([], { opus: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, cacheCreationEphemeral1hInputTokens: 4, canonicalModel: "claude-opus-5-5" } });
  assert.equal(fallback[0].model, "claude-opus-5-5");
  assert.equal(fallback[0].cacheWrite1hTokens, 4);
});

test("the speed ledger finds a request by provider, model and session, after the run began", () => {
  const ledger = new SpeedLedger({ now: () => 1000 });
  ledger.record({ provider: "codex", model: "gpt-6-astra", speed: undefined });
  assert.deepEqual(ledger.used({ provider: "codex", model: "chatgpt/gpt-6-astra", since: 0 }), { speed: undefined, model: null });
  assert.equal(ledger.used({ provider: "codex", model: "gpt-6-astra", since: 2000 }), null);
  ledger.record({ provider: "claude", model: "opus", session: "a", speed: "fast" });
  assert.equal(ledger.used({ provider: "claude", model: "opus", session: "b" }), null);
  assert.equal(ledger.used({ provider: "claude", model: "opus", session: "a" }).speed, "fast");
});

test("old runs stay readable: no apiCost is unpriced, their cost reads as before, the fake plan credits don't", () => {
  const old = { time: Date.now(), status: "Done", chatId: "c", model: { model: "gpt-6.2-sol", provider: "codex" }, usage: { input: 1, output: 1, cost: 0.2 } };
  assert.equal(runApiCost(old), null);
  near(runCost(old), 0.2, "old cost");
  const fake = { ...old, model: { model: "opus", provider: "claude", harness: "copilot" }, usage: { input: 1, output: 1, cost: 5.27, aiCredits: 527 } };
  assert.equal(runCost(fake), null);
  const report = usageReport({ runs: [old, fake], chats: [], bots: [] }, { days: 7, timeZone: "UTC" });
  near(report.totals.cost, 0.2, "spend");
  assert.equal(report.totals.aiCredits, 0);
  assert.equal(report.totals.apiPriced, 0);
  assert.equal(report.totals.billing.unknown.turns, 2);
});

test("the report keeps billing kinds apart", () => {
  const at = Date.now();
  const runs = [
    { time: at, status: "Done", chatId: "c", model: { provider: "claude", harness: "copilot" }, usage: { input: 1, output: 1, apiCost: 2, priced: true, billing: "plan" } },
    { time: at, status: "Done", chatId: "c", model: { provider: "copilot", harness: "copilot" }, usage: { input: 1, output: 1, apiCost: 1, priced: true, billing: "credits", cost: 0.04, aiCredits: 4 } },
    { time: at, status: "Done", chatId: "c", model: { provider: "openrouter", harness: "pi" }, usage: { input: 1, output: 1, apiCost: 0.5, priced: true, billing: "api", cost: 0.5 } },
    { time: at, status: "Done", chatId: "c", model: { provider: "openai-api", harness: "pi" }, usage: { input: 1, output: 1, priced: false, billing: "local" } },
  ];
  const { totals } = usageReport({ runs, chats: [], bots: [] }, { days: 7, timeZone: "UTC" });
  near(totals.apiCost, 3.5, "API price of all priced turns");
  assert.equal(totals.apiPriced, 3);
  near(totals.billing.plan.apiCost, 2, "plan at API price");
  assert.equal(totals.billing.plan.cost, 0);
  near(totals.billing.credits.aiCredits, 4, "credits");
  near(totals.billing.api.cost, 0.5, "key spend");
  assert.equal(totals.billing.local.turns, 1);
});

test("requests past 500 fold into the last row", () => {
  const usage = {};
  for (let i = 0; i < 502; i++) addRequest(usage, { model: "m", input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.001 });
  assert.equal(usage.requests.length, 500);
  assert.equal(usage.requests.at(-1).input, 3);
  near(usage.apiCost, 0.502, "sum kept");
});

test("refresh: a fetched file replaces the snapshot, a failure keeps it, an ETag skips an unchanged file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "prices-"));
  try {
    const big = Object.fromEntries([...shippedTable().keys()].slice(0, 3000).map((key, i) => [key + "-x" + i, { ...OPUS }]));
    const calls = [];
    let answer = () => new Response(JSON.stringify(big), { headers: { etag: "v1" } });
    const refresh = new PriceRefresh(dir, { fetch: async (url, init) => (calls.push(init?.headers ?? {}), answer()), now: () => 0 });
    refresh.apply({});
    assert.equal(await refresh.refresh({ force: true }), true);
    assert.equal(refresh.source.kind, "litellm");
    answer = () => new Response(null, { status: 304 });
    assert.equal(await refresh.refresh({ force: true }), false);
    assert.equal(calls[1]["if-none-match"], "v1");
    answer = () => {
      throw new Error("offline");
    };
    assert.equal(await refresh.refresh({ force: true }), false);
    const again = new PriceRefresh(dir, { fetch: async () => answer() });
    assert.equal(again.source.kind, "litellm");
    assert.ok(again.table.size >= 3000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
