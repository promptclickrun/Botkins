//! The card format agents draw with: A2UI v1.0 and Botkins' own catalog of components.
//!
//! This crate checks the messages agents send (`validate_a2ui_messages`), keeps the surfaces they build
//! (`apply_a2ui_messages`), reads a card's data and functions while it is drawn (`dynamic`, `data`),
//! answers a renderer's calls (`execute_renderer_function_call`), decides which cards wait for a
//! person (`pending_a2ui_decisions`), writes a card as text (`summarize_a2ui_surface`), and checks
//! every link a card holds (`url`). It also has the avatar states and the prompt names the chat uses.
//!
//! It follows `mobile/link-host/a2ui.mjs`, `a2ui-url.mjs`, `avatar-activity.mjs` and
//! `a2ui-prompt.mjs`, and `tests/golden.rs` replays what those give on many inputs, so a card is
//! accepted, repaired or refused here exactly as it is there.
//!
//! Values are `serde_json::Value`. The JavaScript's `undefined` is an absent field (`None`); `null` is
//! `Value::Null`. Lengths and cuts are in UTF-16 units, as JavaScript counts them.

pub mod avatar;
mod botkins;
pub mod catalog;
pub mod component;
pub mod consts;
pub mod data;
pub mod decisions;
pub mod dynamic;
pub mod envelope;
pub mod exec;
pub mod format;
pub mod labels;
pub mod message;
pub mod prompt;
pub mod summary;
pub mod surface;
pub mod surface_urls;
pub mod tables;
pub mod url;
pub mod url_schema;
mod util;
pub mod validate;

pub use util::{A2uiError, Map, Result};
