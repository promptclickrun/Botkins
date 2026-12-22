//! The folder of a goal and the leads a bot infers, as files. Follows `desktop/desktop/goal-workspaces.mjs`.
//!
//! A goal has `goals/<id>/` with `GOAL.md`, `study.json`, `progress.jsonl`, `briefs/` (the letters, newest
//! 20 live, older ones in `archive/`), `notes/` and `files/`. A bot's inferred leads are
//! `memory/<bot>/goal-leads.jsonl`, and which letters were read is `goal-letter-state.json`. Every path is
//! checked to stay inside the data folder and to cross no symbolic link. All of it is text a person
//! may read, so what is written is scrubbed first and refused when it holds a precise place.

use std::{
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
    sync::LazyLock,
    time::UNIX_EPOCH,
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, refuse};
use bk_memory::{
    ground::Ground,
    guard::{self, ENTRY_MAX, GuardOptions, Guarded},
    val::locale_cmp,
};
use regex::Regex;

use crate::fold::fold;

/// `GOAL.md` may hold this many bytes.
pub const GOAL_MD_MAX_BYTES: usize = 16 * 1024;
/// `progress.jsonl` may hold this many bytes.
pub const PROGRESS_MAX_BYTES: usize = 256 * 1024;
/// …and this many live entries.
pub const PROGRESS_MAX_ENTRIES: usize = 500;
/// A letter may hold this many bytes.
pub const BRIEF_MAX_BYTES: usize = 16 * 1024;
/// This many letters stay live; older ones go to `briefs/archive/`.
pub const BRIEF_MAX_LIVE: usize = 20;
/// The notes of a goal may hold this many bytes together.
pub const NOTES_MAX_BYTES: usize = 256 * 1024;
/// The files of a goal may hold this many bytes together.
pub const FILES_MAX_BYTES: u64 = 50 * 1024 * 1024;
/// `study.json` may hold this many bytes.
pub const STUDY_MAX_BYTES: usize = 16 * 1024;
/// A bot's leads may hold this many bytes.
pub const LEADS_MAX_BYTES: usize = 128 * 1024;
/// …and this many live entries.
pub const LEADS_MAX_ENTRIES: usize = 200;
/// A resolved lead is kept 90 days.
pub const LEADS_RESOLVED_RETENTION_MS: i64 = 90 * 24 * 60 * 60 * 1000;
/// A goal gets one letter a week.
pub const WEEKLY_BRIEF_CAP_MS: i64 = 7 * 24 * 60 * 60 * 1000;

const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LETTER_STATE_FILE: &str = "goal-letter-state.json";
const STOPWORDS: &[&str] = &[
    "a",
    "an",
    "and",
    "are",
    "as",
    "at",
    "be",
    "been",
    "being",
    "but",
    "by",
    "can",
    "could",
    "did",
    "do",
    "does",
    "for",
    "from",
    "get",
    "got",
    "had",
    "has",
    "have",
    "he",
    "her",
    "here",
    "hers",
    "him",
    "his",
    "how",
    "i",
    "if",
    "in",
    "into",
    "is",
    "it",
    "its",
    "just",
    "like",
    "me",
    "might",
    "more",
    "my",
    "need",
    "no",
    "not",
    "now",
    "of",
    "on",
    "one",
    "or",
    "our",
    "out",
    "over",
    "she",
    "should",
    "so",
    "some",
    "still",
    "talk",
    "that",
    "the",
    "their",
    "them",
    "then",
    "there",
    "these",
    "they",
    "this",
    "to",
    "too",
    "up",
    "us",
    "very",
    "want",
    "was",
    "we",
    "were",
    "what",
    "when",
    "where",
    "which",
    "who",
    "why",
    "will",
    "with",
    "would",
    "you",
    "your",
    "about",
    "after",
    "again",
    "also",
    "back",
    "before",
    "come",
    "comes",
    "going",
    "mention",
    "mentions",
    "mentioned",
    "owner",
    "person",
    "user",
    "asks",
    "asking",
    "asked",
    "starts",
    "starting",
    "started",
    "bringing",
    "brings",
    "brought",
    "discusses",
    "discussing",
    "goal",
    "goals",
    "lead",
    "confirm",
    "confirming",
    "context",
    "says",
    "saying",
    "said",
];

/// JavaScript's `\s`, for use inside a character class.
const WS: &str = r"\t\n\x{0B}\x{0C}\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";
/// What `.` does not match in JavaScript.
const LINE_END: &str = r"\n\r\x{2028}\x{2029}";

static SAFE_NOTE_PATH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._/-]{1,200}$").expect("a fixed pattern"));
static SAFE_GOAL_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._-]{1,120}$").expect("a fixed pattern"));
static BRIEF_DATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$").expect("a fixed pattern"));
static LABELLED_STEP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        "^(?:\\*\\*)?(?:(?i-u:next)[{WS}]+(?:(?i-u:concrete)[{WS}]+)?(?i-u:step)|(?i-u:one)[{WS}]+(?i-u:next)[{WS}]+(?i-u:step))(?:\\*\\*)?[{WS}]*:[{WS}]*([^{LINE_END}]+)$"
    ))
    .expect("a fixed pattern")
});
static STEP_HEADING: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("^#{{1,4}}[{WS}]+(?i-u:next)[{WS}]+(?:(?i-u:concrete)[{WS}]+)?(?i-u:step)(?-u:\\b)")).expect("a fixed pattern"));
static HEADING: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^#{{1,3}}[{WS}]+([^{LINE_END}]+)$")).expect("a fixed pattern"));
static BULLET: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^[-*][{WS}]+")).expect("a fixed pattern"));
static REJECT_CUE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?-u:\\b)(?:no|not|never|don't|dont|stop|drop|dropped|skip|cancel|cancelled|canceled|already +done|finished|unrelated)(?-u:\\b)")
        .expect("a fixed pattern")
});

/// Whether text is a goal id that is safe as a folder name.
pub fn is_safe_goal_id(id: &str) -> bool {
    SAFE_GOAL_ID.is_match(id)
}

/// Whether text is a brief date (`YYYY-MM-DD`).
pub fn is_brief_date(date: &str) -> bool {
    BRIEF_DATE.is_match(date)
}

fn system(error: std::io::Error) -> Error {
    Error::system(error.to_string())
}

/// `Number(value) || fallback`.
fn number_or(value: f64, fallback: f64) -> f64 {
    if value.is_nan() || value == 0.0 { fallback } else { value }
}

/// `Number(field) || 0` of a stored entry.
fn stored_number(entry: &Value, key: &str) -> f64 {
    number_or(js::to_number(entry.at(key)), 0.0)
}

/// `Math.max(low, Math.min(high, Number(limit) || fallback))`, cut to a whole number.
fn limit_between(limit: f64, fallback: f64, low: f64, high: f64) -> f64 {
    number_or(limit, fallback).min(high).max(low)
}

/// `String(value ?? "")`.
fn string_or_empty(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// A goal id: `gol_`, ten characters of time and sixteen random ones, Crockford base 32.
pub fn generate_gol_id(now: i64) -> String {
    let mut time = now.max(0);
    let mut stamp = [b'0'; 10];
    for slot in stamp.iter_mut().rev() {
        *slot = CROCKFORD[(time % 32) as usize];
        time /= 32;
    }
    let random: [u8; 16] = bk_base::random_bytes();
    let tail: String = random.iter().map(|byte| char::from(CROCKFORD[usize::from(byte & 31)])).collect();
    format!("gol_{}{tail}", String::from_utf8_lossy(&stamp))
}

/// A goal id that is safe as a folder name, or a refusal.
pub fn assert_safe_goal_id(goal_id: &str) -> Result<&str> {
    if !is_safe_goal_id(goal_id) || goal_id == "." || goal_id == ".." || goal_id.contains("..") {
        refuse!("Invalid goal id.");
    }
    Ok(goal_id)
}

/// A bot id that is safe as a folder name, or a refusal.
pub fn assert_safe_bot_id(bot_id: &str) -> Result<&str> {
    if !guard::is_bot_id(bot_id) {
        refuse!("Invalid bot id.");
    }
    Ok(bot_id)
}

/// The note path cleaned (`a/b.md`), or a refusal when it leaves the notes folder.
pub fn assert_safe_note_rel_path(rel_path: &str) -> Result<String> {
    if js::trim(rel_path).is_empty() || rel_path.contains('\0') || rel_path.contains('\\') {
        refuse!("Invalid note path.");
    }
    let normal = normalize(js::trim(rel_path));
    let clean = normal.trim_start_matches('/');
    if clean.is_empty() || clean == "." || clean == ".." || clean.starts_with("../") || clean.split('/').any(|part| part == "..") {
        refuse!("Note path traversal refused.");
    }
    if !SAFE_NOTE_PATH.is_match(clean) {
        refuse!("Note path contains unsupported characters.");
    }
    Ok(clean.to_owned())
}

/// `path.normalize` of a POSIX path: `.` and empty parts go, `..` takes its parent, a trailing slash stays.
fn normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    let mut out = parts.join("/");
    if out.is_empty() && !absolute {
        out.push('.');
    }
    if trailing && !out.is_empty() && out != "/" {
        out.push('/');
    }
    if absolute { format!("/{out}") } else { out }
}

/// `path.resolve(base, target)`: the lexical absolute path, links not followed.
fn resolve(base: &Path, target: &Path) -> PathBuf {
    let joined = if target.is_absolute() {
        target.to_path_buf()
    } else if base.is_absolute() {
        base.join(target)
    } else {
        std::env::current_dir().unwrap_or_default().join(base).join(target)
    };
    let mut out = PathBuf::from("/");
    for component in joined.components() {
        match component {
            Component::Normal(name) => out.push(name),
            Component::ParentDir => {
                out.pop();
            }
            _ => {}
        }
    }
    out
}

/// `path.relative(from, to)` of two absolute paths, with `/`.
fn relative(from: &Path, to: &Path) -> String {
    let from: Vec<_> = from.components().collect();
    let to: Vec<_> = to.components().collect();
    let shared = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let mut parts: Vec<String> = vec!["..".into(); from.len() - shared];
    parts.extend(to[shared..].iter().filter_map(|part| match part {
        Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
        _ => None,
    }));
    parts.join("/")
}

/// Verifies the target stays inside the data folder and crosses no symbolic link on any part that exists.
pub fn assert_no_symlinks_in_data(data_dir: &Path, target: &Path) -> Result<PathBuf> {
    let abs_root = resolve(Path::new("/"), data_dir);
    let abs_root = if data_dir.is_absolute() { abs_root } else { resolve(&std::env::current_dir().map_err(system)?, data_dir) };
    if abs_root.exists() {
        let stat = fs::symlink_metadata(&abs_root).map_err(system)?;
        if stat.file_type().is_symlink() || !stat.is_dir() {
            refuse!("Data root cannot be a symbolic link.");
        }
    }
    let real_root = if abs_root.exists() { bk_base::os::realpath(&abs_root).map_err(system)? } else { abs_root.clone() };
    let abs_target = resolve(&abs_root, target);
    let mut rel = relative(&abs_root, &abs_target);
    if rel.starts_with("..") || Path::new(&rel).is_absolute() {
        rel = relative(&real_root, &abs_target);
        if rel.starts_with("..") || Path::new(&rel).is_absolute() {
            refuse!("Path escapes the data folder.");
        }
    }
    let segments: Vec<&str> = rel.split('/').filter(|segment| !segment.is_empty()).collect();
    let mut current = real_root.clone();
    let mut deepest = real_root.clone();
    for (index, segment) in segments.iter().enumerate() {
        if *segment == "." || *segment == ".." || segment.contains('\0') {
            refuse!("Invalid path segment.");
        }
        current.push(segment);
        let stat = match fs::symlink_metadata(&current) {
            Ok(stat) => stat,
            Err(error) if error.kind() == ErrorKind::NotFound => break,
            Err(error) => return Err(system(error)),
        };
        if stat.file_type().is_symlink() {
            refuse!("Symbolic link refused inside data folder.");
        }
        if index < segments.len() - 1 && !stat.is_dir() {
            refuse!("Non-directory ancestor refused inside data folder.");
        }
        deepest = current.clone();
    }
    if deepest.exists() {
        let real = bk_base::os::realpath(&deepest).map_err(system)?;
        if real != real_root && !real.starts_with(&real_root) {
            refuse!("Resolved path escapes the data folder.");
        }
    }
    Ok(segments.iter().fold(real_root, |path, segment| path.join(segment)))
}

/// Writes through a temporary file, so a reader never sees half of it.
fn write_atomic(data_dir: &Path, file: &Path, text: &str) -> Result<PathBuf> {
    let safe = assert_no_symlinks_in_data(data_dir, file)?;
    let dir = safe.parent().map(Path::to_path_buf).unwrap_or_default();
    assert_no_symlinks_in_data(data_dir, &dir)?;
    fs::create_dir_all(&dir).map_err(system)?;
    assert_no_symlinks_in_data(data_dir, &dir)?;
    let random: [u8; 4] = bk_base::random_bytes();
    let tag: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let mut temporary = safe.clone().into_os_string();
    temporary.push(format!(".tmp.{}.{tag}", std::process::id()));
    let temporary = PathBuf::from(temporary);
    fs::write(&temporary, text).map_err(system)?;
    fs::rename(&temporary, &safe).map_err(system)?;
    Ok(safe)
}

fn read_text(file: &Path) -> Option<String> {
    fs::read(file).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// `goals/<id>`.
pub fn goal_dir_path(data_dir: &Path, goal_id: &str) -> Result<PathBuf> {
    assert_safe_goal_id(goal_id)?;
    assert_no_symlinks_in_data(data_dir, &data_dir.join("goals").join(goal_id))
}

/// Whether the folder of a goal is there.
pub fn goal_folder_exists(data_dir: &Path, goal_id: &str) -> bool {
    goal_dir_path(data_dir, goal_id).is_ok_and(|dir| dir.is_dir() && fs::symlink_metadata(&dir).is_ok_and(|stat| stat.is_dir()))
}

fn inside_goal(data_dir: &Path, goal_id: &str, parts: &[&str]) -> Result<PathBuf> {
    let mut path = goal_dir_path(data_dir, goal_id)?;
    for part in parts {
        path.push(part);
    }
    assert_no_symlinks_in_data(data_dir, &path)
}

/// `goals/<id>/GOAL.md`.
pub fn goal_md_path(data_dir: &Path, goal_id: &str) -> Result<PathBuf> {
    inside_goal(data_dir, goal_id, &["GOAL.md"])
}

/// `goals/<id>/progress.jsonl`.
pub fn goal_progress_path(data_dir: &Path, goal_id: &str) -> Result<PathBuf> {
    inside_goal(data_dir, goal_id, &["progress.jsonl"])
}

/// `goals/<id>/study.json`.
pub fn goal_study_path(data_dir: &Path, goal_id: &str) -> Result<PathBuf> {
    inside_goal(data_dir, goal_id, &["study.json"])
}

/// `goals/<id>/briefs`.
pub fn goal_briefs_dir(data_dir: &Path, goal_id: &str) -> Result<PathBuf> {
    inside_goal(data_dir, goal_id, &["briefs"])
}

/// `goals/<id>/briefs/archive`.
pub fn goal_briefs_archive_dir(data_dir: &Path, goal_id: &str) -> Result<PathBuf> {
    inside_goal(data_dir, goal_id, &["briefs", "archive"])
}

/// `goals/<id>/notes`.
pub fn goal_notes_dir(data_dir: &Path, goal_id: &str) -> Result<PathBuf> {
    inside_goal(data_dir, goal_id, &["notes"])
}

/// `goals/<id>/files`.
pub fn goal_files_dir(data_dir: &Path, goal_id: &str) -> Result<PathBuf> {
    inside_goal(data_dir, goal_id, &["files"])
}

fn modified_ms(stat: &fs::Metadata) -> f64 {
    let since = stat.modified().ok().and_then(|at| at.duration_since(UNIX_EPOCH).ok()).unwrap_or_default();
    js::round(since.as_secs_f64() * 1000.0)
}

struct Listed {
    path: String,
    bytes: u64,
    updated_at: f64,
}

/// Every file under a folder (not the hidden ones), newest first: how many bytes they hold and the first `max_files`.
fn walk_tree_files(data_dir: &Path, root: &Path, max_files: f64) -> Result<(u64, Vec<Listed>)> {
    let safe_root = assert_no_symlinks_in_data(data_dir, root)?;
    if !safe_root.exists() {
        return Ok((0, Vec::new()));
    }
    let stat = fs::symlink_metadata(&safe_root).map_err(system)?;
    if stat.file_type().is_symlink() || !stat.is_dir() {
        return Ok((0, Vec::new()));
    }
    let mut total = 0;
    let mut files: Vec<Listed> = Vec::new();
    let mut stack = vec![String::new()];
    while let Some(rel_dir) = stack.pop() {
        let current = if rel_dir.is_empty() { safe_root.clone() } else { safe_root.join(&rel_dir) };
        let Ok(read) = fs::read_dir(&current) else { continue };
        let mut names: Vec<String> = read.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        names.sort_by(|a, b| locale_cmp(a, b));
        for name in names {
            if name.starts_with('.') {
                continue;
            }
            let rel = if rel_dir.is_empty() { name.clone() } else { format!("{rel_dir}/{name}") };
            let full = assert_no_symlinks_in_data(data_dir, &current.join(&name))?;
            let Ok(stat) = fs::symlink_metadata(&full) else { continue };
            if stat.file_type().is_symlink() {
                refuse!("Symbolic link refused inside goal folder.");
            }
            if stat.is_dir() {
                stack.push(rel);
            } else if stat.is_file() {
                total += stat.len();
                if (files.len() as f64) < max_files {
                    files.push(Listed { path: rel, bytes: stat.len(), updated_at: modified_ms(&stat) });
                }
            }
        }
    }
    files.sort_by(|a, b| b.updated_at.total_cmp(&a.updated_at).then_with(|| locale_cmp(&a.path, &b.path)));
    Ok((total, files))
}

fn listed_value(file: &Listed) -> Value {
    json!({"path": file.path, "bytes": file.bytes, "updatedAt": json::number(file.updated_at)})
}

// ── GOAL.md ──

/// The text of `GOAL.md`, or nothing.
pub fn read_goal_md(data_dir: &Path, goal_id: &str) -> Result<String> {
    let file = goal_md_path(data_dir, goal_id)?;
    if !file.exists() {
        return Ok(String::new());
    }
    Ok(read_text(&file).unwrap_or_default())
}

/// Writes `GOAL.md`: scrubbed, without a precise place, within 16 KiB. Answers `{text, bytes}`.
pub fn write_goal_md(data_dir: &Path, goal_id: &str, raw_text: &str, secrets: &[&str]) -> Result<Value> {
    let cleaned = guard::scrub_text(raw_text, true, secrets);
    if guard::is_precise_location_text(&cleaned) {
        refuse!("Precise location (coordinates, street/home addresses, or live location) is not allowed in GOAL.md.");
    }
    let bytes = cleaned.len();
    if bytes > GOAL_MD_MAX_BYTES {
        refuse!("GOAL.md exceeds {GOAL_MD_MAX_BYTES} bytes ({bytes} bytes).");
    }
    let written = if cleaned.is_empty() { String::new() } else { format!("{cleaned}\n") };
    write_atomic(data_dir, &goal_md_path(data_dir, goal_id)?, &written)?;
    Ok(json!({"text": cleaned, "bytes": written.len()}))
}

// ── study.json ──

/// The state of a goal's study as it is kept, or none when the value is no object.
pub fn normalize_study_state(raw: &Value, now: i64) -> Option<Value> {
    raw.as_object()?;
    let pick_str = |key: &str, max: usize| -> Option<String> {
        let text = raw.at(key).as_str()?;
        let cleaned = guard::scrub_text(text, false, &[]);
        let cut = js::trim(js::head(&cleaned, max));
        (!cut.is_empty()).then(|| cut.to_owned())
    };
    let pick_num = |key: &str| -> Option<Value> {
        let value = raw.at(key).as_f64().filter(|number| number.is_finite() && *number > 0.0)?;
        Some(json::number(js::round(value)))
    };
    let mut out = json!({"v": 1, "standing": pick_str("standing", 1200).unwrap_or_default()});
    let mut put = |key: &str, value: Option<Value>| {
        if let Some(value) = value {
            out.put(key, value);
        }
    };
    put("category", pick_str("category", 80).map(Value::from));
    put("focus", pick_str("focus", 200).map(Value::from));
    put("mode", pick_str("mode", 80).map(Value::from));
    put("mastery", pick_str("mastery", 80).map(Value::from));
    put("nextStep", Some(Value::from(pick_str("nextStep", 600).unwrap_or_default())));
    put("nextReviewAt", pick_num("nextReviewAt"));
    put("rationale", pick_str("rationale", 800).map(Value::from));
    put("valueContext", pick_str("valueContext", 800).map(Value::from));
    put("lastStudiedAt", Some(pick_num("lastStudiedAt").unwrap_or_else(|| Value::from(now))));
    put("lastBriefAt", pick_num("lastBriefAt"));
    put("lastBriefDate", raw.text("lastBriefDate").filter(|date| is_brief_date(date)).map(Value::from));
    put("updatedAt", Some(pick_num("updatedAt").unwrap_or_else(|| Value::from(now))));
    Some(out)
}

/// The study state of a goal, or none when there is none or it can't be read.
pub fn read_goal_study(data_dir: &Path, goal_id: &str) -> Result<Option<Value>> {
    let file = goal_study_path(data_dir, goal_id)?;
    if !file.exists() {
        return Ok(None);
    }
    let parsed = read_text(&file).and_then(|text| serde_json::from_str::<Value>(&text).ok());
    Ok(parsed.and_then(|parsed| normalize_study_state(&parsed, bk_base::now_ms())))
}

/// Writes `study.json`, within 16 KiB. Answers what was kept.
pub fn write_goal_study(data_dir: &Path, goal_id: &str, raw: &Value, now: i64) -> Result<Value> {
    if !raw.is_object() {
        refuse!("Invalid goal study state.");
    }
    let raw_bytes = js::stringify(raw).len() + 1;
    if raw_bytes > STUDY_MAX_BYTES {
        refuse!("study.json exceeds {STUDY_MAX_BYTES} bytes ({raw_bytes} bytes).");
    }
    let Some(normalized) = normalize_study_state(raw, now) else { refuse!("Invalid goal study state.") };
    let serialized = format!("{}\n", js::stringify_indented(&normalized, 2));
    if serialized.len() > STUDY_MAX_BYTES {
        refuse!("study.json exceeds {STUDY_MAX_BYTES} bytes ({} bytes).", serialized.len());
    }
    write_atomic(data_dir, &goal_study_path(data_dir, goal_id)?, &serialized)?;
    Ok(normalized)
}

// ── progress.jsonl ──

/// The objects of a JSON-lines file; a line that isn't one is skipped.
fn parse_jsonl_file(file: &Path) -> Vec<Value> {
    if !file.exists() {
        return Vec::new();
    }
    let Some(raw) = read_text(file) else { return Vec::new() };
    raw.split('\n').map(js::trim).filter(|line| !line.is_empty()).filter_map(|line| serde_json::from_str::<Value>(line).ok()).filter(Value::is_object).collect()
}

/// How a progress log is read.
pub struct ProgressRead {
    /// How many entries at most (the last ones); 50 when it is 0.
    pub limit: f64,
    /// Only entries created at or after this time.
    pub since: f64,
    /// Whether forgotten entries are counted.
    pub include_tombstoned: bool,
}

impl Default for ProgressRead {
    fn default() -> Self {
        Self { limit: 50.0, since: 0.0, include_tombstoned: false }
    }
}

/// The progress of a goal: `{entries, total, lastProgressAt?}`.
pub fn read_goal_progress(data_dir: &Path, goal_id: &str, options: &ProgressRead) -> Result<Value> {
    let all = parse_jsonl_file(&goal_progress_path(data_dir, goal_id)?);
    let live: Vec<Value> = if options.include_tombstoned { all } else { all.into_iter().filter(|entry| !json::truthy(entry.at("tombstone"))).collect() };
    let mut last = 0.0f64;
    for entry in &live {
        let stamp = stored_number(entry, "updatedAt").max(stored_number(entry, "observedAt")).max(stored_number(entry, "createdAt"));
        if stamp > last {
            last = stamp;
        }
    }
    let filtered: Vec<&Value> =
        if options.since > 0.0 { live.iter().filter(|entry| stored_number(entry, "createdAt") >= options.since).collect() } else { live.iter().collect() };
    let max = limit_between(options.limit, 50.0, 0.0, PROGRESS_MAX_ENTRIES as f64).trunc() as usize;
    let entries: Vec<Value> = filtered.iter().skip(filtered.len().saturating_sub(max)).take(max).map(|entry| (*entry).clone()).collect();
    let mut out = json!({"entries": entries, "total": live.len()});
    if last != 0.0 {
        out.put("lastProgressAt", json::number(last));
    }
    Ok(out)
}

/// What a bot says it did towards a goal.
pub struct ProgressInput<'a> {
    /// The line itself.
    pub text: &'a str,
    /// The bot that wrote it.
    pub bot_id: Option<&'a str>,
    /// Where it came from; a tool call by default.
    pub source: Option<Value>,
    /// Who wrote it (`bot`).
    pub by: &'a str,
    /// How sure it is; 0.9, or 0.95 when sensitive.
    pub confidence: Option<f64>,
    /// What the writer says about it.
    pub sensitivity: Value,
    /// Short labels, up to 8.
    pub tags: Vec<Value>,
    /// Whether a tool may be the source.
    pub allow_tool_source: bool,
    /// Passwords and keys to cut out of the text.
    pub secrets: Vec<String>,
}

impl<'a> ProgressInput<'a> {
    /// A line of progress with the defaults of a bot's tool call.
    pub fn new(text: &'a str) -> Self {
        Self {
            text,
            bot_id: None,
            source: None,
            by: "bot",
            confidence: None,
            sensitivity: Value::Null,
            tags: Vec::new(),
            allow_tool_source: true,
            secrets: Vec::new(),
        }
    }
}

fn secrets_of(secrets: &[String]) -> Vec<&str> {
    secrets.iter().map(String::as_str).collect()
}

/// Appends a progress entry to `progress.jsonl`: scrubbed, passed by the continuity guard, within the caps.
/// Answers `{entry, progressCount, lastProgressAt}`.
pub fn append_goal_progress(data_dir: &Path, goal_id: &str, input: &ProgressInput, ground: Option<&dyn Ground>, now: i64) -> Result<Value> {
    assert_safe_goal_id(goal_id)?;
    let secrets = secrets_of(&input.secrets);
    let cleaned = guard::scrub_text(input.text, false, &secrets);
    let cleaned = js::trim(js::head(&cleaned, ENTRY_MAX)).to_owned();
    if cleaned.is_empty() {
        refuse!("Progress entry text is required.");
    }
    let bot_id = input.bot_id.filter(|id| guard::is_bot_id(id));
    let detected = guard::detect_sensitive_kind(&cleaned, &json!({"sensitivity": input.sensitivity}));
    let confidence = input.confidence.filter(|number| number.is_finite()).unwrap_or(if detected.sensitive { 0.95 } else { 0.9 });
    let source = match &input.source {
        Some(source) if source.is_object() => source.clone(),
        _ => json!({"type": "tool", "tool": "goal_progress_add", "evidenceId": format!("{goal_id}:{now}"), "at": now}),
    };
    let mut entry = json!({
        "v": 1,
        "id": generate_gol_id(now),
        "kind": "progress",
        "text": cleaned,
        "confidence": json::number(confidence),
        "sensitivity": if detected.sensitive { "sensitive" } else { "normal" },
        "source": source,
        "by": input.by,
        "bots": bot_id.map_or_else(Vec::new, |id| vec![id.to_owned()]),
        "createdAt": now,
        "observedAt": now,
        "updatedAt": now,
        "goalId": goal_id,
    });
    if !input.tags.is_empty() {
        let mut tags: Vec<String> = Vec::new();
        for tag in &input.tags {
            let scrubbed = guard::scrub_text(&string_or_empty(tag), false, &secrets);
            let cut = js::head(&scrubbed, 40).to_owned();
            if !cut.is_empty() && !tags.contains(&cut) {
                tags.push(cut);
            }
        }
        tags.truncate(8);
        if !tags.is_empty() {
            entry.put("tags", tags);
        }
    }
    let allow_tool_source = input.allow_tool_source || entry.at("source").text("type") != Some("tool");
    let options = GuardOptions { ground, allow_tool_source, forbid_sensitive: false, ..GuardOptions::default() };
    match guard::continuity_guard(&entry, &options) {
        Guarded::Ok { text, .. } => entry.put("text", text),
        Guarded::Refused { reason, detail, .. } => refuse!("Progress entry rejected by continuity guard ({reason}): {detail}"),
    }
    let file = goal_progress_path(data_dir, goal_id)?;
    let existing_raw = if file.exists() { read_text(&file).unwrap_or_default() } else { String::new() };
    let live = parse_jsonl_file(&file).iter().filter(|existing| !json::truthy(existing.at("tombstone"))).count();
    if live + 1 > PROGRESS_MAX_ENTRIES {
        refuse!("Goal progress log reached the {PROGRESS_MAX_ENTRIES}-entry cap.");
    }
    let prefix = if !existing_raw.is_empty() && !existing_raw.ends_with('\n') { format!("{existing_raw}\n") } else { existing_raw };
    let content = format!("{prefix}{}\n", js::stringify(&entry));
    if content.len() > PROGRESS_MAX_BYTES {
        refuse!("Goal progress log exceeds the {PROGRESS_MAX_BYTES}-byte cap ({} bytes).", content.len());
    }
    write_atomic(data_dir, &file, &content)?;
    Ok(json!({"entry": entry, "progressCount": live + 1, "lastProgressAt": now}))
}

// ── briefs/<YYYY-MM-DD>.md & briefs/archive/ ──

/// A letter's title, its next step and a preview, read out of its text.
pub fn parse_brief_metadata(content: &str, date: &str) -> Value {
    let text = js::trim(&content.replace("\r\n", "\n").replace('\r', "\n")).to_owned();
    let lines: Vec<&str> = text.split('\n').map(js::trim).collect();
    let mut title = format!("Goal briefing · {date}");
    for line in &lines {
        if let Some(found) = HEADING.captures(line) {
            title = js::trim(&found[1]).to_owned();
            break;
        }
    }
    let mut next_step = String::new();
    for index in (0..lines.len()).rev() {
        let line = lines[index];
        if line.is_empty() {
            continue;
        }
        if let Some(found) = LABELLED_STEP.captures(line) {
            let step = &found[1];
            next_step = js::trim(step.strip_suffix("**").unwrap_or(step)).to_owned();
            break;
        }
        if STEP_HEADING.is_match(line) {
            if let Some(after) = lines[index + 1..].iter().find(|next| !next.is_empty() && !next.starts_with('#')) {
                next_step = js::trim(&BULLET.replace(after, "")).to_owned();
            }
            break;
        }
    }
    if next_step.is_empty()
        && let Some(last) = lines.iter().rev().find(|line| !line.is_empty() && !line.starts_with('#'))
    {
        next_step = js::trim(&BULLET.replace(last, "")).to_owned();
    }
    let first_body = lines.iter().find(|line| !line.is_empty() && !line.starts_with('#')).copied().unwrap_or(&title);
    let start = if first_body.starts_with("**") { 2 } else { 0 };
    let end = if first_body.ends_with("**") && first_body.len() >= start + 2 { first_body.len() - 2 } else { first_body.len() };
    json!({"title": title, "nextStep": js::head(&next_step, 300), "preview": js::head(&first_body[start..end], 180)})
}

fn brief_names(folder: &Path) -> Vec<String> {
    let Ok(read) = fs::read_dir(folder) else { return Vec::new() };
    read.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect()
}

/// Moves the letters beyond the newest `max_live` to `briefs/archive/`. Answers their dates.
pub fn rotate_goal_briefs(data_dir: &Path, goal_id: &str, max_live: usize) -> Result<Vec<String>> {
    let dir = goal_briefs_dir(data_dir, goal_id)?;
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut files: Vec<String> = brief_names(&dir).into_iter().filter(|name| name.strip_suffix(".md").is_some_and(is_brief_date)).collect();
    files.sort_by(|a, b| b.cmp(a));
    if files.len() <= max_live {
        return Ok(Vec::new());
    }
    let archive = goal_briefs_archive_dir(data_dir, goal_id)?;
    fs::create_dir_all(&archive).map_err(system)?;
    let mut rotated = Vec::new();
    for name in &files[max_live..] {
        let from = assert_no_symlinks_in_data(data_dir, &dir.join(name))?;
        let to = assert_no_symlinks_in_data(data_dir, &archive.join(name))?;
        fs::rename(from, to).map_err(system)?;
        rotated.push(name.trim_end_matches(".md").to_owned());
    }
    Ok(rotated)
}

/// How the letters of a goal are listed.
pub struct BriefList {
    /// Whether the archived ones come after the live ones.
    pub include_archived: bool,
    /// Whether each carries its whole text.
    pub include_content: bool,
    /// How many at most (up to 100); 20 when it is 0.
    pub limit: f64,
}

impl Default for BriefList {
    fn default() -> Self {
        Self { include_archived: false, include_content: false, limit: BRIEF_MAX_LIVE as f64 }
    }
}

fn brief_value(date: &str, meta: &Value, stat: &fs::Metadata, archived: bool, read_at: Option<f64>, content: Option<&str>, with_content_first: bool) -> Value {
    let mut out = json!({"date": date, "filename": format!("{date}.md")});
    if with_content_first {
        out.put("title", meta.at("title").clone());
        out.put("nextStep", meta.at("nextStep").clone());
        out.put("preview", meta.at("preview").clone());
        out.put("content", content.unwrap_or_default());
    } else {
        out.put("title", meta.at("title").clone());
        out.put("nextStep", meta.at("nextStep").clone());
        out.put("preview", meta.at("preview").clone());
    }
    out.put("bytes", stat.len());
    out.put("updatedAt", json::number(modified_ms(stat)));
    out.put("archived", archived);
    let read_at = read_at.filter(|at| *at != 0.0);
    out.put("read", read_at.is_some());
    if let Some(at) = read_at {
        out.put("readAt", json::number(at));
    }
    if !with_content_first && let Some(content) = content {
        out.put("content", content);
    }
    out
}

/// The time a letter was read, from the read state.
fn read_at_of(state: &Value, goal_id: &str, date: &str) -> Option<f64> {
    state.at("read").at(goal_id).at(date).as_f64()
}

/// The letters of a goal, newest first: `{briefs, liveCount, archivedCount}`. `read_state` is the read
/// state when the caller has it already.
pub fn list_goal_briefs(data_dir: &Path, goal_id: &str, options: &BriefList, read_state: Option<&Value>) -> Result<Value> {
    let dir = goal_briefs_dir(data_dir, goal_id)?;
    let archive = goal_briefs_archive_dir(data_dir, goal_id)?;
    let own;
    let state = match read_state {
        Some(state) => state,
        None => {
            own = read_letter_read_state(data_dir)?;
            &own
        }
    };
    let read_folder = |folder: &Path, archived: bool| -> Result<Vec<Value>> {
        if !folder.exists() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        for name in brief_names(folder) {
            let Some(date) = name.strip_suffix(".md") else { continue };
            if !is_brief_date(date) {
                continue;
            }
            let full = assert_no_symlinks_in_data(data_dir, &folder.join(&name))?;
            let Ok(stat) = fs::symlink_metadata(&full) else { continue };
            if stat.file_type().is_symlink() || !stat.is_file() {
                continue;
            }
            let Some(content) = read_text(&full) else { continue };
            let meta = parse_brief_metadata(&content, date);
            let read_at = read_at_of(state, goal_id, date);
            out.push(brief_value(date, &meta, &stat, archived, read_at, options.include_content.then_some(content.as_str()), false));
        }
        out.sort_by(|a, b| b.at("date").as_str().cmp(&a.at("date").as_str()));
        Ok(out)
    };
    let live = read_folder(&dir, false)?;
    let archived = read_folder(&archive, true)?;
    let max = limit_between(options.limit, BRIEF_MAX_LIVE as f64, 0.0, 100.0).trunc() as usize;
    let (live_count, archived_count) = (live.len(), archived.len());
    let combined: Vec<Value> = if options.include_archived { live.into_iter().chain(archived).collect() } else { live };
    Ok(json!({"briefs": combined.into_iter().take(max).collect::<Vec<_>>(), "liveCount": live_count, "archivedCount": archived_count}))
}

/// One letter with its whole text, or none.
pub fn read_goal_brief(data_dir: &Path, goal_id: &str, date: &str, read_state: Option<&Value>) -> Result<Option<Value>> {
    assert_safe_goal_id(goal_id)?;
    if !is_brief_date(date) {
        refuse!("Invalid brief date (expected YYYY-MM-DD).");
    }
    let own;
    let state = match read_state {
        Some(state) => state,
        None => {
            own = read_letter_read_state(data_dir)?;
            &own
        }
    };
    let read_at = read_at_of(state, goal_id, date);
    for archived in [false, true] {
        let folder = if archived { goal_briefs_archive_dir(data_dir, goal_id)? } else { goal_briefs_dir(data_dir, goal_id)? };
        let full = assert_no_symlinks_in_data(data_dir, &folder.join(format!("{date}.md")))?;
        if !full.exists() {
            continue;
        }
        let stat = fs::symlink_metadata(&full).map_err(system)?;
        if stat.file_type().is_symlink() || !stat.is_file() {
            continue;
        }
        let content = String::from_utf8_lossy(&fs::read(&full).map_err(system)?).into_owned();
        let meta = parse_brief_metadata(&content, date);
        return Ok(Some(brief_value(date, &meta, &stat, archived, read_at, Some(&content), true)));
    }
    Ok(None)
}

/// Whether a goal may get another letter now: one a week, by `study.json` and by the letters on disk.
/// Answers `{allowed, lastBriefAt, lastBriefDate, nextAllowedAt}`.
pub fn can_write_weekly_brief(data_dir: &Path, goal_id: &str, now: i64) -> Result<Value> {
    let study = read_goal_study(data_dir, goal_id)?;
    let listed = list_goal_briefs(data_dir, goal_id, &BriefList { limit: 5.0, ..BriefList::default() }, None)?;
    let study_at = study.as_ref().map_or(0.0, |study| stored_number(study, "lastBriefAt"));
    let study_date = study.as_ref().and_then(|study| study.text("lastBriefDate")).map(str::to_owned);
    let mut last_at = study_at;
    let mut last_date = study_date.clone();
    if let Some(latest) = listed.list("briefs").first() {
        let date = latest.text("date").unwrap_or_default();
        let date_ms = bk_base::time::parse(&format!("{date}T00:00:00Z"));
        let matching = last_at != 0.0 && study_date.as_deref() == Some(date);
        if last_date.as_deref().is_none_or(|known| date > known) {
            last_date = Some(date.to_owned());
        }
        // `study.json` keeps its own time when it records the latest letter, so the jitter of a file's
        // modified time never moves the weekly cap back to midnight.
        if !matching {
            let from_file = date_ms.map_or_else(|| stored_number(latest, "updatedAt"), |ms| ms as f64);
            if from_file > last_at {
                last_at = from_file;
            }
        }
    }
    let date = last_date.map_or(Value::Null, Value::from);
    if last_at == 0.0 {
        return Ok(json!({"allowed": true, "lastBriefAt": null, "lastBriefDate": date, "nextAllowedAt": null}));
    }
    let allowed = now as f64 - last_at >= WEEKLY_BRIEF_CAP_MS as f64;
    let next = if allowed { Value::Null } else { json::number(last_at + WEEKLY_BRIEF_CAP_MS as f64) };
    Ok(json!({"allowed": allowed, "lastBriefAt": json::number(last_at), "lastBriefDate": date, "nextAllowedAt": next}))
}

/// How a letter is written.
pub struct BriefWrite<'a> {
    /// The day the letter is for.
    pub date: &'a str,
    /// The letter.
    pub content: &'a str,
    /// Whether the weekly cap is ignored.
    pub bypass_weekly_cap: bool,
    /// Passwords and keys to cut out.
    pub secrets: Vec<String>,
}

/// Writes a letter to `briefs/<date>.md`: within the weekly cap, scrubbed, no sensitive line, within 16 KiB,
/// and the older ones beyond 20 archived. Answers `{date, filename, bytes, rotated, brief}`.
pub fn write_goal_brief(data_dir: &Path, goal_id: &str, input: &BriefWrite, now: i64) -> Result<Value> {
    assert_safe_goal_id(goal_id)?;
    if !is_brief_date(input.date) {
        refuse!("Brief date must be YYYY-MM-DD.");
    }
    if !input.bypass_weekly_cap {
        let cap = can_write_weekly_brief(data_dir, goal_id, now)?;
        if !cap.yes("allowed") {
            let until = cap.whole("nextAllowedAt").unwrap_or_default();
            refuse!("Goal Briefing Letter weekly cap active until {}.", bk_base::time::iso(until));
        }
    }
    let cleaned = guard::scrub_text(input.content, true, &secrets_of(&input.secrets));
    if cleaned.is_empty() {
        refuse!("Goal Briefing Letter content is required.");
    }
    let final_text = format!("{cleaned}\n");
    let bytes = final_text.len();
    if bytes > BRIEF_MAX_BYTES {
        refuse!("Goal Briefing Letter exceeds {BRIEF_MAX_BYTES} bytes ({bytes} bytes).");
    }
    for line in cleaned.split('\n') {
        if js::trim(line).is_empty() {
            continue;
        }
        let options = GuardOptions { forbid_sensitive: true, ..GuardOptions::default() };
        if let Guarded::Refused { reason, detail, .. } = guard::continuity_guard(&Value::from(line), &options) {
            refuse!("Goal Briefing Letter rejected by continuity guard ({reason}): {detail}");
        }
    }
    let full = assert_no_symlinks_in_data(data_dir, &goal_briefs_dir(data_dir, goal_id)?.join(format!("{}.md", input.date)))?;
    write_atomic(data_dir, &full, &final_text)?;
    let rotated = rotate_goal_briefs(data_dir, goal_id, BRIEF_MAX_LIVE)?;
    let brief = read_goal_brief(data_dir, goal_id, input.date, None)?;
    Ok(json!({"date": input.date, "filename": format!("{}.md", input.date), "bytes": bytes, "rotated": rotated, "brief": brief}))
}

// ── notes/ and files/ ──

/// How the notes of a goal are listed.
pub struct NoteList {
    /// How many at most (up to 200); 50 when it is 0.
    pub limit: f64,
    /// Whether each carries its text.
    pub include_content: bool,
    /// Where the text is cut, in bytes.
    pub max_content_bytes: i64,
}

impl Default for NoteList {
    fn default() -> Self {
        Self { limit: 50.0, include_content: false, max_content_bytes: 8192 }
    }
}

/// The notes of a goal: `{totalBytes, files}`.
pub fn list_goal_notes(data_dir: &Path, goal_id: &str, options: &NoteList) -> Result<Value> {
    let dir = goal_notes_dir(data_dir, goal_id)?;
    let (total, files) = walk_tree_files(data_dir, &dir, limit_between(options.limit, 50.0, 1.0, 200.0))?;
    let mapped: Vec<Value> = files
        .iter()
        .map(|file| {
            let mut out = listed_value(file);
            if options.include_content
                && let Ok(full) = assert_no_symlinks_in_data(data_dir, &dir.join(&file.path))
                && let Ok(bytes) = fs::read(&full)
            {
                let raw = String::from_utf8_lossy(&bytes).into_owned();
                out.put("content", guard::truncate_utf8_bytes(&raw, options.max_content_bytes));
                out.put("truncated", raw.len() as i64 > options.max_content_bytes);
            }
            out
        })
        .collect();
    Ok(json!({"totalBytes": total, "files": mapped}))
}

/// Writes a note of a goal: scrubbed, without a precise place, all notes within 256 KiB. Answers `{path, bytes, totalBytes}`.
pub fn write_goal_note(data_dir: &Path, goal_id: &str, rel_path: &str, raw_text: &str, secrets: &[&str]) -> Result<Value> {
    assert_safe_goal_id(goal_id)?;
    let clean_rel = assert_safe_note_rel_path(rel_path)?;
    let dir = goal_notes_dir(data_dir, goal_id)?;
    let full = assert_no_symlinks_in_data(data_dir, &dir.join(&clean_rel))?;
    let cleaned = guard::scrub_text(raw_text, true, secrets);
    if guard::is_precise_location_text(&cleaned) {
        refuse!("Precise location (coordinates, street/home addresses, or live location) is not allowed in goal notes.");
    }
    let final_text = if cleaned.is_empty() { String::new() } else { format!("{cleaned}\n") };
    let next_bytes = final_text.len() as u64;
    let (current, _) = walk_tree_files(data_dir, &dir, 1000.0)?;
    let existing = fs::symlink_metadata(&full).ok().filter(fs::Metadata::is_file).map_or(0, |stat| stat.len());
    let total = current - existing.min(current) + next_bytes;
    if total > NOTES_MAX_BYTES as u64 {
        refuse!("Goal notes exceed {NOTES_MAX_BYTES} bytes ({total} bytes).");
    }
    write_atomic(data_dir, &full, &final_text)?;
    Ok(json!({"path": clean_rel, "bytes": next_bytes, "totalBytes": total}))
}

/// The files of a goal: `{totalBytes, files}`.
pub fn list_goal_files(data_dir: &Path, goal_id: &str, limit: f64) -> Result<Value> {
    let (total, files) = walk_tree_files(data_dir, &goal_files_dir(data_dir, goal_id)?, limit_between(limit, 50.0, 1.0, 200.0))?;
    Ok(json!({"totalBytes": total, "files": files.iter().map(listed_value).collect::<Vec<_>>()}))
}

/// How many bytes the files of a goal hold.
pub fn goal_files_usage_bytes(data_dir: &Path, goal_id: &str) -> Result<u64> {
    Ok(walk_tree_files(data_dir, &goal_files_dir(data_dir, goal_id)?, 2000.0)?.0)
}

/// The bytes the files would hold with `extra_bytes` more, or a refusal beyond 50 MiB.
pub fn assert_goal_files_within_cap(data_dir: &Path, goal_id: &str, extra_bytes: u64) -> Result<u64> {
    let total = goal_files_usage_bytes(data_dir, goal_id)? + extra_bytes;
    if total > FILES_MAX_BYTES {
        refuse!("Goal files exceed {FILES_MAX_BYTES} bytes ({total} bytes).");
    }
    Ok(total)
}

// ── Letter Read State ──

fn letter_state_path(data_dir: &Path) -> Result<PathBuf> {
    assert_no_symlinks_in_data(data_dir, &data_dir.join(LETTER_STATE_FILE))
}

/// Which letters were read: `{version: 1, read: {goalId: {date: time}}}`.
pub fn read_letter_read_state(data_dir: &Path) -> Result<Value> {
    let file = letter_state_path(data_dir)?;
    let empty = || json!({"version": 1, "read": {}});
    if !file.exists() {
        return Ok(empty());
    }
    let parsed = read_text(&file).and_then(|text| serde_json::from_str::<Value>(&text).ok());
    Ok(match parsed {
        Some(parsed) if parsed.at("read").is_object() => json!({"version": 1, "read": parsed.at("read").clone()}),
        _ => empty(),
    })
}

/// Whether a letter was read.
pub fn is_goal_letter_read(data_dir: &Path, goal_id: &str, date: &str) -> Result<bool> {
    if !is_safe_goal_id(goal_id) || !is_brief_date(date) {
        return Ok(false);
    }
    Ok(read_letter_read_state(data_dir)?.at("read").at(goal_id).at(date).is_number())
}

/// Marks a letter read (or unread). Answers `{goalId, date, read, readAt?}`.
pub fn mark_goal_letter_read(data_dir: &Path, goal_id: &str, date: &str, read: bool, now: i64) -> Result<Value> {
    assert_safe_goal_id(goal_id)?;
    if !is_brief_date(date) {
        refuse!("Invalid brief date (expected YYYY-MM-DD).");
    }
    let mut state = read_letter_read_state(data_dir)?;
    let all = state.object_mut("read");
    if !all.get(goal_id).is_some_and(Value::is_object) {
        all.insert(goal_id.to_owned(), json!({}));
    }
    let mut out = json!({"goalId": goal_id, "date": date, "read": read});
    if let Some(Value::Object(dates)) = all.get_mut(goal_id) {
        if read {
            dates.insert(date.to_owned(), Value::from(now));
        } else {
            dates.shift_remove(date);
        }
        if dates.is_empty() {
            all.shift_remove(goal_id);
        }
    }
    if read {
        out.put("readAt", now);
    }
    write_atomic(data_dir, &letter_state_path(data_dir)?, &format!("{}\n", js::stringify_indented(&state, 2)))?;
    Ok(out)
}

/// Forgets which letters of a goal were read. Whether it knew any.
pub fn delete_goal_letter_read_state(data_dir: &Path, goal_id: &str) -> Result<bool> {
    if !is_safe_goal_id(goal_id) {
        return Ok(false);
    }
    let file = letter_state_path(data_dir)?;
    if !file.exists() {
        return Ok(false);
    }
    let mut state = read_letter_read_state(data_dir)?;
    if state.object_mut("read").shift_remove(goal_id).is_none() {
        return Ok(false);
    }
    write_atomic(data_dir, &file, &format!("{}\n", js::stringify_indented(&state, 2)))?;
    Ok(true)
}

/// The newest letter of a goal and how many are unread, or none without a folder or letters.
pub fn get_goal_letter_summary(data_dir: &Path, goal_id: &str, read_state: Option<&Value>) -> Result<Option<Value>> {
    if !goal_folder_exists(data_dir, goal_id) {
        return Ok(None);
    }
    let listed = list_goal_briefs(data_dir, goal_id, &BriefList::default(), read_state)?;
    let briefs = listed.list("briefs");
    let Some(latest) = briefs.first() else { return Ok(None) };
    let unread = briefs.iter().filter(|brief| !brief.yes("read")).count();
    Ok(Some(json!({
        "latestBriefDate": latest.at("date"),
        "latestBriefTitle": latest.at("title"),
        "latestBriefPreview": latest.at("preview"),
        "latestBriefNextStep": latest.at("nextStep"),
        "latestBriefRead": latest.at("read"),
        "unreadBriefCount": unread,
        "briefCount": listed.at("liveCount"),
    })))
}

// ── Full Goal Workspace Read & Delete ──

/// How much of a goal's folder is read.
pub struct WorkspaceRead {
    /// Progress entries (30).
    pub progress_limit: f64,
    /// Letters (20).
    pub brief_limit: f64,
    /// Whether letters carry their text.
    pub include_brief_content: bool,
    /// Whether archived letters come after.
    pub include_archived_briefs: bool,
    /// Notes (30).
    pub notes_limit: f64,
    /// Whether notes carry their text.
    pub include_note_content: bool,
    /// Files (30).
    pub files_limit: f64,
}

impl Default for WorkspaceRead {
    fn default() -> Self {
        Self {
            progress_limit: 30.0,
            brief_limit: BRIEF_MAX_LIVE as f64,
            include_brief_content: true,
            include_archived_briefs: false,
            notes_limit: 30.0,
            include_note_content: false,
            files_limit: 30.0,
        }
    }
}

/// Everything in a goal's folder.
pub fn read_goal_workspace(data_dir: &Path, goal_id: &str, options: &WorkspaceRead, read_state: Option<&Value>) -> Result<Value> {
    assert_safe_goal_id(goal_id)?;
    if !goal_folder_exists(data_dir, goal_id) {
        return Ok(json!({
            "exists": false,
            "goalId": goal_id,
            "goalMd": "",
            "study": null,
            "progress": {"total": 0, "entries": []},
            "briefs": [],
            "archivedBriefCount": 0,
            "unreadBriefCount": 0,
            "notes": {"totalBytes": 0, "files": []},
            "files": {"totalBytes": 0, "files": []},
        }));
    }
    let own;
    let state = match read_state {
        Some(state) => state,
        None => {
            own = read_letter_read_state(data_dir)?;
            &own
        }
    };
    let goal_md = read_goal_md(data_dir, goal_id)?;
    let study = read_goal_study(data_dir, goal_id)?;
    let progress = read_goal_progress(data_dir, goal_id, &ProgressRead { limit: options.progress_limit, ..ProgressRead::default() })?;
    let listing = BriefList { include_archived: options.include_archived_briefs, include_content: options.include_brief_content, limit: options.brief_limit };
    let briefs = list_goal_briefs(data_dir, goal_id, &listing, Some(state))?;
    let unread = briefs.list("briefs").iter().filter(|brief| !brief.yes("archived") && !brief.yes("read")).count();
    let notes =
        list_goal_notes(data_dir, goal_id, &NoteList { limit: options.notes_limit, include_content: options.include_note_content, ..NoteList::default() })?;
    let files = list_goal_files(data_dir, goal_id, options.files_limit)?;
    Ok(json!({
        "exists": true,
        "goalId": goal_id,
        "goalMd": goal_md,
        "study": study,
        "progress": progress,
        "briefs": briefs.at("briefs"),
        "archivedBriefCount": briefs.at("archivedCount"),
        "unreadBriefCount": unread,
        "notes": notes,
        "files": files,
    }))
}

/// Removes a goal's folder and what is kept of its letters. Answers `{removedFolder, removedReadState}`.
pub fn delete_goal_workspace(data_dir: &Path, goal_id: &str) -> Result<Value> {
    assert_safe_goal_id(goal_id)?;
    let mut removed_folder = false;
    let dir = goal_dir_path(data_dir, goal_id)?;
    if dir.exists() {
        if fs::symlink_metadata(&dir).map_err(system)?.file_type().is_symlink() {
            refuse!("Refusing to remove symlinked goal directory.");
        }
        fs::remove_dir_all(&dir).map_err(system)?;
        removed_folder = true;
    }
    let removed_read_state = delete_goal_letter_read_state(data_dir, goal_id)?;
    Ok(json!({"removedFolder": removed_folder, "removedReadState": removed_read_state}))
}

// ── S20: Inferred Goal Leads (memory/<botId>/goal-leads.jsonl) ──

/// `memory/<bot>/goal-leads.jsonl`.
pub fn goal_leads_path(data_dir: &Path, bot_id: &str) -> Result<PathBuf> {
    assert_safe_bot_id(bot_id)?;
    assert_no_symlinks_in_data(data_dir, &data_dir.join("memory").join(bot_id).join("goal-leads.jsonl"))
}

fn is_lead_resolved(entry: &Value) -> bool {
    matches!(entry.text("leadState"), Some("converted" | "dismissed")) || json::truthy(entry.at("tombstone"))
}

fn is_lead_expired(entry: &Value, now: i64) -> bool {
    if !is_lead_resolved(entry) {
        return false;
    }
    // An erased lead keeps its hash for good, so it is never added again.
    if entry.at("tombstone").text("reason") == Some("erased") {
        return false;
    }
    let resolved = [stored_number(entry, "resolvedAt"), number_or(js::to_number(entry.at("tombstone").at("at")), 0.0), stored_number(entry, "updatedAt")]
        .into_iter()
        .find(|at| *at != 0.0)
        .unwrap_or(0.0);
    resolved > 0.0 && now as f64 - resolved > LEADS_RESOLVED_RETENTION_MS as f64
}

/// The leads of a bot. The resolved ones only on request.
pub fn read_goal_leads(data_dir: &Path, bot_id: &str, include_resolved: bool, now: i64) -> Result<Vec<Value>> {
    let all = parse_jsonl_file(&goal_leads_path(data_dir, bot_id)?)
        .into_iter()
        .filter(|entry| entry.text("kind") == Some("goal-lead") && !is_lead_expired(entry, now));
    Ok(all.filter(|entry| include_resolved || !is_lead_resolved(entry)).collect())
}

/// Writes a bot's leads: the expired dropped, at most 200 live, within 128 KiB. Answers `{count, liveCount, bytes}`.
pub fn write_goal_leads(data_dir: &Path, bot_id: &str, entries: &[Value], now: i64) -> Result<Value> {
    assert_safe_bot_id(bot_id)?;
    let kept: Vec<&Value> = entries.iter().filter(|entry| entry.is_object() && !is_lead_expired(entry, now)).collect();
    let live = kept.iter().filter(|entry| !is_lead_resolved(entry)).count();
    if live > LEADS_MAX_ENTRIES {
        refuse!("Goal leads exceed {LEADS_MAX_ENTRIES} live entries ({live}).");
    }
    let mut content = kept.iter().map(|entry| js::stringify(entry)).collect::<Vec<_>>().join("\n");
    if !kept.is_empty() {
        content.push('\n');
    }
    if content.len() > LEADS_MAX_BYTES {
        refuse!("Goal leads exceed {LEADS_MAX_BYTES} bytes ({} bytes).", content.len());
    }
    write_atomic(data_dir, &goal_leads_path(data_dir, bot_id)?, &content)?;
    Ok(json!({"count": kept.len(), "liveCount": live, "bytes": content.len()}))
}

/// `Number(value) || fallback` of a field of a lead as the bot sent it.
fn lead_number(raw: &Value, key: &str, fallback: i64) -> Value {
    let number = number_or(js::to_number(raw.at(key)), fallback as f64);
    json::number(number)
}

/// A lead as it is stored, from what a study pass proposed.
pub fn build_goal_lead_entry(bot_id: &str, raw: &Value, now: i64, by: &str, secrets: &[&str]) -> Result<Value> {
    assert_safe_bot_id(bot_id)?;
    let line = |value: String, max: usize| js::trim(js::head(&guard::scrub_text(&value, false, secrets), max)).to_owned();
    let first = |keys: &[&str]| keys.iter().map(|key| raw.at(key)).find(|value| !value.is_null()).map(string_or_empty).unwrap_or_default();
    let title = line(first(&["title", "text"]), 140);
    let rationale = line(string_or_empty(raw.at("rationale")), 320);
    let confirm = line(first(&["whatWouldConfirm", "confirmWhen"]), 260);
    let reject = line(first(&["whatWouldReject", "rejectWhen"]), 260);
    let gentle = line(string_or_empty(raw.at("gentleNextMoment")), 240);
    let category =
        raw.text("category").map(|category| js::head(&guard::scrub_text(category, false, secrets), 40).to_owned()).filter(|category| !category.is_empty());
    let default_text = format!("{title}{}", if rationale.is_empty() { String::new() } else { format!(": {rationale}") });
    let text = line(if raw.at("text").is_null() { default_text } else { string_or_empty(raw.at("text")) }, ENTRY_MAX);
    if title.is_empty() || text.is_empty() {
        refuse!("Goal lead title and text are required.");
    }
    let detected =
        guard::detect_sensitive_kind(&[title.as_str(), &rationale, &text, &confirm, &gentle].join(" "), &json!({"sensitivity": raw.at("sensitivity")}));
    let confidence = raw.number("confidence").filter(|number| number.is_finite()).unwrap_or(0.72);
    let evidence: Vec<Value> = raw.list("evidence").iter().filter(|item| item.is_object() || item.is_array()).take(8).cloned().collect();
    let state = raw.text("leadState").filter(|state| ["pending", "offered", "converted", "dismissed"].contains(state)).unwrap_or("pending");
    let id = raw.text("id").filter(|id| id.starts_with("gol_")).map_or_else(|| generate_gol_id(now), str::to_owned);
    let mut entry = json!({"v": 1, "id": id, "kind": "goal-lead", "text": text, "title": title});
    if let Some(category) = category {
        entry.put("category", category);
    }
    entry.put("rationale", rationale);
    entry.put("evidence", evidence);
    entry.put("whatWouldConfirm", confirm);
    entry.put("whatWouldReject", reject);
    entry.put("gentleNextMoment", gentle);
    entry.put("leadState", state);
    entry.put("confidence", json::number(confidence));
    entry.put("sensitivity", if detected.sensitive { "sensitive" } else { "normal" });
    if raw.has("source") {
        entry.put("source", raw.at("source").clone());
    }
    entry.put("by", by);
    entry.put("bots", vec![bot_id.to_owned()]);
    entry.put("createdAt", lead_number(raw, "createdAt", now));
    entry.put("observedAt", lead_number(raw, "observedAt", now));
    entry.put("updatedAt", lead_number(raw, "updatedAt", now));
    if json::truthy(raw.at("offeredAt")) {
        entry.put("offeredAt", json::number(js::to_number(raw.at("offeredAt"))));
    }
    if json::truthy(raw.at("resolvedAt")) {
        entry.put("resolvedAt", json::number(js::to_number(raw.at("resolvedAt"))));
    }
    if json::truthy(raw.at("convertedGoalId")) {
        entry.put("convertedGoalId", js::string(raw.at("convertedGoalId")));
    }
    Ok(entry)
}

/// Stores a lead unless the continuity guard refuses it or one with the same title is there already (even a dismissed one).
/// Answers `{ok, entry, deduplicated}` or `{ok: false, reason, detail}`.
pub fn upsert_goal_lead(data_dir: &Path, bot_id: &str, raw: &Value, ground: Option<&dyn Ground>, now: i64, by: &str, secrets: &[&str]) -> Result<Value> {
    let mut entry = build_goal_lead_entry(bot_id, raw, now, by, secrets)?;
    let options = GuardOptions { ground, allow_tool_source: false, forbid_sensitive: false, ..GuardOptions::default() };
    match guard::continuity_guard(&entry, &options) {
        Guarded::Refused { reason, detail, .. } => return Ok(json!({"ok": false, "reason": reason, "detail": detail})),
        Guarded::Ok { text, .. } => entry.put("text", text),
    }
    let mut existing: Vec<Value> = parse_jsonl_file(&goal_leads_path(data_dir, bot_id)?).into_iter().filter(|lead| !is_lead_expired(lead, now)).collect();
    let title = fold(entry.text("title").unwrap_or_default());
    let held = |lead: &Value| {
        let name = if lead.at("title").is_null() { lead.at("text") } else { lead.at("title") };
        lead.text("kind") == Some("goal-lead") && fold(&string_or_empty(name)) == title
    };
    if let Some(duplicate) = existing.iter().find(|lead| held(lead)) {
        return Ok(json!({"ok": true, "entry": duplicate, "deduplicated": true}));
    }
    existing.push(entry.clone());
    write_goal_leads(data_dir, bot_id, &existing, now)?;
    Ok(json!({"ok": true, "entry": entry, "deduplicated": false}))
}

/// The words of a text that carry meaning: three letters or more, no filler, singular and plural alike.
fn content_tokens(text: &str) -> Vec<String> {
    let folded = fold(text);
    let clean: String = folded.chars().map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() || c == ' ' || c == '-' { c } else { ' ' }).collect();
    let mut tokens: Vec<String> = Vec::new();
    let mut add = |token: String| {
        if !tokens.contains(&token) {
            tokens.push(token);
        }
    };
    for raw in clean.split(' ') {
        let token = raw.trim_matches('-');
        if token.len() < 3 || STOPWORDS.contains(&token) {
            continue;
        }
        add(token.to_owned());
        if token.len() > 4 && token.ends_with('s') && !token.ends_with("ss") {
            add(token[..token.len() - 1].to_owned());
        }
    }
    tokens
}

/// The quoted phrases of a text (3 to 60 characters between two quotes), folded.
fn explicit_phrases(text: &str) -> Vec<String> {
    const QUOTES: [char; 4] = ['"', '\'', '\u{201C}', '\u{201D}'];
    let chars: Vec<char> = text.chars().collect();
    let mut phrases = Vec::new();
    let mut at = 0;
    while let Some(open) = (at..chars.len()).find(|&index| QUOTES.contains(&chars[index])) {
        let Some(close) = (open + 1..chars.len()).find(|&index| QUOTES.contains(&chars[index])) else { break };
        let inner: String = chars[open + 1..close].iter().collect();
        let units = js::len(&inner);
        if (3..=60).contains(&units) {
            let phrase = fold(&inner);
            if js::len(js::trim(&phrase)) >= 3 {
                phrases.push(js::trim(&phrase).to_owned());
            }
            at = close + 1;
        } else {
            at = open + 1;
        }
    }
    phrases
}

/// Whether what was just said confirms a pending lead: it matches a quoted phrase of what would confirm it, or shares
/// enough words with it (or with the title), and nothing that would reject it.
pub fn does_context_confirm_lead(lead: &Value, context: &str) -> bool {
    if lead.text("leadState") != Some("pending") || json::truthy(lead.at("tombstone")) {
        return false;
    }
    let context_norm = fold(context);
    if context_norm.is_empty() || js::len(&context_norm) < 3 {
        return false;
    }
    let context_tokens = content_tokens(&context_norm);
    if context_tokens.is_empty() {
        return false;
    }
    let reject = string_or_empty(lead.at("whatWouldReject"));
    if json::truthy(lead.at("whatWouldReject")) {
        if explicit_phrases(&reject).iter().any(|phrase| context_norm.contains(phrase.as_str())) {
            return false;
        }
        let reject_tokens = content_tokens(&reject);
        let hits = reject_tokens.iter().filter(|token| context_tokens.contains(token)).count();
        if !reject_tokens.is_empty() && hits >= reject_tokens.len().min(2) && REJECT_CUE.is_match(&context_norm) {
            return false;
        }
    }
    let confirm = string_or_empty(lead.at("whatWouldConfirm"));
    let confirm = js::trim(&confirm);
    if explicit_phrases(confirm).iter().any(|phrase| context_norm.contains(phrase.as_str())) {
        return true;
    }
    let confirm_tokens = content_tokens(confirm);
    let title_tokens = content_tokens(&string_or_empty(lead.at("title")));
    if confirm_tokens.len() >= 2 {
        let hits = confirm_tokens.iter().filter(|token| context_tokens.contains(token)).count();
        if hits >= 2 {
            return true;
        }
        // One word that confirms and one other word of the title.
        return hits == 1 && title_tokens.iter().any(|token| !confirm_tokens.contains(token) && context_tokens.contains(token));
    }
    if confirm_tokens.len() == 1 {
        if !context_tokens.contains(&confirm_tokens[0]) {
            return false;
        }
        return title_tokens.is_empty() || title_tokens.iter().any(|token| context_tokens.contains(token));
    }
    // Nothing says what would confirm it: two words of the title must be there.
    title_tokens.len() >= 2 && title_tokens.iter().filter(|token| context_tokens.contains(token)).count() >= 2
}

/// The leads a message confirms (at most `max`); with `mark_offered` they become offered.
pub fn find_matching_goal_leads(data_dir: &Path, bot_id: &str, context: &str, now: i64, max: usize, mark_offered: bool) -> Result<Vec<Value>> {
    if js::trim(context).is_empty() {
        return Ok(Vec::new());
    }
    let all: Vec<Value> = parse_jsonl_file(&goal_leads_path(data_dir, bot_id)?)
        .into_iter()
        .filter(|lead| lead.text("kind") == Some("goal-lead") && !is_lead_expired(lead, now))
        .collect();
    let mut matches: Vec<Value> = Vec::new();
    for lead in &all {
        if does_context_confirm_lead(lead, context) {
            matches.push(lead.clone());
            if matches.len() >= max {
                break;
            }
        }
    }
    if mark_offered && !matches.is_empty() {
        let ids: Vec<&str> = matches.iter().filter_map(|lead| lead.text("id")).collect();
        let offered = |lead: &Value| {
            let mut next = lead.clone();
            next.put("leadState", "offered");
            next.put("offeredAt", now);
            next.put("updatedAt", now);
            next
        };
        let updated: Vec<Value> =
            all.iter().map(|lead| if lead.text("id").is_some_and(|id| ids.contains(&id)) { offered(lead) } else { lead.clone() }).collect();
        write_goal_leads(data_dir, bot_id, &updated, now)?;
        return Ok(matches.iter().map(offered).collect());
    }
    Ok(matches)
}

/// Marks a lead offered. The lead, or none when there is none.
pub fn mark_goal_lead_offered(data_dir: &Path, bot_id: &str, lead_id: &str, now: i64) -> Result<Option<Value>> {
    let all: Vec<Value> = parse_jsonl_file(&goal_leads_path(data_dir, bot_id)?).into_iter().filter(|lead| !is_lead_expired(lead, now)).collect();
    let mut found = None;
    let updated: Vec<Value> = all
        .into_iter()
        .map(|lead| {
            if lead.text("id") != Some(lead_id) || lead.at("tombstone").text("reason") == Some("erased") {
                return lead;
            }
            let mut next = lead.clone();
            next.put("leadState", "offered");
            if lead.at("offeredAt").is_null() {
                next.put("offeredAt", now);
            }
            next.put("updatedAt", now);
            found = Some(next.clone());
            next
        })
        .collect();
    if found.is_some() {
        write_goal_leads(data_dir, bot_id, &updated, now)?;
    }
    Ok(found)
}

/// Resolves a lead as `converted` or `dismissed`; the lead stays as a tombstone for 90 days. The lead, or none.
pub fn resolve_goal_lead(data_dir: &Path, bot_id: &str, lead_id: &str, outcome: &str, goal_id: Option<&str>, now: i64, by: &str) -> Result<Option<Value>> {
    if outcome != "converted" && outcome != "dismissed" {
        refuse!("Lead outcome must be 'converted' or 'dismissed'.");
    }
    let all: Vec<Value> = parse_jsonl_file(&goal_leads_path(data_dir, bot_id)?).into_iter().filter(|lead| !is_lead_expired(lead, now)).collect();
    let mut found = None;
    let updated: Vec<Value> = all
        .into_iter()
        .map(|lead| {
            if lead.text("id") != Some(lead_id) || lead.at("tombstone").text("reason") == Some("erased") {
                return lead;
            }
            let mut next = lead.clone();
            next.put("leadState", outcome);
            next.put("resolvedAt", now);
            next.put("updatedAt", now);
            if let Some(goal) = goal_id.filter(|goal| !goal.is_empty()) {
                next.put("convertedGoalId", goal);
            }
            next.put("tombstone", json!({"at": now, "by": by, "reason": if outcome == "dismissed" { "forget" } else { "merged" }}));
            found = Some(next.clone());
            next
        })
        .collect();
    if found.is_some() {
        write_goal_leads(data_dir, bot_id, &updated, now)?;
    }
    Ok(found)
}

/// Drops the expired leads of a bot. Answers `{pruned, kept}`.
pub fn prune_goal_leads(data_dir: &Path, bot_id: &str, now: i64) -> Result<Value> {
    let file = goal_leads_path(data_dir, bot_id)?;
    if !file.exists() {
        return Ok(json!({"pruned": 0, "kept": 0}));
    }
    let all = parse_jsonl_file(&file);
    let kept: Vec<Value> = all.iter().filter(|lead| !is_lead_expired(lead, now)).cloned().collect();
    let pruned = all.len() - kept.len();
    if pruned > 0 {
        write_goal_leads(data_dir, bot_id, &kept, now)?;
    }
    Ok(json!({"pruned": pruned, "kept": kept.len()}))
}

/// The part of the prompt that tells a bot which leads to offer.
pub fn format_goal_leads_prompt_section(leads: &[Value]) -> String {
    if leads.is_empty() {
        return String::new();
    }
    let mut lines = vec![
        "Owner-only inferred goal lead(s) matched confirming context in this message. Offer each gently at most once right now; if the owner declines or ignores it, do not bring it up again. Call `goal_lead_respond` if they accept or dismiss it.".to_owned(),
    ];
    for lead in leads {
        // A field that is not there is "undefined" in a template string, not "null".
        let shown = |key: &str| lead.get(key).map_or_else(|| "undefined".to_owned(), js::string);
        let mut parts = vec![format!("- [{}] \"{}\"", shown("id"), shown("title"))];
        if json::truthy(lead.at("category")) {
            parts.push(format!("({})", js::string(lead.at("category"))));
        }
        if json::truthy(lead.at("rationale")) {
            parts.push(format!("Rationale: {}", js::string(lead.at("rationale"))));
        }
        if json::truthy(lead.at("gentleNextMoment")) {
            parts.push(format!("Gentle cue: {}", js::string(lead.at("gentleNextMoment"))));
        }
        lines.push(parts.join(" "));
    }
    lines.join("\n")
}

// ── A2UI v1.0 Goal Briefing Letter Surface Builder ──

fn read_model(goal_id: &Value, date: &Value, read: bool) -> Value {
    json!({
        "goalId": goal_id,
        "date": date,
        "read": read,
        "readLabel": if read { "Read" } else { "New letter" },
        "readButtonLabel": if read { "Mark unread" } else { "Mark read" },
    })
}

/// The A2UI messages that draw a goal's letter as a card in the chat: `goal` is `{id, title?, category?}`,
/// `brief` a letter as `read_goal_brief` gives it, `bot` `{name?}`.
pub fn build_goal_letter_a2ui_messages(goal: &Value, brief: &Value, bot: &Value, read: bool) -> Result<Vec<Value>> {
    if !json::truthy(goal.at("id")) || !json::truthy(brief.at("date")) {
        refuse!("Goal and brief are required to render a Goal Briefing Letter card.");
    }
    let surface_id = format!("goal-letter-{}-{}", js::string(goal.at("id")), js::string(brief.at("date")));
    let is_read = read || json::truthy(brief.at("read"));
    let meta_parts: Vec<String> = [bot.at("name"), brief.at("date")].into_iter().filter(|part| json::truthy(part)).map(js::string).collect();
    let body = if brief.at("content").is_null() { brief.at("preview") } else { brief.at("content") };
    let body = js::trim(&string_or_empty(body)).to_owned();
    let next_step = js::trim(&string_or_empty(brief.at("nextStep"))).to_owned();
    let title = if json::truthy(goal.at("title")) { goal.at("title").clone() } else { brief.at("title").clone() };
    let badge =
        if json::truthy(goal.at("category")) { format!("Goal Letter · {}", js::string(goal.at("category"))) } else { "Goal Briefing Letter".to_owned() };

    let mut column: Vec<&str> = vec!["header_row", "eyebrow", "title", "body"];
    if !next_step.is_empty() {
        column.extend(["div_step", "step_label", "step_text"]);
    }
    column.extend(["div_actions", "actions"]);
    let mut components = vec![
        json!({"id": "root", "component": "Card", "child": "col"}),
        json!({"id": "col", "component": "Column", "children": column}),
        json!({"id": "header_row", "component": "Row", "justify": "spaceBetween", "align": "center", "children": ["badge_kind", "status_read"]}),
        json!({"id": "badge_kind", "component": "Badge", "label": badge, "tone": "accent"}),
        json!({"id": "status_read", "component": "StatusBadge", "label": {"@path": "/readLabel"}, "tone": if is_read { "neutral" } else { "positive" }, "pulse": !is_read}),
        json!({"id": "eyebrow", "component": "Text", "variant": "eyebrow", "text": meta_parts.join(" · ")}),
    ];
    let mut title_component = json!({"id": "title", "component": "Text", "variant": "h3"});
    if !title.is_null() {
        title_component.put("text", title);
    }
    components.push(title_component);
    components.push(json!({"id": "body", "component": "Text", "variant": "body", "text": body}));
    if !next_step.is_empty() {
        components.push(json!({"id": "div_step", "component": "Divider", "axis": "horizontal"}));
        components.push(json!({"id": "step_label", "component": "Text", "variant": "caption", "text": "One concrete next step"}));
        components.push(json!({"id": "step_text", "component": "Text", "variant": "h5", "text": next_step}));
    }
    let mut discuss = json!({"goalId": goal.at("id"), "date": brief.at("date")});
    if !goal.at("title").is_null() {
        discuss.put("title", goal.at("title").clone());
    }
    discuss.put("nextStep", next_step);
    components.extend([
        json!({"id": "div_actions", "component": "Divider", "axis": "horizontal"}),
        json!({"id": "actions", "component": "Row", "justify": "start", "align": "center", "children": ["btn_read", "btn_progress"]}),
        json!({
            "id": "btn_read",
            "component": "Button",
            "variant": if is_read { "borderless" } else { "primary" },
            "child": "btn_read_label",
            "action": {"event": {"name": "goal_letter_mark_read", "context": {"goalId": goal.at("id"), "date": brief.at("date")}}},
        }),
        json!({"id": "btn_read_label", "component": "Text", "variant": "body", "text": {"@path": "/readButtonLabel"}}),
        json!({
            "id": "btn_progress",
            "component": "Button",
            "variant": "default",
            "child": "btn_progress_label",
            "action": {"event": {"name": "goal_letter_discuss", "context": discuss}},
        }),
        json!({"id": "btn_progress_label", "component": "Text", "variant": "body", "text": "Work on next step"}),
    ]);
    Ok(vec![json!({
        "version": "1.0",
        "createSurface": {
            "surfaceId": surface_id,
            "catalogId": "https://botkins.app/a2ui/catalog/v1.json",
            "components": components,
            "dataModel": read_model(goal.at("id"), brief.at("date"), is_read),
        },
    })])
}

/// The A2UI message that marks a letter's card read (or unread).
pub fn build_goal_letter_read_update_messages(goal_id: &str, date: &str, read: bool) -> Vec<Value> {
    vec![json!({
        "version": "1.0",
        "updateDataModel": {"surfaceId": format!("goal-letter-{goal_id}-{date}"), "value": read_model(&Value::from(goal_id), &Value::from(date), read)},
    })]
}
