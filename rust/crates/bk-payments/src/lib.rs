//! Agent payments: a bot asks to pay, the person approves the exact amount and shop, a wallet or a
//! merchant's own checkout makes the payment, and a ledger keeps what was asked, approved, paid and
//! refunded.
//!
//! Follows `agent-payments.mjs` and the modules around it in `desktop/desktop/`.

pub mod acp;
pub mod agent;
pub mod agent_env;
pub mod agent_pure;
pub mod catalog;
pub mod feature;
pub mod followup;
pub mod help;
pub mod host;
pub mod http;
pub mod journal;
pub mod ledger;
pub mod link;
pub mod merchant;
mod model_input;
pub use bk_base::money;
pub mod order;
pub mod plans;
pub mod profile;
pub mod quote;
pub mod redact;
pub mod review;
pub mod shop_client;
pub mod shop_wallet;
pub mod storefront;
pub mod terms;
pub mod util;
