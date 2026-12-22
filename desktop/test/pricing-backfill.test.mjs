// Runs from before pricing get an API price and a billing kind once (desktop/pricing/backfill.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Pricer, parseRateTable } from "../desktop/pricing/index.mjs";
import { backfillRunPrices, repairProviderlessBilling } from "../desktop/pricing/backfill.mjs";

const price = new Pricer({ table: parseRateTable({ "claude-opus-5-5": { input_cost_per_token: 4e-6, output_cost_per_token: 2e-5, cache_read_input_token_cost: 2e-7, cache_creation_input_token_cost: 5e-6 } }) });
const usage = (extra) => ({ input: 1_000_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 0, ...extra });

test("an old run is priced as one request and billed by its provider", () => {
  const plan = { model: { provider: "claude", model: "opus" }, usage: usage({ model: "claude-opus-5-5" }) };
  const key = { model: { provider: "openrouter" }, usage: usage({ model: "claude-opus-5-5" }) };
  assert.equal(backfillRunPrices([plan, key], price), 2);
  assert.equal(plan.usage.billing, "plan");
  assert.equal(plan.usage.apiCost, 4 + 2 + 0.2);
  assert.equal(plan.usage.cost, undefined, "a plan turn records no spend");
  assert.equal(key.usage.billing, "api");
  assert.equal(key.usage.cost, key.usage.apiCost, "a key's spend is its API price when none was reported");
  assert.equal(plan.usage.requests, undefined, "no made-up request rows");
});

test("priced, pre-cache-counting and unknown-model runs are handled without guessing", () => {
  const priced = { model: { provider: "claude" }, usage: usage({ model: "claude-opus-5-5", billing: "plan", apiCost: 1 }) };
  const oldCounting = { model: { provider: "claude" }, usage: { input: 5, output: 5, model: "claude-opus-5-5" } };
  const unknown = { model: { provider: "codex" }, usage: usage({ model: "mystery-1" }) };
  const noProvider = { usage: usage({ model: "claude-opus-5-5" }) };
  assert.equal(backfillRunPrices([priced, oldCounting, unknown, noProvider, { usage: null }], price), 2);
  assert.equal(priced.usage.apiCost, 1);
  assert.equal(oldCounting.usage.billing, undefined);
  assert.equal(unknown.usage.billing, "plan");
  assert.equal(unknown.usage.priced, false, "unpriced, never $0");
  assert.equal(noProvider.usage.billing, undefined, "billing stays unknown without a provider");
  assert.equal(noProvider.usage.apiCost, 6.2);
  assert.equal(backfillRunPrices([priced, unknown, noProvider], price), 0, "runs once");
});

test("runs billed as an API key with no provider become unknown and lose the charge, once (#1347)", () => {
  const stored = () => ({ upkeep: "dream", model: { model: "gpt-x" }, usage: usage({ model: "gpt-x", billing: "api", apiCost: 0.4, priced: true, cost: 0.4 }) });
  const broken = stored();
  const noModel = { ...stored(), model: undefined };
  const key = { ...stored(), model: { model: "gpt-x", provider: "openrouter" } };
  const credits = { model: { model: "gpt-x" }, usage: usage({ billing: "credits", cost: 0.02, aiCredits: 2 }) };
  const before = structuredClone([key, credits]);
  assert.equal(repairProviderlessBilling([broken, noModel, key, credits, { usage: null }, null]), 2);
  for (const run of [broken, noModel]) {
    assert.equal(run.usage.billing, "unknown");
    assert.equal("cost" in run.usage, false);
    assert.equal(run.usage.apiCost, 0.4, "the API price stays as an estimate");
  }
  assert.equal(broken.model.provider, undefined, "a provider is never guessed from the model's name");
  assert.deepEqual([key, credits], before);
  assert.equal(repairProviderlessBilling([broken, noModel, key, credits]), 0, "runs once");
});
