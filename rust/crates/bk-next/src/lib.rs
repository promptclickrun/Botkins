//! The Botkins "Next" harness: the pinned OpenCode engine, its loopback gateway and tool bridge,
//! and every session of the provider contract in `bk_proto::session`.
// A failure carries its sentence, code and data: it is the one error of every call, and a turn ends with it once.
#![allow(clippy::result_large_err)]

pub mod agents;
pub mod api;
pub mod ask_card;
pub mod asks;
pub mod bridge;
pub mod caps;
pub mod codemode;
pub mod config;
pub mod dialog_form;
pub(crate) mod execution;
pub mod failure;
pub mod gateway;
pub mod host;
pub mod inference;
pub mod install;
pub mod inventory;
pub(crate) mod jsre;
pub mod keep_moving;
pub mod kept;
pub mod keys;
pub mod liveness;
pub mod mcp_relay;
pub mod meter;
mod patch;
pub mod plan;
#[cfg(feature = "gateway")]
pub mod plans;
pub mod process;
pub mod records;
pub mod registry;
pub mod rules;
pub mod scrub;
pub mod serve;
pub mod server_tools;
pub mod session;
pub mod skill_format;
pub mod skills;
pub mod stream;
pub mod turn;
pub mod usage;
pub mod wording;
pub mod workspace;

pub use host::{Host, Options};
pub use serve::{Asks, RunOptions, dispatch, run, served};

/// Whether the `execute` tool is on for a session: the opt-in, not in plan mode, and not for a turn with only its own sources.
pub fn codemode_enabled(spec: &bk_proto::session::Spec, plan_mode: bool) -> bool {
    spec.code_mode && !spec.sources_only && !plan_mode
}

/// Whether text is empty for a program: JavaScript's `trim()`.
pub(crate) fn js_blank(text: &str) -> bool {
    bk_base::js::trim(text).is_empty()
}
