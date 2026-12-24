//! Small helpers that follow how JavaScript orders, hashes and writes things, so the rows and
//! tokens this host keeps are the ones the other host reads.

use std::cmp::Ordering;

use base64::{
    Engine,
    alphabet::URL_SAFE,
    engine::{
        DecodePaddingMode,
        general_purpose::{GeneralPurpose, GeneralPurposeConfig, URL_SAFE_NO_PAD},
    },
};
use bk_base::{Map, Value};
use sha2::{Digest, Sha256};

/// `crypto.createHash("sha256").update(label + value).digest("hex")`.
pub fn sha256_hex(bytes: impl AsRef<[u8]>) -> String {
    hex(&Sha256::digest(bytes.as_ref()))
}

/// Lowercase hexadecimal.
pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

/// Hexadecimal text of this many random bytes (`randomBytes(n).toString("hex")`).
pub fn random_hex(count: usize) -> String {
    let mut bytes = vec![0u8; count];
    // The system's random source failing is not a state the host can go on from.
    getrandom_fill(&mut bytes);
    hex(&bytes)
}

/// Base64url text without padding of this many random bytes.
pub fn random_base64url(count: usize) -> String {
    let mut bytes = vec![0u8; count];
    getrandom_fill(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn getrandom_fill(bytes: &mut [u8]) {
    for chunk in bytes.chunks_mut(32) {
        let random: [u8; 32] = bk_base::random_bytes();
        chunk.copy_from_slice(&random[..chunk.len()]);
    }
}

/// `Buffer.toString("base64url")`.
pub fn base64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// `Buffer.from(text, "base64url")`: what is not base64url is skipped, as Node does.
pub fn from_base64url(text: &str) -> Vec<u8> {
    let clean: String = text.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
    let usable = if clean.len() % 4 == 1 { clean.len() - 1 } else { clean.len() };
    // Node's decoder doesn't mind bits left over at the end.
    let lenient = GeneralPurpose::new(
        &URL_SAFE,
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::RequireNone).with_decode_allow_trailing_bits(true),
    );
    lenient.decode(&clean[..usable]).unwrap_or_default()
}

/// Whether two byte strings are equal, in the same time whatever they hold (`timingSafeEqual`).
pub fn same_bytes(a: &[u8], b: &[u8]) -> bool {
    use subtle::ConstantTimeEq;
    a.len() == b.len() && a.ct_eq(b).into()
}

/// How JavaScript compares two strings with `<`: by UTF-16 code units.
pub fn cmp_utf16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Sorts texts as `Array.prototype.sort()` does.
pub fn sort_utf16(items: &mut [String]) {
    items.sort_by(|a, b| cmp_utf16(a, b));
}

/// Whether a key is an array index as JavaScript sees it ("0", "17", not "01").
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key.starts_with('0')) || !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u64>().ok().filter(|index| *index < u64::from(u32::MAX)).map(|index| index as u32)
}

/// The keys of an object in the order `Object.keys` gives them: whole-number keys first, ascending,
/// then the others as they were added.
pub fn js_keys(map: &Map) -> Vec<&String> {
    let mut numbered: Vec<(u32, &String)> = map.keys().filter_map(|key| array_index(key).map(|index| (index, key))).collect();
    numbered.sort_by_key(|(index, _)| *index);
    numbered.into_iter().map(|(_, key)| key).chain(map.keys().filter(|key| array_index(key).is_none())).collect()
}

/// `Object.entries` of an object.
pub fn js_entries(map: &Map) -> Vec<(&String, &Value)> {
    js_keys(map).into_iter().filter_map(|key| map.get(key).map(|value| (key, value))).collect()
}

/// Whether the value is what the policy code calls a plain object: an object, not an array, not null.
pub fn plain_object(value: &Value) -> bool {
    value.is_object()
}

/// Makes a file readable by this user only (a no-op where the platform keeps its own access rules).
pub fn restrict_file(path: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// `mkdirSync(dir, { recursive: true, mode: 0o700 })`.
pub fn make_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

/// `writeAtomic`: the bytes go to a temporary file beside the target, are flushed, and replace the
/// target in one rename. A rename a virus scanner holds up is tried again briefly.
pub fn write_atomic(file: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut name = file.as_os_str().to_owned();
    name.push(format!(".{}.{}.tmp", std::process::id(), bk_base::uuid()));
    let temp = std::path::PathBuf::from(name);
    let written = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut handle = options.open(&temp)?;
        handle.write_all(data)?;
        handle.sync_all()?;
        drop(handle);
        let mut attempt = 0;
        loop {
            match std::fs::rename(&temp, file) {
                Ok(()) => return Ok(()),
                Err(error) => {
                    let Some(delay) = [5u64, 10, 20, 40, 80].get(attempt).filter(|_| bk_base::os::held(&error)) else { return Err(error) };
                    std::thread::sleep(std::time::Duration::from_millis(*delay));
                    attempt += 1;
                }
            }
        }
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    written
}

/// A number as JavaScript holds it: a whole number is the same whether it was written `1` or `1.0`.
pub fn js_number(value: &Value) -> Value {
    match value.as_f64() {
        Some(number) if value.is_f64() && number.fract() == 0.0 && number.abs() < 9_007_199_254_740_992.0 => Value::from(number as i64),
        _ => value.clone(),
    }
}

/// Whether the value is a whole number JavaScript holds exactly (`z.int()`).
pub fn safe_int(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0)
}
