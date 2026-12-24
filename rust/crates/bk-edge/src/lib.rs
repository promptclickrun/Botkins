//! The process at the network's edge.
//!
//! It owns every socket that others can reach, or that reaches out for them: the listener on the
//! local network, the sockets to the relay, the direct connections of devices that are away, and the
//! announcement on the local network. What goes
//! through is sealed between a device and the workspace. This process has no key and can open none
//! of it, keeps nothing on disk, and does only what the workspace tells it.
//!
//! Follows desktop/desktop/link/{http,relay-socket,transport-child}.mjs.

mod announce;
mod http;
mod peers;
mod role;
mod sockets;

pub use role::run;
