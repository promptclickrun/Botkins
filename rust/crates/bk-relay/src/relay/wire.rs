//! What goes over the relay socket: the room a key holds, the proof that takes a seat, and the frames between the relay and this computer.
//!
//! Follows the top of mobile/link-host/relay.mjs. A request frame is `[conn 8][from 8][0x01][id u32][route u8][n u8][session n][body…]`;
//! the answer is `[conn 8][0x02][id u32][status u16][body…]`, a follow part `[conn 8][0x07][id u32][counter u64][sealed news…]`, a phone
//! that left `[conn 8][from 8][0x04]`, and a v3 acknowledgement `[conn 8][from 8][0x06][id u32]`.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Error, Result, js, random_bytes};
use bk_team::relay_key::{RelayKey, room_of};
use ring::signature::{Ed25519KeyPair, KeyPair};

/// The relay a new install uses.
pub const DEFAULT_RELAY_URL: &str = "https://relay.botkins.app";
/// The subprotocol of the first version of the host seat.
pub const HOST_PROTOCOL: &str = "botkins.host.v2";
/// The subprotocol of the host seat with a standby.
pub const HOST_PROTOCOL_V3: &str = "botkins.host.v3";
/// The most the relay passes in one message.
pub const MAX_MESSAGE: usize = 8 * 1024 * 1024;
/// The most a phone's message may be (the relay's limit), and so the most a request frame may be, with its 16 bytes of addressing.
pub const MAX_REQUEST_FRAME: usize = 6 * 1024 * 1024 + 64 * 1024 + 16;

/// What a request asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Route {
    /// "hello"
    Hello,
    /// "pair"
    Pair,
    /// "session"
    Session,
    /// "rpc"
    Rpc,
    /// "join"
    Join,
    /// "profile"
    Profile,
}

impl Route {
    fn of(code: u8) -> Option<Self> {
        Some(match code {
            1 => Self::Hello,
            2 => Self::Pair,
            3 => Self::Session,
            4 => Self::Rpc,
            5 => Self::Join,
            6 => Self::Profile,
            _ => return None,
        })
    }

    /// The route's code on the wire.
    pub fn code(self) -> u8 {
        match self {
            Self::Hello => 1,
            Self::Pair => 2,
            Self::Session => 3,
            Self::Rpc => 4,
            Self::Join => 5,
            Self::Profile => 6,
        }
    }

    /// The route's name.
    pub fn name(self) -> &'static str {
        match self {
            Self::Hello => "hello",
            Self::Pair => "pair",
            Self::Session => "session",
            Self::Rpc => "rpc",
            Self::Join => "join",
            Self::Profile => "profile",
        }
    }
}

/// A request the relay passes from a phone.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    /// The phone's socket on the relay, 8 bytes.
    pub conn: [u8; 8],
    /// Where the request came from, 8 bytes.
    pub from: [u8; 8],
    /// The phone's number for this request.
    pub id: u32,
    /// What it asks for.
    pub route: Route,
    /// The session it names, one character for each byte.
    pub session: String,
    /// What it carries.
    pub body: Vec<u8>,
}

/// Reads a request frame. Nothing for a frame that is not a whole request.
pub fn parse_request(frame: &[u8]) -> Option<Request> {
    // [conn 8][from 8][0x01][id u32][route u8][n u8][session n][body…]
    if frame.len() < 23 {
        return None;
    }
    let id = u32::from_be_bytes(frame[17..21].try_into().ok()?);
    let route = Route::of(frame[21])?;
    let n = usize::from(frame[22]);
    if 23 + n > frame.len() {
        return None;
    }
    Some(Request {
        conn: frame[0..8].try_into().ok()?,
        from: frame[8..16].try_into().ok()?,
        id,
        route,
        session: frame[23..23 + n].iter().map(|byte| char::from(*byte)).collect(),
        body: frame[23 + n..].to_vec(),
    })
}

/// A request frame as the relay writes it (for the tests, and for a relay of ours).
pub fn request_frame(conn: [u8; 8], from: [u8; 8], id: u32, route: Route, session: &str, body: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(23 + session.len() + body.len());
    frame.extend_from_slice(&conn);
    frame.extend_from_slice(&from);
    frame.push(0x01);
    frame.extend_from_slice(&id.to_be_bytes());
    frame.push(route.code());
    frame.push(session.len() as u8);
    frame.extend(session.chars().map(|c| c as u32 as u8));
    frame.extend_from_slice(body);
    frame
}

/// The frame that says a phone left.
pub fn leave_frame(conn: [u8; 8], from: [u8; 8]) -> Vec<u8> {
    [conn.as_slice(), from.as_slice(), &[0x04]].concat()
}

/// The frame that says the room accepted an answer (v3).
pub fn ack_frame(conn: [u8; 8], from: [u8; 8], id: u32) -> Vec<u8> {
    [conn.as_slice(), from.as_slice(), &[0x06], &id.to_be_bytes()].concat()
}

/// An answer: `[conn 8][0x02][id u32][status u16][body…]`.
pub fn answer_frame(conn: &[u8], id: u32, status: u16, body: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(15 + body.len());
    frame.extend_from_slice(conn);
    frame.push(0x02);
    frame.extend_from_slice(&id.to_be_bytes());
    frame.extend_from_slice(&status.to_be_bytes());
    frame.extend_from_slice(body);
    frame
}

/// The header of a follow part: `[conn 8][0x07][id u32]`. The part (with its counter) follows it.
pub fn follow_header(conn: &[u8], id: u32) -> Vec<u8> {
    let mut header = Vec::with_capacity(13);
    header.extend_from_slice(conn);
    header.push(0x07);
    header.extend_from_slice(&id.to_be_bytes());
    header
}

/// The hex of some bytes.
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The bytes of a hex text, or nothing when it isn't one.
pub fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len()).step_by(2).map(|at| u8::from_str_radix(text.get(at..at + 2)?, 16).ok()).collect()
}

/// What a seat proof signs, for the first version.
pub fn host_challenge(room: &str, seconds: i64) -> String {
    format!("botkins-relay-host-v2:{room}:{seconds}")
}

/// What a seat proof signs, for v3.
pub fn host_challenge_v3(room: &str, group: &str, seconds: i64) -> String {
    format!("botkins-relay-host-v3:{room}:{group}:{seconds}")
}

/// A new relay key pair: raw 32-byte Ed25519 keys, base64url. The private one never leaves this computer.
pub fn new_relay_key() -> RelayKey {
    loop {
        let seed: [u8; 32] = random_bytes();
        if let Ok(pair) = Ed25519KeyPair::from_seed_unchecked(&seed) {
            return RelayKey { public_key: URL_SAFE_NO_PAD.encode(pair.public_key().as_ref()), private_key: URL_SAFE_NO_PAD.encode(seed) };
        }
    }
}

/// The subprotocols that take the seat of the key's room at `seconds` (Unix time).
pub fn host_offer(key: &RelayKey, seconds: i64) -> Option<Vec<String>> {
    let room = room_of(&key.public_key);
    let signature = key.sign(&host_challenge(&room, seconds))?;
    Some(vec![HOST_PROTOCOL.to_owned(), format!("k.{}", key.public_key), format!("t.{seconds}"), format!("s.{signature}")])
}

/// The v3 seat proof. The group is shared by the active and standby sockets of one runtime.
pub fn host_offer_v3(key: &RelayKey, group: &str, seconds: i64) -> Option<Vec<String>> {
    let room = room_of(&key.public_key);
    let signature = key.sign(&host_challenge_v3(&room, group, seconds))?;
    Some(vec![HOST_PROTOCOL_V3.to_owned(), format!("k.{}", key.public_key), format!("g.{group}"), format!("t.{seconds}"), format!("s.{signature}")])
}

/// A relay address as its origin ("https://relay.example.com"), or a sentence a person can read. Only https is accepted, and http for
/// this computer itself (local development).
pub fn clean_relay_url(value: &str) -> Result<String> {
    let bad = || Error::new("That relay address isn't valid. Use an https:// address.");
    let url = url::Url::parse(value).map_err(|_| bad())?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err(bad());
    }
    let named = !url.username().is_empty() || url.password().is_some();
    if named || url.query().is_some_and(|query| !query.is_empty()) || url.fragment().is_some_and(|hash| !hash.is_empty()) || !matches!(url.path(), "/" | "") {
        return Err(bad());
    }
    Ok(url.origin().ascii_serialization())
}

/// The address of the host socket of a room, from a relay's origin.
pub fn endpoint_of(origin: &str, room: &str) -> String {
    let origin = if let Some(rest) = origin.strip_prefix("http") { format!("ws{rest}") } else { origin.to_owned() };
    format!("{origin}/v1/host/{room}")
}

/// What a relay answers to the GitHub requests is a text frame of JSON; what is signed for each is here.
pub mod github {
    use super::*;

    /// What a subscription signs.
    pub fn subscribe(room: &str, now: i64, exp: i64, repos: &[String]) -> String {
        format!("botkins-github-sub-v1:{room}:{now}:{exp}:{}", repos.join(","))
    }
    /// What an installation token request signs.
    pub fn token(room: &str, request_id: &str, repo: &str, time: i64, permissions: &str) -> String {
        format!("botkins-github-token-v1:{room}:{request_id}:{repo}:{time}:{permissions}")
    }
    /// What the claim of a delivery signs.
    pub fn claim(room: &str, request_id: &str, delivery: &str, time: i64) -> String {
        format!("botkins-github-claim-v1:{room}:{request_id}:{delivery}:{time}")
    }
    /// What the list of installations signs.
    pub fn installations(room: &str, request_id: &str, time: i64) -> String {
        format!("botkins-github-installs-v1:{room}:{request_id}:{time}")
    }
    /// What the unbinding of an installation signs.
    pub fn unbind(room: &str, request_id: &str, id: i64, time: i64) -> String {
        format!("botkins-github-unbind-v1:{room}:{request_id}:{id}:{time}")
    }

    /// A request's own id: 12 random bytes, base64url.
    pub fn request_id() -> String {
        URL_SAFE_NO_PAD.encode(random_bytes::<12>())
    }

    /// A signed 10-minute GitHub App installation address bound to this host's room key.
    pub fn install_url(key: &RelayKey, app_slug: &str, now_ms: i64) -> Result<bk_base::Value> {
        let room = room_of(&key.public_key);
        if !key.is_valid() {
            return Err(Error::new("Relay key is not ready."));
        }
        let slug = js::trim(app_slug).to_lowercase();
        let slug = if slug.is_empty() { "botkins-agent".to_owned() } else { slug };
        let valid = slug.len() <= 63
            && slug.bytes().next().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            && slug.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !valid {
            return Err(Error::new("Invalid GitHub App slug."));
        }
        let nonce = URL_SAFE_NO_PAD.encode(random_bytes::<18>());
        let exp = now_ms.div_euclid(1000) + 600;
        let sig = key.sign(&format!("botkins-github-setup-v1:{room}:{nonce}:{exp}")).ok_or_else(|| Error::new("Relay key is not ready."))?;
        let state =
            URL_SAFE_NO_PAD.encode(js::stringify(&bk_base::json!({"v": 1, "key": key.public_key, "room": room, "nonce": nonce, "exp": exp, "sig": sig})));
        Ok(
            bk_base::json!({"url": format!("https://github.com/apps/{slug}/installations/new?state={}", js::encode_component(&state)), "expiresAt": exp * 1000, "appSlug": slug}),
        )
    }
}
