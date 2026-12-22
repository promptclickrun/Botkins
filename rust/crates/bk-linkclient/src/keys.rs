//! What a client keeps about a computer, and the keys made from it (`crypto.ts`, `client.ts`).
//!
//! The cryptography itself is [`bk_link::crypto`]: this module only adds what the client reads
//! differently from the host (base64 that forgives trailing bits) and the client's own key steps.

use bk_link::crypto::{self, Key, hkdf32, open};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{ErrorCode, LinkError};

/// HKDF `info` of a session's master key.
pub const INFO_SESSION: &str = "botkins/session/v1";
pub const INFO_PUSH: &str = "botkins/push/v1";
/// The protocol version the `hello` of a computer names.
pub const PROTOCOL: u64 = 1;
/// The URL path every link request goes under.
pub const PREFIX: &str = "/botkins/v1/";

/// What a client keeps (in its keychain) about the computer it is paired with. The unknown fields of
/// a saved pairing are kept, so a newer app's fields survive a round trip through this one.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    pub server_id: String,
    /// The computer's public key.
    pub server_key: String,
    pub device_id: String,
    /// This client's secret key.
    pub secret_key: String,
    /// Addresses to find the computer at, best first.
    pub hosts: Vec<String>,
    pub name: String,
    /// This device joined through an invite rather than pairing with full owner trust.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<bool>,
    /// The name this phone keeps its presence key under. Never sent anywhere.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presence_tag: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

impl Pairing {
    pub fn is_member(&self) -> bool {
        self.member == Some(true)
    }
}

/// What a device tells the computer it pairs with, sealed with the code's key.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct PairDevice {
    pub name: String,
    pub platform: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, rename = "presenceKey", skip_serializing_if = "Option::is_none")]
    pub presence_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person: Option<String>,
}

pub use bk_link::crypto::{b64u, clean_code, push_nonce, seq_nonce};

/// `unb64u` of `crypto.ts`: padding and the standard alphabet are taken, bits that don't fill a
/// byte are dropped, anything else is refused.
pub fn unb64u(text: &str) -> Result<Vec<u8>, LinkError> {
    let clean = text.trim_end_matches('=');
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    let (mut held, mut bits) = (0u32, 0u32);
    for c in clean.chars() {
        let value = match c {
            'A'..='Z' => c as u32 - 'A' as u32,
            'a'..='z' => c as u32 - 'a' as u32 + 26,
            '0'..='9' => c as u32 - '0' as u32 + 52,
            '-' | '+' => 62,
            '_' | '/' => 63,
            _ => return Err(LinkError::new(ErrorCode::Protocol, "Bad base64")),
        };
        held = ((held << 6) | value) & 0xffff;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((held >> bits) & 255) as u8);
        }
    }
    Ok(out)
}

/// A key from its text, which must be 32 bytes.
pub fn key_from(text: &str) -> Result<Key, LinkError> {
    unb64u(text)?.try_into().map_err(|_| LinkError::new(ErrorCode::Protocol, "Bad public key"))
}

/// The nonce of message `seq`: four zero bytes, then the number, big-endian.
pub fn seq_bytes(seq: u64) -> [u8; 8] {
    seq.to_be_bytes()
}

/// A sealed box with a random nonce in front, for the one-off pairing and session messages.
pub fn boxed(key: &Key, value: &Value, aad: &str) -> Result<String, LinkError> {
    crypto::boxed(key, value, aad).map_err(|_| LinkError::new(ErrorCode::Protocol, "No secure random numbers are available"))
}

/// Opens what [`boxed`] made, or what a computer sealed the same way. Reads base64 as the phone does.
pub fn unbox(key: &Key, text: &str, aad: &str) -> Result<Value, LinkError> {
    let bytes = unb64u(text)?;
    if bytes.len() < 28 {
        return Err(LinkError::new(ErrorCode::Protocol, "Too short"));
    }
    let nonce: [u8; 12] = bytes[..12].try_into().map_err(|_| LinkError::new(ErrorCode::Protocol, "Too short"))?;
    let plain = open(key, &nonce, &bytes[12..], aad).map_err(|_| LinkError::new(ErrorCode::Protocol, "The message could not be opened"))?;
    serde_json::from_slice(&plain).map_err(|_| LinkError::new(ErrorCode::Protocol, "The message could not be read"))
}

/// The key this client and its computer share from pairing. Sessions are built on it.
pub fn device_key_of(pairing: &Pairing) -> Result<Key, LinkError> {
    let shared = agree(&key_from(&pairing.secret_key)?, &pairing.server_key)?;
    Ok(hkdf32(&shared, pairing.device_id.as_bytes(), crypto::INFO_DEVICE))
}

/// The key sealed notifications are opened with. The phone keeps it where its notification
/// extension can read it; it never leaves the phone.
pub fn push_key_of(pairing: &Pairing) -> Result<Key, LinkError> {
    Ok(hkdf32(&device_key_of(pairing)?, pairing.device_id.as_bytes(), INFO_PUSH))
}

/// What a phone signs to turn the screen on, as text: the computer builds exactly the same.
pub fn grant_message(server_id: &str, device_id: &str, level: &str, ticket: &str) -> String {
    serde_json::json!(["botkins-screen-grant-v1", server_id, device_id, level, ticket]).to_string()
}

/// The shared secret of our secret key and the other side's public key, as text.
pub fn agree(secret: &Key, their_public: &str) -> Result<Key, LinkError> {
    let bytes = unb64u(their_public)?;
    crypto::KeyPair::from_secret(*secret).agree(&bytes).map_err(|_| LinkError::new(ErrorCode::Protocol, "Bad public key"))
}

/// A new key pair from the system's random numbers.
pub fn new_keys() -> Result<crypto::KeyPair, LinkError> {
    crypto::KeyPair::generate().map_err(|_| LinkError::new(ErrorCode::Protocol, "No secure random numbers are available"))
}

/// Lifts a transport failure to the error a caller of the public API is given.
pub fn lift(failure: crate::error::Failure) -> LinkError {
    match failure {
        crate::error::Failure::Link(error) => error,
        other => LinkError::new(ErrorCode::Offline, other.to_string()),
    }
}
