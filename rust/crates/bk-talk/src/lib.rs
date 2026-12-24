//! What is said and shown in a chat's turn.
//!
//! Questions and approvals as cards, the transcript a reply leaves in the chat, the plain-language
//! summary of a turn's work, group chats, the notes a model is told, and the turn's clock. Most of it
//! is pure: the turn under way is passed as a [`Live`] beside the chat and the run.
//!
//! Follows desktop/desktop/*.mjs and mobile/link-host/*.mjs; each module says which file.

pub mod activity;
pub mod activity_model;
pub mod approval;
pub mod ask;
pub mod canvas;
pub mod chat_times;
pub mod display;
pub mod groups;
pub mod human_mentions;
pub mod keep_moving;
mod live;
pub mod model_switch;
pub mod reasoning_preview;
mod rx;
pub mod session_prompts;
pub mod silent_reply;
mod speaker;
pub mod time_location;
pub mod tool_kind;
pub mod tool_schema_size;
pub mod transcript;
mod util;
mod zone_names;

pub use live::{Live, ThinkingBlock};
