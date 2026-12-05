// Keeps the price table fresh: once a day LiteLLM's price file is fetched (with its ETag, so an
// unchanged file isn't sent again), slimmed like the shipped snapshot and saved in the data folder.
// On any failure nothing changes: the last saved copy, else the shipped snapshot, stays in use.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "../atomic-write.mjs";
import { Pricer, parseRateTable, setPricer, shippedTable } from "./index.mjs";

export const LITELLM_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const DAY = 86_400_000;
// A token price field the engine reads: base, `_above_1hr`, `_above_<n>k_tokens`, `_priority`, `_ultrafast`.
const KEEP = /^(input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost)(_above_1hr)?(_above_\d+k_tokens)?(_priority|_ultrafast)?$/;
const MODES = new Set(["chat", "responses"]);

/** LiteLLM's document cut to chat models and the price fields the engine reads. */
export function slimPrices(document) {
  const out = {};
  for (const [name, entry] of Object.entries(document ?? {})) {
    if (!entry || typeof entry !== "object" || name === "sample_spec") continue;
    if (typeof entry.alias_of === "string") {
      out[name] = { alias_of: entry.alias_of };
      continue;
    }
    if (!MODES.has(entry.mode)) continue;
    const slim = {};
    for (const [key, value] of Object.entries(entry)) if (KEEP.test(key) && typeof value === "number" && Number.isFinite(value)) slim[key] = value;
    if (!("input_cost_per_token" in slim) || !("output_cost_per_token" in slim)) continue;
    const fast = entry.provider_specific_entry?.fast;
    if (typeof fast === "number" && fast > 0) slim.fast = fast;
    out[name] = slim;
  }
  return out;
}

/**
 * The prices kept in the data folder (`<dir>/pricing/`): prices.json (slim) and meta.json
 * ({ etag, fetchedAt }). `apply()` puts the best table in use with the person's overrides.
 */
export class PriceRefresh {
  constructor(dir, { fetch: fetcher = globalThis.fetch, now = Date.now, log = () => {} } = {}) {
    Object.assign(this, { dir: join(dir, "pricing"), fetch: fetcher, now, log });
    this.table = null;
    this.meta = {};
    try {
      this.meta = JSON.parse(readFileSync(join(this.dir, "meta.json"), "utf8")) ?? {};
      this.table = parseRateTable(JSON.parse(readFileSync(join(this.dir, "prices.json"), "utf8")));
      if (!this.table.size) this.table = null;
    } catch {
      this.table = null;
    }
  }
  /** Where the prices in use came from: { kind: "shipped" | "litellm", fetchedAt? }. */
  get source() {
    return this.table ? { kind: "litellm", fetchedAt: this.meta.fetchedAt } : { kind: "shipped" };
  }
  /** Puts the freshest table in use, with the person's overrides (settings.pricing.overrides). */
  apply(overrides = {}) {
    this.overrides = overrides;
    setPricer(new Pricer({ table: this.table ?? shippedTable(), overrides, source: this.source }));
  }
  /** Fetches the price file when the saved one is a day old. Resolves true when the table changed. */
  async refresh({ force = false } = {}) {
    if (!force && this.meta.fetchedAt && this.now() - this.meta.fetchedAt < DAY) return false;
    try {
      const answer = await this.fetch(LITELLM_URL, { headers: this.meta.etag && this.table ? { "if-none-match": this.meta.etag } : {}, signal: AbortSignal.timeout(30_000) });
      if (answer.status === 304) {
        this.save(null, { ...this.meta, fetchedAt: this.now() });
        return false;
      }
      if (!answer.ok) throw new Error("HTTP " + answer.status);
      const slim = slimPrices(await answer.json());
      const table = parseRateTable(slim);
      // A file that lost most of its models is a broken download, not new prices.
      if (table.size < shippedTable().size / 2) throw new Error("only " + table.size + " models");
      this.save(slim, { etag: answer.headers.get("etag") ?? undefined, fetchedAt: this.now() });
      this.table = table;
      this.apply(this.overrides);
      return true;
    } catch (error) {
      this.log("pricing: couldn't refresh prices (" + (error?.message ?? error) + "); keeping the ones in use");
      return false;
    }
  }
  save(slim, meta) {
    mkdirSync(this.dir, { recursive: true });
    if (slim) writeAtomic(join(this.dir, "prices.json"), JSON.stringify(slim));
    writeAtomic(join(this.dir, "meta.json"), JSON.stringify(meta));
    this.meta = meta;
  }
}
