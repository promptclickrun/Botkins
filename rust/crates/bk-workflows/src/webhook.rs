//! The webhook trigger's secrets and signature checks, and what it reads from a request.
//!
//! Follows the webhook helpers of desktop/desktop/workflows.mjs. Every sentence a caller of the local
//! webhook route reads, and the bytes that are signed, are the JavaScript's.

use base64::{Engine as _, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, Map, Result, Value, js, refuse};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

use crate::util::clamp_str;

/// The most a webhook request may carry.
pub const MAX_WEBHOOK_BYTES: usize = 64 * 1024;
/// How far a signed timestamp may be from now, in seconds.
pub const TIMESTAMP_TOLERANCE_SEC: i64 = 300;
/// How long a delivery id counts as seen.
pub const IDEMPOTENCY_TTL_MS: i64 = 24 * 60 * 60 * 1000;
/// How many delivery ids are kept.
pub const MAX_SEEN: usize = 1000;
/// The longest secret a person may set.
pub const MAX_SECRET_LEN: usize = 512;
/// How many signatures of a header are tried.
pub const MAX_SIGNATURES: usize = 16;

type Sha256Hmac = Hmac<Sha256>;

/// `crypto.timingSafeEqual` over two texts, false for different lengths.
pub fn safe_equal(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |difference, (x, y)| difference | (x ^ y)) == 0
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A new secret: `whsec_` and 24 random bytes, as base64 (Standard Webhooks) or hex (legacy).
pub fn generate_secret(auth_mode: &str) -> String {
    let bytes = bk_base::random_bytes::<24>();
    let rest = if auth_mode == "legacy" { hex(&bytes) } else { STANDARD.encode(bytes) };
    format!("whsec_{rest}")
}

/// A secret a person typed, trimmed, or the sentence that says why not.
pub fn validate_secret_input(secret: &Value) -> Result<String> {
    let Some(text) = secret.as_str() else { refuse!("Webhook secret must be a non-empty string.") };
    let trimmed = js::trim(text);
    if trimmed.is_empty() {
        refuse!("Webhook secret cannot be empty.");
    }
    if js::len(trimmed) > MAX_SECRET_LEN {
        refuse!("Webhook secret is too long (max {MAX_SECRET_LEN} characters).");
    }
    if trimmed.chars().any(|c| matches!(c, '\r' | '\n' | '\0')) {
        refuse!("Webhook secret must not contain line breaks or control characters.");
    }
    Ok(trimmed.to_owned())
}

/// What `Buffer.from(text, "base64")` makes of text that only has base64 characters: a last lone character is dropped.
fn decode_base64_lenient(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut bits, mut count) = (0u32, 0u32);
    for c in text.chars() {
        let value = match c {
            'A'..='Z' => c as u32 - 'A' as u32,
            'a'..='z' => c as u32 - 'a' as u32 + 26,
            '0'..='9' => c as u32 - '0' as u32 + 52,
            '+' => 62,
            '/' => 63,
            _ => break,
        };
        bits = (bits << 6) | value;
        count += 6;
        if count >= 8 {
            count -= 8;
            out.push((bits >> count) as u8);
            bits &= (1 << count) - 1;
        }
    }
    out
}

/// The key a Standard Webhooks secret stands for: `whsec_` and base64, else the text itself.
pub fn decode_standard_secret(secret: &str) -> Option<Vec<u8>> {
    let trimmed = js::trim(secret);
    if trimmed.is_empty() {
        return None;
    }
    let Some(rest) = trimmed.strip_prefix("whsec_") else { return Some(trimmed.as_bytes().to_vec()) };
    if rest.is_empty() {
        return None;
    }
    let normalized: String = rest
        .chars()
        .map(|c| {
            if c == '-' {
                '+'
            } else if c == '_' {
                '/'
            } else {
                c
            }
        })
        .collect();
    let body = normalized.trim_end_matches('=');
    let padding = normalized.len() - body.len();
    if body.is_empty() || padding > 2 || !body.chars().all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/') {
        return None;
    }
    let bytes = decode_base64_lenient(&normalized);
    (!bytes.is_empty()).then_some(bytes)
}

fn header<'a>(headers: &'a Map, name: &str) -> &'a str {
    headers.get(name).and_then(Value::as_str).unwrap_or_default()
}

/// Checks a Standard Webhooks signature. The delivery id, or the sentence for the refusal.
pub fn verify_standard(headers: &Map, body: &[u8], secret: &str, now_ms: i64) -> std::result::Result<String, String> {
    let id = js::trim(header(headers, "webhook-id")).to_owned();
    let timestamp = js::trim(header(headers, "webhook-timestamp")).to_owned();
    let signatures = js::trim(header(headers, "webhook-signature")).to_owned();
    if id.is_empty() || timestamp.is_empty() || signatures.is_empty() {
        return Err("Missing Standard Webhooks signature headers.".into());
    }
    let invalid = || "Invalid webhook timestamp.".to_owned();
    if !timestamp.chars().all(|c| c.is_ascii_digit()) {
        return Err(invalid());
    }
    let seconds: f64 = js::parse_number(&timestamp);
    if seconds > 9_007_199_254_740_991.0 {
        return Err(invalid());
    }
    let now_sec = now_ms.div_euclid(1000);
    if (now_sec as f64 - seconds).abs() > TIMESTAMP_TOLERANCE_SEC as f64 {
        return Err("Webhook timestamp outside tolerance.".into());
    }
    let Some(key) = decode_standard_secret(secret) else { return Err("Webhook secret is not valid.".into()) };
    let Ok(mut mac) = Sha256Hmac::new_from_slice(&key) else { return Err("Webhook secret is not valid.".into()) };
    mac.update(format!("{id}.{timestamp}.").as_bytes());
    mac.update(body);
    let expected = STANDARD.encode(mac.finalize().into_bytes());
    for part in js_split_whitespace(&signatures).into_iter().take(MAX_SIGNATURES) {
        let Some(comma) = part.find(',') else { continue };
        if comma == 0 {
            continue;
        }
        let (version, signature) = (&part[..comma], &part[comma + 1..]);
        if version != "v1" || signature.is_empty() {
            continue;
        }
        if safe_equal(signature, &expected) {
            return Ok(id);
        }
    }
    Err("Invalid webhook signature.".into())
}

/// `text.split(/\s+/)` of a text that has been trimmed: no empty pieces.
fn js_split_whitespace(text: &str) -> Vec<&str> {
    text.split(js::is_space).filter(|piece| !piece.is_empty()).collect()
}

/// Whether a request carries the legacy secret: as a bearer token, in `x-botkins-secret`, or as a body signature.
pub fn legacy_authorized(headers: &Map, body: &[u8], secret: &str) -> bool {
    let authorization = header(headers, "authorization");
    let bearer = if js::len(authorization) >= 7 && authorization.to_lowercase().starts_with("bearer ") {
        js::trim(js::slice(authorization, 7, js::len(authorization)))
    } else {
        ""
    };
    let direct = header(headers, "x-botkins-secret");
    let signature = Some(header(headers, "x-hub-signature-256")).filter(|text| !text.is_empty()).unwrap_or_else(|| header(headers, "x-botkins-signature"));
    let Ok(mut mac) = Sha256Hmac::new_from_slice(secret.as_bytes()) else { return false };
    mac.update(body);
    let expected = format!("sha256={}", hex(&mac.finalize().into_bytes()));
    (!bearer.is_empty() && safe_equal(bearer, secret))
        || (!direct.is_empty() && safe_equal(direct, secret))
        || (!signature.is_empty() && safe_equal(js::trim(signature), &expected))
}

/// The event name a payload carries: Composio's trigger slug, `event_type`, `type` or `event`.
pub fn event_type(payload: &Value) -> Option<String> {
    if !payload.is_object() {
        return None;
    }
    let slug = payload.object("metadata").map(|metadata| metadata.at("trigger_slug"));
    [slug.unwrap_or(&Value::Null), payload.at("event_type"), payload.at("type"), payload.at("event")]
        .into_iter()
        .filter_map(Value::as_str)
        .map(js::trim)
        .find(|text| !text.is_empty())
        .map(str::to_owned)
}

/// The declared fields of a webhook trigger, as they are kept.
pub fn normalize_fields(raw: &Value) -> Value {
    let Some(items) = raw.as_array() else { return Value::Array(Vec::new()) };
    let mut out = Vec::new();
    for item in items {
        if let Some(text) = item.as_str() {
            let trimmed = js::trim(text);
            if !trimmed.is_empty() {
                out.push(serde_json::json!({"name": trimmed, "path": trimmed, "type": "string"}));
            }
            continue;
        }
        if !item.is_object() {
            continue;
        }
        let name = clamp_str(item.at("name"), 64);
        if name.is_empty() {
            continue;
        }
        let path = clamp_str(item.at("path"), 160);
        let kind = item.text("type").filter(|kind| ["string", "number", "boolean"].contains(kind)).unwrap_or("string");
        let description = clamp_str(item.at("description"), 200);
        let choices: Option<Vec<Value>> = item.at("choices").as_array().map(|choices| {
            choices
                .iter()
                .map(|choice| clamp_str(&Value::String(if choice.is_null() { String::new() } else { js::string(choice) }), 80))
                .filter(|choice| !choice.is_empty())
                .map(Value::String)
                .collect()
        });
        let mut field = Map::new();
        field.insert("name".into(), name.clone().into());
        field.insert("type".into(), kind.into());
        if !path.is_empty() && path != name {
            field.insert("path".into(), path.into());
        }
        if !description.is_empty() {
            field.insert("description".into(), description.into());
        }
        if let Some(choices) = choices.filter(|choices| !choices.is_empty()) {
            field.insert("choices".into(), choices.into());
        }
        out.push(Value::Object(field));
    }
    Value::Array(out)
}

/// Forgets deliveries that are old, then the oldest ones past the limit.
pub fn prune_seen(seen: &mut Map, now: i64) {
    seen.retain(|_, at| at.as_f64().is_some_and(|at| (now as f64) - at < IDEMPOTENCY_TTL_MS as f64));
    if seen.len() > MAX_SEEN {
        let mut keys: Vec<(String, f64)> = seen.iter().map(|(key, at)| (key.clone(), at.as_f64().unwrap_or_default())).collect();
        keys.sort_by(|a, b| a.1.total_cmp(&b.1));
        let extra = keys.len() - MAX_SEEN;
        for (key, _) in keys.into_iter().take(extra) {
            seen.shift_remove(&key);
        }
    }
}

/// The error the vault gives when it can't be opened.
pub fn vault_unavailable() -> Error {
    Error::new("Credential vault is unavailable.")
}
