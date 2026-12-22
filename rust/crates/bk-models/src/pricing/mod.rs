//! The one pricing engine: what a model request would cost at the provider's public list price
//! ("API price"), whatever paid for it (`desktop/desktop/pricing/`).

pub(crate) mod atomic;
mod backfill;
mod billing;
mod pricer;
mod refresh;
mod rows;
mod table;

pub use backfill::{backfill_run_prices, repair_providerless_billing};
pub use billing::{BILLING, Billing, BillingFacts, ProviderBilling, Seen, SpeedLedger, Used, billing_of, set_provider_billing, speed_ledger};
pub use pricer::{
    Cost, Found, Parts, Pricer, Request, Source, override_rate, price_info, price_key, pricer, rates_for, request_cost, set_pricer, speed_of, speed_of_value,
};
pub use refresh::{FETCH_TIMEOUT, LITELLM_URL, PriceAnswer, PriceFetch, PriceRefresh, slim_prices};
pub use rows::{MAX_REQUESTS, RequestRow, add_request, faster_speed, recorded_model, request_row};
pub use table::{Rate, RateTable, Speed, Speeds, Tier, TokenRates, rate_of};
