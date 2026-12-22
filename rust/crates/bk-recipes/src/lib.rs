//! Recipes, and widgets that keep themselves up to date.
//!
//! A recipe is a ready-made card: its rules, its data and its buttons, which a bot picks from a
//! library, a person drafts and edits in Card Studio, and a market shares. A widget is a card the
//! person saved to the phone's Home Screen, which a routine refreshes.

pub mod agent;
pub mod drafts;
pub mod feature;
mod files;
mod jsfmt;
pub mod library;
pub mod market;
pub mod market_host;
pub mod prefs;
pub mod recipe;
pub mod studio_link;
mod util;
pub mod widget;
pub mod workflow;
