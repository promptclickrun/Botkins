// Prices the runs recorded before pricing (#637), once, at startup: each run's summed tokens are
// priced as one request at today's list price, and its billing kind is read from its provider the
// way canvas.mjs does for a live turn. Such a run has no per-request rows, so a turn whose requests
// crossed a context tier is priced at base, and a bare family name (`opus`) takes today's model.
//
// A run qualifies when it has usage but neither `billing` nor `apiCost`, and was counted the current
// way (it has `cacheWrite`; older runs folded cached input into `input` and would be priced twice).
// A run that names no provider keeps billing unknown: guessing "api" would show plan turns as spend.
import { addRequest, BILLING, billingOf, pricer, requestRow } from "./index.mjs";

const PRICED_FIELDS = ["apiCost", "priced", "apiParts", "cacheSaved", "longContext", "longContextCost"];

/** Prices the runs from before pricing in place. Returns how many it changed. */
export function backfillRunPrices(runs, price = pricer()) {
  let changed = 0;
  for (const run of runs ?? []) {
    const u = run?.usage;
    if (!u || typeof u !== "object" || u.billing || "apiCost" in u || !Number.isFinite(u.cacheWrite)) continue;
    const provider = run.model?.provider;
    if (provider) u.billing = billingOf({ provider, credits: Number.isFinite(u.aiCredits) });
    const model = u.model || run.model?.model;
    if (model) {
      // addRequest keeps the totals the reports read; the made-up single row is not kept.
      const totals = {};
      addRequest(totals, requestRow({ model, inputTokens: u.input, outputTokens: u.output, cacheReadTokens: u.cacheRead, cacheWriteTokens: u.cacheWrite, ...(u.speed && { speed: u.speed }) }, price));
      for (const key of PRICED_FIELDS) if (key in totals) u[key] = totals[key];
      // As canvas.mjs: a key's spend is its API price when the provider reported none.
      if (u.billing === "api" && !Number.isFinite(u.cost) && u.priced) u.cost = u.apiCost;
    }
    changed++;
  }
  return changed;
}

/**
 * Runs recorded while a missing provider counted as an API key (#1347) say "api" and carry their list
 * price as a charge. Nothing stored proves who paid, so they become "unknown" and lose that charge.
 * The API price (`apiCost`) stays as the estimate it is. Returns how many it changed.
 */
export function repairProviderlessBilling(runs) {
  let changed = 0;
  for (const run of runs ?? []) {
    const u = run?.usage;
    if (u?.billing !== BILLING.api || run.model?.provider) continue;
    u.billing = BILLING.unknown;
    delete u.cost;
    changed++;
  }
  return changed;
}
