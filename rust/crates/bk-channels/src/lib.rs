//! Channels: people reach a bot from Slack, Discord, Telegram or iMessage.
//!
//! Each channel has an adapter (`adapters`). The manager (`manager`, with `inbound`, `remote`,
//! `notify` and `install`) checks who writes (pairing, allow lists, limits), keeps a chat for each
//! conversation, sends the bot's replies and updates back in the format of the channel, and keeps
//! such chats to a narrow set of tools. Follows desktop/desktop/channels/.

pub mod adapter;
pub mod adapters;
pub mod audit;
pub mod format;
pub mod imsg;
pub mod inbound;
pub mod install;
mod later;
pub mod manager;
pub mod notify;
pub mod owner;
pub mod remote;
pub mod remote_bridge;
pub mod security;
pub mod types;
pub mod webhook;

pub use install::install;
pub use manager::{CapHit, ChannelManager, OwnerAlerts, Ports, WorkflowTrigger};
pub use remote::RemotePeer;
