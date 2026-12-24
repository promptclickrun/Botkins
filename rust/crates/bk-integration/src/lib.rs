//! Typed adapters between the host's feature crates. The role that owns a resource supplies it.

#[cfg(feature = "workspace")]
pub mod care;
#[cfg(feature = "workspace")]
pub mod channel_chats;
pub mod claude;
pub mod claude_tools;
#[cfg(feature = "workspace")]
pub mod computer;
#[cfg(all(feature = "workspace", feature = "plans"))]
pub mod computer_live;
#[cfg(all(feature = "workspace", feature = "plans"))]
pub mod computer_models;
#[cfg(feature = "workspace")]
pub mod computer_policy;
#[cfg(feature = "workspace")]
pub mod computer_remote;
#[cfg(feature = "plans")]
pub mod copilot;
#[cfg(feature = "workspace")]
pub mod guests;
pub mod harness;
#[cfg(all(feature = "workspace", feature = "plans"))]
pub mod image_codex;
pub mod model_http;
#[cfg(feature = "workspace")]
pub mod node_computer;
#[cfg(feature = "workspace")]
pub mod node_tasks;
#[cfg(feature = "plans")]
pub mod opencode;
#[cfg(feature = "workspace")]
pub mod payment_followup;
#[cfg(feature = "workspace")]
pub mod payments;
#[cfg(all(feature = "workspace", feature = "plans"))]
pub mod pictures;
#[cfg(feature = "workspace")]
pub mod simulators;
#[cfg(feature = "workspace")]
pub mod wallet_cards;
#[cfg(feature = "workspace")]
pub mod wallet_events;

#[cfg(all(feature = "workspace", feature = "plans"))]
pub mod artifact_account;
#[cfg(feature = "workspace")]
pub mod artifacts;
#[cfg(feature = "workspace")]
pub mod board;
#[cfg(feature = "workspace")]
pub mod boards;
#[cfg(feature = "workspace")]
pub mod bundles;
#[cfg(feature = "workspace")]
pub mod card_actions;
#[cfg(feature = "workspace")]
pub mod channels;
#[cfg(feature = "workspace")]
pub mod claude_artifacts;
#[cfg(feature = "workspace")]
pub mod decisions;
#[cfg(feature = "workspace")]
pub mod discovery;
#[cfg(feature = "workspace")]
pub mod feed;
#[cfg(feature = "workspace")]
pub mod frames;
#[cfg(feature = "workspace")]
pub mod import_sources;
#[cfg(feature = "workspace")]
pub mod inbox;
#[cfg(feature = "workspace")]
pub mod isolation;
#[cfg(feature = "workspace")]
pub mod learning;
#[cfg(feature = "workspace")]
pub mod location;
#[cfg(feature = "workspace")]
pub mod mac;
#[cfg(feature = "workspace")]
pub mod market;
#[cfg(feature = "workspace")]
pub mod mcp;
#[cfg(feature = "workspace")]
pub mod memory;
#[cfg(feature = "workspace")]
pub mod peers;
#[cfg(feature = "workspace")]
pub mod plugin_extras;
#[cfg(all(feature = "workspace", feature = "plans"))]
pub mod prefs;
#[cfg(feature = "workspace")]
pub mod prices;
#[cfg(feature = "workspace")]
pub mod proactive;
#[cfg(feature = "workspace")]
pub mod proton;
#[cfg(all(feature = "workspace", feature = "plans"))]
pub mod providers;
#[cfg(feature = "workspace")]
pub mod questions;
#[cfg(feature = "workspace")]
pub mod reactions;
#[cfg(feature = "workspace")]
pub mod recipes;
#[cfg(feature = "workspace")]
pub mod reviewer;
#[cfg(feature = "workspace")]
pub mod routine_inputs;
#[cfg(feature = "workspace")]
pub mod routines;
#[cfg(feature = "workspace")]
pub mod scripts;
#[cfg(feature = "workspace")]
pub mod secure_reach;
#[cfg(feature = "workspace")]
pub mod setup_runs;
#[cfg(feature = "workspace")]
pub mod skills;
#[cfg(feature = "workspace")]
pub mod sources;
#[cfg(feature = "workspace")]
pub mod spaces;
#[cfg(feature = "workspace")]
pub mod speech;
#[cfg(all(feature = "workspace", feature = "plans"))]
pub mod speech_codex;
#[cfg(feature = "workspace")]
mod task_links;
#[cfg(feature = "workspace")]
pub mod task_scripts;
#[cfg(feature = "workspace")]
pub mod tools;
#[cfg(feature = "workspace")]
pub mod view_scopes;
#[cfg(feature = "workspace")]
pub mod voice_digest;
#[cfg(all(feature = "workspace", feature = "plans"))]
pub mod wiki;
#[cfg(feature = "workspace")]
pub mod workflow_agents;
#[cfg(feature = "workspace")]
pub mod workflow_tasks;
#[cfg(all(feature = "workspace", feature = "plans"))]
pub mod workflows;
