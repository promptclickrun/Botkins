//! What every image adapter shares (`images/common.mjs`): the provider's own message with anything
//! secret taken out, a check that what came back is a picture (by its bytes, never by what the
//! server said) and under a size cap, and each provider's sizes for the five shapes a bot can ask for.
//!
//! Nothing here logs. A key is passed in only to be sent, and to be taken out of any text that
//! leaves this module.

use std::sync::LazyLock;

use bk_base::{Json, Value, js};
use regex::Regex;

use crate::{
    error::{ImageError, Kind},
    net::{Limits, Redirect, Request, Transport, send},
};

/// The most bytes one picture may have.
pub const MAX_IMAGE_BYTES: usize = 25 * 1024 * 1024;
const DETAIL_MAX: usize = 300;

/// JavaScript's `\s`, as the inside of a class.
macro_rules! space {
    () => {
        r"\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}"
    };
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|error| panic!("a pattern of this crate is wrong: {error}"))
}

/// A provider's own words, safe to show: one line, at most 300 characters, with the key and
/// anything shaped like a key, a token or a signed address taken out.
pub fn clean_detail(text: &str, secrets: &[String]) -> String {
    static KEYLIKE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?-u:\b)(?:sk|rk|pk|fal|key|xai|gsk|AIza)[-_A-Za-z0-9]{12,}"));
    static SCHEME: LazyLock<Regex> = LazyLock::new(|| regex(concat!(r"(?-u:\b)((?i-u:bearer|key|basic))[", space!(), r"]+[-._~+/A-Za-z0-9]+=*")));
    static QUERY: LazyLock<Regex> =
        LazyLock::new(|| regex(concat!(r"([?&](?i-u:key|api[-_]?key|token|sig|signature|access_token|X-Amz-[A-Za-z-]+)=)[^&", space!(), r#""']+"#)));
    static JWT: LazyLock<Regex> = LazyLock::new(|| regex(r"eyJ[-_A-Za-z0-9]{10,}\.[-_A-Za-z0-9]{10,}\.[-_A-Za-z0-9]*"));
    static CONTROL: LazyLock<Regex> = LazyLock::new(|| regex(r"[\x00-\x1f\x7f]+"));
    static SPACES: LazyLock<Regex> = LazyLock::new(|| regex(concat!("[", space!(), "]+")));

    let mut out = text.to_owned();
    for secret in secrets {
        if js::len(secret) >= 4 {
            out = out.replace(secret.as_str(), "•••");
        }
    }
    let out = KEYLIKE.replace_all(&out, "•••");
    let out = SCHEME.replace_all(&out, "$1 •••");
    let out = QUERY.replace_all(&out, "$1•••");
    let out = JWT.replace_all(&out, "•••");
    let out = CONTROL.replace_all(&out, " ");
    let out = SPACES.replace_all(&out, " ");
    js::ellipsis(js::trim(&out), DETAIL_MAX)
}

/// What a picture's first bytes say it is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Kindly {
    pub mime: &'static str,
    pub ext: &'static str,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

impl Kindly {
    fn new(mime: &'static str, ext: &'static str) -> Self {
        Self { mime, ext, width: None, height: None }
    }

    fn sized(mut self, size: Option<(u32, u32)>) -> Self {
        if let Some((width, height)) = size {
            self.width = Some(width);
            self.height = Some(height);
        }
        self
    }
}

/// Whether the bytes at `at` read as these letters when Node decodes them as "ascii", which drops
/// each byte's top bit.
fn ascii_is(bytes: &[u8], at: usize, letters: &[u8]) -> bool {
    bytes.len() >= at + letters.len() && bytes[at..at + letters.len()].iter().zip(letters).all(|(byte, letter)| byte & 0x7f == *letter)
}

fn be32(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn le16(bytes: &[u8], at: usize) -> u32 {
    u32::from(u16::from_le_bytes([bytes[at], bytes[at + 1]]))
}

fn le32(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn le24(bytes: &[u8], at: usize) -> u32 {
    u32::from(bytes[at]) | u32::from(bytes[at + 1]) << 8 | u32::from(bytes[at + 2]) << 16
}

/// Picture kinds by their first bytes, with their pixel size where the header says it. SVG is never
/// a picture here: it can carry script.
pub fn sniff(bytes: &[u8]) -> Option<Kindly> {
    let b = bytes;
    if b.len() < 12 {
        return None;
    }
    if b[..4] == [0x89, 0x50, 0x4e, 0x47] {
        let sized = b.len() >= 24 && ascii_is(b, 12, b"IHDR");
        return Some(Kindly::new("image/png", "png").sized(sized.then(|| (be32(b, 16), be32(b, 20)))));
    }
    if b[..3] == [0xff, 0xd8, 0xff] {
        return Some(Kindly::new("image/jpeg", "jpg").sized(jpeg_size(b)));
    }
    if ascii_is(b, 0, b"RIFF") && ascii_is(b, 8, b"WEBP") {
        return Some(Kindly::new("image/webp", "webp").sized(webp_size(b)));
    }
    if ascii_is(b, 0, b"GIF8") {
        return Some(Kindly::new("image/gif", "gif").sized(Some((le16(b, 6), le16(b, 8)))));
    }
    None
}

fn jpeg_size(b: &[u8]) -> Option<(u32, u32)> {
    let mut at = 2;
    while at + 9 < b.len() {
        if b[at] != 0xff {
            return None;
        }
        let marker = b[at + 1];
        let length = usize::from(u16::from_be_bytes([b[at + 2], b[at + 3]]));
        if (0xc0..=0xcf).contains(&marker) && ![0xc4, 0xc8, 0xcc].contains(&marker) {
            let height = u32::from(u16::from_be_bytes([b[at + 5], b[at + 6]]));
            let width = u32::from(u16::from_be_bytes([b[at + 7], b[at + 8]]));
            return Some((width, height));
        }
        at += 2 + length;
    }
    None
}

fn webp_size(b: &[u8]) -> Option<(u32, u32)> {
    if ascii_is(b, 12, b"VP8 ") && b.len() >= 30 {
        Some((le16(b, 26) & 0x3fff, le16(b, 28) & 0x3fff))
    } else if ascii_is(b, 12, b"VP8L") && b.len() >= 25 {
        let bits = le32(b, 21);
        Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
    } else if ascii_is(b, 12, b"VP8X") && b.len() >= 30 {
        Some((1 + le24(b, 24), 1 + le24(b, 27)))
    } else {
        None
    }
}

fn megabytes(max: usize) -> String {
    js::number(js::round(max as f64 / 1024.0 / 1024.0))
}

/// A picture's bytes, checked: it is a picture, and under the cap.
pub fn check_picture(bytes: &[u8], max: usize) -> Result<Kindly, ImageError> {
    let invalid = |detail: String| ImageError::with(Kind::Invalid, Kind::Invalid.words(), detail);
    if bytes.is_empty() {
        return Err(invalid("The answer held no picture.".into()));
    }
    if bytes.len() > max {
        return Err(invalid(format!("The picture is larger than {} MB.", megabytes(max))));
    }
    sniff(bytes).ok_or_else(|| invalid("The answer isn't a PNG, JPEG, WebP or GIF picture.".into()))
}

/// Base64 (or a `data:` address) as bytes, refusing more than `max` before decoding it. It reads
/// as Node's `Buffer.from(text, "base64")` does: both alphabets, anything else skipped, `=` ends it.
pub fn from_base64(text: &str, max: usize) -> Result<Vec<u8>, ImageError> {
    let invalid = |detail: String| ImageError::with(Kind::Invalid, Kind::Invalid.words(), detail);
    let raw = strip_data_prefix(text);
    if raw.is_empty() {
        return Err(invalid("The answer held no picture.".into()));
    }
    if js::len(raw) > max.div_ceil(3) * 4 + 8 {
        return Err(invalid(format!("The picture is larger than {} MB.", megabytes(max))));
    }
    Ok(decode_base64(raw))
}

/// `text.replace(/^data:[^,]*,/, "")`.
pub fn strip_data_prefix(text: &str) -> &str {
    match text.strip_prefix("data:").and_then(|rest| rest.split_once(',')) {
        Some((_, after)) => after,
        None => text,
    }
}

fn decode_base64(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3 + 3);
    let (mut bits, mut have) = (0u32, 0u32);
    for byte in text.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = bits << 6 | u32::from(value);
        have += 6;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
            bits &= (1 << have) - 1;
        }
    }
    out
}

/// The message a provider's error body carries, in its common shapes.
pub fn message_of(json: &Value, text: &str) -> String {
    let said = |value: &Value| js::string(value);
    let error = json.at("error");
    if let Some(text) = error.as_str().filter(|text| !text.is_empty()) {
        return text.to_owned();
    }
    if js_truthy(error.at("message")) {
        return said(error.at("message"));
    }
    let detail = json.at("detail");
    let from_detail = match detail {
        Value::Array(items) => items.iter().map(|item| item.at("msg")).filter(|msg| js_truthy(msg)).map(said).collect::<Vec<_>>().join("; "),
        Value::String(text) => text.clone(),
        _ => String::new(),
    };
    if !from_detail.is_empty() {
        return from_detail;
    }
    if js_truthy(json.at("message")) {
        return said(json.at("message"));
    }
    if js::len(text) < 400 && !js::trim_start(text).starts_with('<') {
        return text.to_owned();
    }
    String::new()
}

fn js_truthy(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// How a provider says a request was turned down for its content.
pub type Refused = fn(&Value, &str) -> bool;

/// A failed HTTP answer as an [`ImageError`]. `refused` says the provider turned the prompt or the
/// picture down for its content; that is told apart from the service failing.
pub fn failure(status: u16, json: &Value, text: &str, secrets: &[String], refused: Refused, name: &str) -> ImageError {
    let said = message_of(json, text);
    let said = if said.is_empty() { format!("HTTP {status}") } else { said };
    let detail = clean_detail(&said, secrets);
    if refused(json, text) {
        return ImageError::with(Kind::Refused, Kind::Refused.words(), detail);
    }
    match status {
        401 | 403 => ImageError::with(Kind::Setup, format!("{name} turned down the key. Check it in Settings › Advanced › Image generation."), detail),
        404 => ImageError::with(Kind::Setup, format!("{name} doesn't have that model, or the address is wrong."), detail),
        408 | 504 => ImageError::with(Kind::Timeout, Kind::Timeout.words(), detail),
        429 => ImageError::with(Kind::Provider, format!("{name} is busy, or the account is out of quota. Try again later."), detail),
        _ => ImageError::with(Kind::Provider, Kind::Provider.words(), detail),
    }
}

/// A refusal nobody can tell from a code.
pub fn never_refused(_: &Value, _: &str) -> bool {
    false
}

/// True for text that reads as a content refusal. Used only where a provider has no code for it.
pub fn sounds_refused(text: &str) -> bool {
    static WORDS: LazyLock<Regex> = LazyLock::new(|| {
        regex(r"(?-u:\b)(?i-u:safety|content (?:policy|filter|management)|moderation|blocked|prohibited|not allowed|violat|inappropriate|nsfw)(?-u:\b)")
    });
    WORDS.is_match(text)
}

// ── Sizes ───────────────────────────────────────────────────────────────────────────────────────

/// The five shapes as width and height.
pub const ASPECT_PARTS: [(&str, (u32, u32)); 5] = [("1:1", (1, 1)), ("3:2", (3, 2)), ("2:3", (2, 3)), ("16:9", (16, 9)), ("9:16", (9, 16))];

/// OpenAI's GPT Image sizes: the three every GPT Image model takes, and the custom sizes newer ones take.
pub const OPENAI_SIZES: [(&str, &str); 5] = [("1:1", "1024x1024"), ("3:2", "1536x1024"), ("2:3", "1024x1536"), ("16:9", "1536x864"), ("9:16", "864x1536")];
/// The three sizes every server that speaks the Images API takes. 16:9 and 9:16 fall back to the nearest.
pub const CLASSIC_SIZES: [(&str, &str); 5] = [("1:1", "1024x1024"), ("3:2", "1536x1024"), ("2:3", "1024x1536"), ("16:9", "1536x1024"), ("9:16", "1024x1536")];
/// Pixel sizes for diffusion servers and APIs that take a width and a height.
pub const PIXEL_SIZES: [(&str, (u32, u32)); 5] =
    [("1:1", (1024, 1024)), ("3:2", (1216, 832)), ("2:3", (832, 1216)), ("16:9", (1344, 768)), ("9:16", (768, 1344))];

/// The aspect, or "1:1" when it isn't one of the five.
pub fn aspect_or(aspect: &str) -> &str {
    if ASPECT_PARTS.iter().any(|(name, _)| *name == aspect) { aspect } else { "1:1" }
}

/// The value a table holds for an aspect.
pub fn by_aspect<T: Copy>(table: &[(&str, T)], aspect: &str) -> T {
    let aspect = aspect_or(aspect);
    table.iter().find(|(name, _)| *name == aspect).map(|(_, value)| *value).unwrap_or(table[0].1)
}

/// The shape of an aspect as width and height.
pub fn parts_of(aspect: &str) -> (u32, u32) {
    by_aspect(&ASPECT_PARTS, aspect)
}

/// An input picture as a `data:` address.
pub fn data_url(mime: &str, bytes: &[u8]) -> String {
    use base64::Engine as _;
    format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// A picture a provider left at an address (fal's results, a server that answers with `url`): read
/// with no key, `https` only (`http` only at the address of a server on this computer or the
/// private network, which is the only place such a server is read from), and checked like any other.
///
/// `local` is the base address of such a server, when the provider is one. A remote provider's
/// picture is never fetched from a private address, whatever the address or a redirect says.
pub async fn download(transport: &dyn Transport, address: &str, local: Option<&str>, limits: &Limits) -> Result<Vec<u8>, ImageError> {
    let invalid = |detail: &str| ImageError::with(Kind::Invalid, Kind::Invalid.words(), detail);
    let Ok(url) = url::Url::parse(address) else {
        return Err(invalid("The picture's address isn't a web address."));
    };
    if url.scheme() == "data" {
        return from_base64(address, MAX_IMAGE_BYTES);
    }
    let request = match local {
        Some(base) => {
            if url.scheme() != "https" && url.scheme() != "http" {
                return Err(invalid("The picture's address isn't https."));
            }
            if origin_of(address) != origin_of(base) {
                return Err(invalid("The picture's address isn't on the image server."));
            }
            Request::get(url.as_str())
        }
        None => {
            if url.scheme() != "https" {
                return Err(invalid("The picture's address isn't https."));
            }
            if url.host_str().is_none_or(crate::net::is_private_host) {
                return Err(invalid("The picture's address isn't a public address."));
            }
            Request::get(url.as_str()).following()
        }
    };
    debug_assert_eq!(request.redirect == Redirect::Public, local.is_none());
    let limits = Limits { max: Some(MAX_IMAGE_BYTES), ..limits.clone() };
    let answer = send(transport, request, &limits).await?;
    if !answer.ok() {
        return Err(ImageError::with(Kind::Provider, "Couldn't download the picture.", format!("HTTP {}", answer.status)));
    }
    Ok(answer.bytes)
}

fn origin_of(address: &str) -> Option<String> {
    url::Url::parse(address).ok().map(|url| url.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
        bytes.extend_from_slice(b"IHDR");
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes.resize(45, 0);
        bytes
    }

    #[test]
    fn a_picture_is_what_its_bytes_say_with_the_size_they_give() {
        let kind = sniff(&png(1536, 1024)).unwrap();
        assert_eq!((kind.mime, kind.width, kind.height), ("image/png", Some(1536), Some(1024)));
        assert_eq!(sniff(&[0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]).unwrap().mime, "image/jpeg");
        assert!(sniff(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>").is_none(), "svg can carry script");
        assert!(sniff(b"short").is_none());
    }

    #[test]
    fn a_picture_over_the_cap_or_of_another_kind_is_refused() {
        assert_eq!(check_picture(b"<html>not a picture</html>", MAX_IMAGE_BYTES).unwrap_err().kind, Kind::Invalid);
        let mut big = png(1, 1);
        big.resize(26 * 1024 * 1024, 0);
        let error = check_picture(&big, MAX_IMAGE_BYTES).unwrap_err();
        assert_eq!(error.detail.as_deref(), Some("The picture is larger than 25 MB."));
        assert!(from_base64(&"A".repeat(40 * 1024 * 1024), MAX_IMAGE_BYTES).is_err());
    }

    #[test]
    fn base64_reads_as_node_reads_it() {
        assert_eq!(from_base64("data:image/png;base64,aGk=", 100).unwrap(), b"hi");
        assert_eq!(from_base64("aG\nk=", 100).unwrap(), b"hi");
        assert_eq!(from_base64("-_-_", 100).unwrap(), decode_base64("+/+/"));
        assert_eq!(from_base64("aGk=aGk=", 100).unwrap(), b"hi", "an = ends it");
    }

    #[test]
    fn a_providers_words_lose_anything_secret_before_anyone_sees_them() {
        let key = "sk-test-0123456789abcdefghijklmnop".to_owned();
        let said = clean_detail(
            &format!("Incorrect API key provided: {key}. Bearer abc.def-ghi and https://x.test/a?key=AIzaSyABCDEFGHIJKLMNOP&ok=1\nnext line"),
            std::slice::from_ref(&key),
        );
        assert!(!said.contains(&key) && !said.contains("AIzaSy") && !said.contains("abc.def-ghi") && !said.contains('\n'), "{said}");
        assert!(js::len(&clean_detail(&"x".repeat(1000), &[])) <= 300);
        assert_eq!(clean_detail("a\u{0}b   c", &[]), "a b c");
    }
}
