//! Workspace ⇄ the process at the network's edge.
//!
//! The edge owns the sockets: the listener on the local network, the sockets to the relay and the
//! direct ones to a phone that is away. What goes through them is sealed, and the edge can open none
//! of it. It holds no key, keeps nothing on disk, and may end and start again at any time: the
//! workspace then tells it anew what to do.
//!
//! What a device sent and what it gets back crosses as bytes beside the message, never as text.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// What the workspace asks of the edge.
pub mod call {
    /// Starts to listen, or listens elsewhere: [`super::Listen`]. Answers [`super::Listening`], or the
    /// error `EADDRINUSE`.
    pub const LISTEN: &str = "edge.listen";
    /// Stops listening. Whoever is connected is cut off.
    pub const QUIET: &str = "edge.quiet";
    /// A device's step towards a direct connection of its own: [`super::Peering`]. Answers what the
    /// device is answered. A refusal in words for it has the code `failure`.
    pub const PEER: &str = "edge.peer";
    /// What anybody on the network may know of this computer: [`super::Hello`]. It is the one answer
    /// the edge gives by itself, and from this answer on it gives the new one.
    pub const HELLO: &str = "edge.hello";
}

/// What the workspace tells the edge.
pub mod tell {
    /// A piece of a follow, sealed: [`super::Of`], with the bytes. The edge asks for the next with
    /// [`super::said::CREDIT`].
    pub const PART: &str = "edge.part";
    /// Opens a socket: [`super::Dial`].
    pub const DIAL: &str = "edge.dial";
    /// Sends on a socket: [`super::Frame`], with the bytes.
    pub const SEND: &str = "edge.send";
    /// Closes a socket: [`super::Close`].
    pub const CLOSE: &str = "edge.close";
    /// Keeps a socket alive by itself: [`super::Heartbeat`].
    pub const HEARTBEAT: &str = "edge.heartbeat";
    /// Asks the other side of a socket at once whether it is still there: [`super::Close`], without a code.
    pub const PROBE: &str = "edge.probe";
    /// Announces the computer on the local network again at once: the person may just have allowed it.
    pub const ANNOUNCE: &str = "edge.announce";
    /// A session ended, and the direct connections it made with it: `{ session }`.
    pub const PEER_OVER: &str = "edge.peerOver";
}

/// What the edge asks of the workspace.
pub mod ask {
    /// Something a device sent: [`super::Request`], with the bytes. Answers [`super::Answer`], with
    /// the bytes. Taken back when the device leaves.
    pub const SERVE: &str = "edge.serve";
    /// Whether there is such a session, before anything more is read: `{ session }`. Answers a boolean.
    pub const CHECK: &str = "edge.check";
    /// A call of another service: [`super::Webhook`], with the bytes. Answers [`super::Answer`], with
    /// the bytes.
    pub const WEBHOOK: &str = "edge.webhook";
}

/// What the edge tells the workspace.
pub mod said {
    /// The piece before it has left, and another can go: [`super::Credit`].
    pub const CREDIT: &str = "edge.credit";
    /// Something happened on a socket: [`super::Socket`], with the bytes of a message.
    pub const SOCKET: &str = "edge.socket";
    /// The listener ended by itself: `{ error }`.
    pub const LOST: &str = "edge.lost";
    /// How the announcement on the local network stands: `{ state }`, one of "off", "starting", "on",
    /// "blocked" (the system doesn't allow it) and "failed".
    pub const NEARBY: &str = "edge.nearby";
    /// Whether devices can have a direct connection of their own, and how many have: `{ enabled, active }`.
    pub const PEERS: &str = "edge.peers";
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Listen {
    pub port: u16,
    /// Another program may hold the port: a free one is taken then.
    pub fallback: bool,
    /// The address to listen on; every one when there is none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bind: Option<String>,
    /// How this computer is announced on the local network: its name and the id a phone knows it by.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub announce: Option<Announce>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Announce {
    pub name: String,
    pub server_id: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Listening {
    pub port: u16,
}

/// A call of `link.peer.*`, of a session that is open.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Peering {
    pub session: String,
    pub device: String,
    /// The relay's address, while it is used: the servers that help to find a way go with it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
    pub method: String,
    pub args: Vec<Value>,
}

/// What a phone reads before it pairs. `pairing_until` and `join_until` are times: whether a code is
/// open is still right when the workspace is busy.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Hello {
    pub hello: Map<String, Value>,
    pub pairing_until: i64,
    pub join_until: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Via {
    Http,
    Peer,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    /// The edge's number for it, which its pieces and credits name.
    pub call: u64,
    /// "pair", "join", "session", "profile" or "rpc".
    pub route: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub session: String,
    /// Where it came from: an address.
    pub from: String,
    pub via: Via,
    /// The device can be sent pieces before the answer.
    #[serde(default)]
    pub follow: bool,
    #[serde(default)]
    pub pressure: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub status: u16,
    /// JSON that anybody may read. Otherwise the bytes are sealed.
    #[serde(default)]
    pub json: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Webhook {
    pub route: String,
    pub method: String,
    pub headers: Map<String, Value>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Of {
    pub call: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Credit {
    pub call: u64,
    /// Whether another piece can go now.
    pub ready: bool,
    pub pressure: f64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Dial {
    pub socket: u64,
    pub url: String,
    pub protocols: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Frame {
    pub socket: u64,
    /// The bytes are text.
    pub text: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Close {
    pub socket: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<u16>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Heartbeat {
    pub socket: u64,
    pub interval_ms: i64,
    pub timeout_ms: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Socket {
    pub socket: u64,
    pub what: What,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum What {
    Open,
    Text,
    Binary,
    /// It ended with this code.
    Closed(u16),
    /// A round trip took so many milliseconds.
    Rtt(f64),
    /// So many bytes that waited to be sent have left.
    Sent(usize),
}
