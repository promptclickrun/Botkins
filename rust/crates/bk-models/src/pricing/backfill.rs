//! Prices the runs recorded before pricing (`pricing/backfill.mjs`), once, at startup: each run's
//! summed tokens are priced as one request at today's list price, and its billing kind is read from
//! its provider the way the recorder does for a live turn. Such a run has no per-request rows, so a
//! turn whose requests crossed a context tier is priced at base, and a bare family name (`opus`)
//! takes today's model.
//!
//! A run qualifies when it has usage but neither `billing` nor `apiCost`, and was counted the
//! current way (it has `cacheWrite`; older runs folded cached input into `input` and would be priced
//! twice). A run that names no provider keeps billing unknown: guessing "api" would show plan turns
//! as spend.

use bk_base::{
    Json, Map, Value,
    json::{JsonMut, truthy},
};
use bk_state::Run;

use super::{
    billing::{Billing, BillingFacts, billing_of},
    pricer::Pricer,
    rows::{add_request, request_row},
};
use crate::util::finite;

const PRICED_FIELDS: [&str; 6] = ["apiCost", "priced", "apiParts", "cacheSaved", "longContext", "longContextCost"];

/// Prices the runs from before pricing in place. Gives how many it changed.
pub fn backfill_run_prices(runs: &mut [Run], price: &Pricer) -> usize {
    let mut changed = 0;
    for run in runs {
        let provider = run.model.as_ref().and_then(|model| model.text("provider")).filter(|provider| !provider.is_empty()).map(str::to_owned);
        let model_name = run.model.as_ref().map(|model| model.at("model").clone()).unwrap_or(Value::Null);
        let Some(usage) = run.usage.as_mut() else { continue };
        if truthy(usage.at("billing")) || usage.has("apiCost") || finite(usage.at("cacheWrite")).is_none() {
            continue;
        }
        if let Some(provider) = &provider {
            let kind = billing_of(BillingFacts { provider: Some(provider), credits: finite(usage.at("aiCredits")).is_some(), ..BillingFacts::default() });
            usage.put("billing", kind.as_str());
        }
        let model = if truthy(usage.at("model")) { usage.at("model").clone() } else { model_name };
        if truthy(&model) {
            let mut data = Map::new();
            data.insert("model".into(), model);
            for (to, from) in [("inputTokens", "input"), ("outputTokens", "output"), ("cacheReadTokens", "cacheRead"), ("cacheWriteTokens", "cacheWrite")] {
                data.insert(to.into(), usage.at(from).clone());
            }
            if truthy(usage.at("speed")) {
                data.insert("speed".into(), usage.at("speed").clone());
            }
            // add_request keeps the totals the reports read; the made-up single row is not kept.
            let mut totals = Map::new();
            add_request(&mut totals, &request_row(&Value::Object(data), price));
            for key in PRICED_FIELDS {
                if let Some(value) = totals.get(key) {
                    usage.insert(key.to_owned(), value.clone());
                }
            }
            // As the recorder: a key's spend is its API price when the provider reported none.
            if usage.text("billing") == Some("api") && finite(usage.at("cost")).is_none() && truthy(usage.at("priced")) {
                let api = usage.at("apiCost").clone();
                usage.put("cost", api);
            }
        }
        changed += 1;
    }
    changed
}

/// Runs recorded while a missing provider counted as an API key say "api" and carry their list price as
/// a charge (`repairProviderlessBilling`). Nothing stored proves who paid, so they become "unknown" and
/// lose that charge; the API price (`apiCost`) stays as the estimate it is. Gives how many it changed.
pub fn repair_providerless_billing(runs: &mut [Run]) -> usize {
    let mut changed = 0;
    for run in runs {
        let provider = run.model.as_ref().is_some_and(|model| truthy(model.at("provider")));
        let Some(usage) = run.usage.as_mut() else { continue };
        if provider || usage.text("billing") != Some(Billing::Api.as_str()) {
            continue;
        }
        usage.put("billing", Billing::Unknown.as_str());
        usage.drop_field("cost");
        changed += 1;
    }
    changed
}
