//! The check of who posted to a connection's webhook: Slack signs each request with the app's signing
//! secret, and Telegram sends back the secret the webhook was registered with. Both are optional
//! credentials of the connection.

use bk_base::Value;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

use crate::{adapter::WebhookRequest, manager::same_bytes};

/// How far a Slack request's time may be from now, in seconds.
const MAX_AGE: i64 = 5 * 60;

/// The credential a kind of channel checks a post with, when it can check one.
pub fn secret_key(kind: &str) -> Option<&'static str> {
    match kind {
        "slack" => Some("signingSecret"),
        "telegram" => Some("webhookSecret"),
        _ => None,
    }
}

fn header<'a>(headers: &'a Value, name: &str) -> &'a str {
    let found = headers.as_object().and_then(|all| all.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)));
    found.and_then(|(_, value)| value.as_str()).unwrap_or_default()
}

/// Whether the service that knows `secret` sent this request. Nothing of the body is read.
pub fn sent_by_service(kind: &str, secret: &str, request: &WebhookRequest, now_ms: i64) -> bool {
    if secret.is_empty() {
        return false;
    }
    match kind {
        "slack" => slack_signed(secret, request, now_ms / 1000),
        "telegram" => same_bytes(header(&request.headers, "x-telegram-bot-api-secret-token").as_bytes(), secret.as_bytes()),
        _ => false,
    }
}

/// https://api.slack.com/authentication/verifying-requests-from-slack
fn slack_signed(secret: &str, request: &WebhookRequest, now: i64) -> bool {
    let timestamp = header(&request.headers, "x-slack-request-timestamp");
    if !timestamp.bytes().all(|byte| byte.is_ascii_digit()) || !timestamp.parse::<i64>().is_ok_and(|at| now.abs_diff(at) <= MAX_AGE as u64) {
        return false;
    }
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()) else { return false };
    mac.update(format!("v0:{timestamp}:{}", request.raw_body).as_bytes());
    let expected: String = mac.finalize().into_bytes().iter().map(|byte| format!("{byte:02x}")).collect();
    same_bytes(header(&request.headers, "x-slack-signature").as_bytes(), format!("v0={expected}").as_bytes())
}
