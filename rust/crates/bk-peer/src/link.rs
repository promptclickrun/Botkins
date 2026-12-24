//! What a peer needs from the Link process, which has the sessions and opens the sealed calls: a way
//! to serve one call and to know a session. The peer itself knows nothing of the workspace.

use tokio_util::sync::CancellationToken;

use crate::{session::PushTarget, transport::BoxFuture};

/// One sealed call that arrived on a peer's data channel, to be served for its own session.
pub struct PeerCall {
    /// The session that negotiated this peer. Never a name taken from the frame.
    pub session: String,
    /// The device of that session.
    pub device: String,
    /// Who sent it, as the calls say: `peer:<id>`.
    pub from: String,
    /// The sealed bytes of the call, as a direct call has them.
    pub body: Vec<u8>,
    /// Cancelled when the phone cancels the call or the peer closes.
    pub gone: CancellationToken,
    /// Where a follow's pieces go, when the call asked for them.
    pub push: Option<Push>,
}

impl PeerCall {
    /// A peer is not the local network: nothing that only a near device may do (pairing, a screen grant) is done on its say-so.
    pub const fn is_local_network(&self) -> bool {
        false
    }
}

/// The answer to a call: the status and the sealed bytes of the answer.
#[derive(Debug, PartialEq, Eq)]
pub struct PeerAnswer {
    pub status: u16,
    pub body: Vec<u8>,
}

impl PeerAnswer {
    /// An answer with a small JSON body, such as `{"error":"busy"}`.
    pub fn error(status: u16, code: &str) -> Self {
        Self { status, body: format!("{{\"error\":\"{code}\"}}").into_bytes() }
    }
}

/// Where the sealed pieces of a follow are written, on the peer's channel.
pub struct Push {
    target: PushTarget,
    id: u32,
    closed: CancellationToken,
}

impl Push {
    pub(crate) fn new(target: PushTarget, id: u32, closed: CancellationToken) -> Self {
        Self { target, id, closed }
    }

    /// Cancelled when the call ends or the peer closes.
    pub fn closed(&self) -> &CancellationToken {
        &self.closed
    }

    /// Whether a piece may be written now. A peer that has more than 256 KiB waiting is not ready; the follow tries again later.
    pub fn ready(&self) -> bool {
        self.target.ready(&self.closed)
    }

    /// Writes one sealed piece. Nothing is written after the call ended or the peer closed.
    pub fn send(&self, part: &[u8]) {
        self.target.send(self.id, &self.closed, part);
    }
}

/// The Link process, as a peer sees it.
pub trait PeerLink: Send + Sync + 'static {
    /// Serves one call for the peer's session: opens the sealed call, runs it, seals the answer. A session that has since
    /// ended is answered 401 here.
    fn serve(&self, call: PeerCall) -> BoxFuture<PeerAnswer>;

    /// The device of an open session, and whether it may use a peer connection (a gadget or a browser may not).
    /// Nothing when the session isn't open: the signaling is then refused.
    fn session(&self, id: &str) -> Option<SessionInfo>;

    /// The address of the host relay, when it is on. The default STUN is only for the default relay.
    fn relay(&self) -> Option<String> {
        None
    }

    /// A line for the log.
    fn log(&self, line: &str) {
        tracing::debug!("{line}");
    }

    /// A peer opened or closed: the status of the link changed.
    fn changed(&self) {}
}

/// An open session, as the signaling sees it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionInfo {
    pub device: String,
    pub may_peer: bool,
}
