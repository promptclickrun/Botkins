// The one pricing engine: what a model request would cost at the provider's public list price
// ("API price"), whatever paid for it. Every harness and backend sends its usage through here
// (canvas.mjs prices each request of a turn as it is recorded).
//
// The rate logic is a port of T3 Code's usage pricing (MIT, apps/server/src/usage/usagePricing.ts,
// github.com/pingdotgg/t3code). Prices come from LiteLLM's model_prices_and_context_window.json
// (MIT), shipped slim in prices.json (scripts/slim-prices.mjs) and refreshed daily (refresh.mjs).
//
//   speed rates      fast = the `_priority` fields, else base x provider_specific_entry.fast (kept
//                    as `fast` in the snapshot); ultrafast = the `_ultrafast` fields.
//   context tiers    a request whose prompt exceeds a tier's threshold bills every token at that tier.
//                    Tiers are per request: a turn's summed tokens must never pick a tier.
//   cache writes     5-minute writes at cache_creation_input_token_cost, 1-hour writes at
//                    cache_creation_input_token_cost_above_1hr (the 5-minute rate when unlisted).
//   fallbacks        a missing cache rate keeps the base model's ratio to input, else input.
//
// A model the table doesn't know is unpriced: its cost is null, never 0.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isFamilyAlias, resolveAlias } from "../model-ids.mjs";

const PER_MILLION = 1_000_000;
const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

// Missing cache rates fall back by the base rates' ratio to input, else to input itself; a missing
// 1-hour write rate falls back to the 5-minute one.
function readTokenRates(entry, suffix, standard, outputFallback) {
  const input = finite(entry["input_cost_per_token" + suffix]);
  const output = finite(entry["output_cost_per_token" + suffix]) ?? outputFallback ?? null;
  if (input === null || output === null) return null;
  const cacheRate = (name, field, fallback = input) =>
    finite(entry[name + suffix]) ?? (standard && standard.input > 0 ? (standard[field] / standard.input) * input : fallback);
  const cacheWrite = cacheRate("cache_creation_input_token_cost", "cacheWrite");
  // LiteLLM puts `_above_1hr` before the tier and speed suffixes.
  return {
    input,
    output,
    cacheRead: cacheRate("cache_read_input_token_cost", "cacheRead"),
    cacheWrite,
    cacheWrite1h: cacheRate("cache_creation_input_token_cost_above_1hr", "cacheWrite1h", cacheWrite),
  };
}

const scale = (rates, multiple) => Object.fromEntries(Object.entries(rates).map(([key, value]) => [key, value * multiple]));

function fastMultiplier(entry) {
  const fast = finite(entry.fast ?? entry.provider_specific_entry?.fast);
  return fast !== null && fast > 0 ? fast : null;
}

function readSpeedRates(entry, standard, suffix = "") {
  const multiple = fastMultiplier(entry);
  return {
    ...standard,
    fast: multiple === null ? readTokenRates(entry, suffix + "_priority", standard) : scale(standard, multiple),
    ultrafast: readTokenRates(entry, suffix + "_ultrafast", standard),
  };
}

const TIER_KEY = /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority|_ultrafast)?$/;

// A tier's missing fields fall back to the base rates, so a priority-only tier still prices standard requests at base.
function readContextTiers(entry, base) {
  const thresholds = new Set();
  for (const key of Object.keys(entry)) {
    const match = TIER_KEY.exec(key);
    if (match) thresholds.add(match[1]);
  }
  return [...thresholds]
    .map((threshold) => {
      const suffix = "_above_" + threshold + "k_tokens";
      const standard = readTokenRates(entry, suffix, base, base.output) ?? base;
      return { threshold: Number(threshold) * 1000, rate: readSpeedRates(entry, standard, suffix) };
    })
    .sort((a, b) => b.threshold - a.threshold);
}

/** One model's rates from a LiteLLM entry, or null when it lacks an input or output price. */
export function rateOf(entry) {
  if (!entry || typeof entry !== "object") return null;
  const standard = readTokenRates(entry, "");
  if (!standard) return null;
  return { ...readSpeedRates(entry, standard), tiers: readContextTiers(entry, standard) };
}

// LiteLLM prefixes for the model makers' own APIs: their price wins for a bare name.
const FIRST_PARTY = new Set(["anthropic", "deepseek", "gemini", "meta", "mistral", "openai", "xai"]);
const bare = (key) => key.slice(key.lastIndexOf("/") + 1);
// Only Bedrock's base id gives a bare name; its regional ids carry markups.
const bedrockBase = (key) => (key.startsWith("anthropic.") ? key.slice("anthropic.".length) : key);
const normal = (model) => String(model ?? "").trim().toLowerCase();

/**
 * The rate table of a LiteLLM document (full or slim): Map<lowercase name, rate>. An entry with
 * `alias_of` takes its target's rate. A bare model name (no provider prefix) is added for a
 * prefixed entry when the bare name isn't listed, the first party's price winning.
 */
export function parseRateTable(document) {
  const table = new Map();
  if (!document || typeof document !== "object") return table;
  const aliases = [];
  for (const [name, entry] of Object.entries(document)) {
    if (!entry || typeof entry !== "object") continue;
    const key = normal(name);
    if (!key || key === "sample_spec") continue;
    if (typeof entry.alias_of === "string") {
      aliases.push([key, normal(entry.alias_of)]);
      continue;
    }
    const rate = rateOf(entry);
    if (rate) table.set(key, rate);
  }
  for (const [alias, target] of aliases) if (table.has(target) && !table.has(alias)) table.set(alias, table.get(target));
  // Which id each alias stands for ("claude-opus-latest" → "claude-opus-5-5"), for desktop/model-ids.mjs.
  table.aliases = new Map(aliases);
  const candidates = new Map();
  for (const [key, rate] of table) {
    const slash = key.indexOf("/");
    const alias = slash === -1 ? bedrockBase(key) : bare(key);
    if (!alias || alias === key || table.has(alias)) continue;
    const firstParty = slash !== -1 && FIRST_PARTY.has(key.slice(0, slash));
    const held = candidates.get(alias);
    if (!held || (firstParty && !held.firstParty)) candidates.set(alias, { rate, firstParty });
    else if (held.rate && firstParty === held.firstParty && !sameRate(held.rate, rate)) candidates.set(alias, { rate: null, firstParty });
  }
  for (const [alias, { rate }] of candidates) if (rate) table.set(alias, rate);
  return table;
}

const RATE_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"];
const sameTokens = (a, b) => (a && b ? RATE_FIELDS.every((field) => a[field] === b[field]) : a === b);
// Two resellers' rates agree only when their base, speeds and tiers all do; else the bare name stays unpriced.
const sameRate = (a, b) =>
  sameTokens(a, b) && sameTokens(a.fast, b.fast) && sameTokens(a.ultrafast, b.ultrafast) && a.tiers.length === b.tiers.length && a.tiers.every((tier, i) => tier.threshold === b.tiers[i].threshold && sameTokens(tier.rate, b.tiers[i].rate));

/** Rates from a person's override, per 1M tokens: { input, output, cacheRead?, cacheWrite? }. */
export function overrideRate(prices) {
  const input = finite(prices?.input);
  const output = finite(prices?.output);
  if (input === null || output === null || input < 0 || output < 0) return null;
  const cacheWrite = (finite(prices.cacheWrite) ?? input) / PER_MILLION;
  return { input: input / PER_MILLION, output: output / PER_MILLION, cacheRead: (finite(prices.cacheRead) ?? input) / PER_MILLION, cacheWrite, cacheWrite1h: cacheWrite, fast: null, ultrafast: null, tiers: [] };
}

// Names that don't say which model: a bare family name changes with each generation.
const AMBIGUOUS = new Set(["<synthetic>", "synthetic", "opus", "sonnet", "haiku", "fable", "default", "auto", "best"]);
// Claude Code's own short names, for when no resolved model was reported: today's model for each family.
// Only used when the table says what that family's "-latest" alias is.
const FAMILY_LATEST = { opus: "claude-opus-latest", sonnet: "claude-sonnet-latest", haiku: "claude-haiku-latest", fable: "claude-fable-latest" };

/**
 * The table's key for a recorded model id, or null when it can't be priced. Drops a bracketed
 * variant (Claude's `[1m]`), a provider prefix the table doesn't know, a dated or `-fast` suffix
 * where the table has the base, and turns dots between digits into dashes for Anthropic's ids.
 * A bare family name (`opus`) resolves only through `resolved` (Claude Code's resolvedModel) or
 * the table's `-latest` alias.
 */
export function priceKey(table, model, { resolved } = {}) {
  if (resolved) {
    const key = priceKey(table, resolved);
    if (key) return key;
  }
  let key = normal(model);
  const bracket = key.indexOf("[");
  if (bracket !== -1) key = key.slice(0, bracket);
  if (!key) return null;
  if (table.has(key)) return key;
  const name = bare(key);
  if (AMBIGUOUS.has(name)) {
    // What the provider's catalog said the alias stands for today (desktop/model-ids.mjs), else the table's own.
    const known = resolveAlias(name);
    if (known && table.has(known)) return known;
    const latest = FAMILY_LATEST[name];
    return latest && table.has(latest) ? latest : null;
  }
  const tries = [name, name.replace(/(\d)\.(\d)/g, "$1-$2"), name.replace(/-fast$/, ""), name.replace(/-\d{8}$/, ""), name.replace(/-\d{4}-\d{2}-\d{2}$/, "")];
  for (const each of tries) if (each && table.has(each)) return each;
  return null;
}

/** The speed a request ran at: "fast", "ultrafast" or undefined for standard. */
export function speedOf(value) {
  const word = normal(value);
  if (word === "ultrafast") return "ultrafast";
  if (word === "fast" || word === "priority") return "fast";
  return undefined;
}

const promptOf = (request) => (request.input || 0) + (request.cacheRead || 0) + (request.cacheWrite || 0);

/** The rates one request bills at: its context tier (by its own prompt), then its speed. */
export function ratesFor(rate, { speed, prompt = 0 } = {}) {
  const tier = rate.tiers.find((each) => prompt > each.threshold)?.rate;
  if (!speed) return tier ?? rate;
  return tier?.[speed] ?? rate[speed] ?? tier ?? rate;
}

/**
 * One request's cost at list price, by part: { input, cacheRead, cacheWrite, output, total } in USD.
 * `cacheWrite1h` is the part of `cacheWrite` written for an hour.
 */
export function requestCost(rate, request) {
  const rates = ratesFor(rate, { speed: speedOf(request.speed), prompt: promptOf(request) });
  const write = request.cacheWrite || 0;
  const hour = Math.min(request.cacheWrite1h || 0, write);
  const parts = {
    input: (request.input || 0) * rates.input,
    cacheRead: (request.cacheRead || 0) * rates.cacheRead,
    cacheWrite: (write - hour) * rates.cacheWrite + hour * rates.cacheWrite1h,
    output: (request.output || 0) * rates.output,
  };
  return { ...parts, total: parts.input + parts.cacheRead + parts.cacheWrite + parts.output };
}

const round = (usd) => Math.round(usd * 1e9) / 1e9;

/**
 * A pricer over a rate table and the person's overrides (settings.pricing.overrides, keyed by the
 * model id as recorded, per 1M tokens). `price(request)` returns the request with `cost` (USD, or
 * null when unpriced) and `key` (the table key, when priced).
 */
export class Pricer {
  constructor({ table = new Map(), overrides = {}, source = null } = {}) {
    this.table = table;
    this.source = source;
    this.overrides = new Map();
    for (const [model, prices] of Object.entries(overrides ?? {})) {
      const rate = overrideRate(prices);
      if (rate) this.overrides.set(normal(model), rate);
    }
    this.keys = new Map();
  }
  /** The rate and the key it was found under, or null for an unpriced model. */
  lookup(model, resolved) {
    const override = this.overrides.get(normal(resolved)) ?? this.overrides.get(normal(model));
    if (override) return { key: normal(resolved || model), rate: override, override: true };
    const memo = model + "\n" + (resolved ?? "");
    if (!this.keys.has(memo)) this.keys.set(memo, priceKey(this.table, model, { resolved }));
    const key = this.keys.get(memo);
    return key ? { key, rate: this.table.get(key) } : null;
  }
  /** One request priced: its cost in USD, or null when its model has no price. */
  cost(request) {
    const found = this.lookup(request.model, request.resolvedModel);
    return found ? round(requestCost(found.rate, request).total) : null;
  }
  /**
   * One request's cost by part, or null when unpriced: { input, cacheRead, cacheWrite, output,
   * total, saved, tier }. `saved` is what its cached tokens would have cost more as plain input,
   * and `tier` the context tier's threshold when its prompt went over one (null under every tier).
   */
  parts(request) {
    const found = this.lookup(request.model, request.resolvedModel);
    if (!found) return null;
    const prompt = promptOf(request);
    const parts = requestCost(found.rate, request);
    const rates = ratesFor(found.rate, { speed: speedOf(request.speed), prompt });
    const saved = Math.max(0, (request.cacheRead || 0) * (rates.input - rates.cacheRead));
    const tier = found.rate.tiers.find((each) => prompt > each.threshold)?.threshold ?? null;
    return { ...Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, round(value)])), saved: round(saved), tier };
  }
}

let shipped = null;
/** The rate table shipped with the app (prices.json). */
export function shippedTable() {
  shipped ??= parseRateTable(JSON.parse(readFileSync(fileURLToPath(new URL("./prices.json", import.meta.url)), "utf8")));
  return shipped;
}

let current = null;
/** The pricer every path uses: the shipped snapshot until refresh.mjs sets a fresher one. */
export function pricer() {
  current ??= new Pricer({ table: shippedTable(), source: { kind: "shipped" } });
  return current;
}
/** Replaces the pricer (a refreshed table or changed overrides). */
export function setPricer(next) {
  current = next;
}

const perMillion = (rate) => (rate === null || rate === undefined ? null : Math.round(rate * PER_MILLION * 1e6) / 1e6);
/** A rate as people read it: USD per 1M tokens, with its fast and long-context forms when listed. */
function ratesView(rate) {
  const view = (r) => ({ input: perMillion(r.input), output: perMillion(r.output), cacheRead: perMillion(r.cacheRead), cacheWrite: perMillion(r.cacheWrite), cacheWrite1h: perMillion(r.cacheWrite1h) });
  return {
    ...view(rate),
    ...(rate.fast && { fast: view(rate.fast) }),
    ...(rate.ultrafast && { ultrafast: view(rate.ultrafast) }),
    ...(rate.tiers?.length && { tiers: rate.tiers.map((tier) => ({ above: tier.threshold, ...view(tier.rate) })) }),
  };
}

/**
 * The Prices view (Usage › Prices, `botkins usage prices`): where the prices come from and when,
 * the person's overrides, and with `model` the price that model is billed at (null when unpriced).
 */
export function priceInfo(model, price = pricer(), overrides = {}) {
  const source = price.source ?? { kind: "shipped" };
  const out = {
    source: { kind: source.kind, name: source.kind === "litellm" ? "LiteLLM, refreshed daily" : "LiteLLM, shipped with Botkins", ...(source.fetchedAt && { fetchedAt: source.fetchedAt }) },
    models: price.table?.size ?? 0,
    overrides: Object.entries(overrides ?? {}).map(([id, prices]) => ({ model: id, ...prices })).sort((a, b) => a.model.localeCompare(b.model)),
  };
  if (model === undefined || model === null || model === "") return out;
  const found = price.lookup(String(model));
  return { ...out, model: String(model), price: found ? { key: found.key, override: !!found.override, ...ratesView(found.rate) } : null };
}

// ─── Billing ──────────────────────────────────────────────────────────────────

/** Billing kinds of a turn. Totals of different kinds are never added into one spend. */
export const BILLING = Object.freeze({ plan: "plan", api: "api", credits: "credits", local: "local", unknown: "unknown" });

/**
 * What a provider knows about how it is paid, for the turns of any harness that runs its models:
 * { metered } when Claude Code or Codex is signed in with an API key rather than a plan, { local }
 * when a key provider's endpoint is this computer or the private network (Ollama, llama.cpp).
 * Each provider sets its own when it reads its sign-in or settings.
 */
const providerHints = new Map();
export function setProviderBilling(provider, hint) {
  if (hint && (hint.metered || hint.local)) providerHints.set(provider, { metered: !!hint.metered, local: !!hint.local });
  else providerHints.delete(provider);
}

/** Plan providers: a ChatGPT or Claude subscription, through their own program or the gateway. */
const PLAN_PROVIDERS = new Set(["codex", "claude"]);

/**
 * The billing kind of a turn, from who ran it and on what:
 *   provider   the model's provider id (run.model.provider): "claude", "codex", "copilot",
 *              "openrouter", "foundry", "openai", "opencode", an ACP agent...
 *   metered    the provider program says it is on a key, not a plan (Claude Code on an API key,
 *              Codex with an OpenAI key)
 *   local      the model runs on this computer or the private network
 *   credits    the Copilot runtime reported AI credits for the request
 * A plan turn stays "plan" whichever harness runs it, the Copilot one through the gateway included.
 * Without a provider nobody can say who paid: "unknown", never "api", which would show it as spend.
 */
export function billingOf({ provider, metered = false, local = false, credits = false } = {}) {
  const hint = providerHints.get(provider);
  if (local || hint?.local) return BILLING.local;
  metered ||= hint?.metered === true;
  // Credits are only GitHub's for its own models; a plan's request the runtime sent on is the plan's.
  if (provider === "copilot" || (credits && !PLAN_PROVIDERS.has(provider))) return BILLING.credits;
  if (PLAN_PROVIDERS.has(provider)) return metered ? BILLING.api : BILLING.plan;
  return provider ? BILLING.api : BILLING.unknown;
}

// ─── What the gateway really used ─────────────────────────────────────────────

/**
 * What the gateway learned about a plan's requests that the harness can't see: the model a plan
 * really ran (Claude Code's message names it, where the harness sent `opus`) and the speed tier it
 * really got (the ChatGPT plan sends again at standard speed when it refuses a tier). Kept briefly,
 * by provider, model and the session the request named; canvas.mjs reads it when the harness
 * reports that request's usage.
 */
export class SpeedLedger {
  constructor({ keepMs = 30 * 60_000, max = 400, now = Date.now } = {}) {
    Object.assign(this, { keepMs, max, now, entries: [] });
  }
  /** One request: { provider, model (as sent), session?, speed? ("fast" | "ultrafast" | undefined), resolved? }. */
  record({ provider, model, session, speed, resolved }) {
    const at = this.now();
    this.entries = this.entries.filter((entry) => at - entry.at < this.keepMs).slice(-(this.max - 1));
    this.entries.push({ provider, model: bare(normal(model)), session: session || null, speed: speedOf(speed), resolved: resolved || null, at });
  }
  /**
   * The latest request of this provider and model since `since`, matching the session when both
   * name one: { speed, model } or null when the gateway saw none.
   */
  used({ provider, model, session, since = 0 }) {
    const name = bare(normal(model));
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i];
      if (entry.at < since) break;
      if (entry.provider !== provider || entry.model !== name) continue;
      if (entry.session && session && entry.session !== session) continue;
      return { speed: entry.speed, model: entry.resolved };
    }
    return null;
  }
}
/** The one ledger the gateway writes and canvas.mjs reads. */
export const speedLedger = new SpeedLedger();

// ─── Per-request rows ─────────────────────────────────────────────────────────

/** Most requests a run keeps one row each for; later ones fold into the last row. */
export const MAX_REQUESTS = 500;
const SPEED_ORDER = { fast: 1, ultrafast: 2 };
/** The faster of two speeds. */
export const fasterSpeed = (a, b) => ((SPEED_ORDER[b] ?? 0) > (SPEED_ORDER[a] ?? 0) ? b : a);

/**
 * The model a usage event is recorded under: the model that really answered (`resolvedModel`), else
 * the concrete id a family alias ("opus", "claude/opus") stands for (desktop/model-ids.mjs), else
 * the id as reported. Never a bare alias when anything says which model it was.
 */
export function recordedModel(data, price = pricer()) {
  const resolved = data?.resolvedModel;
  if (resolved && !isFamilyAlias(resolved)) return String(resolved);
  const model = String(data?.model || resolved || "");
  return (isFamilyAlias(model) && resolveAlias(model, { table: price?.table })) || model;
}

/**
 * A compact request row from an assistant.usage event's data: { model, input, output, cacheRead,
 * cacheWrite, cacheWrite1h?, speed?, cost }. `cost` is the API price, or null when unpriced.
 */
export function requestRow(data, price = pricer()) {
  const model = recordedModel(data, price);
  const row = {
    model,
    input: data.inputTokens || 0,
    output: data.outputTokens || 0,
    cacheRead: data.cacheReadTokens || 0,
    cacheWrite: data.cacheWriteTokens || 0,
    ...(data.cacheWrite1hTokens > 0 && { cacheWrite1h: Math.min(data.cacheWrite1hTokens, data.cacheWriteTokens || 0) }),
    ...(speedOf(data.speed) && { speed: speedOf(data.speed) }),
  };
  const parts = (price.parts ?? (() => undefined)).call(price, { ...row, model: data.model || model, resolvedModel: data.resolvedModel });
  row.cost = parts === undefined ? price.cost({ ...row, model: data.model || model, resolvedModel: data.resolvedModel }) : (parts?.total ?? null);
  // The split, the cache's saving and a long-context tier, for the run's totals only (addRequest):
  // never kept on the row, so the rows stay compact.
  if (parts) Object.defineProperty(row, "parts", { value: parts, enumerable: false });
  return row;
}

/**
 * Adds one request to a run's usage: its row (capped at MAX_REQUESTS, the rest folded into the
 * last row), the summed apiCost, `priced` (false once any request had no price) and `speed` (the
 * fastest used). Rows of a turn reported whole (one event for many requests) are priced as one
 * request, which is only exact when each request stayed under the model's context tiers.
 */
export function addRequest(usage, row) {
  const rows = (usage.requests ??= []);
  if (rows.length < MAX_REQUESTS) rows.push(row);
  else {
    const last = rows.at(-1);
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"]) if (row[key]) last[key] = (last[key] || 0) + row[key];
    last.cost = last.cost === null || row.cost === null ? null : round(last.cost + row.cost);
    if (row.speed) last.speed = fasterSpeed(last.speed, row.speed);
  }
  if (row.cost === null) usage.priced = false;
  else {
    usage.apiCost = round((usage.apiCost || 0) + row.cost);
    usage.priced ??= true;
  }
  if (row.speed) usage.speed = fasterSpeed(usage.speed, row.speed);
  // Where the API price went (input, cache reads, cache writes, output), what the cache saved, and
  // the requests a long-context tier billed: kept on the run so the phone, which never gets the
  // rows, shows the same numbers (src/shared/costMeter.ts).
  const parts = row.parts;
  if (parts) {
    const split = (usage.apiParts ??= { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
    for (const key of ["input", "cacheRead", "cacheWrite", "output"]) split[key] = round(split[key] + parts[key]);
    usage.cacheSaved = round((usage.cacheSaved || 0) + parts.saved);
    if (parts.tier !== null) {
      usage.longContext = (usage.longContext || 0) + 1;
      usage.longContextCost = round((usage.longContextCost || 0) + parts.total);
    }
  }
  usage.requestCount = (usage.requestCount || 0) + 1;
}
