//! One-time codes (RFC 6238), from a base32 secret or an `otpauth://totp/…` address
//! (`mobile/link-host/totp.mjs`). The key is cleared as soon as the code is made.

use bk_base::{Error, Result, js, refuse};
use hmac::{Hmac, KeyInit, Mac};
use sha1::Sha1;
use sha2::{Sha256, Sha512};
use url::Url;
use zeroize::Zeroizing;

const BASE32_ALPHABET: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/// The hash a code is made with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Algorithm {
    Sha1,
    Sha256,
    Sha512,
}

/// What a secret or address says about its codes. The secret stays as written.
#[derive(Clone)]
pub struct TotpSpec {
    pub secret: String,
    pub algorithm: Algorithm,
    pub digits: u32,
    pub period: u64,
}

impl std::fmt::Debug for TotpSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TotpSpec").field("algorithm", &self.algorithm).field("digits", &self.digits).field("period", &self.period).finish_non_exhaustive()
    }
}

/// A code and how long it stays good.
#[derive(Clone, PartialEq, Eq)]
pub struct Totp {
    pub code: String,
    pub period: u64,
    pub remaining_seconds: u64,
}

impl std::fmt::Debug for Totp {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Totp").field("period", &self.period).field("remaining_seconds", &self.remaining_seconds).finish_non_exhaustive()
    }
}

/// An RFC 4648 base32 text (any case; spaces, hyphens and padding are ignored) as bytes.
pub fn decode_base32(input: &str) -> Result<Zeroizing<Vec<u8>>> {
    let upper = input.to_uppercase();
    let clean: String = upper.chars().filter(|c| !(js::is_space(*c) || *c == '=' || *c == '-')).collect();
    if clean.is_empty() {
        refuse!("Empty TOTP secret.");
    }
    let mut bits = 0u32;
    let mut value = 0u32;
    let mut bytes = Zeroizing::new(Vec::new());
    for c in clean.chars() {
        let Some(index) = BASE32_ALPHABET.find(c) else { refuse!("Invalid base32 character in TOTP secret.") };
        value = (value << 5) | index as u32;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            bytes.push(((value >> bits) & 0xff) as u8);
        }
    }
    if bytes.is_empty() {
        refuse!("TOTP secret is too short.");
    }
    Ok(bytes)
}

/// A whole number from an address parameter, as `Number(text)` reads it.
fn whole(text: &str) -> Option<i64> {
    let number = js::parse_number(text);
    (number.is_finite() && number.fract() == 0.0).then_some(number as i64)
}

/// A base32 secret or an `otpauth://totp/…` address as the parameters of its codes.
pub fn parse_totp_spec(input: &str) -> Result<TotpSpec> {
    let raw = js::trim(input);
    if raw.is_empty() {
        refuse!("Empty TOTP secret.");
    }
    if raw.len() >= 10 && raw.is_char_boundary(10) && raw[..10].eq_ignore_ascii_case("otpauth://") {
        let Ok(url) = Url::parse(raw) else { refuse!("Invalid otpauth URI.") };
        if !url.host_str().unwrap_or("").to_lowercase().eq("totp") {
            refuse!("Only otpauth://totp URIs are supported.");
        }
        let param = |name: &str| url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned());
        let secret = param("secret").map(|secret| js::trim(&secret).to_owned()).unwrap_or_default();
        if secret.is_empty() {
            refuse!("otpauth URI is missing its secret parameter.");
        }
        let algorithm = param("algorithm").filter(|text| !text.is_empty()).unwrap_or_else(|| "SHA1".into()).to_uppercase();
        let algorithm = match algorithm.as_str() {
            "SHA1" | "SHA-1" => Algorithm::Sha1,
            "SHA256" | "SHA-256" => Algorithm::Sha256,
            "SHA512" | "SHA-512" => Algorithm::Sha512,
            _ => refuse!("Unsupported TOTP algorithm."),
        };
        let digits = param("digits").filter(|text| !text.is_empty()).map_or(Some(6), |text| whole(&text));
        let Some(digits @ 6..=8) = digits else { refuse!("TOTP digits must be 6, 7, or 8.") };
        let period = param("period").filter(|text| !text.is_empty()).map_or(Some(30), |text| whole(&text));
        let Some(period @ 10..=300) = period else { refuse!("TOTP period must be between 10 and 300 seconds.") };
        return Ok(TotpSpec { secret, algorithm, digits: digits as u32, period: period as u64 });
    }
    Ok(TotpSpec { secret: raw.to_owned(), algorithm: Algorithm::Sha1, digits: 6, period: 30 })
}

fn mac<M: Mac + KeyInit>(key: &[u8], counter: &[u8; 8]) -> Zeroizing<Vec<u8>> {
    // HMAC takes a key of any length.
    let mut mac = <M as KeyInit>::new_from_slice(key).expect("HMAC takes a key of any length");
    mac.update(counter);
    Zeroizing::new(mac.finalize().into_bytes().to_vec())
}

/// The code that is good at `now` (milliseconds) for a base32 secret or an `otpauth://totp/…`
/// address. With `allow_code_passthrough`, a text that already is a code of 6 to 8 digits (what a
/// password manager's tool gives) is returned as it is.
pub fn generate_totp(input: &str, now: i64, allow_code_passthrough: bool) -> Result<Totp> {
    let raw = js::trim(input);
    let epoch = now.div_euclid(1000);
    if allow_code_passthrough && (6..=8).contains(&raw.len()) && raw.bytes().all(|byte| byte.is_ascii_digit()) {
        let period = 30;
        return Ok(Totp { code: raw.to_owned(), period, remaining_seconds: period - epoch.rem_euclid(period as i64) as u64 });
    }
    let spec = parse_totp_spec(raw)?;
    let key = decode_base32(&spec.secret)?;
    let counter = epoch.div_euclid(spec.period as i64);
    let Ok(counter) = u64::try_from(counter) else { return Err(Error::system("The time is before 1970.")) };
    let counter = counter.to_be_bytes();
    let hmac = match spec.algorithm {
        Algorithm::Sha1 => mac::<Hmac<Sha1>>(&key, &counter),
        Algorithm::Sha256 => mac::<Hmac<Sha256>>(&key, &counter),
        Algorithm::Sha512 => mac::<Hmac<Sha512>>(&key, &counter),
    };
    let offset = usize::from(hmac[hmac.len() - 1] & 0x0f);
    let binary =
        (u32::from(hmac[offset] & 0x7f) << 24) | (u32::from(hmac[offset + 1]) << 16) | (u32::from(hmac[offset + 2]) << 8) | u32::from(hmac[offset + 3]);
    let code = format!("{:0width$}", u64::from(binary) % 10u64.pow(spec.digits), width = spec.digits as usize);
    Ok(Totp { code, period: spec.period, remaining_seconds: spec.period - epoch.rem_euclid(spec.period as i64) as u64 })
}
