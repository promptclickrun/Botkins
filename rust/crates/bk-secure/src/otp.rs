//! Finding a one-time code in a message that may be trusted for one site
//! (`desktop/desktop/secure-input.mjs`: `extractOtpFromMessage` and what it stands on).
//!
//! A code is taken only from a message whose sender is bound to the site's exact origin: by the
//! WebOTP last line (`@host #123456`) of an SMS, by a sender the owner mapped to that one origin, or
//! by a connector that verified the sender's domain. Reset and magic links are never read.

use std::sync::LazyLock;

use bk_base::{Json, Value, js};
use bk_credentials::{
    encoding::{b64, b64u},
    secret::Secret,
};
use regex::Regex;
use url::Url;

use crate::text::{SPACE, js_regex};

/// How long a protected code lives.
pub const OTP_TTL_MS: i64 = 10 * 60_000;
/// How far back a message may be.
pub const OTP_DEFAULT_WINDOW_MS: i64 = 10 * 60_000;
/// The longest window a bot may ask for.
pub const OTP_MAX_WINDOW_MS: i64 = 30 * 60_000;
/// How many protected codes are held at once.
pub const OTP_MAX_HANDLES: usize = 32;

const WEBOTP_SOURCES: [&str; 4] = ["mac_imessage", "imessage", "sms", "phone_sms"];
const HOST: &str = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+";

// The texts these run on are lower-cased first, with ASCII rules only, as JavaScript's `i` flag does
// for ASCII letters (a letter outside ASCII never matches an ASCII one there).
static RESET_OR_MAGIC: LazyLock<Regex> = LazyLock::new(|| {
    js_regex(
        r"(?-u:\b)(?:reset{S}+(?:your{S}+)?password|password{S}+reset|magic{S}+(?:sign[- ]?in{S}+)?link|click{S}+(?:here|the{S}+link|below){S}+to{S}+(?:sign{S}+in|log{S}+in|reset|verify))(?-u:\b)|https?://{N}*(?:reset[-_]?pass|password[-_]?reset|magic[-_]?link|signin[-_]?token|login[-_]?link|auth/magic)",
    )
});
static LABELED_AFTER: LazyLock<Regex> = LazyLock::new(|| {
    js_regex(
        r"(?-u:\b)(?:verification|one[- ]?time|security|login|sign[- ]?in|confirmation|2fa|mfa|auth(?:entication)?|otp|checkout|payment){S}*(?:code|pin|passcode|number)?{S}*(?:is|:|#|-)?{S}*([0-9]{4,8}|[0-9]{3}[- ][0-9]{3})(?-u:\b)",
    )
});
static LABELED_BEFORE: LazyLock<Regex> = LazyLock::new(|| {
    js_regex(
        r"(?-u:\b)([0-9]{4,8}|[0-9]{3}[- ][0-9]{3}){S}+is{S}+your{S}+(?:[a-z0-9._-]+{S}+){0,3}(?:verification|one[- ]?time|security|login|sign[- ]?in|confirmation|2fa|mfa|otp|checkout|payment)?{S}*(?:code|pin|passcode)(?-u:\b)",
    )
});
static GOOGLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?-u:\b)g-([0-9]{6})(?-u:\b)").expect("a fixed pattern"));
static WEBOTP_FINAL_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"^@({HOST})[{SPACE}]+#([0-9]{{4,8}})$")).expect("a fixed pattern"));
static STRICT_HOST: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^{HOST}$")).expect("a fixed pattern"));
static BARE_EMAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"^[a-z0-9.!#$%&'+/=^_`{{|}}~-]{{1,64}}@({})$", HOST)).expect("a fixed pattern"));
static ANGLE_EMAIL: LazyLock<Regex> = LazyLock::new(|| js_regex(r"<{S}*([^<>{S},;]+@[^<>{S},;]+){S}*>"));
static PHONE_LOOSE: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^\+[0-9{S}().-]{6,25}$"));
static PHONE_SEPARATORS: LazyLock<Regex> = LazyLock::new(|| js_regex(r"[{S}().-]"));
static PHONE_E164: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\+[1-9][0-9]{6,14}$").expect("a fixed pattern"));
static SHORT_CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{4,8}$").expect("a fixed pattern"));
static URL_IN_TEXT: LazyLock<Regex> = LazyLock::new(|| js_regex(r"(?i-u:https?)://{N}+"));
static DIGITS_IN_TEXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?-u:\b)[0-9]{4,8}(?-u:\b)").expect("a fixed pattern"));
static CONTROL_CHARS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\x00-\x1f\x7f]").expect("a fixed pattern"));
static SPACES: LazyLock<Regex> = LazyLock::new(|| js_regex(r"{S}+"));
static LINE_BREAK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r?\n").expect("a fixed pattern"));
static CODE_SEPARATORS: LazyLock<Regex> = LazyLock::new(|| js_regex(r"[{S}-]"));

fn ascii_lower(text: &str) -> String {
    text.to_ascii_lowercase()
}

/// A sender as metadata: no digits and no addresses of pages, at most 80 units.
pub fn safe_otp_sender(raw: &str) -> String {
    let without_urls = URL_IN_TEXT.replace_all(raw, "");
    let without_codes = DIGITS_IN_TEXT.replace_all(&without_urls, "");
    let without_controls = CONTROL_CHARS.replace_all(&without_codes, " ");
    let one_line = SPACES.replace_all(&without_controls, " ");
    js::head(js::trim(&one_line), 80).to_owned()
}

/// The address in a `From` header (never its display name): the lower-cased address and its domain.
pub fn extract_sender_email(raw: &str) -> Option<(String, String)> {
    let trimmed = js::trim(raw);
    if trimmed.is_empty() {
        return None;
    }
    let candidate = ANGLE_EMAIL.captures(trimmed).map_or(trimmed, |angle| js::trim(angle.get(1).map_or("", |group| group.as_str())));
    let lower = ascii_lower(candidate);
    let domain = BARE_EMAIL.captures(&lower)?.get(1)?.as_str().to_owned();
    // The address was matched in lower case: only ASCII letters can differ, so this is its lower case.
    Some((lower, domain))
}

/// A sender as an issuer map names it: a lower-case address, an E.164 number or a short code.
pub fn canonical_otp_sender(raw: &str) -> String {
    if let Some((email, _)) = extract_sender_email(raw) {
        return email;
    }
    let trimmed = js::trim(raw);
    if PHONE_LOOSE.is_match(trimmed) {
        let compact = format!("+{}", PHONE_SEPARATORS.replace_all(&trimmed[1..], ""));
        if PHONE_E164.is_match(&compact) {
            return compact;
        }
    }
    if SHORT_CODE.is_match(trimmed) {
        return trimmed.to_owned();
    }
    String::new()
}

/// `new URL(text).origin`, or nothing when it is no address.
pub fn url_origin(text: &str) -> Option<String> {
    Url::parse(text).ok().map(|url| url.origin().ascii_serialization())
}

/// Every exact origin the owner mapped to a sender, once each. A bare host means that exact host on
/// the default HTTPS port, with no subdomain and no suffix.
pub fn configured_issuer_origins(sender: &str, issuers: &Value) -> Vec<String> {
    if !bk_base::json::truthy(issuers) {
        return Vec::new();
    }
    let key = canonical_otp_sender(sender);
    if key.is_empty() {
        return Vec::new();
    }
    let mut targets: Vec<&Value> = Vec::new();
    match issuers {
        Value::Array(rows) => {
            for row in rows.iter().filter(|row| row.is_object() || row.is_array()) {
                let who = match (row.at("sender"), row.at("from")) {
                    (Value::Null, from) => from,
                    (sender, _) => sender,
                };
                let who = who.as_str().map(canonical_otp_sender).unwrap_or_default();
                if who.is_empty() || who != key {
                    continue;
                }
                let list = ["origins", "domains", "hosts"].into_iter().find(|name| row.at(name).is_array());
                match list {
                    Some(name) => targets.extend(row.list(name)),
                    None if bk_base::json::truthy(row.at("origin")) => targets.push(row.at("origin")),
                    None if bk_base::json::truthy(row.at("domain")) => targets.push(row.at("domain")),
                    None => {}
                }
            }
        }
        Value::Object(fields) => {
            for (name, listed) in fields {
                if canonical_otp_sender(name) != key {
                    continue;
                }
                match listed {
                    Value::Array(items) => targets.extend(items),
                    Value::String(_) => targets.push(listed),
                    _ => {}
                }
            }
        }
        _ => {}
    }
    let mut origins: Vec<String> = Vec::new();
    for target in targets.into_iter().filter_map(Value::as_str) {
        let target = js::trim(target);
        if target.is_empty() {
            continue;
        }
        let found = if is_web_address(target) {
            url_origin(target)
        } else {
            let host = crate::text::bare_host(target);
            STRICT_HOST.is_match(&host).then(|| format!("https://{host}"))
        };
        if let Some(origin) = found
            && !origins.contains(&origin)
        {
            origins.push(origin);
        }
    }
    origins
}

/// `/^https?:\/\//i`.
fn is_web_address(text: &str) -> bool {
    let starts = |scheme: &str| text.as_bytes().get(..scheme.len()).is_some_and(|head| head.eq_ignore_ascii_case(scheme.as_bytes()));
    starts("https://") || starts("http://")
}

/// The host to search an inbox for (the origin's host name, never used to authorize an issuer).
pub fn search_query_tokens(origin: &str) -> Vec<String> {
    match Url::parse(origin).ok().and_then(|url| url.host_str().map(str::to_lowercase)) {
        Some(host) if !host.is_empty() => vec![host],
        _ => Vec::new(),
    }
}

/// Hides every standalone appearance of the active codes, and the codes written in base64, without
/// blanking other short numbers.
pub fn scrub_active_otp_codes(text: &str, codes: &[&str]) -> String {
    let mut clean: Vec<&str> = Vec::new();
    for code in codes {
        if SHORT_CODE.is_match(code) && !clean.contains(code) {
            clean.push(code);
        }
    }
    if text.is_empty() || clean.is_empty() {
        return text.to_owned();
    }
    clean.sort_by_key(|code| std::cmp::Reverse(code.len()));
    let mut out = text.to_owned();
    for code in clean {
        out = replace_standalone(&out, code);
        for encoded in [b64(code.as_bytes()), b64u(code.as_bytes())] {
            if encoded.len() >= 6 {
                out = out.replace(&encoded, "•••");
            }
        }
    }
    out
}

/// `text.replace(new RegExp("(?<!\\d)" + code + "(?!\\d)", "g"), "•••")`.
fn replace_standalone(text: &str, code: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    while let Some(found) = text[at..].find(code) {
        let start = at + found;
        let end = start + code.len();
        let before = text[..start].chars().next_back().is_some_and(|c| c.is_ascii_digit());
        let after = text[end..].chars().next().is_some_and(|c| c.is_ascii_digit());
        if before || after {
            // Not standalone: the next place to look is one character on.
            let step = text[start..].chars().next().map_or(1, char::len_utf8);
            out.push_str(&text[at..start + step]);
            at = start + step;
        } else {
            out.push_str(&text[at..start]);
            out.push_str("•••");
            at = end;
        }
    }
    out.push_str(&text[at..]);
    out
}

/// What a message is read against.
pub struct OtpQuery<'a> {
    /// The site the code is for.
    pub origin: &'a str,
    /// A sender the bot named, as it gave it (anything that isn't empty text is read as text).
    pub sender_filter: &'a Value,
    pub window_ms: i64,
    pub now: i64,
    /// The owner's map of senders to origins (`settings.otpIssuers`).
    pub issuers: &'a Value,
}

/// A code taken from a message, with where it is bound.
pub struct OtpFound {
    pub code: Secret,
    /// The exact origin the issuer is bound to.
    pub origin: String,
    /// "webotp", "sender_auth" or "issuer_map".
    pub binding: &'static str,
    pub source: String,
    pub sender: String,
    pub received_at: i64,
}

fn text_of<'a>(message: &'a Value, key: &str) -> Option<&'a str> {
    message.text(key).filter(|text| !js::trim(text).is_empty())
}

/// Reads one message for the site's code, or nothing when it can't be trusted for that site.
pub fn extract_otp_from_message(message: &Value, query: &OtpQuery) -> Option<OtpFound> {
    if !(message.is_object() || message.is_array()) {
        return None;
    }
    let origin = Url::parse(query.origin).ok()?;
    let target_host = origin.host_str().map(str::to_lowercase).unwrap_or_default();
    let normalized = origin.origin().ascii_serialization();
    let source = text_of(message, "source").map_or_else(|| "inbox".to_owned(), |source| js::trim(source).to_lowercase());
    let body_only = [text_of(message, "text"), text_of(message, "body")].into_iter().flatten().collect::<Vec<_>>().join("\n");
    let text_body = [text_of(message, "subject"), text_of(message, "text"), text_of(message, "body")].into_iter().flatten().collect::<Vec<_>>().join("\n");
    if text_body.is_empty() {
        return None;
    }
    let received = [message.at("receivedAt"), message.at("time"), message.at("date")].into_iter().find(|value| !value.is_null()).unwrap_or(&Value::Null);
    let received = js::to_number(received);
    if !received.is_finite() || received <= 0.0 {
        return None;
    }
    let now = query.now as f64;
    if now - received > query.window_ms as f64 || received - now > 120_000.0 {
        return None;
    }
    let lowered = ascii_lower(&text_body);
    if RESET_OR_MAGIC.is_match(&lowered) {
        return None;
    }
    let sender_raw = match message.at("from") {
        Value::String(from) if !js::trim(from).is_empty() => from.as_str(),
        _ => message.text("sender").unwrap_or(""),
    };
    if bk_base::json::truthy(query.sender_filter) {
        let wanted = js::trim(&js::string(query.sender_filter)).to_lowercase();
        let canonical = canonical_otp_sender(sender_raw);
        let sender = if canonical.is_empty() { sender_raw.to_lowercase() } else { canonical };
        if !sender.contains(&wanted) {
            return None;
        }
    }
    let lines: Vec<&str> = LINE_BREAK.split(if body_only.is_empty() { &text_body } else { &body_only }).map(js::trim).filter(|line| !line.is_empty()).collect();
    let final_line = ascii_lower(lines.last().copied().unwrap_or(""));
    let default_https = origin.scheme() == "https" && origin.port().is_none();
    let (binding, bound_origin, digits);
    if let Some(tag) = WEBOTP_FINAL_LINE.captures(&final_line) {
        let host = crate::text::bare_host(tag.get(1)?.as_str());
        if !WEBOTP_SOURCES.contains(&source.as_str()) || !default_https || host != target_host {
            return None;
        }
        bound_origin = format!("https://{host}");
        if bound_origin != normalized {
            return None;
        }
        binding = "webotp";
        digits = tag.get(2)?.as_str().to_owned();
    } else {
        let auth = message.at("senderAuth");
        let verified = auth.is_object() && auth.yes("verified");
        let mut auth_origin = String::new();
        if let (true, Some(domain)) = (verified, auth.text("domain")) {
            let domain = crate::text::bare_host(js::trim(domain));
            if default_https && STRICT_HOST.is_match(&domain) && domain == target_host {
                auth_origin = format!("https://{domain}");
            }
        }
        let configured = configured_issuer_origins(sender_raw, query.issuers);
        if !auth_origin.is_empty() {
            binding = "sender_auth";
            bound_origin = auth_origin;
        } else if configured.len() == 1 && configured[0] == normalized {
            binding = "issuer_map";
            bound_origin = configured[0].clone();
        } else {
            return None;
        }
        let found = LABELED_AFTER.captures(&lowered).or_else(|| LABELED_BEFORE.captures(&lowered)).or_else(|| GOOGLE.captures(&lowered))?;
        digits = CODE_SEPARATORS.replace_all(found.get(1).map_or("", |group| group.as_str()), "").into_owned();
    }
    if !SHORT_CODE.is_match(&digits) || bound_origin.is_empty() || bound_origin != normalized {
        return None;
    }
    let sender = safe_otp_sender(sender_raw);
    Some(OtpFound {
        code: Secret::new(digits),
        origin: bound_origin,
        binding,
        source,
        sender: if sender.is_empty() { target_host } else { sender },
        received_at: received.floor() as i64,
    })
}
