//! How a bot gets better from being used.
//!
//! After its turns a model reads what went well and badly and proposes a lesson; the lesson becomes
//! part of the bot or a skill it wrote itself, is watched, and is taken back when it doesn't help. A
//! policy says who may learn from what: only the owner's own words in the owner's own chats teach.
//!
//! Follows `hill-climber.mjs`, `hill-lessons.mjs`, `learned-skills.mjs`, `learning-policy.mjs` and
//! `link/learning-rules.mjs` of desktop/desktop. The files on disk (`<data>/hill-climber/<bot>/`,
//! `<data>/learning/policy.json`) stay readable for the JavaScript host.

pub mod climber;
pub mod feature;
pub mod files;
mod jsre;
pub mod lessons;
pub mod links;
pub mod policy;
pub mod profile;
pub mod retro;
pub mod rules;
pub mod scoring;
pub mod skills;
pub mod store;
pub mod text;
pub mod tools;
pub mod view;

pub use text::{bot_written, classify, error_class, fold, pattern_key, scrub};

/// Whether a value counts as true in a condition.
pub(crate) fn json_truthy(value: &bk_base::Value) -> bool {
    bk_base::json::truthy(value)
}
