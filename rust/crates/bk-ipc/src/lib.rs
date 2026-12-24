//! Serialized message passing between Botkins processes.
//!
//! Every Botkins role (supervisor, workspace, link, harness, tools) is its own operating-system
//! process. They share no memory: everything between them is a framed JSON envelope on a socket or
//! a pipe. See [`Peer`] for the request, reply, event and abort rules.

pub mod codec;
pub mod envelope;
pub mod peer;

pub use codec::{MAX_FRAME, read_frame, write_frame};
pub use envelope::{Envelope, Kind, RpcError};
pub use peer::{Answer, BoxFuture, FnHandler, Handler, Incoming, Mute, Options, Peer, reply};
