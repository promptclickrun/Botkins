//! Reading what a person scans or types to pair with a computer (`pairing.ts`).

use bk_base::js;

use crate::relay::{is_relay_host, parse_relay_host};

/// The port a computer listens on unless it says otherwise.
pub const DEFAULT_PORT: u16 = 47610;

/// Where and how to pair: from a QR code (which carries the computer's key) or typed in by hand.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PairTarget {
    pub hosts: Vec<String>,
    pub code: String,
    /// The computer's public key, when the QR code gave it. Typed pairing reads it from the computer.
    pub server_key: Option<String>,
    pub server_id: Option<String>,
    pub name: Option<String>,
}

fn is_line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `"192.168.1.20"` → `"192.168.1.20:47610"`. Accepts a pasted `http://` address too. Nothing when it
/// isn't a host. A relay entry (`relay!<room>@<authority>`) is kept exactly as it is; a malformed one is nothing.
pub fn normalize_host(input: &str, port: u16) -> Option<String> {
    let trimmed = js::trim(input);
    if trimmed.starts_with("relay!") {
        return is_relay_host(trimmed).then(|| trimmed.to_owned());
    }
    // A line break never survives the checks below, whatever the cut that follows does.
    if trimmed.chars().any(is_line_end) {
        return None;
    }
    let without_scheme = strip_scheme(trimmed);
    let text = without_scheme.split('/').next().unwrap_or_default();
    if text.is_empty() || text.chars().any(js::is_space) {
        return None;
    }
    let (host, chosen) = match text.split_once(':') {
        Some((host, digits)) => {
            if digits.is_empty() || digits.len() > 5 || !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            (host, digits.parse::<u32>().ok()?)
        }
        None => (text, u32::from(port)),
    };
    if host.is_empty() || !host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-') {
        return None;
    }
    if !(1..=65535).contains(&chosen) {
        return None;
    }
    Some(format!("{}:{chosen}", host.to_ascii_lowercase()))
}

/// `replace(/^[a-z]+:\/\//i, "")`.
fn strip_scheme(text: &str) -> &str {
    let letters = text.bytes().take_while(u8::is_ascii_alphabetic).count();
    if letters > 0 && text[letters..].starts_with("://") { &text[letters + 3..] } else { text }
}

/// The address of a pasted text, with the default port.
pub fn normalize_host_default(input: &str) -> Option<String> {
    normalize_host(input, DEFAULT_PORT)
}

/// A query string as `pairing.ts` reads it: pairs that are badly escaped are left out, a later
/// pair overwrites an earlier one.
fn query(text: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for pair in text.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, value) = match pair.find('=') {
            Some(at) => (&pair[..at], Some(&pair[at + 1..])),
            None => (pair, None),
        };
        let Some(key) = js::decode_component(key) else { continue };
        let Some(value) = (match value {
            Some(value) => js::decode_component(&value.replace('+', " ")),
            None => Some(String::new()),
        }) else {
            continue;
        };
        match out.iter_mut().find(|(known, _)| *known == key) {
            Some(slot) => slot.1 = value,
            None => out.push((key, value)),
        }
    }
    out
}

fn get<'a>(pairs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    pairs.iter().find(|(known, _)| known == key).map(|(_, value)| value.as_str())
}

/// Whether the text is a 43-character key (`/^[A-Za-z0-9_-]{43}$/`).
pub fn is_key_text(text: &str) -> bool {
    text.len() == 43 && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// What follows `botkins://<kind>` and an optional `/` and a `?`, in a text with no line break.
fn own_link<'a>(text: &'a str, kind: &str) -> Option<&'a str> {
    let head = text.get(..10 + kind.len())?;
    if !head.eq_ignore_ascii_case(&format!("botkins://{kind}")) {
        return None;
    }
    let rest = &text[10 + kind.len()..];
    let rest = rest.strip_prefix('/').unwrap_or(rest);
    let rest = rest.strip_prefix('?')?;
    (!rest.is_empty() && !rest.chars().any(is_line_end)).then_some(rest)
}

fn without_fragment(text: &str) -> &str {
    text.split('#').next().unwrap_or_default()
}

/// The pairing link a computer shows as a QR code: `botkins://pair?v=1&s=…&k=…&c=…&h=…&n=…`.
pub fn parse_pairing_url(text: &str) -> Option<PairTarget> {
    let rest = own_link(js::trim(text), "pair")?;
    let pairs = query(without_fragment(rest));
    if let Some(version) = get(&pairs, "v")
        && !version.is_empty()
        && version != "1"
    {
        return None;
    }
    let hosts: Vec<String> = get(&pairs, "h").unwrap_or_default().split(',').filter_map(normalize_host_default).collect();
    let code: String = get(&pairs, "c").unwrap_or_default().to_uppercase().chars().filter(|c| c.is_ascii_digit() || c.is_ascii_uppercase()).collect();
    let key = get(&pairs, "k").unwrap_or_default();
    if hosts.is_empty() || code.len() < 8 || !is_key_text(key) {
        return None;
    }
    Some(PairTarget {
        hosts,
        code,
        server_key: Some(key.to_owned()),
        server_id: get(&pairs, "s").filter(|s| !s.is_empty()).map(str::to_owned),
        name: get(&pairs, "n").filter(|n| !n.is_empty()).map(|n| js::head(n, 60).to_owned()),
    })
}

/// An invite as typed: Crockford aliases are accepted, with spaces and dashes ignored.
pub fn normalize_code(code: &str) -> String {
    code.to_uppercase()
        .chars()
        .map(|c| {
            if c == 'I' || c == 'L' {
                '1'
            } else if c == 'O' {
                '0'
            } else {
                c
            }
        })
        .filter(|c| !js::is_space(*c) && *c != '-')
        .collect()
}

/// A pairing code in groups of four, or a ten-character invite in groups of five.
pub fn format_code(code: &str) -> String {
    let clean = normalize_code(code);
    if js::len(&clean) == 10 {
        return format!("{}-{}", js::slice(&clean, 0, 5), js::slice(&clean, 5, 10));
    }
    let units: Vec<u16> = clean.encode_utf16().collect();
    let mut out: Vec<u16> = Vec::with_capacity(units.len() + units.len() / 4);
    for (at, unit) in units.iter().enumerate() {
        out.push(*unit);
        if at % 4 == 3 && at + 1 < units.len() {
            out.push(u16::from(b'-'));
        }
    }
    String::from_utf16_lossy(&out)
}

/// A join link as an app or web URL. It has only the invite code and the host's pinned key.
pub fn parse_join_url(text: &str) -> Option<(String, String)> {
    let input = js::trim(text);
    let (values, app) = match own_link(input, "join") {
        Some(rest) => (without_fragment(rest).to_owned(), true),
        None => {
            let url = url::Url::parse(input).ok()?;
            if url.scheme() != "https" || url.path() != "/join" {
                return None;
            }
            let fragment = url.fragment().filter(|fragment| !fragment.is_empty())?;
            (fragment.to_owned(), false)
        }
    };
    let pairs = query(&values);
    let code = normalize_code(get(&pairs, "c").unwrap_or_default());
    let key = get(&pairs, "k").unwrap_or_default();
    if (!app && code.is_empty()) || js::len(&code) != 10 || !is_key_text(key) {
        return None;
    }
    Some((code, key.to_owned()))
}

/// Hosts of a saved list, relay entries aside (`!isRelayHost`).
pub fn direct_hosts(hosts: &[String]) -> Vec<String> {
    hosts.iter().filter(|host| parse_relay_host(host).is_none()).cloned().collect()
}
