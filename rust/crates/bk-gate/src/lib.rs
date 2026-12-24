//! The gate between the network and the workspace: who a device is, its sessions, and the sealing of
//! everything that goes to it and comes from it.
//!
//! The sockets are in a process of their own ([`edge`]), which can open nothing of what it carries.
//! Here a device proves itself with its key, a new one with a pairing code, an invitation or a
//! profile. What it asks after that goes to the workspace's [`Dispatch`](bk_linksync::dispatch::Dispatch).
//!
//! Follows `serve`, `pair`, `session` and `rpc` in desktop/desktop/link/server.mjs, and its transport.

pub mod addresses;
pub mod edge;
pub mod failures;
pub mod gate;
pub mod guests;
pub mod relay;
pub mod sessions;
pub mod traffic;

pub use edge::EdgeProcess;
pub use gate::{Gate, Options, Served, Teamwork, TeamworkRefusal, Webhooks};
pub use guests::GuestHost;
