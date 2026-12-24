//! GitHub's webhook signature, for a delivery that reaches this computer without the relay in front (the relay checks it with
//! `verifyGitHubSignature` in mobile/relay/src/github.ts: `x-hub-signature-256: sha256=<64 lowercase hex>` of the raw body).
//!
//! The check is over the bytes as they came, in constant time, and nothing of the body is parsed before it passes.

use bk_base::{Json, Value, js, json};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

type Sha256Hmac = Hmac<Sha256>;

/// Why a webhook was turned away. It never says more than this: not what was wrong with the signature, and nothing of the body.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rejection {
    /// No secret is set, so nothing can be checked.
    NoSecret,
    /// The signature is missing, is not `sha256=` and 64 lowercase hex digits, or does not fit the body.
    BadSignature,
    /// The signature fits, and the body is not a JSON object.
    BadBody,
    /// The event or the delivery id is missing.
    MissingHeader,
}

impl Rejection {
    /// A sentence for the sender.
    pub fn message(self) -> &'static str {
        match self {
            Self::NoSecret => "GitHub webhooks are not set up on this host.",
            Self::BadSignature => "The signature does not match.",
            Self::BadBody => "The body is not JSON.",
            Self::MissingHeader => "The event or delivery header is missing.",
        }
    }
}

/// The 32 bytes of `sha256=<hex>`, when the header has exactly that form.
fn signature_bytes(header: &str) -> Option<[u8; 32]> {
    let hex = header.strip_prefix("sha256=")?;
    if hex.len() != 64 || !hex.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
        return None;
    }
    let mut out = [0u8; 32];
    for (at, pair) in hex.as_bytes().chunks(2).enumerate() {
        let digit = |byte: u8| if byte.is_ascii_digit() { byte - b'0' } else { byte - b'a' + 10 };
        out[at] = digit(pair[0]) << 4 | digit(pair[1]);
    }
    Some(out)
}

/// Whether `header` is the signature of `raw_body` under `secret`. The comparison takes the same time wherever the two differ.
pub fn verify_signature(secret: &[u8], raw_body: &[u8], header: Option<&str>) -> bool {
    let Some(expected) = header.and_then(signature_bytes) else { return false };
    let Ok(mut mac) = Sha256Hmac::new_from_slice(secret) else { return false };
    mac.update(raw_body);
    mac.verify_slice(&expected).is_ok()
}

/// A webhook that passed: the delivery as the relay would have pushed it.
#[derive(Clone, Debug, PartialEq)]
pub struct Verified {
    /// The `github-delivery` frame: `{ deliveryId, event, action, repository, payload, receivedAt }`.
    pub frame: Value,
}

/// Checks a webhook over its raw bytes, then (and only then) reads it. `header` gives a header by its lowercase name.
pub fn accept_webhook(secret: &[u8], raw_body: &[u8], header: &dyn Fn(&str) -> Option<String>, received_at: &str) -> Result<Verified, Rejection> {
    if secret.is_empty() {
        return Err(Rejection::NoSecret);
    }
    if !verify_signature(secret, raw_body, header("x-hub-signature-256").as_deref()) {
        return Err(Rejection::BadSignature);
    }
    let (event, delivery) = (header("x-github-event").unwrap_or_default(), header("x-github-delivery").unwrap_or_default());
    if js::trim(&event).is_empty() || js::trim(&delivery).is_empty() {
        return Err(Rejection::MissingHeader);
    }
    let payload: Value = serde_json::from_slice(raw_body).map_err(|_| Rejection::BadBody)?;
    if !payload.is_object() {
        return Err(Rejection::BadBody);
    }
    let repository = payload.at("repository").at("full_name").as_str().unwrap_or_default().to_owned();
    Ok(Verified {
        frame: json!({
            "deliveryId": js::trim(&delivery),
            "event": js::trim(&event).to_lowercase(),
            "action": payload.at("action"),
            "repository": repository,
            "installationId": payload.at("installation").at("id"),
            "payload": payload,
            "receivedAt": received_at,
        }),
    })
}
