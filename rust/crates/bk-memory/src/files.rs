//! Ids, paths and files of the tiered memory store under `memory/`. Follows the first part of
//! `memory-tier.mjs`: the layout on disk is the one the JavaScript host reads, so names, formats
//! and the way a file is replaced stay as they were.

use std::{
    fs,
    io::Write as _,
    path::{Component, Path, PathBuf},
    sync::{LazyLock, Mutex},
};

use bk_base::{Map, Value, js, time};
use fancy_regex::Regex;

use crate::{
    guard::{BANK_KINDS, OWNER_SCOPE, is_bot_id, sha256_hex},
    jsre::re,
};

/// Marks a file of the store that is replaced in one step.
pub const MIGRATED_FILE: &str = ".migrated.json";
const ERASE_KEY_FILE: &str = ".erase-key";
const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Why the store refused: the sentence a caller shows.
pub type Failure = String;

struct LastUlid {
    time: i64,
    rand: Option<[u8; 16]>,
}

static LAST_ULID: Mutex<LastUlid> = Mutex::new(LastUlid { time: 0, rand: None });

/// A monotonic 26-character Crockford base-32 id: 10 characters of time, 16 of randomness that
/// count up within one millisecond.
pub fn make_ulid(now: i64) -> String {
    let ts = now.max(0);
    let mut time = ts;
    let mut time_chars = [b'0'; 10];
    for slot in time_chars.iter_mut().rev() {
        *slot = CROCKFORD[(time % 32) as usize];
        time /= 32;
    }
    let mut last = LAST_ULID.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let rand = match (last.time == ts, last.rand) {
        (true, Some(mut rand)) => {
            for slot in rand.iter_mut().rev() {
                if *slot < 31 {
                    *slot += 1;
                    break;
                }
                *slot = 0;
            }
            rand
        }
        _ => {
            let raw = bk_base::random_bytes::<16>();
            let mut rand = [0u8; 16];
            for (slot, byte) in rand.iter_mut().zip(raw) {
                *slot = byte & 31;
            }
            last.time = ts;
            rand
        }
    };
    last.rand = Some(rand);
    let mut out = String::with_capacity(26);
    out.extend(time_chars.iter().map(|&c| c as char));
    out.extend(rand.iter().map(|&i| CROCKFORD[i as usize] as char));
    out
}

/// `mem_` plus an id.
pub fn new_bank_id(now: i64) -> String {
    format!("mem_{}", make_ulid(now))
}

/// `day_` plus an id.
pub fn new_daily_id(now: i64) -> String {
    format!("day_{}", make_ulid(now))
}

/// `ppl_` plus an id.
pub fn new_person_id(now: i64) -> String {
    format!("ppl_{}", make_ulid(now))
}

/// Whether a text is a person slug: `^[a-z0-9][a-z0-9-]{0,79}$`.
pub fn is_person_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    (1..=80).contains(&bytes.len())
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Whether a text is `YYYY-MM-DD` (digits only, no calendar check).
pub fn is_day(day: &str) -> bool {
    let bytes = day.as_bytes();
    bytes.len() == 10 && bytes.iter().enumerate().all(|(i, b)| if i == 4 || i == 7 { *b == b'-' } else { b.is_ascii_digit() })
}

static DIACRITICS: LazyLock<Regex> = LazyLock::new(|| re(r"[\u0300-\u036f]", "g"));

/// A safe slug for a person's name, or `person-` and a hash when the name leaves nothing.
pub fn person_slug_of(name: &str) -> String {
    use unicode_normalization::UnicodeNormalization as _;
    let decomposed: String = name.nfkd().collect();
    let plain = DIACRITICS.replace_all(&decomposed, "").to_lowercase();
    let mut base = String::new();
    let mut dash = false;
    for c in plain.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if dash && !base.is_empty() {
                base.push('-');
            }
            dash = false;
            base.push(c);
        } else {
            dash = true;
        }
    }
    let base: String = base.chars().take(70).collect();
    let base = base.trim_matches('-').to_owned();
    if !base.is_empty() && is_person_slug(&base) {
        return base;
    }
    format!("person-{}", &sha256_hex(name)[..12])
}

/// The day of a time, as `YYYY-MM-DD` in UTC.
pub fn utc_day_string(now: i64) -> String {
    time::iso(now).chars().take(10).collect()
}

/// The bot id, or why it is not one.
pub fn safe_bot_id(bot_id: &str) -> Result<&str, Failure> {
    if is_bot_id(bot_id) { Ok(bot_id) } else { Err(format!("Invalid bot id: {bot_id}")) }
}

/// The kind of a bank entry, or the sentence that names the ones that exist.
pub fn safe_bank_kind(kind: &str) -> Result<&str, Failure> {
    if BANK_KINDS.contains(&kind) { Ok(kind) } else { Err(format!("Invalid memory kind. Use one of: {}.", BANK_KINDS.join(", "))) }
}

// ── Paths ──

/// `memory/@owner`.
pub fn owner_scope_dir(dir: &Path) -> PathBuf {
    dir.join("memory").join(OWNER_SCOPE)
}

/// `memory/@owner/bank`.
pub fn owner_bank_dir(dir: &Path) -> PathBuf {
    owner_scope_dir(dir).join("bank")
}

/// The file of one bank kind.
pub fn owner_bank_path(dir: &Path, kind: &str) -> Result<PathBuf, Failure> {
    Ok(owner_bank_dir(dir).join(format!("{}.jsonl", safe_bank_kind(kind)?)))
}

/// `memory/@owner/people`.
pub fn owner_people_dir(dir: &Path) -> PathBuf {
    owner_scope_dir(dir).join("people")
}

/// `memory/@owner/people/index.json`.
pub fn owner_people_index_path(dir: &Path) -> PathBuf {
    owner_people_dir(dir).join("index.json")
}

/// The file of one person.
pub fn owner_person_path(dir: &Path, slug: &str) -> Result<PathBuf, Failure> {
    if !is_person_slug(slug) {
        return Err(format!("Invalid person slug: {slug}"));
    }
    Ok(owner_people_dir(dir).join(format!("{slug}.jsonl")))
}

/// `memory/<botId>`.
pub fn bot_memory_dir(dir: &Path, bot_id: &str) -> Result<PathBuf, Failure> {
    Ok(dir.join("memory").join(safe_bot_id(bot_id)?))
}

/// `memory/<botId>/daily`.
pub fn bot_daily_dir(dir: &Path, bot_id: &str) -> Result<PathBuf, Failure> {
    Ok(bot_memory_dir(dir, bot_id)?.join("daily"))
}

/// The log of one day.
pub fn bot_daily_path(dir: &Path, bot_id: &str, day: &str) -> Result<PathBuf, Failure> {
    if !is_day(day) {
        return Err(format!("Invalid daily log date: {day}"));
    }
    Ok(bot_daily_dir(dir, bot_id)?.join(format!("{day}.jsonl")))
}

/// `memory/<botId>/.premigration/v1`.
pub fn premigration_dir(dir: &Path, bot_id: &str) -> Result<PathBuf, Failure> {
    Ok(bot_memory_dir(dir, bot_id)?.join(".premigration").join("v1"))
}

/// `memory/<botId>/.migrated.json`.
pub fn migrated_marker_path(dir: &Path, bot_id: &str) -> Result<PathBuf, Failure> {
    Ok(bot_memory_dir(dir, bot_id)?.join(MIGRATED_FILE))
}

/// `files/<botId>/<file>`.
pub fn bot_profile_file_path(dir: &Path, bot_id: &str, file: &str) -> PathBuf {
    dir.join("files").join(bot_id).join(file)
}

// ── Files ──

/// `file + ".tmp." + pid + "." + 4 random bytes in hex`.
fn temp_path(file: &Path) -> PathBuf {
    let mut name = file.as_os_str().to_os_string();
    name.push(format!(".tmp.{}.{}", std::process::id(), crate::guard::hex(&bk_base::random_bytes::<4>())));
    PathBuf::from(name)
}

/// Writes a file in one step: to a temporary file next to it, then a rename.
pub fn replace_file(file: &Path, body: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    let tmp = temp_path(file);
    let result = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        if let Some(mode) = mode {
            bk_base::os::OpenOptionsExt::mode(&mut options, mode);
        }
        let mut handle = options.open(&tmp)?;
        handle.write_all(body)?;
        drop(handle);
        bk_base::os::rename(&tmp, file)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Sets a file's mode, when the platform has one.
pub fn chmod(file: &Path, mode: u32) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = fs::set_permissions(file, fs::Permissions::from_mode(mode));
    }
    #[cfg(not(unix))]
    let _ = (file, mode);
}

/// Creates a folder and its parents.
pub fn make_dirs(dir: &Path, mode: Option<u32>) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    if let Some(mode) = mode {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(mode);
    }
    #[cfg(not(unix))]
    let _ = mode;
    builder.create(dir)
}

fn io_message(error: &std::io::Error) -> String {
    error.to_string()
}

fn read_key(path: &Path) -> String {
    match fs::read_to_string(path) {
        Ok(text) if js::len(js::trim(&text)) >= 32 => js::trim(&text).to_owned(),
        _ => String::new(),
    }
}

/// The per-host secret key of erased hashes (`memory/@owner/.erase-key`, mode 0600), made when
/// there is none.
pub fn get_or_create_erase_key(dir: &Path) -> Result<String, Failure> {
    let path = owner_scope_dir(dir).join(ERASE_KEY_FILE);
    let existing = read_key(&path);
    if !existing.is_empty() {
        return Ok(existing);
    }
    make_dirs(&owner_scope_dir(dir), Some(0o700)).map_err(|e| io_message(&e))?;
    let key = crate::guard::hex(&bk_base::random_bytes::<32>());
    replace_file(&path, format!("{key}\n").as_bytes(), Some(0o600)).map_err(|e| io_message(&e))?;
    chmod(&path, 0o600);
    Ok(key)
}

/// The erase key when there is one, without making it.
pub fn read_erase_key_if_present(dir: &Path) -> String {
    read_key(&owner_scope_dir(dir).join(ERASE_KEY_FILE))
}

/// The lines of a file as JSON objects. Blank and torn lines are skipped, so one bad write never
/// breaks a read.
pub fn read_jsonl_file(path: &Path) -> Vec<Value> {
    let Ok(raw) = fs::read_to_string(path) else { return Vec::new() };
    let mut records = Vec::new();
    for line in crate::guard::split_lines(&raw) {
        let line = js::trim(line);
        if line.is_empty() {
            continue;
        }
        if let Ok(parsed @ Value::Object(_)) = serde_json::from_str::<Value>(line) {
            records.push(parsed);
        }
    }
    records
}

/// The records as lines of a file, one step.
pub fn write_jsonl_file(path: &Path, records: &[Value]) -> Result<(), Failure> {
    if let Some(parent) = path.parent() {
        make_dirs(parent, None).map_err(|e| io_message(&e))?;
    }
    let body = if records.is_empty() { String::new() } else { records.iter().map(js::stringify).collect::<Vec<_>>().join("\n") + "\n" };
    replace_file(path, body.as_bytes(), None).map_err(|e| io_message(&e))
}

/// `{...record, kind: record.kind || kind}`.
fn with_kind(record: &Value, fallback: &str) -> Value {
    let mut map = record.as_object().cloned().unwrap_or_default();
    let kind = match map.get("kind") {
        Some(kind) if bk_base::json::truthy(kind) => kind.clone(),
        _ => Value::String(fallback.to_owned()),
    };
    set_keep_position(&mut map, "kind", kind);
    Value::Object(map)
}

/// A spread then an overwrite: an existing key keeps its place, a new one goes last.
pub fn set_keep_position(map: &mut Map, key: &str, value: Value) {
    map.insert(key.to_owned(), value);
}

/// Every entry of the five bank files, in kind order.
pub fn read_all_bank_entries(dir: &Path) -> Vec<Value> {
    let mut all = Vec::new();
    for kind in BANK_KINDS {
        let Ok(file) = owner_bank_path(dir, kind) else { continue };
        all.extend(read_jsonl_file(&file).iter().map(|record| with_kind(record, kind)));
    }
    all
}

/// Whether a path is inside the data folder, with no link on the way (`isSafeNonSymlinkPath`).
pub fn is_safe_path(ws_dir: &Path, target: &Path, allow_missing: bool) -> bool {
    let Ok(root) = absolute(ws_dir) else { return false };
    if fs::symlink_metadata(&root).is_ok_and(|m| m.file_type().is_symlink()) {
        return false;
    }
    let Ok(root_real) = bk_base::os::realpath(&root) else { return false };
    let Ok(resolved) = absolute(target) else { return false };
    let Some(rel) = relative(&root, &resolved).or_else(|| relative(&root_real, &resolved)) else { return false };
    let mut current = root_real.clone();
    for part in rel.components() {
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => return false,
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return allow_missing,
            Err(_) => return false,
        }
    }
    bk_base::os::realpath(&current).is_ok_and(|real| real.starts_with(&root_real) && real != root_real)
}

/// `path.resolve`: absolute, with `.` and `..` folded.
fn absolute(path: &Path) -> std::io::Result<PathBuf> {
    let base = if path.is_absolute() { PathBuf::new() } else { std::env::current_dir()? };
    let mut out = base;
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    Ok(out)
}

/// The path below a folder, or nothing when it is the folder or outside it.
fn relative(root: &Path, path: &Path) -> Option<PathBuf> {
    let rel = path.strip_prefix(root).ok()?;
    if rel.as_os_str().is_empty() { None } else { Some(rel.to_path_buf()) }
}

/// The sorted names of the entries of a folder.
pub fn list_dir(dir: &Path) -> Vec<fs::DirEntry> {
    let Ok(read) = fs::read_dir(dir) else { return Vec::new() };
    let mut entries: Vec<fs::DirEntry> = read.flatten().collect();
    entries.sort_by_key(|a| a.file_name());
    entries
}

/// The index of people (`memory/@owner/people/index.json`) as a list.
pub fn read_people_index(dir: &Path) -> Vec<Value> {
    let file = owner_people_index_path(dir);
    if !file.exists() || !is_safe_path(dir, &file, false) {
        return Vec::new();
    }
    let Ok(raw) = fs::read_to_string(&file) else { return Vec::new() };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else { return Vec::new() };
    match &parsed {
        Value::Array(list) => list.clone(),
        Value::Object(_) => ["people", "items", "entries"].iter().find_map(|key| parsed.get(*key).and_then(Value::as_array)).cloned().unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// One entry of a named store, with the slug of its file.
#[derive(Clone, Debug)]
pub struct Named {
    pub entry: Value,
    pub slug: String,
}

/// Every entry of the people files, each as `{...record, kind: record.kind || "person", slug}`.
pub fn read_all_people_entries(dir: &Path) -> Vec<Value> {
    let folder = owner_people_dir(dir);
    if !folder.exists() || !is_safe_path(dir, &folder, false) {
        return Vec::new();
    }
    let mut all = Vec::new();
    for entry in list_dir(&folder) {
        let Ok(name) = entry.file_name().into_string() else { continue };
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() || !kind.is_file() || !name.ends_with(".jsonl") || name == "index.jsonl" {
            continue;
        }
        let slug = name[..name.len() - 6].to_owned();
        if !is_person_slug(&slug) {
            continue;
        }
        let full = folder.join(&name);
        if !is_safe_path(dir, &full, false) {
            continue;
        }
        for record in read_jsonl_file(&full) {
            let mut map = record.as_object().cloned().unwrap_or_default();
            if !map.get("kind").is_some_and(bk_base::json::truthy) {
                map.insert("kind".to_owned(), Value::String("person".to_owned()));
            }
            map.insert("slug".to_owned(), Value::String(slug.clone()));
            all.push(Value::Object(map));
        }
    }
    all
}

/// A bot's log entries, as `{...record, day}`, from the days in range.
pub fn read_bot_daily_entries(dir: &Path, bot_id: &str, since: Option<&str>, until: Option<&str>) -> Vec<Value> {
    let Ok(daily) = bot_daily_dir(dir, bot_id) else { return Vec::new() };
    if !daily.exists() {
        return Vec::new();
    }
    let mut names: Vec<String> =
        list_dir(&daily).into_iter().filter_map(|e| e.file_name().into_string().ok()).filter(|name| name.strip_suffix(".jsonl").is_some_and(is_day)).collect();
    names.sort();
    let mut out = Vec::new();
    for name in names {
        let day = &name[..name.len() - 6];
        if since.is_some_and(|since| !since.is_empty() && day < since) || until.is_some_and(|until| !until.is_empty() && day > until) {
            continue;
        }
        for record in read_jsonl_file(&daily.join(&name)) {
            let mut map = record.as_object().cloned().unwrap_or_default();
            map.insert("day".to_owned(), Value::String(day.to_owned()));
            out.push(Value::Object(map));
        }
    }
    out
}

/// The bots that have a folder under `memory/`.
pub fn list_memory_bot_ids(dir: &Path) -> Vec<String> {
    let root = dir.join("memory");
    let mut ids: Vec<String> = list_dir(&root)
        .into_iter()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| name != OWNER_SCOPE && !name.starts_with('.') && is_bot_id(name))
        .collect();
    ids.sort();
    ids
}

/// Every entry of the files of a named store (`people` or `groups`), by file name order. A link on
/// the way, or a folder that leaves the data folder, gives nothing.
pub fn read_all_named_entries(dir: &Path, store: &str) -> Vec<Named> {
    let mem = dir.join("memory");
    let owner = mem.join(OWNER_SCOPE);
    let folder = owner.join(store);
    let is_link = |path: &Path| fs::symlink_metadata(path).map(|m| m.file_type().is_symlink());
    let (Ok(false), Ok(false)) = (is_link(&mem), is_link(&owner)) else { return Vec::new() };
    let Ok(meta) = fs::symlink_metadata(&folder) else { return Vec::new() };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Vec::new();
    }
    let (Ok(root_real), Ok(store_real)) = (bk_base::os::realpath(dir), bk_base::os::realpath(&folder)) else { return Vec::new() };
    if !store_real.starts_with(&root_real) || store_real == root_real {
        return Vec::new();
    }
    let mut out = Vec::new();
    for entry in list_dir(&folder) {
        let Ok(name) = entry.file_name().into_string() else { continue };
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() || !kind.is_file() || !name.ends_with(".jsonl") || name == "index.jsonl" {
            continue;
        }
        let full = folder.join(&name);
        let Ok(file_meta) = fs::symlink_metadata(&full) else { return Vec::new() };
        if file_meta.file_type().is_symlink() || !file_meta.is_file() {
            continue;
        }
        let Ok(real) = bk_base::os::realpath(&full) else { return Vec::new() };
        if !real.starts_with(&store_real) {
            continue;
        }
        let slug = name[..name.len() - 6].to_owned();
        for record in read_jsonl_file(&full) {
            if record.get("id").is_some_and(Value::is_string) {
                out.push(Named { entry: record, slug: slug.clone() });
            }
        }
    }
    out
}
