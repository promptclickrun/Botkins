//! The person's settings and what goes with them (desktop/preferences.mjs and its neighbours).

// `default_settings` is one big `json!` literal.
#![recursion_limit = "1024"]

pub mod boot;
pub mod bot_export;
pub mod bots;
pub mod dock;
pub mod extra_fields;
pub mod feature;
pub mod fields;
pub mod first_party;
pub mod looks;
pub mod member;
pub mod neighbours;
pub mod preferences;
pub mod quick_chat;
pub mod sections;
pub mod sessions;
pub mod starters;
pub mod startup;
pub mod template_bundle;
pub mod templates;
pub mod util;
