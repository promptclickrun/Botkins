//! The computers a Botkins is paired with, shown and worked from one window. It follows
//! `desktop/desktop/remotehosts.mjs` and the modules around it.

pub mod fleet;

pub mod host_call;
pub mod host_flow;
pub mod hosts;
pub mod ids;
mod js;
pub mod live_endpoints;
pub mod nearby;
pub mod owner_calls;
pub mod peer_node;
pub mod pieces;
pub mod remote_dialogs;
pub mod remote_live;
pub mod rescope;
pub mod route;
pub mod scope;
pub mod tables;
pub mod view;

pub use fleet::*;
pub use hosts::{Adopt, Device, Followed, HostsOptions, PairInput, Protect, RemoteHosts, VoiceRules};
pub use ids::*;
pub use nearby::{Announce, Nearby, NearbyOptions, NearbyState};
pub use owner_calls::*;
pub use peer_node::{PeerChoice, node_peer_choice, node_peer_config_from_env, node_peer_options, process_env};
pub use pieces::Pooled;
pub use remote_dialogs::{Bound, DIALOG_CALL_NAMES, DialogOptions, Dialogs, PickSkill, Printer, RemoteDialogs, SWITCHED, safe};
pub use rescope::*;
pub use route::*;
pub use scope::*;
pub use view::*;
