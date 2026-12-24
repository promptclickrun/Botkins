//! A paired device that is away upgrades its Link session to a WebRTC data channel.
//!
//! The crate gives a [`PeerHost`]: the four signaling calls (`link.peer.config`, `offer`, `candidate`,
//! `close`) for a session the Link has opened, and the peers they make. It follows `peer.mjs` and
//! `peer-worker.mjs` of `mobile/link-host/`. A peer carries the same sealed calls and follow pieces as a
//! direct call, cut into chunks of 16 KiB; the Link serves them through [`PeerLink`]. The crate knows
//! nothing of the workspace.
//!
//! The WebRTC stack is `webrtc` (webrtc-rs), pure Rust apart from `ring`: it is built only when a
//! phone offers, and nothing of it runs while no peer is open ([`rtc`]). The same stack offers the
//! data channel of a provider's realtime session ([`offer`]).

mod chunk;
mod frame;
mod host;
mod ice;
mod link;
pub mod offer;
pub mod rtc;
mod session;
mod signal;
mod transport;

pub use chunk::*;
pub use frame::*;
pub use host::*;
pub use ice::*;
pub use link::*;
pub use session::{Admission, Drained, MAX_BUFFERED_CANDIDATES, MAX_REQUESTS_PER_PEER, NewPeer, PeerSession, Timings};
pub use signal::*;
pub use transport::*;

use bk_base::Error;

/// A refusal the JavaScript throws as `Failure`: a sentence that is safe to show a person.
pub(crate) fn failure(sentence: &str) -> Error {
    Error::coded(FAILURE, sentence)
}

/// The code of a refusal that was a `Failure` in the JavaScript (the same as `bk_methods::access::FAILURE`).
pub const FAILURE: &str = "failure";
