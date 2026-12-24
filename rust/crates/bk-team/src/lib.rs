//! Who may do and see what: roles, members, groups, invites, `authorize`, `filter_parts`, tasks, spaces and the rules around them.
//!
//! Follows mobile/link-host/team.mjs and the files beside it. State goes in and out as JSON documents.

pub mod access;
pub mod authorize;
pub mod device_policy;
mod dynamic;
pub mod filter;
pub mod isolation;
pub mod lookups;
pub mod notify_targets;
pub mod proactive_rules;
pub mod relay_key;
pub mod revocation;
pub mod roles;
pub mod routine_chat;
pub mod scoped_chats;
pub mod settings_sync;
pub mod silent_reply;
pub mod space_alerts;
pub mod space_links;
pub mod space_rules;
pub mod spaces;
mod tables;
pub mod task_factory;
pub mod task_roles;
pub mod team_cut;
pub mod team_events;
pub mod views;
pub mod work;

pub use authorize::authorize;
pub use filter::{Extra, filter_parts, owner_parts};
pub use lookups::{JsonLookups, Lookups};

/// What a call needs from a person's role.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Policy {
    /// Only the owner makes the call.
    Owner,
    /// A role needs this action on this scope: `(scope, action)`.
    Scope(&'static str, &'static str),
}
