//! Where upkeep may write: paths that stay inside the data folder and cross no symbolic link, and
//! what each place in the data folder is (`classifyTarget` of `upkeep-staging.mjs`).

use std::{
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::SystemTime,
};

use bk_base::{Error, Result, Value, json};
use bk_memory::{
    guard::{caps, is_bot_id},
    memory::MEMORY_MAX,
};
use regex::Regex;
use sha2::{Digest, Sha256};

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|error| panic!("pattern {pattern}: {error}"))
}

static MEMORY_MD: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/MEMORY\.md$"));
static DAILY: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/daily/[0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl$"));
static BANK: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/@owner/bank/(world|experience|opinion|rule|reflection)\.jsonl$"));
static PERSON: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/@owner/people/([a-z0-9][a-z0-9-]{0,79})\.jsonl$"));
static GROUP: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/@owner/groups/([a-z0-9][a-z0-9-]{0,79})\.jsonl$"));
static PEOPLE_INDEX_MD: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/derived/people-index\.md$"));
static DOMAINS_MD: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/derived/domains\.md$"));
static DOMAIN_MD: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/derived/domains/([a-z][a-z0-9-]{0,31})\.md$"));
static DREAM: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/dreams/[0-9]{4}-[0-9]{2}-[0-9]{2}\.md$"));
static SYNTHESIS: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/alignment/SYNTHESIS\.md$"));
static ALIGNMENT_STATE: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/alignment/state\.json$"));
static LESSON: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/alignment/lessons/([a-z]+)\.json$"));
static REPAIRS: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/alignment/repairs\.jsonl$"));
static VOICE: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/derived/voice-context\.md$"));
static GOAL: LazyLock<Regex> =
    LazyLock::new(|| re(r"^goals/([0-9A-Za-z_-]{1,80})/(GOAL\.md|progress\.jsonl|study\.json|briefs/[0-9]{4}-[0-9]{2}-[0-9]{2}\.md)$"));
static GOAL_NOTES: LazyLock<Regex> =
    LazyLock::new(|| re(r"^goals/([0-9A-Za-z_-]{1,80})/notes/([a-zA-Z0-9][a-zA-Z0-9._-]{0,120}(?:/[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}){0,3})$"));
static PROFILE: LazyLock<Regex> =
    LazyLock::new(|| re(r"^files/([0-9A-Za-z_-]{1,80})/(AGENTS\.md|USER\.md|TOOLS\.md|PROACTIVE_PREFERENCES\.md|IDENTITY\.md|PERSONALITY\.md)$"));
static TRACES: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/traces\.jsonl$"));
static FEED_TASTE: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/feed-taste\.md$"));
static GOAL_LEADS: LazyLock<Regex> = LazyLock::new(|| re(r"^memory/([0-9A-Za-z_-]{1,80})/goal-leads\.jsonl$"));
static PASS_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9][a-z0-9-]{0,63}$"));
static SAFE_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$"));

/// The owner's scope folder name.
pub use bk_memory::guard::OWNER_SCOPE;

/// Whether the text is a pass id (`^[a-z0-9][a-z0-9-]{0,63}$`).
pub fn is_pass_id(id: &str) -> bool {
    PASS_ID.is_match(id)
}

/// Whether the text is a safe id for a folder name.
pub fn is_safe_id(id: &str) -> bool {
    SAFE_ID.is_match(id) && !id.contains("..")
}

/// A pass id that is valid.
pub fn assert_pass_id(pass_id: &Value) -> Result<&str> {
    match pass_id.as_str() {
        Some(id) if is_pass_id(id) => Ok(id),
        _ => Err(Error::new("Invalid upkeep passId.")),
    }
}

/// A safe id: a value that is a text of a safe shape, else "Invalid upkeep <label>.".
pub fn assert_safe_id<'a>(id: &'a Value, label: &str) -> Result<&'a str> {
    match id.as_str() {
        Some(id) if is_safe_id(id) => Ok(id),
        _ => Err(Error::new(format!("Invalid upkeep {label}."))),
    }
}

/// The owner scope or a bot's id.
pub fn assert_valid_scope(scope: &Value) -> Result<&str> {
    match scope.as_str() {
        Some(OWNER_SCOPE) => Ok(OWNER_SCOPE),
        Some(id) if is_bot_id(id) => Ok(id),
        _ => Err(Error::new("Invalid upkeep scope.")),
    }
}

/// Whether the text is the owner scope or a bot id.
pub fn is_valid_scope(scope: &str) -> bool {
    scope == OWNER_SCOPE || is_bot_id(scope)
}

// ── Lexical paths, as `node:path` has them ──────────────────────────────────────────────────────

pub use bk_base::os::resolve;

/// `path.relative(from, to)` of two absolute, resolved paths.
pub fn relative(from: &Path, to: &Path) -> String {
    let from: Vec<_> = from.components().collect();
    let to: Vec<_> = to.components().collect();
    let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let mut parts: Vec<String> = from[common..].iter().map(|_| "..".to_owned()).collect();
    parts.extend(to[common..].iter().map(|part| part.as_os_str().to_string_lossy().into_owned()));
    parts.join("/")
}

/// `path.normalize(text)` on a relative Unix path: duplicate slashes, `.` and `..` folded; a trailing slash is kept.
pub fn normalize(text: &str) -> String {
    if text.is_empty() {
        return ".".into();
    }
    let absolute = text.starts_with('/');
    let trailing = text.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in text.split('/') {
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

fn exists(path: &Path) -> bool {
    path.exists()
}

fn escapes(rel: &str) -> bool {
    rel.starts_with("..") || Path::new(rel).is_absolute()
}

/// Makes sure `target` stays strictly inside `root` with no symbolic link above or at it. A link above `root` itself
/// (`/tmp` → `/private/tmp`) is resolved; one at `root` or below it is refused.
pub fn assert_no_symlinks(root: &Path, target: &Path) -> Result<PathBuf> {
    let abs_root = resolve(Path::new("/"), root);
    if exists(&abs_root) {
        let meta = fs::symlink_metadata(&abs_root)?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(Error::new("Data root cannot be a symbolic link."));
        }
    }
    let real_root = if exists(&abs_root) { bk_base::os::realpath(&abs_root)? } else { abs_root.clone() };
    let abs_target = resolve(&abs_root, target);
    let mut rel = relative(&abs_root, &abs_target);
    if escapes(&rel) {
        rel = relative(&real_root, &abs_target);
        if escapes(&rel) {
            return Err(Error::new("Path escapes the data folder."));
        }
    }
    let segments: Vec<&str> = rel.split('/').filter(|part| !part.is_empty()).collect();
    let mut current = real_root.clone();
    let mut deepest = real_root.clone();
    for (index, segment) in segments.iter().enumerate() {
        if *segment == "." || *segment == ".." || segment.contains('\0') {
            return Err(Error::new("Invalid path segment."));
        }
        current.push(segment);
        let meta = match fs::symlink_metadata(&current) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(error) => return Err(error.into()),
        };
        if meta.file_type().is_symlink() {
            return Err(Error::new("Symbolic link refused inside data folder."));
        }
        if index < segments.len() - 1 && !meta.is_dir() {
            return Err(Error::new("Non-directory ancestor refused inside data folder."));
        }
        deepest = current.clone();
    }
    if exists(&deepest) {
        let real = bk_base::os::realpath(&deepest)?;
        if real != real_root && !real.starts_with(&real_root) {
            return Err(Error::new("Resolved path escapes the data folder."));
        }
    }
    Ok(segments.iter().fold(real_root, |path, segment| path.join(segment)))
}

/// Where a data-relative path really is, and its clean form.
pub struct DataPath {
    pub clean: String,
    pub full: PathBuf,
}

/// Checks that a data-relative path is clean, stays inside the data folder and crosses no symbolic link.
pub fn resolve_data_path(dir: &Path, rel_path: &Value) -> Result<DataPath> {
    let rel_path = match rel_path.as_str() {
        Some(text) if !text.is_empty() && !text.contains('\0') && !text.contains('\\') => text,
        _ => return Err(Error::new("Invalid target path.")),
    };
    if rel_path.starts_with('/') || rel_path.starts_with("..") {
        return Err(Error::new("Target path must be relative to the data folder."));
    }
    let clean = normalize(rel_path);
    if clean.starts_with("..") || clean.starts_with('/') || clean.split('/').any(|part| part == "..") {
        return Err(Error::new("Target path traversal refused."));
    }
    let root = resolve(Path::new("/"), dir);
    let full = resolve(&root, Path::new(&clean));
    let rel = relative(&root, &full);
    if rel.is_empty() || rel.starts_with("..") || rel.starts_with('/') {
        return Err(Error::new("Target path escapes the data folder."));
    }
    Ok(DataPath { clean, full: assert_no_symlinks(dir, &full)? })
}

// ── Safe file work ──────────────────────────────────────────────────────────────────────────────

/// Creates a folder inside the data folder, with its parents.
pub fn safe_mkdir(dir: &Path, path: &Path) -> Result<PathBuf> {
    let safe = assert_no_symlinks(dir, path)?;
    fs::create_dir_all(&safe)?;
    assert_no_symlinks(dir, &safe)
}

pub use bk_credentials::atomic::write_atomic;

/// Writes a file inside the data folder, making its folder first.
pub fn safe_write(dir: &Path, path: &Path, data: &[u8]) -> Result<PathBuf> {
    slow();
    let safe = assert_no_symlinks(dir, path)?;
    if let Some(parent) = safe.parent() {
        safe_mkdir(dir, parent)?;
    }
    write_atomic(&safe, data)?;
    Ok(safe)
}

/// Removes a file or folder inside the data folder. Never the data folder itself.
pub fn safe_rm(dir: &Path, path: &Path) -> Result<()> {
    let safe = assert_no_symlinks(dir, path)?;
    if safe == bk_base::os::realpath(resolve(Path::new("/"), dir))? {
        return Err(Error::new("Refusing to delete data root."));
    }
    match fs::symlink_metadata(&safe) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(&safe)?,
        Ok(_) => fs::remove_file(&safe)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

/// Moves a file or folder inside the data folder.
pub fn safe_rename(dir: &Path, from: &Path, to: &Path) -> Result<()> {
    let safe_from = assert_no_symlinks(dir, from)?;
    let safe_to = assert_no_symlinks(dir, to)?;
    if let Some(parent) = safe_to.parent() {
        safe_mkdir(dir, parent)?;
    }
    fs::rename(safe_from, safe_to)?;
    Ok(())
}

/// How a regular file is on disk. When it is the same again, nobody wrote the file in between.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stamp {
    bytes: u64,
    written: Option<SystemTime>,
    /// A file that is replaced has another number, also when its size and its time are the same.
    number: u64,
}

impl Stamp {
    /// None when there is no regular file at the path.
    pub fn of(path: &Path) -> Option<Self> {
        let meta = fs::symlink_metadata(path).ok().filter(fs::Metadata::is_file)?;
        #[cfg(unix)]
        let number = std::os::unix::fs::MetadataExt::ino(&meta);
        #[cfg(not(unix))]
        let number = 0;
        Some(Self { bytes: meta.len(), written: meta.modified().ok(), number })
    }
}

#[cfg(debug_assertions)]
thread_local! {
    static SLOW: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Notes work that takes as long as a file is large or a disk is busy. The tests ask with [`slow_while_held`] how much of it
/// there was while everyone waited for the state.
pub(super) fn slow() {
    #[cfg(debug_assertions)]
    if bk_state::Store::is_held() {
        SLOW.set(SLOW.get() + 1);
    }
}

/// How often this thread synced a file, or read a whole store or ledger, while it had the state. Counted in debug builds.
#[cfg(debug_assertions)]
pub fn slow_while_held() -> usize {
    SLOW.get()
}

/// The bytes of a regular file, or nothing when there is none or it can't be read. With `dir` the path is checked first.
pub fn read_bytes(path: &Path, dir: Option<&Path>) -> Option<Vec<u8>> {
    let safe = match dir {
        Some(dir) => assert_no_symlinks(dir, path).ok()?,
        None => path.to_path_buf(),
    };
    if !fs::symlink_metadata(&safe).ok()?.is_file() {
        return None;
    }
    fs::read(&safe).ok()
}

/// SHA-256 of bytes, in hex.
pub fn sha256(data: &[u8]) -> String {
    bk_memory::guard::hex(&Sha256::digest(data))
}

/// The idempotency key of a pass: SHA-256 of pass, scopes, bot and window (§7.4). `window` is the text JavaScript's
/// `String(window)` gives.
pub fn make_run_id(pass_id: &str, scopes: &[&str], bot_id: Option<&str>, window: &str) -> String {
    let mut scopes: Vec<&str> = scopes.to_vec();
    scopes.sort_unstable();
    scopes.dedup();
    sha256(format!("{pass_id}|{}|{}|{window}", scopes.join(","), bot_id.unwrap_or("")).as_bytes())
}

/// `prm_<time in base 36>_<8 random hex>`.
pub fn make_promote_id(now: i64) -> String {
    let mut digits = Vec::new();
    let mut rest = u64::try_from(now.max(0)).unwrap_or(0);
    if rest == 0 {
        digits.push(b'0');
    }
    while rest > 0 {
        digits.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(rest % 36) as usize]);
        rest /= 36;
    }
    digits.reverse();
    format!("prm_{}_{}", String::from_utf8_lossy(&digits), &bk_base::uuid()[..8])
}

// ── Where things are ────────────────────────────────────────────────────────────────────────────

/// `<data>/upkeep/staging`.
pub fn staging_root(dir: &Path) -> Result<PathBuf> {
    assert_no_symlinks(dir, &dir.join("upkeep").join("staging"))
}

/// `<data>/upkeep/staging/quarantine`.
pub fn quarantine_root(dir: &Path) -> Result<PathBuf> {
    assert_no_symlinks(dir, &dir.join("upkeep").join("staging").join("quarantine"))
}

/// `<data>/memory/<scope>/upkeep.jsonl`, or the rotated `upkeep.1.jsonl`.
pub fn ledger_file(dir: &Path, scope: &str, rotated: bool) -> Result<PathBuf> {
    assert_valid_scope(&Value::from(scope))?;
    assert_no_symlinks(dir, &dir.join("memory").join(scope).join(if rotated { "upkeep.1.jsonl" } else { "upkeep.jsonl" }))
}

/// `<data>/memory/<scope>/.undo/<promote id>`.
pub fn undo_dir(dir: &Path, scope: &str, promote_id: &str) -> Result<PathBuf> {
    assert_valid_scope(&Value::from(scope))?;
    assert_safe_id(&Value::from(promote_id), "promoteId")?;
    assert_no_symlinks(dir, &dir.join("memory").join(scope).join(".undo").join(promote_id))
}

// ── What a place is ─────────────────────────────────────────────────────────────────────────────

/// What the data folder keeps at a path: the store, its caps, and what may be written there.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Class {
    pub store_id: &'static str,
    /// "bot", "owner" or "goals".
    pub scope: &'static str,
    pub bot_id: Option<String>,
    pub is_memory: bool,
    pub is_markdown: bool,
    pub is_jsonl: bool,
    pub is_json: bool,
    pub is_profile: bool,
    pub profile_file: Option<String>,
    pub max_chars: Option<usize>,
    pub max_line_chars: Option<usize>,
    pub max_bytes: Option<usize>,
    pub max_entries: Option<usize>,
    pub max_items: Option<usize>,
    pub max_open: Option<usize>,
    pub prompt_visible: bool,
    pub forbid_sensitive: bool,
    pub allow_tool_source: bool,
    pub bank_kind: Option<String>,
    pub slug: Option<String>,
    pub domain: Option<String>,
    pub slot: Option<String>,
    pub goal_id: Option<String>,
    pub needs_goal_ownership_check: bool,
}

impl Class {
    fn new(store_id: &'static str, scope: &'static str) -> Self {
        Self { store_id, scope, ..Self::default() }
    }

    /// As the JavaScript object, for the golden vectors.
    pub fn to_value(&self) -> Value {
        let mut out = json!({"ok": true, "storeId": self.store_id, "scope": self.scope});
        let fields = out.as_object_mut().expect("an object");
        let mut text = |key: &str, value: &Option<String>| {
            if let Some(value) = value {
                fields.insert(key.into(), value.clone().into());
            }
        };
        text("botId", &self.bot_id);
        text("bankKind", &self.bank_kind);
        text("slug", &self.slug);
        text("domain", &self.domain);
        text("slot", &self.slot);
        text("goalId", &self.goal_id);
        text("profileFile", &self.profile_file);
        if self.scope == "goals" && self.bot_id.is_none() {
            fields.insert("botId".into(), Value::Null);
        }
        for (key, flag) in [
            ("isMemory", self.is_memory),
            ("isMarkdown", self.is_markdown),
            ("isJsonl", self.is_jsonl),
            ("isJson", self.is_json),
            ("isProfile", self.is_profile),
        ] {
            if flag {
                fields.insert(key.into(), true.into());
            }
        }
        for (key, number) in [
            ("maxChars", self.max_chars),
            ("maxLineChars", self.max_line_chars),
            ("maxBytes", self.max_bytes),
            ("maxEntries", self.max_entries),
            ("maxItems", self.max_items),
            ("maxOpen", self.max_open),
        ] {
            if let Some(number) = number {
                fields.insert(key.into(), number.into());
            }
        }
        fields.insert("promptVisible".into(), self.prompt_visible.into());
        fields.insert("forbidSensitive".into(), self.forbid_sensitive.into());
        fields.insert("allowToolSource".into(), self.allow_tool_source.into());
        if self.scope == "goals" {
            fields.insert("needsGoalOwnershipCheck".into(), self.needs_goal_ownership_check.into());
        }
        out
    }
}

/// Which scopes and bot a pass works in.
#[derive(Clone, Copy, Debug, Default)]
pub struct Scopes<'a> {
    pub bot: bool,
    pub owner: bool,
    pub bot_id: Option<&'a str>,
}

impl<'a> Scopes<'a> {
    /// From the manifest's list of scope names.
    pub fn of(names: &[&str], bot_id: Option<&'a str>) -> Self {
        Self { bot: names.contains(&"bot"), owner: names.contains(&"owner"), bot_id }
    }
}

/// Classifies a data-relative path against the storage table (§3.2) and the scope the pass works in.
/// The error is the reason the path is refused.
pub fn classify_target(rel_path: &str, scopes: Scopes) -> std::result::Result<Class, &'static str> {
    if rel_path.is_empty() || rel_path.contains("..") || rel_path.contains('\\') || rel_path.contains('\0') {
        return Err("invalid-path");
    }
    let clean = rel_path.trim_start_matches('/');
    let check_bot = |target: &str| -> std::result::Result<(), &'static str> {
        if !is_bot_id(target) {
            return Err("invalid-bot-id");
        }
        if !scopes.bot {
            return Err("scope-missing-bot");
        }
        if scopes.bot_id.is_some_and(|own| !own.is_empty() && target != own) {
            return Err("wrong-bot-scope");
        }
        Ok(())
    };
    let check_owner = || if scopes.owner { Ok(()) } else { Err("scope-missing-owner") };
    let bot_store = |store: &'static str, bot: &str| -> std::result::Result<Class, &'static str> {
        check_bot(bot)?;
        let mut class = Class::new(store, "bot");
        class.bot_id = Some(bot.to_owned());
        Ok(class)
    };
    let owner_store = |store: &'static str| -> std::result::Result<Class, &'static str> {
        check_owner()?;
        Ok(Class::new(store, "owner"))
    };

    if let Some(m) = MEMORY_MD.captures(clean) {
        let mut c = bot_store("S1", &m[1])?;
        c.is_memory = true;
        c.is_markdown = true;
        c.max_chars = Some(MEMORY_MAX);
        c.max_line_chars = Some(caps::MEMORY_LINE_CHARS);
        c.max_bytes = Some(MEMORY_MAX * 4);
        c.prompt_visible = true;
        c.forbid_sensitive = true;
        return Ok(c);
    }
    if let Some(m) = DAILY.captures(clean) {
        let mut c = bot_store("S2", &m[1])?;
        c.is_jsonl = true;
        c.max_bytes = Some(caps::DAILY_BYTES);
        c.max_entries = Some(caps::DAILY_ENTRIES);
        return Ok(c);
    }
    if let Some(m) = BANK.captures(clean) {
        let mut c = owner_store("S3")?;
        c.bank_kind = Some(m[1].to_owned());
        c.is_jsonl = true;
        c.max_bytes = Some(caps::BANK_BYTES);
        c.max_entries = Some(if &m[1] == "reflection" { caps::BANK_REFLECTION_ENTRIES } else { caps::BANK_ENTRIES });
        return Ok(c);
    }
    if clean == "memory/@owner/people/index.json" {
        let mut c = owner_store("S4-index")?;
        c.is_json = true;
        c.max_bytes = Some(caps::PEOPLE_INDEX_BYTES);
        c.max_items = Some(caps::PEOPLE_COUNT);
        return Ok(c);
    }
    if let Some(m) = PERSON.captures(clean) {
        let mut c = owner_store("S4")?;
        c.slug = Some(m[1].to_owned());
        c.is_jsonl = true;
        c.max_bytes = Some(caps::PERSON_BYTES);
        c.max_entries = Some(caps::PERSON_ENTRIES);
        return Ok(c);
    }
    if clean == "memory/@owner/groups/index.json" {
        let mut c = owner_store("S5-index")?;
        c.is_json = true;
        c.max_bytes = Some(caps::GROUPS_INDEX_BYTES);
        c.max_items = Some(caps::GROUPS_COUNT);
        return Ok(c);
    }
    if let Some(m) = GROUP.captures(clean) {
        let mut c = owner_store("S5")?;
        c.slug = Some(m[1].to_owned());
        c.is_jsonl = true;
        c.max_bytes = Some(caps::GROUP_BYTES);
        c.max_entries = Some(caps::GROUP_ENTRIES);
        return Ok(c);
    }
    if let Some(m) = PEOPLE_INDEX_MD.captures(clean) {
        let mut c = bot_store("S4-derived-index", &m[1])?;
        c.is_markdown = true;
        c.max_bytes = Some(2048);
        c.prompt_visible = true;
        c.forbid_sensitive = true;
        return Ok(c);
    }
    if let Some(m) = DOMAINS_MD.captures(clean) {
        let mut c = bot_store("S6-digest", &m[1])?;
        c.is_markdown = true;
        c.max_bytes = Some(caps::DOMAIN_DIGEST_BYTES);
        c.prompt_visible = true;
        c.forbid_sensitive = true;
        return Ok(c);
    }
    if let Some(m) = DOMAIN_MD.captures(clean) {
        check_bot(&m[1])?;
        if &m[2] == "health" || &m[2] == "finance" {
            return Err("sensitive-domain-forbidden");
        }
        let mut c = bot_store("S6", &m[1])?;
        c.domain = Some(m[2].to_owned());
        c.is_markdown = true;
        c.max_bytes = Some(caps::DOMAIN_VIEW_BYTES);
        c.prompt_visible = true;
        c.forbid_sensitive = true;
        return Ok(c);
    }
    if let Some(m) = DREAM.captures(clean) {
        let mut c = bot_store("S7", &m[1])?;
        c.is_markdown = true;
        c.max_bytes = Some(caps::DREAM_BYTES);
        return Ok(c);
    }
    if let Some(m) = SYNTHESIS.captures(clean) {
        let mut c = bot_store("S8", &m[1])?;
        c.is_markdown = true;
        c.max_bytes = Some(caps::SYNTHESIS_BYTES);
        c.prompt_visible = true;
        c.forbid_sensitive = true;
        return Ok(c);
    }
    if let Some(m) = ALIGNMENT_STATE.captures(clean) {
        let mut c = bot_store("S8-state", &m[1])?;
        c.is_json = true;
        c.max_bytes = Some(caps::ALIGNMENT_STATE_BYTES);
        return Ok(c);
    }
    if let Some(m) = LESSON.captures(clean) {
        let mut c = bot_store("S8-lesson", &m[1])?;
        c.slot = Some(m[2].to_owned());
        c.is_json = true;
        c.max_bytes = Some(1024);
        c.forbid_sensitive = true;
        return Ok(c);
    }
    if let Some(m) = REPAIRS.captures(clean) {
        let mut c = bot_store("S9", &m[1])?;
        c.is_jsonl = true;
        c.max_bytes = Some(caps::REPAIRS_BYTES);
        c.max_open = Some(caps::REPAIRS_OPEN);
        return Ok(c);
    }
    if let Some(m) = VOICE.captures(clean) {
        let mut c = bot_store("S10", &m[1])?;
        c.is_markdown = true;
        c.max_bytes = Some(caps::VOICE_DIGEST_BYTES);
        c.prompt_visible = true;
        c.forbid_sensitive = true;
        return Ok(c);
    }
    if let Some(m) = GOAL.captures(clean) {
        let sub = &m[2];
        if sub == "GOAL.md" {
            let mut c = owner_store("S11-goal")?;
            c.scope = "goals";
            c.goal_id = Some(m[1].to_owned());
            c.is_markdown = true;
            c.max_bytes = Some(caps::GOAL_MD_BYTES);
            return Ok(c);
        }
        let owner_allowed = scopes.owner;
        if !owner_allowed && (!scopes.bot || !scopes.bot_id.is_some_and(is_bot_id)) {
            return Err("scope-missing-bot");
        }
        let mut c = Class::new("", "goals");
        c.goal_id = Some(m[1].to_owned());
        c.needs_goal_ownership_check = !owner_allowed;
        c.bot_id = if owner_allowed { None } else { scopes.bot_id.map(str::to_owned) };
        if sub == "progress.jsonl" {
            c.store_id = "S11-progress";
            c.is_jsonl = true;
            c.max_bytes = Some(caps::GOAL_PROGRESS_BYTES);
            c.max_entries = Some(caps::GOAL_PROGRESS_ENTRIES);
            c.allow_tool_source = true;
        } else if sub == "study.json" {
            c.store_id = "S11-study";
            c.is_json = true;
            c.max_bytes = Some(caps::GOAL_STUDY_BYTES);
        } else {
            c.store_id = "S11-brief";
            c.is_markdown = true;
            c.max_bytes = Some(caps::GOAL_BRIEF_BYTES);
            c.forbid_sensitive = true;
        }
        return Ok(c);
    }
    if let Some(m) = GOAL_NOTES.captures(clean) {
        let owner_allowed = scopes.owner;
        if !owner_allowed && (!scopes.bot || !scopes.bot_id.is_some_and(is_bot_id)) {
            return Err("scope-missing-bot");
        }
        let mut c = Class::new("S11-notes", "goals");
        c.goal_id = Some(m[1].to_owned());
        c.needs_goal_ownership_check = !owner_allowed;
        c.bot_id = if owner_allowed { None } else { scopes.bot_id.map(str::to_owned) };
        c.is_markdown = true;
        c.max_bytes = Some(caps::GOAL_NOTES_BYTES);
        return Ok(c);
    }
    if let Some(m) = PROFILE.captures(clean) {
        if &m[2] == "IDENTITY.md" || &m[2] == "PERSONALITY.md" {
            return Err("identity-readonly");
        }
        let mut c = bot_store("S17", &m[1])?;
        c.is_profile = true;
        c.profile_file = Some(m[2].to_owned());
        c.is_markdown = true;
        c.prompt_visible = true;
        c.forbid_sensitive = true;
        return Ok(c);
    }
    if let Some(m) = TRACES.captures(clean) {
        let mut c = bot_store("S18", &m[1])?;
        c.is_jsonl = true;
        c.max_bytes = Some(caps::TRACES_BYTES);
        c.allow_tool_source = true;
        return Ok(c);
    }
    if clean == "memory/@owner/feed-taste.md" {
        let mut c = owner_store("S19")?;
        c.is_markdown = true;
        c.max_bytes = Some(caps::FEED_TASTE_BYTES);
        c.prompt_visible = true;
        c.forbid_sensitive = true;
        return Ok(c);
    }
    if let Some(m) = FEED_TASTE.captures(clean) {
        let mut c = bot_store("S19", &m[1])?;
        c.is_markdown = true;
        c.max_bytes = Some(caps::FEED_TASTE_BYTES);
        c.prompt_visible = true;
        c.forbid_sensitive = true;
        return Ok(c);
    }
    if let Some(m) = GOAL_LEADS.captures(clean) {
        let mut c = bot_store("S20", &m[1])?;
        c.is_jsonl = true;
        c.max_bytes = Some(caps::GOAL_LEADS_BYTES);
        c.max_entries = Some(caps::GOAL_LEADS_ENTRIES);
        return Ok(c);
    }
    Err("disallowed-target-path")
}
