//! Which addresses a browser tab may reach, and what a request may carry.
//!
//! Follows `desktop/desktop/browser/policy.mjs`. Only public http(s) addresses are allowed: not
//! `file:`, `chrome:`, `javascript:`, `data:` and the like, and no loopback, private, link-local,
//! metadata or reserved host, by name, by literal address, or by what a name resolves to. The
//! guard that watches a tab's requests lives in [`crate::guard`]; the decisions it takes are here.

use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    sync::LazyLock,
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, Result, Value, js};
use regex::Regex;
use url::Url;

const BLOCKED_HOSTNAMES: [&str; 8] =
    ["localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback", "metadata.google.internal", "metadata.goog", "metadata", "instance-data"];

const BLOCKED_SUFFIXES: [&str; 5] = [".localhost", ".local", ".localdomain", ".internal", ".home.arpa"];

static NUMERIC_HOST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(0x[0-9a-f]+|0[0-7]+|[0-9]+)$").expect("a valid pattern"));
static SECRET_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)pass|secret|token|pin|cvv|code|otp").expect("a valid pattern"));

fn is_private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    matches!(
        (a, b, c),
        (0, ..)
            | (10, ..)
            | (100, 64..=127, _)
            | (127, ..)
            | (169, 254, _)
            | (172, 16..=31, _)
            | (192, 0, 0)
            | (192, 0, 2)
            | (192, 168, _)
            | (198, 18 | 19, _)
            | (198, 51, 100)
            | (203, 0, 113)
            | (224.., ..)
    )
}

/// `isIP(text)` of Node for the cases that matter here: 4, 6 or 0.
fn ip_version(text: &str) -> u8 {
    if text.parse::<Ipv4Addr>().is_ok() {
        4
    } else if text.parse::<Ipv6Addr>().is_ok() {
        6
    } else {
        0
    }
}

/// Whether `ip` (IPv4 or IPv6, brackets and a zone allowed) is loopback, private, link-local,
/// metadata or reserved, or isn't an address at all.
pub fn is_private_or_reserved_ip(ip: &str) -> bool {
    let clean = js::trim(ip);
    if clean.is_empty() {
        return true;
    }
    let clean = clean.strip_prefix('[').unwrap_or(clean);
    let clean = clean.strip_suffix(']').unwrap_or(clean);
    let bare = clean.split('%').next().unwrap_or("");
    match ip_version(bare) {
        4 => clean.parse::<Ipv4Addr>().map_or(true, is_private_ipv4),
        6 => bare.parse::<Ipv6Addr>().map_or(true, is_private_ipv6),
        _ => true,
    }
}

/// [`is_private_or_reserved_ip`] for whatever a caller handed over: anything but text is refused.
pub fn is_private_or_reserved_ip_value(ip: &Value) -> bool {
    ip.as_str().is_none_or(is_private_or_reserved_ip)
}

fn is_private_ipv6(ip: Ipv6Addr) -> bool {
    let g = ip.segments();
    if g.iter().all(|n| *n == 0) || (g[..7].iter().all(|n| *n == 0) && g[7] == 1) {
        return true;
    }
    let mapped = (g[..5].iter().all(|n| *n == 0) && (g[5] == 0xffff || g[5] == 0)) || (g[0] == 0x0064 && g[1] == 0xff9b && g[2..6].iter().all(|n| *n == 0));
    if mapped {
        let [hi, lo] = [g[6].to_be_bytes(), g[7].to_be_bytes()];
        return is_private_ipv4(Ipv4Addr::new(hi[0], hi[1], lo[0], lo[1]));
    }
    (g[0] & 0xfe00) == 0xfc00 || (g[0] & 0xffc0) == 0xfe80 || (g[0] & 0xffc0) == 0xfec0 || (g[0] & 0xff00) == 0xff00 || (g[0] == 0x2001 && g[1] == 0x0db8)
}

fn is_blocked_hostname(hostname: &str) -> bool {
    let lower = hostname.to_lowercase();
    let host = lower.trim_end_matches('.');
    host.is_empty() || BLOCKED_HOSTNAMES.contains(&host) || BLOCKED_SUFFIXES.iter().any(|suffix| host.ends_with(suffix))
}

/// The host of a parsed address as JavaScript's `hostname` has it, brackets of an IPv6 address
/// taken off.
fn bare_hostname(url: &Url) -> String {
    let host = url.host_str().unwrap_or("");
    let host = host.strip_prefix('[').unwrap_or(host);
    host.strip_suffix(']').unwrap_or(host).to_owned()
}

/// Scheme and literal-host check, without any name lookup. Refuses what is not a valid public
/// http(s) address, with the sentence a bot is told.
pub fn parse_allowed_url(raw: &Value, allow_private: bool) -> Result<Url> {
    let Some(text) = raw.as_str().filter(|text| !js::trim(text).is_empty()) else {
        return Err(Error::new("URL must be a non-empty http:// or https:// address."));
    };
    let parsed = Url::parse(js::trim(text)).map_err(|_| Error::new(format!("Invalid URL: {text}")))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(Error::new(format!("Blocked URL scheme \"{}:\". Only http:// and https:// URLs are allowed.", parsed.scheme())));
    }
    if !parsed.username().is_empty() || parsed.password().is_some_and(|password| !password.is_empty()) {
        return Err(Error::new("URLs with embedded credentials are not allowed."));
    }
    let hostname = bare_hostname(&parsed);
    if !allow_private {
        if is_blocked_hostname(&hostname) {
            return Err(Error::new(format!("Blocked local or internal host \"{hostname}\".")));
        }
        if ip_version(&hostname) != 0 && is_private_or_reserved_ip(&hostname) {
            return Err(Error::new(format!("Blocked private or reserved IP address \"{hostname}\".")));
        }
        if NUMERIC_HOST.is_match(&hostname) {
            return Err(Error::new(format!("Blocked numeric host literal \"{hostname}\".")));
        }
    }
    Ok(parsed)
}

/// [`parse_allowed_url`] for text.
pub fn parse_allowed_url_str(raw: &str, allow_private: bool) -> Result<Url> {
    parse_allowed_url(&Value::String(raw.to_owned()), allow_private)
}

/// Looks a name up. A seam so that tests and a host with its own resolver can answer.
#[async_trait]
pub trait Resolver: Send + Sync {
    /// Every address the name has, as text. An error is the code or the words a person is told.
    async fn lookup(&self, host: &str) -> std::result::Result<Vec<String>, String>;
}

/// The system's resolver.
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemResolver;

#[async_trait]
impl Resolver for SystemResolver {
    async fn lookup(&self, host: &str) -> std::result::Result<Vec<String>, String> {
        match tokio::net::lookup_host((host, 0)).await {
            Ok(found) => Ok(found.map(|address| address.ip().to_string()).collect()),
            Err(error) => Err(if error.kind() == std::io::ErrorKind::NotFound || error.to_string().contains("failed to lookup address") {
                "ENOTFOUND".to_owned()
            } else {
                error.to_string()
            }),
        }
    }
}

/// The whole guard for a navigation: scheme, host and every address the host resolves to. Gives
/// the address as the browser should be sent to it.
pub async fn assert_safe_navigation_url(raw: &Value, resolver: &dyn Resolver, allow_private: bool) -> Result<String> {
    let parsed = parse_allowed_url(raw, allow_private)?;
    if allow_private {
        return Ok(parsed.to_string());
    }
    let hostname = bare_hostname(&parsed);
    if ip_version(&hostname) != 0 {
        if is_private_or_reserved_ip(&hostname) {
            return Err(Error::new(format!("Blocked private or reserved IP address \"{hostname}\".")));
        }
        return Ok(parsed.to_string());
    }
    let records = resolver
        .lookup(&hostname)
        .await
        .map_err(|why| Error::new(format!("Could not resolve host \"{hostname}\": {}", if why.is_empty() { "DNS error" } else { &why })))?;
    if records.is_empty() {
        return Err(Error::new(format!("Host \"{hostname}\" did not resolve to any IP address.")));
    }
    if records.iter().any(|address| address.is_empty() || is_private_or_reserved_ip(address)) {
        return Err(Error::new(format!("Blocked \"{hostname}\": resolved to private or reserved IP address.")));
    }
    Ok(parsed.to_string())
}

/// [`assert_safe_navigation_url`] for text.
pub async fn assert_safe_navigation_url_str(raw: &str, resolver: &dyn Resolver, allow_private: bool) -> Result<String> {
    assert_safe_navigation_url(&Value::String(raw.to_owned()), resolver, allow_private).await
}

/// Whether a request goes to the origin a secure fill was approved for: https, no credentials in
/// the address, and that exact origin (plain http only to the local machine, when the caller allows
/// that for tests).
pub fn is_approved_submit_origin(raw: &Value, expected_origin: &Value, allow_local_http: bool) -> bool {
    if !bk_base::json::truthy(raw) || !bk_base::json::truthy(expected_origin) {
        return false;
    }
    let Ok(parsed) = Url::parse(&js::string(raw)) else { return false };
    if !parsed.username().is_empty() || parsed.password().is_some_and(|password| !password.is_empty()) {
        return false;
    }
    let host = parsed.host_str().unwrap_or("");
    let is_local = host == "localhost" || host == "127.0.0.1" || host == "[::1]";
    let proto_ok = parsed.scheme() == "https" || (allow_local_http && parsed.scheme() == "http" && is_local);
    proto_ok && expected_origin.as_str().is_some_and(|expected| parsed.origin().ascii_serialization() == expected)
}

/// Whether a request could carry a credential: it writes, or it loads a whole page for the top
/// frame.
pub fn is_credential_bearing_request(request: &Value, resource_type: &str, main_frame: Option<&str>, frame: Option<&str>) -> bool {
    let method = request.text("method").filter(|method| !method.is_empty()).unwrap_or("GET").to_uppercase();
    if method != "GET" && method != "HEAD" {
        return true;
    }
    if resource_type == "Document" {
        let (Some(main), Some(frame)) = (main_frame.filter(|id| !id.is_empty()), frame.filter(|id| !id.is_empty())) else { return true };
        return frame == main;
    }
    false
}

/// What a secret looks like on the wire: itself, URL-encoded and in base64, for each field long
/// enough to be worth watching for.
pub fn extract_secret_needles(fields: &Value) -> Vec<String> {
    let Some(fields) = fields.as_array() else { return Vec::new() };
    let mut needles: Vec<String> = Vec::new();
    let mut add = |needle: String| {
        if !needles.contains(&needle) {
            needles.push(needle);
        }
    };
    for field in fields {
        let Some(raw) = field.text("value") else { continue };
        let key =
            [field.at("key"), field.at("name"), field.at("kind")].into_iter().find(|value| bk_base::json::truthy(value)).map_or_else(String::new, js::string);
        let min = if SECRET_KEY.is_match(&key) { 4 } else { 6 };
        if js::len(raw) < min {
            continue;
        }
        add(raw.to_owned());
        let encoded = js::encode_component(raw);
        if js::len(&encoded) >= min {
            add(encoded);
        }
        let b64 = STANDARD.encode(raw.as_bytes());
        if b64.len() >= 6 {
            let unpadded = b64.trim_end_matches('=').to_owned();
            add(b64);
            if unpadded.len() >= 6 {
                add(unpadded);
            }
        }
    }
    needles
}

/// Whether the text holds any of the needles.
pub fn carries_secret(text: &str, needles: &[String]) -> bool {
    !text.is_empty() && needles.iter().any(|needle| text.contains(needle.as_str()))
}

/// An address literal as a [`Value`] check: whether the text is one.
pub fn is_ip_literal(text: &str) -> bool {
    text.parse::<IpAddr>().is_ok()
}
