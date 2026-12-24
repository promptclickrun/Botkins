//! The host's relay key: a raw Ed25519 pair in base64url, and what is signed with it.
//!
//! Follows `roomOf`, `validRelayKey` and `signWithRelayKey` in mobile/link-host/relay.mjs.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::Value;
use ring::signature::{Ed25519KeyPair, KeyPair};
use sha2::{Digest, Sha256};

use crate::dynamic::D;

/// A relay key pair as the host stores it: raw 32-byte keys, base64url.
#[derive(Clone, Debug, PartialEq)]
pub struct RelayKey {
    /// The public half; the relay knows the host by it.
    pub public_key: String,
    /// The private half. It never leaves this computer.
    pub private_key: String,
}

impl RelayKey {
    /// The key a document holds (`{ publicKey, privateKey }`), if both are texts.
    pub fn from_value(value: &Value) -> Option<Self> {
        let value = D::of(value);
        Some(Self { public_key: value.g("publicKey").str()?.to_owned(), private_key: value.g("privateKey").str()?.to_owned() })
    }

    fn pair(&self) -> Option<Ed25519KeyPair> {
        let whole = |text: &str| text.len() == 43 && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        if !whole(&self.public_key) || !whole(&self.private_key) {
            return None;
        }
        let seed = URL_SAFE_NO_PAD.decode(&self.private_key).ok()?;
        let public = URL_SAFE_NO_PAD.decode(&self.public_key).ok()?;
        Ed25519KeyPair::from_seed_and_public_key(&seed, &public).ok()
    }

    /// Whether the key is whole and its two halves belong together.
    pub fn is_valid(&self) -> bool {
        self.pair().is_some_and(|pair| URL_SAFE_NO_PAD.encode(pair.public_key().as_ref()) == self.public_key)
    }

    /// An Ed25519 signature (base64url) over `text`, or nothing when the key is not valid.
    pub fn sign(&self, text: &str) -> Option<String> {
        Some(URL_SAFE_NO_PAD.encode(self.pair()?.sign(text.as_bytes()).as_ref()))
    }
}

/// The room a relay key holds on the relay: the base64url of a hash of the public key.
pub fn room_of(public_key: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(format!("botkins-relay-room-v1:{public_key}").as_bytes()))
}

/// A key as a document, as the host keeps it.
pub fn key_value(key: &RelayKey) -> Value {
    bk_base::json!({ "publicKey": key.public_key, "privateKey": key.private_key })
}
