//! A bot looks by itself whether something deserves the person's attention, and writes only when it does.
//!
//! Follows `proactive*.mjs`, `link/proactive-words.mjs` and the improvement and automation modules
//! of `desktop/desktop/`.

pub mod agent;
pub mod automation;
pub mod brief;
pub mod check;
pub mod context;
pub mod decide;
pub mod feature;
pub mod finish;
pub mod hours;
pub mod learning;
pub mod model_json;
pub mod outside;
pub mod settings;
pub mod signals;
pub mod traces;
pub mod util;
pub mod verifier;
pub mod words;

pub use feature::{Links, Proactively, install, install_with};
