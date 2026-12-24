//! Turning on what phones may do with this computer's screen, from a phone ("screen-grant-v1"). It
//! follows `mobile/link-host/grant.mjs`, which has the reasons.
//!
//! On a headless host, and only there, a paired phone may set the level itself, over a direct
//! connection (or a relay that is the host's own), and only by proving a person holds it: it asks for
//! a ticket (`begin`), signs it with the P-256 key it gave when it paired, and sends the signature
//! (`confirm`). A ticket is random, lasts 60 seconds, works once, and belongs to one session, one
//! device, this host and one level. Any change of the level, and the session ending, ends it. Turning
//! the screen off (`revoke`) needs no ticket and no signature.
//!
//! Nothing here is reachable by a bot: these are the link's own calls, answered only inside a paired
//! device's sealed session. A key that is not the plain SPKI form of a P-256 key (91 bytes, the
//! uncompressed point, anything after it ignored) is refused; the JavaScript would also take other encodings of the same key.

use std::{collections::HashMap, sync::Arc};

use base64::{
    Engine,
    alphabet::URL_SAFE,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use bk_base::{Json, Result, Value, js, json};
use bk_methods::access::failure;
use parking_lot::Mutex;
use ring::{agreement, rand::SystemRandom, signature};

use crate::{link::Route, util::b64u};

/// What a host with a screen-grant names.
pub const GRANT_CAPABILITY: &str = "screen-grant-v1";
/// A headless host that takes the grant calls through its own relay as well ("relay.own").
pub const GRANT_RELAY_CAPABILITY: &str = "screen-grant-relay-v1";
/// The levels a phone may ask for.
pub const GRANT_LEVELS: [&str; 2] = ["view", "control"];
/// How long a ticket lasts.
pub const TICKET_MS: i64 = 60_000;
const TICKET_BYTES: usize = 32;
const SIGNED_AS: &str = "botkins-screen-grant-v1";

pub const NOT_HEADLESS: &str = "Change this on the computer itself.";
pub const NOT_DIRECT: &str = "This can't be changed through the relay. Connect to the computer's own network and try again.";
pub const NOT_A_PHONE: &str = "Only a paired phone can change this.";
pub const NO_PRESENCE_KEY: &str = "Pair this phone with the computer again to change this from the phone.";
pub const TICKET_GONE: &str = "That confirmation ran out. Try again.";
pub const NOT_CONFIRMED: &str = "This phone couldn't confirm it was you. Try again.";

/// SPKI of a P-256 key up to its point: SEQUENCE { SEQUENCE { id-ecPublicKey, prime256v1 }, BIT STRING }.
const SPKI_PREFIX: [u8; 26] = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
];

fn url_safe(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `Buffer.from(text, "base64url")`: lenient, a stray last character is dropped.
fn decode(text: &str) -> Option<Vec<u8>> {
    let engine = GeneralPurpose::new(
        &URL_SAFE,
        GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true).with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    let text = if text.len() % 4 == 1 { &text[..text.len() - 1] } else { text };
    engine.decode(text).ok()
}

/// The 65-byte point of a P-256 key in SPKI form, when it is one and the point is on the curve.
fn point_of(spki: &[u8]) -> Option<&[u8]> {
    // Bytes after the key are ignored, as the JavaScript's parser ignores them.
    let point = spki.strip_prefix(&SPKI_PREFIX)?.get(..65).filter(|point| point[0] == 4)?;
    // The key agreement refuses a point that is not on the curve: that is the check.
    let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &SystemRandom::new()).ok()?;
    agreement::agree_ephemeral(private, &agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, point), |_| ()).ok()?;
    Some(point)
}

/// A P-256 public key as a phone sends it when it pairs (SPKI, base64url), or nothing when it is anything else.
pub fn clean_presence_key(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let long_enough = (100..=200).contains(&js::len(text));
    (long_enough && url_safe(text) && decode(text).is_some_and(|der| point_of(&der).is_some())).then_some(text)
}

/// What the phone signs, as text. Both ends build exactly this.
pub fn grant_message(server_id: &str, device_id: &str, level: &str, ticket: &str) -> String {
    js::stringify(&json!([SIGNED_AS, server_id, device_id, level, ticket]))
}

/// Whether `signature` (DER, base64url) is the phone's over the message: P-256 with SHA-256.
pub fn signed_by_phone(presence_key: &str, message: &str, sig: &Value) -> bool {
    let Some(sig) = sig.as_str().filter(|text| !text.is_empty() && js::len(text) <= 200 && url_safe(text)) else { return false };
    let (Some(der), Some(signed)) = (decode(presence_key), decode(sig)) else { return false };
    let Some(point) = point_of(&der) else { return false };
    signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_ASN1, point).verify(message.as_bytes(), &signed).is_ok()
}

/// The session a call arrives in: its id and the paired device behind it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GrantSession {
    pub id: String,
    pub device_id: String,
}

/// Sets the level, given with who set it.
pub type Apply = dyn Fn(&str, Value) + Send + Sync;

/// What the grants need from the host.
pub struct ScreenGrantsOptions {
    /// This host's id: part of what a phone signs.
    pub server_id: String,
    /// The paired device's record (`id`, `name`, `kind`, `presenceKey`), or null.
    pub device: Arc<dyn Fn(&str) -> Value + Send + Sync>,
    /// Whether the app says this host has no window of its own.
    pub headless: Arc<dyn Fn() -> bool + Send + Sync>,
    /// Sets the level and who set it (`{ deviceId, name, at }`), and tells every phone.
    pub apply: Arc<Apply>,
    /// Whether a call through the relay is taken too: only where the relay is the host's own.
    pub over_relay: Arc<dyn Fn() -> bool + Send + Sync>,
    /// The clock.
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl ScreenGrantsOptions {
    /// The options with a relay that is never taken and the real clock.
    pub fn new(
        server_id: impl Into<String>,
        device: impl Fn(&str) -> Value + Send + Sync + 'static,
        headless: impl Fn() -> bool + Send + Sync + 'static,
        apply: impl Fn(&str, Value) + Send + Sync + 'static,
    ) -> Self {
        Self {
            server_id: server_id.into(),
            device: Arc::new(device),
            headless: Arc::new(headless),
            apply: Arc::new(apply),
            over_relay: Arc::new(|| false),
            now: Arc::new(bk_base::now_ms),
        }
    }
}

struct Ticket {
    ticket: String,
    session_id: String,
    level: String,
    expires_at: i64,
}

/// Turning the screen on from a phone: tickets and what is checked before one is given or used.
pub struct ScreenGrants {
    options: ScreenGrantsOptions,
    /// The one open ticket of each device.
    tickets: Mutex<HashMap<String, Ticket>>,
}

impl ScreenGrants {
    pub fn new(options: ScreenGrantsOptions) -> Self {
        Self { options, tickets: Mutex::new(HashMap::new()) }
    }

    /// The device behind a call that may change the level, or a sentence that says why it may not.
    fn allowed(&self, session: &GrantSession, via: Route) -> Result<Value> {
        if !(self.options.headless)() {
            return Err(failure(NOT_HEADLESS));
        }
        if via != Route::Http && !(via == Route::Relay && (self.options.over_relay)()) {
            return Err(failure(NOT_DIRECT));
        }
        let device = (self.options.device)(&session.device_id);
        if device.text("kind") != Some("phone") {
            return Err(failure(NOT_A_PHONE));
        }
        Ok(device)
    }

    /// A ticket to sign for `level`, and when it runs out: `{ ticket, expiresAt }`.
    pub fn begin(&self, session: &GrantSession, via: Route, level: &Value) -> Result<Value> {
        let device = self.allowed(session, via)?;
        let Some(level) = level.as_str().filter(|level| GRANT_LEVELS.contains(level)) else { return Err(failure("The screen can be set to view or control.")) };
        if clean_presence_key(device.at("presenceKey")).is_none() {
            return Err(failure(NO_PRESENCE_KEY));
        }
        let expires_at = (self.options.now)() + TICKET_MS;
        let ticket = b64u(&bk_base::random_bytes::<TICKET_BYTES>());
        // One open ticket for a device: asking again ends the one before.
        self.tickets.lock().insert(
            device.text("id").unwrap_or_default().to_owned(),
            Ticket { ticket: ticket.clone(), session_id: session.id.clone(), level: level.to_owned(), expires_at },
        );
        Ok(json!({ "ticket": ticket, "expiresAt": expires_at }))
    }

    /// Sets the level the ticket was for, when the phone's signature over it is right: `{ screen }`.
    pub fn confirm(&self, session: &GrantSession, via: Route, ticket: &Value, signature: &Value) -> Result<Value> {
        let device = self.allowed(session, via)?;
        let id = device.text("id").unwrap_or_default();
        // One use: whatever this try comes to, the ticket is gone.
        let open = self.tickets.lock().remove(id);
        let now = (self.options.now)();
        let valid = open.as_ref().is_some_and(|open| ticket.as_str() == Some(open.ticket.as_str()) && open.session_id == session.id && now <= open.expires_at);
        let Some(open) = open.filter(|_| valid) else { return Err(failure(TICKET_GONE)) };
        let Some(key) = clean_presence_key(device.at("presenceKey")) else { return Err(failure(NO_PRESENCE_KEY)) };
        if !signed_by_phone(key, &grant_message(&self.options.server_id, id, &open.level, &open.ticket), signature) {
            return Err(failure(NOT_CONFIRMED));
        }
        (self.options.apply)(&open.level, json!({ "deviceId": id, "name": device.at("name"), "at": now }));
        Ok(json!({ "screen": open.level }))
    }

    /// Turns the screen off for every phone. No ticket: taking access away is always one step.
    pub fn revoke(&self, session: &GrantSession, via: Route) -> Result<Value> {
        let device = self.allowed(session, via)?;
        (self.options.apply)("off", json!({ "deviceId": device.at("id"), "name": device.at("name"), "at": (self.options.now)() }));
        Ok(json!({ "screen": "off" }))
    }

    /// The level changed, by anyone: every open ticket ends.
    pub fn clear(&self) {
        self.tickets.lock().clear();
    }

    /// A session ended: its ticket ends with it.
    pub fn drop_session(&self, session_id: &str) {
        self.tickets.lock().retain(|_, open| open.session_id != session_id);
    }

    /// A device was removed.
    pub fn forget(&self, device_id: &str) {
        self.tickets.lock().remove(device_id);
    }
}
