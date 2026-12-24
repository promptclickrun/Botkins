//! The small rules every part of a conversion shares: limits, safe names, checksums and the
//! canonical JSON a checksum is made of. Follows the top of `node-convert.mjs`.

use std::{
    cmp::Ordering,
    path::{Component, Path, PathBuf},
    sync::{LazyLock, OnceLock},
};

use bk_base::{Value, js};
use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences, options::CollatorOptions};
use regex::Regex;
use sha2::{Digest, Sha256};

/// The shape of a bundle that carries continuity data and goals.
pub const CONVERT_SCHEMA_VERSION: i64 = 2;
/// The receipt a target answers with; version 2 verifies traces, alert cards and continuity.
pub const MIGRATION_RECEIPT_VERSION: i64 = 2;
/// What a person types to confirm that bots are deleted.
pub const DELETE_CONFIRM_PHRASE: &str = "DELETE";
/// A chunk fits well under the 160 KiB envelope of a teamwork request after JSON and sealing.
pub const CHUNK_BYTES: usize = 48 * 1024;
pub const MAX_TRANSFER_BYTES: usize = 24 * 1024 * 1024;
pub const MAX_TRANSFER_CHUNKS: usize = 600;
/// What the files of one goal may weigh together (`FILES_MAX_BYTES`).
pub const FILES_MAX_BYTES: u64 = 50 * 1024 * 1024;
pub const MAX_GOAL_ATTACHMENT_BYTES: u64 = FILES_MAX_BYTES;
/// What a target says when it can take continuity data and goals.
pub const CONTINUITY_CAPABILITY: &str = "continuity-v1";
pub const SNAPSHOTS_DIR: &str = "node-convert-snapshots";
pub const STAGING_DIR: &str = "node-convert-staging";
pub const VALID_ACTIONS: [&str; 3] = ["move", "keep", "delete"];
/// What a bot's memory folder holds that is rebuilt on the other side instead of sent.
pub const CONTINUITY_EXCLUDED_TOP: [&str; 9] =
    ["MEMORY.md", "feed-taste.md", "traces.jsonl", "derived", ".undo", ".staged", ".staging", ".upkeep-state.json", ".migrated.json"];
pub const FRAME_DB_MAX_BYTES: u64 = 16 * 1024 * 1024;
pub const FRAME_TEXT_BLOB_MAX_BYTES: u64 = 512 * 1024;
pub const FRAME_TOTAL_BLOB_MAX_BYTES: u64 = 256 * 1024 * 1024;

static SAFE_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,120}$").expect("a fixed pattern"));
static SAFE_GOAL_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._-]{1,120}$").expect("a fixed pattern"));
static SAFE_FRAME_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").expect("a fixed pattern"));
static SAFE_FRAME_VERSION_FILE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^versions/(v[1-9][0-9]*)/(index\.html|data\.json|version\.json|db\.sqlite)$").expect("a fixed pattern"));
static SHA256_HEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").expect("a fixed pattern"));

/// `/^[\w-]{1,120}$/`.
pub fn is_safe_id(text: &str) -> bool {
    SAFE_ID.is_match(text)
}

/// `SAFE_GOAL_ID_RE`.
pub fn is_safe_goal_id(text: &str) -> bool {
    SAFE_GOAL_ID.is_match(text)
}

pub fn is_safe_frame_id(text: &str) -> bool {
    SAFE_FRAME_ID.is_match(text)
}

pub fn is_sha256(text: &str) -> bool {
    SHA256_HEX.is_match(text)
}

/// A text a person or another computer gave: no control characters, trimmed, cut to `max` units.
/// Anything but text is empty.
pub fn safe_text(value: &Value, max: usize) -> String {
    let Some(text) = value.as_str() else { return String::new() };
    let kept: String = text.chars().filter(|c| !matches!(*c, '\u{0}'..='\u{1f}' | '\u{7f}')).collect();
    js::head(js::trim(&kept), max).to_owned()
}

/// The SHA-256 of bytes, in lower-case hex.
pub fn sha256_hex(bytes: impl AsRef<[u8]>) -> String {
    hex(&Sha256::digest(bytes.as_ref()))
}

pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

/// `sha256(value)` of the JavaScript: a text is hashed as it is, anything else as its JSON.
pub fn sha256_of(value: &Value) -> String {
    match value.as_str() {
        Some(text) => sha256_hex(text),
        None => sha256_hex(js::stringify(value)),
    }
}

/// `a.localeCompare(b)`: Node compares with the root collation of the Unicode locale data.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    COLLATOR
        .get_or_init(|| Collator::try_new(CollatorPreferences::default(), CollatorOptions::default()).expect("the compiled-in collation data loads"))
        .compare(a, b)
}

/// The order of the default `Array.prototype.sort`: by UTF-16 units.
pub fn units_compare(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Deterministic JSON with sorted keys, for checksums that two computers must agree on.
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort_by(|a, b| units_compare(a, b));
            let parts: Vec<String> = keys.iter().map(|key| format!("{}:{}", js::quoted(key), canonical_json(&fields[key.as_str()]))).collect();
            format!("{{{}}}", parts.join(","))
        }
        scalar => js::stringify(scalar),
    }
}

/// A relative path with nothing odd in it: parts that are not empty, `.` or `..`, no `\` or NUL.
pub fn is_safe_rel_path(rel: &str) -> bool {
    if rel.is_empty() || js::len(rel) > 300 {
        return false;
    }
    if rel.starts_with('/') || rel.contains('\\') || rel.contains('\0') {
        return false;
    }
    rel.split('/').all(|part| !part.is_empty() && part != "." && part != "..")
}

pub fn is_safe_goal_text_rel_path(rel: &str) -> bool {
    if !is_safe_rel_path(rel) || rel.ends_with(".tmp") {
        return false;
    }
    matches!(rel, "GOAL.md" | "progress.jsonl" | "study.json") || rel.starts_with("briefs/") || rel.starts_with("notes/")
}

pub fn is_safe_goal_attachment_rel_path(rel: &str) -> bool {
    is_safe_rel_path(rel) && !rel.ends_with(".tmp") && rel.starts_with("files/") && rel.len() > "files/".len()
}

pub fn is_safe_frame_blob_rel_path(rel: &str) -> bool {
    !rel.is_empty() && (rel == "db.sqlite" || SAFE_FRAME_VERSION_FILE.is_match(rel))
}

pub fn frame_blob_key(frame_id: &str, rel: &str) -> String {
    format!("frame:{frame_id}:{rel}")
}

pub fn goal_blob_key(goal_id: &str, rel: &str) -> String {
    format!("{goal_id}\u{0}{rel}")
}

/// The most one panel asset may weigh.
pub fn frame_blob_max_bytes(rel: &str) -> u64 {
    if is_frame_sqlite_blob_path(rel) { FRAME_DB_MAX_BYTES } else { FRAME_TEXT_BLOB_MAX_BYTES }
}

pub fn is_frame_sqlite_blob_path(rel: &str) -> bool {
    rel == "db.sqlite" || rel.ends_with("/db.sqlite")
}

/// Where a panel asset lives in a workspace folder: `frames/<id>.db` or `frames/<id>.versions/<v>/<file>`.
pub fn frame_blob_source_path(ws_dir: &Path, frame_id: &str, rel: &str) -> bk_base::Result<PathBuf> {
    if !is_safe_frame_id(frame_id) || !is_safe_frame_blob_rel_path(rel) {
        return Err(bk_base::Error::new(format!("Unsafe panel frame blob path: {rel}")));
    }
    let frames = ws_dir.join("frames");
    if rel == "db.sqlite" {
        return Ok(frames.join(format!("{frame_id}.db")));
    }
    let found = SAFE_FRAME_VERSION_FILE.captures(rel).ok_or_else(|| bk_base::Error::new(format!("Unsafe panel frame blob path: {rel}")))?;
    Ok(frames.join(format!("{frame_id}.versions")).join(&found[1]).join(&found[2]))
}

/// Where a transfer's half-received files wait: `node-convert-staging/<24 hex of the id's hash>`.
pub fn staging_dir_for_transfer(ws_dir: &Path, transfer_id: &str) -> PathBuf {
    ws_dir.join(STAGING_DIR).join(&sha256_hex(transfer_id)[..24])
}

fn absolute(path: &Path) -> PathBuf {
    let joined = if path.is_absolute() { path.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(path) };
    let mut out = PathBuf::new();
    for part in joined.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `path.relative(from, to)`, with `/` between the parts.
fn relative(from: &Path, to: &Path) -> String {
    let (from, to) = (absolute(from), absolute(to));
    let from: Vec<_> = from.components().collect();
    let to: Vec<_> = to.components().collect();
    let shared = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let mut parts: Vec<String> = vec!["..".into(); from.len() - shared];
    parts.extend(to[shared..].iter().map(|part| part.as_os_str().to_string_lossy().into_owned()));
    parts.join("/")
}

/// Whether `target` is inside `root` with no link on the way (the root itself may be reached
/// through its real path, as `/var` is `/private/var` on a Mac). A missing part is accepted
/// only when `allow_missing` says so.
pub fn is_safe_within_root(root: &Path, target: &Path, allow_missing: bool) -> bool {
    let check = || -> std::io::Result<bool> {
        if std::fs::symlink_metadata(root)?.file_type().is_symlink() {
            return Ok(false);
        }
        let root_real = bk_base::os::realpath(root)?;
        let root_norm = root_real.to_string_lossy().replace('\\', "/");
        let outside = |rel: &str| rel == ".." || rel.starts_with("../") || rel.starts_with('/') || DRIVE.is_match(rel);
        let mut base = root.to_path_buf();
        let mut rel = relative(root, target).replace('\\', "/");
        if outside(&rel) {
            let rel_real = relative(&root_real, target).replace('\\', "/");
            if outside(&rel_real) {
                return Ok(false);
            }
            base = root_real;
            rel = rel_real;
        }
        if rel.is_empty() || rel == "." {
            return Ok(true);
        }
        let mut current = base;
        for part in rel.split('/') {
            current.push(part);
            match std::fs::symlink_metadata(&current) {
                Ok(meta) if meta.file_type().is_symlink() => return Ok(false),
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(allow_missing),
                Err(_) => return Ok(false),
            }
        }
        let target_real = bk_base::os::realpath(target)?.to_string_lossy().replace('\\', "/");
        Ok(target_real == root_norm || target_real.starts_with(&format!("{root_norm}/")))
    };
    check().unwrap_or(false)
}

static DRIVE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z]:").expect("a fixed pattern"));

/// The path with `.` and `..` resolved by name alone (`path.resolve` without looking at the disk).
pub fn normalize_path(path: &Path) -> PathBuf {
    absolute(path)
}
