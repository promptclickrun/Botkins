//! The index of the files bots made and shared, and who may open them. Follows
//! `desktop/desktop/artifacts.mjs`: a row per file a bot showed in a chat, the folders under a
//! shared folder, the files of the owner's computer, lists with cursors, reading by parts, saving a
//! Markdown file in place and thumbnails.
//!
//! The index keeps its rows in memory and writes the changed ones to the `artifact_index` table when
//! `flush` is called, which is when the state is not held (the store must not be asked while it is).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use bk_base::os::{self, MetadataExt as _};
use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse, uuid};
use bk_core::Workspace;
use bk_pages::Pages;
use bk_state::{Chat, Docs, State};
use bk_team::roles::{has_action, project_allowed, role_of_member};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};

use crate::artifact_files::{Details, absolute_file_path, chunk, file_details, name_kind, thumbnail};
use crate::fsx;
use crate::pattern;

/// How many entries a page holds.
const PAGE_SIZE: usize = 50;
/// The most a Markdown file may take.
pub const MAX_MARKDOWN_BYTES: usize = 2 * 1024 * 1024;
/// Files that tell a bot who it is. They have their own save and revision rules.
const PROFILE_FILES: &[&str] = &["AGENTS.md", "USER.md", "IDENTITY.md", "PERSONALITY.md", "TOOLS.md", "PROACTIVE_PREFERENCES.md"];

pattern!(MARKDOWN_NAME, r"(?i)\.(?:md|markdown|mdown|mdx|mkd|mkdn|mkdown|mdwn)$");
pattern!(PAGE_NAME, r"(?i)\.(?:html?|xhtml)$");

/// A page sent longer ago than this is history being read again, not a new version.
const NEW_VERSION_MS: i64 = 24 * 60 * 60 * 1000;

/// Whether the file is shown as a page (desktop/src/shared/htmlFile.ts `isHtmlFile`).
pub fn is_page(info: &Details) -> bool {
    !info.is_folder() && (info.mime == "text/html" || info.mime == "application/xhtml+xml" || PAGE_NAME.is_match(&info.name))
}

fn unavailable() -> Error {
    Error::new("This artifact is unavailable.")
}

/// A value as the text a cursor or a child id carries.
pub fn as_key(value: &Value) -> String {
    URL_SAFE_NO_PAD.encode(js::stringify(value))
}

/// The value a key holds, or nothing when it is no key.
pub fn from_key(token: &str) -> Option<Value> {
    let bytes = URL_SAFE_NO_PAD.decode(token.trim_end_matches('=')).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Whether a bot answers in the chat.
pub fn belongs(chat: &Chat, bot: &str) -> bool {
    chat.bot_id == bot || chat.bot_ids.as_ref().is_some_and(|bots| bots.iter().any(|id| id == bot))
}

fn is_media(item: &Value) -> bool {
    ["image", "video", "audio"].contains(&item.text("kind").unwrap_or(""))
}

/// `a` before `b` when it is newer, then by id. The ids are lower-case hex with dashes, which sort the
/// same by bytes as under the locale.
fn by_time(a: (f64, &str), b: (f64, &str)) -> std::cmp::Ordering {
    (b.0 - a.0).partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.1.cmp(b.1))
}

fn time_of(row: &Value) -> f64 {
    row.number("time").unwrap_or(0.0)
}

/// Whether `path` is below `base`.
pub fn beneath(base: &Path, path: &Path) -> bool {
    path.strip_prefix(base).is_ok_and(|rest| !rest.as_os_str().is_empty())
}

fn relative(base: &Path, path: &Path) -> String {
    path.strip_prefix(base).map(|rest| rest.to_string_lossy().into_owned()).unwrap_or_default()
}

/// A path with the steps `.` and doubled slashes taken out, as `path.join` gives it.
fn join(base: &Path, rest: &str) -> PathBuf {
    let mut out = base.to_path_buf();
    for part in rest.split(std::path::is_separator).filter(|part| !part.is_empty() && *part != ".") {
        out.push(part);
    }
    out
}

// ── the order of a folder's names ───────────────────────────────────────────────────────────────

/// How a character sorts under the root collation for ASCII: space and punctuation, then digits, then letters.
fn weight(c: char) -> (u8, u32) {
    const PUNCTUATION: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    if c.is_ascii_digit() {
        (2, c as u32)
    } else if c.is_alphabetic() {
        (3, c as u32)
    } else if let Some(at) = PUNCTUATION.find(c) {
        (1, at as u32)
    } else {
        (0, c as u32)
    }
}

/// A name with its accents and case taken off.
fn base_letters(name: &str) -> Vec<char> {
    use unicode_normalization::UnicodeNormalization as _;
    name.nfd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).flat_map(char::to_lowercase).collect()
}

/// Natural order, case and accents aside: `a2` before `a10`. An approximation of `Intl.Collator` with
/// numeric collation and base sensitivity, exact for ASCII names.
fn collate(a: &str, b: &str) -> std::cmp::Ordering {
    let (a, b) = (base_letters(a), base_letters(b));
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        if a[i].is_ascii_digit() && b[j].is_ascii_digit() {
            let (si, sj) = (i, j);
            while i < a.len() && a[i].is_ascii_digit() {
                i += 1;
            }
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            let (x, y): (String, String) = (a[si..i].iter().collect(), b[sj..j].iter().collect());
            let (x, y) = (x.trim_start_matches('0'), y.trim_start_matches('0'));
            let order = x.len().cmp(&y.len()).then_with(|| x.cmp(y));
            if order.is_ne() {
                return order;
            }
        } else {
            let order = weight(a[i]).cmp(&weight(b[j]));
            if order.is_ne() {
                return order;
            }
            i += 1;
            j += 1;
        }
    }
    (a.len() - i).cmp(&(b.len() - j))
}

/// A name of a folder's page: its kind ("folder" or "file") and name.
#[derive(Clone, Debug)]
struct Name {
    kind: &'static str,
    name: String,
}

/// Folders first, then names in natural order, then by code units.
pub fn by_folder_then_name(a: &(&str, &str), b: &(&str, &str)) -> std::cmp::Ordering {
    let kind = |k: &str| u8::from(k != "folder");
    kind(a.0).cmp(&kind(b.0)).then_with(|| collate(a.1, b.1)).then_with(|| a.1.encode_utf16().cmp(b.1.encode_utf16()))
}

// ── the index ───────────────────────────────────────────────────────────────────────────────────

/// What the index asks of the state while it works.
#[derive(Clone, Copy)]
pub struct Ctx<'a> {
    /// The workspace.
    pub ws: &'a Workspace,
    /// The state, held by the caller.
    pub state: &'a State,
}

impl Ctx<'_> {
    fn chat(&self, id: &str) -> Option<&Chat> {
        self.state.chat(id)
    }
    fn has_bot(&self, id: &str) -> bool {
        self.state.bots().iter().any(|bot| bot.id == id)
    }
}

/// One file found for an id: what the disk says and what the app is shown.
pub type Found = (Details, Value);

/// What `record` takes.
#[derive(Clone, Debug, Default)]
pub struct Record {
    /// The bot whose file it is.
    pub bot_id: String,
    /// The chat it was shown in.
    pub chat_id: Option<String>,
    /// The message that shows it.
    pub message_index: Option<i64>,
    /// "upload", "media", "tool" or "export".
    pub source: String,
    /// When, in milliseconds. Now when not given.
    pub time: Option<i64>,
    /// An address it has on the web.
    pub url: Option<String>,
    /// A title of its own.
    pub title: Option<String>,
}

#[derive(Default)]
struct Inner {
    /// Each row is replaced, never changed under a listing that still holds it.
    rows: Vec<Arc<Value>>,
    by_path: HashMap<String, Vec<usize>>,
    position: HashMap<String, usize>,
    dirty: Vec<String>,
    deleted: Vec<String>,
    replace: bool,
    revision: u64,
    known: Option<Arc<Known>>,
    /// Pages just sent, as (chat, path, when, the chat's removals then), whose content `flush` keeps
    /// as a version.
    sent: Vec<(String, String, i64, u32)>,
    pages: Option<Arc<Pages>>,
}

/// Which ids are in the index, without a look at the disk.
#[derive(Debug, Default)]
pub struct Known(HashSet<String>);

impl Known {
    /// Whether the id names something in the index. A child id counts when its folder does.
    pub fn has(&self, id: &Value) -> bool {
        id.as_str().is_some_and(|id| self.has_id(id))
    }

    /// `has` for an id already held as text.
    pub fn has_id(&self, id: &str) -> bool {
        match id.strip_prefix("child:") {
            None => self.0.contains(id),
            Some(key) => from_key(key).and_then(|key| key.get(0).and_then(Value::as_str).map(|base| self.0.contains(base))).unwrap_or(false),
        }
    }
}

/// The index of artifacts.
pub struct Artifacts {
    inner: Mutex<Inner>,
    indexed: bool,
    /// The versions, screens and pictures of the pages among these files.
    pages: Arc<Pages>,
}

impl Inner {
    fn reindex(&mut self) {
        self.by_path.clear();
        self.position.clear();
        for at in 0..self.rows.len() {
            self.index_row(at);
        }
    }

    fn index_row(&mut self, at: usize) {
        let row = &self.rows[at];
        self.position.insert(row.text("id").unwrap_or("").to_owned(), at);
        if let Some(path) = row.text("path") {
            self.by_path.entry(path.to_owned()).or_default().push(at);
        }
    }

    fn row_by_id(&self, id: &str) -> Option<&Arc<Value>> {
        self.position.get(id).and_then(|at| self.rows.get(*at))
    }

    fn rows_at(&self, path: &str) -> Vec<&Value> {
        self.by_path.get(path).into_iter().flatten().map(|at| &*self.rows[*at]).collect()
    }

    fn save(&mut self, id: &str) {
        self.known = None;
        if !self.dirty.iter().any(|dirty| dirty == id) {
            self.dirty.push(id.to_owned());
        }
        self.revision += 1;
    }

    fn pages(&self) -> Option<&Pages> {
        self.pages.as_deref()
    }

    fn describe(pages: Option<&Pages>, cx: &Ctx, row: &Value, info: &Details) -> Value {
        let mut out = row.as_object().cloned().unwrap_or_default();
        out.remove("identity");
        if let Some(chat) = row.filled("chatId").and_then(|id| cx.chat(id))
            && let Some(title) = &chat.title
        {
            out.insert("chatTitle".into(), json!(title));
        }
        for (key, value) in info.public() {
            out.insert(key, value);
        }
        if let Some(title) = row.filled("title") {
            out.insert("name".into(), json!(title));
        }
        if let Some(url) = row.filled("url") {
            out.insert("url".into(), json!(url));
        }
        if let Some(pages) = pages
            && let Some(chat) = row.filled("chatId")
            && is_page(info)
        {
            let versions = pages.versions.latest(chat, &info.path);
            if versions > 0 {
                out.insert("pageVersions".into(), json!(versions));
            }
        }
        Value::Object(out)
    }

    fn root(pages: Option<&Pages>, cx: &Ctx, row: &Value) -> Option<Found> {
        if !cx.has_bot(row.text("botId")?) || row.filled("chatId").is_some_and(|chat| cx.chat(chat).is_none()) {
            return None;
        }
        let info = file_details(row.text("path")?)?;
        if Some(info.path.as_str()) != row.text("path") {
            return None;
        }
        if Some(info.identity.as_str()) != row.text("identity") {
            // An editor often replaces a document with a temporary file on save. A new directory or a
            // hard link to another file needs provenance of its own.
            if row.filled("kind").is_none() || row.text("kind") == Some("folder") || info.is_folder() || info.links != 1 {
                return None;
            }
        }
        let artifact = Self::describe(pages, cx, row, &info);
        Some((info, artifact))
    }

    /// Takes out the rows whose file a listing found gone. A row written to since it was looked at
    /// stays, and is given back to be looked at again.
    fn prune(&mut self, looked_at: &[&Arc<Value>]) -> Vec<Arc<Value>> {
        let mut gone: HashSet<String> = HashSet::new();
        let mut written = Vec::new();
        for row in looked_at {
            let id = row.text("id").unwrap_or("");
            match self.row_by_id(id) {
                Some(held) if Arc::ptr_eq(held, row) => {
                    gone.insert(id.to_owned());
                }
                Some(held) => written.push(held.clone()),
                None => {}
            }
        }
        if !gone.is_empty() {
            self.rows.retain(|row| !gone.contains(row.text("id").unwrap_or("")));
            self.dirty.retain(|dirty| !gone.contains(dirty));
            self.deleted.extend(gone);
            self.reindex();
            self.known = None;
            self.revision += 1;
        }
        written
    }

    fn child(&self, cx: &Ctx, row: &Value, path: &Path) -> Option<Found> {
        let root = Self::root(self.pages(), cx, row)?;
        let base = PathBuf::from(row.text("path")?);
        if !root.0.is_folder() || !beneath(&base, path) {
            return None;
        }
        let info = file_details(&path.to_string_lossy())?;
        // A link in any directory of the path cannot extend a shared folder.
        if Path::new(&info.path) != path {
            return None;
        }
        let mut artifact = Self::describe(self.pages(), cx, row, &info);
        artifact.put("id", json!(format!("child:{}", as_key(&json!([row.text("id"), relative(&base, path)])))));
        Some((info, artifact))
    }

    fn entry(&self, cx: &Ctx, id: &str, allowed: &dyn Fn(&Value) -> bool, chat_id: Option<&str>) -> Option<Found> {
        if js::len(id) > 4096 {
            return None;
        }
        if let Some(key) = id.strip_prefix("child:") {
            let key = from_key(key)?;
            let parts = key.as_array()?;
            let row = self.row_by_id(parts.first()?.as_str()?)?;
            let child = parts.get(1)?.as_str()?;
            if !allowed(row) || child.starts_with('/') || child.split(['\\', '/']).any(|part| part == "..") {
                return None;
            }
            return self.child(cx, row, &join(Path::new(row.text("path")?), child));
        }
        let priority = |a: &Value, b: &Value| {
            let mine = |row: &Value| chat_id.is_some_and(|chat| row.text("chatId") == Some(chat));
            let first = if chat_id.is_some() { u8::from(mine(b)).cmp(&u8::from(mine(a))) } else { std::cmp::Ordering::Equal };
            first.then_with(|| by_time((time_of(a), a.text("id").unwrap_or("")), (time_of(b), b.text("id").unwrap_or(""))))
        };
        let path = absolute_file_path(id);
        let path_text = path.as_ref().map(|path| path.to_string_lossy().into_owned());
        let mut exact: Vec<&Value> = path_text.as_deref().map(|path| self.rows_at(path)).unwrap_or_default();
        if let Some(named) = self.row_by_id(id)
            && named.text("path") != path_text.as_deref()
        {
            exact.push(named);
        }
        exact.sort_by(|a, b| priority(a, b));
        for row in exact {
            if !allowed(row) {
                continue;
            }
            if let Some(found) = Self::root(self.pages(), cx, row) {
                return Some(found);
            }
        }
        let (path, path_text) = (path?, path_text?);
        let canonical = file_details(&path_text)?.path;
        // A system alias may name an indexed root, but cannot extend a shared folder.
        if canonical != path_text {
            let mut rows = self.rows_at(&canonical);
            if chat_id.is_some() {
                rows.sort_by(|a, b| priority(a, b));
            }
            return rows.into_iter().find(|row| allowed(row)).and_then(|row| Self::root(self.pages(), cx, row));
        }
        // Shares that nest were visited in index order for open, in chat order for resolve.
        let mut parents: Vec<&Value> = Vec::new();
        let mut at = path.as_path();
        while let Some(parent) = at.parent() {
            at = parent;
            parents.extend(self.rows_at(&at.to_string_lossy()));
        }
        if chat_id.is_some() {
            parents.sort_by(|a, b| priority(a, b));
        } else {
            parents.sort_by_key(|row| self.position.get(row.text("id").unwrap_or("")).copied().unwrap_or(usize::MAX));
        }
        parents.into_iter().filter(|row| allowed(row)).find_map(|row| self.child(cx, row, &path))
    }

    fn direct_artifact(cx: &Ctx, info: &Details, chat: Option<&Chat>, bot: Option<&str>) -> Value {
        let resolved = bot
            .map(str::to_owned)
            .or_else(|| chat.map(|chat| chat.bot_id.clone()))
            .or_else(|| cx.state.bots().first().map(|bot| bot.id.clone()))
            .unwrap_or_default();
        let mut out = Map::new();
        out.insert("id".into(), json!(info.path));
        out.insert("botId".into(), json!(resolved));
        if let Some(chat) = chat {
            out.insert("chatId".into(), json!(chat.id));
            if let Some(title) = &chat.title {
                out.insert("chatTitle".into(), json!(title));
            }
        }
        out.insert("source".into(), json!("tool"));
        out.insert("time".into(), json!(info.mtime));
        for (key, value) in info.public() {
            out.insert(key, value);
        }
        Value::Object(out)
    }

    fn direct(&self, cx: &Ctx, raw: &str, chat: Option<&Chat>, bot: Option<&str>) -> Option<Found> {
        let info = file_details(&absolute_file_path(raw)?.to_string_lossy())?;
        let artifact = Self::direct_artifact(cx, &info, chat, bot);
        Some((info, artifact))
    }
}

/// Which chats a member's files may come from, asked once for each chat.
pub struct MemberAccess<'a> {
    cx: Ctx<'a>,
    member: &'a str,
    checked: Mutex<HashMap<String, bool>>,
}

impl MemberAccess<'_> {
    /// Whether the member is one of the chat's people.
    pub fn in_chat(&self, chat: &str) -> bool {
        if chat.is_empty() {
            return false;
        }
        *self.checked.lock().entry(chat.to_owned()).or_insert_with(|| self.cx.ws.people(self.cx.state).in_chat(chat, self.member))
    }
}

impl Artifacts {
    /// Opens the index: the rows of its table, or of the file an earlier version kept.
    pub fn new(ws: &Workspace) -> Result<Self> {
        let dir = ws.dir().to_path_buf();
        let (rows, indexed, replace) = ws.store().with(|conn| {
            let migrated = conn.query_row("SELECT 1 FROM sqlite_master WHERE type='table' AND name='artifact_index'", [], |_| Ok(())).is_ok();
            if migrated {
                let mut statement = conn.prepare("SELECT data FROM artifact_index ORDER BY rowid")?;
                let rows = statement
                    .query_map([], |row| row.get::<_, String>(0))?
                    .filter_map(|data| serde_json::from_str::<Value>(&data.ok()?).ok())
                    .collect::<Vec<_>>();
                return Ok((rows, true, false));
            }
            let old = std::fs::read_to_string(dir.join("artifacts.json")).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
            Ok(match old {
                Some(Value::Array(rows)) => (rows, true, true),
                // Flushing the first successful scan must also persist an empty index.
                // Its presence is how the next start knows the history was checked.
                _ => (Vec::new(), false, true),
            })
        })?;
        let pages = Arc::new(Pages::new(ws.dir()));
        let mut inner = Inner { rows: rows.into_iter().map(Arc::new).collect(), replace, pages: Some(pages.clone()), ..Inner::default() };
        inner.reindex();
        Ok(Self { inner: Mutex::new(inner), indexed, pages })
    }

    /// What the pages among these files have besides their row.
    pub fn pages(&self) -> &Arc<Pages> {
        &self.pages
    }

    /// Whether the workspace had an index before this start.
    pub fn was_indexed(&self) -> bool {
        self.indexed
    }

    /// How many times the index has changed. The apps look again when it moves.
    pub fn revision(&self) -> u64 {
        self.inner.lock().revision
    }

    /// Writes the rows that changed. Call it when the state isn't held.
    pub fn flush(&self, ws: &Workspace) {
        let sent = std::mem::take(&mut self.inner.lock().sent);
        let mut kept = false;
        for (chat, path, time, removals) in sent {
            kept |= self.pages.versions.keep_asked(&chat, &path, time, removals);
        }
        if kept {
            self.inner.lock().revision += 1;
            ws.mark("artifacts");
        }
        let (dirty, deleted, replace) = {
            let mut inner = self.inner.lock();
            if !inner.replace && inner.dirty.is_empty() && inner.deleted.is_empty() {
                return;
            }
            let dirty: Vec<(String, String)> = if inner.replace {
                inner.rows.iter().map(|row| (row.text("id").unwrap_or("").to_owned(), js::stringify(row))).collect()
            } else {
                inner.dirty.iter().filter_map(|id| inner.row_by_id(id).map(|row| (id.clone(), js::stringify(row)))).collect()
            };
            let (deleted, replace) = (std::mem::take(&mut inner.deleted), inner.replace);
            inner.dirty.clear();
            inner.replace = false;
            (dirty, deleted, replace)
        };
        let written = ws.store().with(|conn| {
            let tx = conn.transaction()?;
            tx.execute_batch("CREATE TABLE IF NOT EXISTS artifact_index (id TEXT PRIMARY KEY, data TEXT NOT NULL)")?;
            if replace {
                tx.execute("DELETE FROM artifact_index", [])?;
            } else {
                for id in &deleted {
                    tx.execute("DELETE FROM artifact_index WHERE id=?1", [id])?;
                }
            }
            for (id, data) in &dirty {
                tx.execute("INSERT INTO artifact_index(id,data) VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET data=excluded.data", [id, data])?;
            }
            tx.commit()
        });
        if let Err(error) = written {
            tracing::error!("could not save the artifact index: {error}");
            let mut inner = self.inner.lock();
            inner.replace = true;
        }
    }

    /// Keeps the file for the index: a row for this bot, chat and message, made or brought up to date.
    pub fn record(&self, cx: &Ctx, path: &str, record: &Record) -> Option<Value> {
        let info = file_details(path)?;
        if !cx.has_bot(&record.bot_id) {
            return None;
        }
        let chat_id = record.chat_id.as_deref().filter(|id| !id.is_empty());
        if let Some(id) = chat_id
            && !cx.chat(id).is_some_and(|chat| belongs(chat, &record.bot_id))
        {
            return None;
        }
        let time = record.time.unwrap_or_else(now_ms);
        let mut inner = self.inner.lock();
        let found = inner
            .rows_at(&info.path)
            .into_iter()
            .find(|row| {
                row.text("botId") == Some(&record.bot_id)
                    && row.filled("chatId") == chat_id
                    && row.text("source") == Some(&record.source)
                    && row.whole("messageIndex") == record.message_index
            })
            .and_then(|row| row.text("id").map(str::to_owned));
        if let Some(id) = &found {
            let row = inner.row_by_id(id)?;
            let same = row.text("identity") == Some(&info.identity)
                && row.text("version") == info.version.as_deref()
                && row.whole("time") == Some(time)
                && row.filled("url") == record.url.as_deref().filter(|url| !url.is_empty())
                && row.filled("title") == record.title.as_deref().filter(|title| !title.is_empty());
            if same {
                // A listing that found the file missing a moment ago must not drop this row.
                let at = *inner.position.get(id)?;
                Arc::make_mut(&mut inner.rows[at]);
                return Some(Inner::describe(inner.pages(), cx, &inner.rows[at], &info));
            }
        }
        let (id, fresh) = match found {
            Some(id) => (id, false),
            None => {
                let id = uuid();
                let mut row = Map::new();
                row.insert("id".into(), json!(id));
                row.insert("botId".into(), json!(record.bot_id));
                if let Some(chat) = chat_id {
                    row.insert("chatId".into(), json!(chat));
                }
                if let Some(index) = record.message_index {
                    row.insert("messageIndex".into(), json!(index));
                }
                row.insert("source".into(), json!(record.source));
                inner.rows.push(Arc::new(Value::Object(row)));
                (id, true)
            }
        };
        let at = if fresh { inner.rows.len() - 1 } else { *inner.position.get(&id)? };
        let row = Arc::make_mut(&mut inner.rows[at]).as_object_mut()?;
        for (key, value) in info.public() {
            row.insert(key, value);
        }
        if let Some(title) = record.title.as_deref().filter(|title| !title.is_empty()) {
            row.insert("title".into(), json!(title));
        }
        if let Some(url) = record.url.as_deref().filter(|url| !url.is_empty()) {
            row.insert("url".into(), json!(url));
        }
        row.insert("identity".into(), json!(info.identity));
        row.insert("time".into(), json!(time));
        if fresh {
            inner.index_row(at);
        }
        inner.save(&id);
        if let Some(chat) = chat_id
            && record.source == "media"
            && is_page(&info)
            && now_ms() - time < NEW_VERSION_MS
        {
            // Asked now, with the chat there: it may go before `flush` gets to the save.
            inner.sent.push((chat.to_owned(), info.path.clone(), time, self.pages.versions.removals(chat)));
        }
        let row = inner.rows[at].clone();
        Some(Inner::describe(inner.pages(), cx, &row, &info))
    }

    /// Rows that tell a file this bot's own, by file: whether this bot has a row for the same file.
    pub fn has_row_for(&self, path: &str, bot: &str, identity: &str) -> bool {
        let inner = self.inner.lock();
        inner.rows_at(path).iter().any(|row| row.text("botId") == Some(bot) && row.text("identity") == Some(identity))
    }

    /// Is this canonical path recorded in this chat? Look only at the rows for this file.
    pub fn recorded_in(&self, path: &str, chat: &str) -> bool {
        self.inner.lock().rows_at(path).into_iter().any(|row| row.text("chatId") == Some(chat))
    }

    /// The ids of the rows of this chat that came in one of these ways, oldest row first. No file is read.
    pub fn ids_of_chat(&self, chat: &str, sources: &[&str]) -> Vec<String> {
        let inner = self.inner.lock();
        let wanted = |row: &&Arc<Value>| row.text("chatId") == Some(chat) && row.text("source").is_some_and(|source| sources.contains(&source));
        inner.rows.iter().filter(wanted).filter_map(|row| row.text("id").map(str::to_owned)).collect()
    }

    /// The ids of the rows kept at exactly this path, oldest row first. A look at the path index: no file is read.
    pub fn ids_at(&self, path: &str) -> Vec<String> {
        self.inner.lock().rows_at(path).into_iter().filter_map(|row| row.text("id").map(str::to_owned)).collect()
    }

    /// Looks for an artifact by id or by path.
    pub fn entry(&self, cx: &Ctx, id: &str, allowed: &dyn Fn(&Value) -> bool, chat_id: Option<&str>) -> Option<Found> {
        self.inner.lock().entry(cx, id, allowed, chat_id)
    }

    /// Any readable file of this computer by absolute path. Only for the owner.
    pub fn direct(&self, cx: &Ctx, raw: &str, chat: Option<&Chat>, bot: Option<&str>) -> Option<Found> {
        self.inner.lock().direct(cx, raw, chat, bot)
    }

    /// The test for whether an id names something in the index, cached until the index changes.
    pub fn known(&self) -> Arc<Known> {
        let mut inner = self.inner.lock();
        if let Some(known) = &inner.known {
            return known.clone();
        }
        let known = Arc::new(Known(inner.rows.iter().filter_map(|row| row.text("id").map(str::to_owned)).collect()));
        inner.known = Some(known.clone());
        known
    }

    /// The access of a member to the chats files come from.
    pub fn member_access<'a>(&self, cx: Ctx<'a>, member: &'a str) -> MemberAccess<'a> {
        MemberAccess { cx, member, checked: Mutex::new(HashMap::new()) }
    }

    /// An indexed file, or for the owner any readable file by path. A member's access is limited to their chats.
    pub fn open(&self, cx: &Ctx, id: &str, member: Option<&str>) -> Option<Found> {
        let inner = self.inner.lock();
        let Some(member) = member.filter(|member| !member.is_empty()) else {
            return inner.entry(cx, id, &|_| true, None).or_else(|| inner.direct(cx, id, None, None));
        };
        let team = cx.ws.team();
        let role = role_of_member(&team, member);
        let shared = role.is_some_and(|role| has_action(role.at("perms"), "projects", "files"))
            && cx
                .state
                .docs(Docs::Projects)
                .iter()
                .any(|project| project_allowed(role, Some(project.at("id"))) && project.list("artifacts").iter().any(|item| item.as_str() == Some(id)));
        if shared {
            return inner.entry(cx, id, &|_| true, None);
        }
        let access = self.member_access(*cx, member);
        inner.entry(cx, id, &|row| access.in_chat(row.text("chatId").unwrap_or("")), None)
    }

    /// One part of an artifact. A Markdown file the person can't edit here says so in `markdownReadOnly`.
    pub fn read(&self, cx: &Ctx, id: &str, options: Option<&Value>, member: Option<&str>) -> Result<Value> {
        let Some(entry) = self.open(cx, id, member) else { return Err(unavailable()) };
        // A bot checks its pages at the owner's screens, not at a guest's.
        if let Some(screen) = options.and_then(|options| options.get("screen")).filter(|_| member.is_none_or(str::is_empty)) {
            self.pages.screens.note(screen);
        }
        if let Some(options) = options.filter(|options| options.truthy("versions") || options.has("at")) {
            return self.version(cx, &entry, options, member);
        }
        let mut result = chunk(&entry.0, &entry.1, options)?;
        if result.whole("offset") == Some(0)
            && MARKDOWN_NAME.is_match(&entry.0.name)
            && (member.is_some_and(|member| !member.is_empty()) || !self.editable_markdown(cx, &entry))
        {
            result.put("markdownReadOnly", true);
        }
        Ok(result)
    }

    /// A page's saved versions, or a part of one. They are its chat's: a member who sees the file only
    /// because a project shares it sees the file as it is, and no older ones.
    fn version(&self, cx: &Ctx, (info, artifact): &Found, options: &Value, member: Option<&str>) -> Result<Value> {
        let chat = artifact
            .text("chatId")
            .filter(|chat| is_page(info) && member.filter(|member| !member.is_empty()).is_none_or(|member| self.member_access(*cx, member).in_chat(chat)));
        if options.truthy("versions") {
            let versions: Vec<Value> = chat
                .map(|chat| self.pages.versions.list(chat, &info.path))
                .unwrap_or_default()
                .iter()
                .map(|kept| json!({"version": kept.version, "time": kept.time, "size": kept.size}))
                .collect();
            return Ok(json!({"artifact": artifact, "versions": versions, "data": "", "encoding": "base64", "offset": 0, "nextOffset": null}));
        }
        let gone = || Error::new("That version isn't kept anymore.");
        let version = options.whole("at").and_then(|at| u32::try_from(at).ok()).ok_or_else(gone)?;
        let file = chat.and_then(|chat| self.pages.versions.file(chat, &info.path, version)).ok_or_else(gone)?;
        let saved = file_details(&file.to_string_lossy()).ok_or_else(gone)?;
        chunk(&saved, artifact, Some(options))
    }

    /// Whether a Markdown file may be saved in place here.
    pub fn editable_markdown(&self, cx: &Ctx, (info, artifact): &Found) -> bool {
        if info.is_folder()
            || !MARKDOWN_NAME.is_match(&info.name)
            || artifact.filled("url").is_some()
            || info.links != 1
            || info.mode & 0o222 == 0
            || info.mode & 0o7000 != 0
        {
            return false;
        }
        if let Some(me) = os::uid()
            && os::lstat(&info.path).map(|meta| meta.uid()).ok() != Some(me)
        {
            return false;
        }
        // Managed documents (approved plans, bot instructions) have their own save and revision rules.
        let Ok(home) = os::realpath(cx.ws.dir()) else { return false };
        let path = Path::new(&info.path);
        if !beneath(&home, path) {
            return true;
        }
        let relative = relative(&home, path);
        let parts: Vec<&str> = relative.split(std::path::is_separator).collect();
        if parts[0] == "link" && parts.get(1) == Some(&"uploads") {
            return true;
        }
        if !["files", "uploads", "channel-attachments"].contains(&parts[0]) {
            return false;
        }
        !(parts[0] == "files" && parts.len() == 3 && PROFILE_FILES.iter().any(|file| file.to_uppercase() == info.name.to_uppercase()))
    }

    /// Saves a Markdown file in place, only if it is still the version the person edited.
    pub fn save_markdown(&self, cx: &Ctx, id: &str, options: Option<&Value>) -> Result<Value> {
        let Some(entry) = self.open(cx, id, None) else { return Err(unavailable()) };
        if !self.editable_markdown(cx, &entry) {
            refuse!("This file is read-only here. Download a copy instead.");
        }
        let info = &entry.0;
        let Some(markdown) = options.and_then(|options| options.text("markdown")).filter(|markdown| !markdown.contains('\0')) else {
            refuse!("Choose a Markdown document.")
        };
        if info.size.unwrap_or(0) as usize > MAX_MARKDOWN_BYTES || markdown.len() > MAX_MARKDOWN_BYTES {
            refuse!("Markdown files must fit in 2 MB.");
        }
        let changed = || Error::new("The file changed. Download your edits before reopening it.");
        let version = options.and_then(|options| options.filled("version"));
        if version.is_none() || info.version.as_deref() != version {
            return Err(changed());
        }
        if !os::writable(&info.path) {
            return Err(Error::system(format!("EACCES: permission denied, access '{}'", info.path)));
        }
        replace_markdown(info, markdown, &changed)?;
        let Some(saved) = file_details(&info.path).and_then(|saved| saved.version) else { return Err(unavailable()) };
        self.inner.lock().revision += 1;
        cx.ws.mark("artifacts");
        Ok(json!({"version": saved}))
    }

    /// A thumbnail of an artifact, or null.
    pub async fn thumbnail(&self, ws: &Arc<Workspace>, id: &str, options: Option<&Value>, member: Option<&str>) -> Result<Value> {
        let entry = {
            let state = ws.read();
            self.open(&Ctx { ws, state: &state }, id, member)
        };
        let Some((info, _)) = entry else { return Ok(Value::Null) };
        if is_page(&info) {
            return Ok(self.picture(&info, options.map(|options| options.at("screen")), member.is_none_or(str::is_empty)).await);
        }
        let size = options.map(|options| options.at("size")).filter(|size| !size.is_null()).cloned().unwrap_or(json!(160));
        thumbnail(&info, &size, &*ws.host).await
    }

    /// The picture on a page's card, at the asking screen's width: `{ data, mime }`, or null where there
    /// is no WebKit yet or the page can't be drawn.
    async fn picture(&self, info: &Details, screen: Option<&Value>, owner: bool) -> Value {
        if let Some(screen) = screen.filter(|_| owner) {
            self.pages.screens.note(screen);
        }
        let width = screen.and_then(|screen| screen.whole("width")).and_then(|width| u32::try_from(width).ok()).unwrap_or(393);
        let path = info.path.clone();
        let version = info.version.clone().unwrap_or_default();
        let drawn = self.pages.picture(&info.path, &version, width, || crate::frames::page_document(Path::new(&path))).await;
        match drawn {
            Ok(Some(picture)) => json!({"data": STANDARD.encode(picture), "mime": "image/jpeg"}),
            Ok(None) => Value::Null,
            Err(error) => {
                tracing::warn!("Couldn't draw a page's picture: {error}");
                Value::Null
            }
        }
    }

    /// The artifacts for paths a chat shows.
    pub fn resolve(&self, cx: &Ctx, query: &Value, member: Option<&str>) -> Result<Value> {
        let chat_id = query.text("chatId").unwrap_or("");
        let paths = query.list("paths");
        let Some(chat) = cx.chat(chat_id).filter(|_| query.at("paths").is_array() && !paths.is_empty() && paths.len() <= 20) else {
            refuse!("Choose a chat and up to 20 paths.")
        };
        let member = member.filter(|member| !member.is_empty());
        let access = member.map(|member| self.member_access(*cx, member));
        if access.as_ref().is_some_and(|access| !access.in_chat(chat_id)) {
            return Err(unavailable());
        }
        let allowed = |row: &Value| {
            belongs(chat, row.text("botId").unwrap_or("")) && access.as_ref().is_none_or(|access| access.in_chat(row.text("chatId").unwrap_or("")))
        };
        let owner_chat = member.is_none() && chat.created_by.as_deref().is_none_or(|by| by.is_empty() || by == "owner");
        let inner = self.inner.lock();
        let items = paths
            .iter()
            .map(|path| {
                let Some(path) = path.as_str() else { return Value::Null };
                if let Some(found) = inner.entry(cx, path, &allowed, Some(chat_id)) {
                    return found.1;
                }
                if owner_chat { inner.direct(cx, path, Some(chat), None).map_or(Value::Null, |found| found.1) } else { Value::Null }
            })
            .collect::<Vec<_>>();
        Ok(json!({"items": items}))
    }

    /// A file that a phone asked to export is kept by what it holds, and indexed as the bot's.
    pub fn exported(&self, cx: &Ctx, file: &Value, bot: Option<&str>) -> Result<()> {
        let Some(bot) = bot.map(str::to_owned).or_else(|| cx.state.bots().first().map(|bot| bot.id.clone())) else { return Ok(()) };
        let bytes: Vec<u8> = match file.text("text") {
            Some(text) => text.as_bytes().to_vec(),
            None => base64::engine::general_purpose::STANDARD.decode(file.text("base64").unwrap_or("")).unwrap_or_default(),
        };
        let digest = Sha256::digest(&bytes).iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        let home = file_details(&cx.ws.dir().to_string_lossy()).ok_or_else(unavailable)?;
        let base = Path::new(&home.path).join("artifact-exports");
        fsx::private_dir(&base)?;
        if file_details(&base.to_string_lossy()).map(|info| info.path) != Some(base.to_string_lossy().into_owned()) {
            return Err(unavailable());
        }
        let folder = base.join(&digest);
        fsx::private_dir(&folder)?;
        if file_details(&folder.to_string_lossy()).map(|info| info.path) != Some(folder.to_string_lossy().into_owned()) {
            return Err(unavailable());
        }
        let path = folder.join(safe_name(file.text("name").unwrap_or("")));
        match std::fs::OpenOptions::new().write(true).create_new(true).mode_private().open(&path) {
            Ok(mut handle) => {
                use std::io::Write as _;
                handle.write_all(&bytes).map_err(Error::from)?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let previous = file_details(&path.to_string_lossy());
                let same = previous.is_some_and(|info| Path::new(&info.path) == path && info.size == Some(bytes.len() as u64))
                    && std::fs::read(&path).is_ok_and(|held| held == bytes);
                if !same {
                    refuse!("The saved export changed.");
                }
            }
            Err(error) => return Err(error.into()),
        }
        self.record(cx, &path.to_string_lossy(), &Record { bot_id: bot, source: "export".into(), ..Record::default() });
        cx.ws.mark("artifacts");
        Ok(())
    }
}

trait PrivateMode {
    fn mode_private(&mut self) -> &mut Self;
}

impl PrivateMode for std::fs::OpenOptions {
    fn mode_private(&mut self) -> &mut Self {
        os::OpenOptionsExt::mode(self, 0o600)
    }
}

/// A file name another computer or a person sends, safe as the last part of a path here.
pub fn safe_name(value: &str) -> String {
    use unicode_normalization::UnicodeNormalization as _;
    const NAME_MAX: usize = 120;
    let normal: String = value.nfc().collect();
    let last = normal.replace('\\', "/").rsplit('/').next().unwrap_or("").to_owned();
    let cleaned: String = last
        .chars()
        .filter(|c| !matches!(c, '\0'..='\u{1f}' | '\u{7f}'))
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') { '_' } else { c })
        .collect();
    let trimmed = js::trim(&cleaned).trim_start_matches('.').trim_end_matches(['.', ' ']).to_owned();
    let lower = trimmed.to_lowercase();
    let stem = lower.split('.').next().unwrap_or("");
    let reserved = matches!(stem, "con" | "prn" | "aux" | "nul")
        || ((stem.starts_with("com") || stem.starts_with("lpt")) && stem.len() == 4 && stem.as_bytes()[3].is_ascii_digit());
    let mut name = if reserved { format!("_{trimmed}") } else { trimmed };
    if js::len(&name) > NAME_MAX {
        let dot = name.rfind('.');
        let extension = dot.filter(|at| *at > 0 && js::len(&name[*at..]) <= 20).map(|at| name[at..].to_owned()).unwrap_or_default();
        name = format!("{}{extension}", js::head(&name, NAME_MAX - js::len(&extension)));
    }
    if name.is_empty() { "file".into() } else { name }
}

/// Gives the written copy the owner, the mode and the attributes of the file it will replace, and
/// the new text again where the copying brought the old one along.
#[cfg(unix)]
fn take_attributes(path: &Path, temp: &Path, markdown: &str) -> Result<()> {
    use std::{io::Write as _, process::Command};
    let linux = cfg!(target_os = "linux");
    let mut cp = Command::new("/bin/cp");
    if linux {
        cp.args(["--attributes-only", "--preserve=mode,ownership", "--"]);
    } else {
        cp.arg("-p");
    }
    let status = cp
        .arg(path)
        .arg(temp)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(Error::from)?;
    if !status.success() {
        return Err(Error::system(format!("Command failed: /bin/cp {}", path.display())));
    }
    if !linux {
        // BSD cp -p brought the old content along with the attributes.
        let mut file = std::fs::OpenOptions::new().write(true).truncate(true).open(temp).map_err(Error::from)?;
        file.write_all(markdown.as_bytes()).map_err(Error::from)?;
        file.sync_all().map_err(Error::from)?;
    }
    Ok(())
}

/// Windows copies a file's attributes with it (`CopyFileW`), so the new text is written after.
#[cfg(windows)]
fn take_attributes(path: &Path, temp: &Path, markdown: &str) -> Result<()> {
    use std::io::Write as _;
    std::fs::copy(path, temp).map_err(Error::from)?;
    let mut file = std::fs::OpenOptions::new().write(true).truncate(true).open(temp).map_err(Error::from)?;
    file.write_all(markdown.as_bytes()).map_err(Error::from)?;
    file.sync_all().map_err(Error::from)
}

/// Replaces a Markdown file with the same owner, mode and attributes, only if nothing changed meanwhile.
fn replace_markdown(info: &Details, markdown: &str, changed: &dyn Fn() -> Error) -> Result<()> {
    use bk_base::os::OpenOptionsExt as _;
    use std::io::Write as _;
    let original = os::lstat(&info.path).map_err(Error::from)?;
    if os::uid().is_some_and(|me| original.uid() != me) {
        refuse!("You don't own this file. Download a copy instead.");
    }
    let path = Path::new(&info.path);
    let temp = PathBuf::from(format!("{}.{}.{}.tmp", info.path, std::process::id(), uuid()));
    let work = || -> Result<()> {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temp).map_err(Error::from)?;
        file.write_all(markdown.as_bytes()).map_err(Error::from)?;
        file.sync_all().map_err(Error::from)?;
        drop(file);
        take_attributes(path, &temp, markdown)?;
        let copy = os::lstat(&temp).map_err(Error::from)?;
        if copy.uid() != original.uid() || copy.gid() != original.gid() || copy.mode() != original.mode() || copy.nlink() != 1 {
            refuse!("Can't preserve this file's permissions. Download a copy instead.");
        }
        let latest = file_details(&info.path);
        let latest_ctime = os::lstat(path).map(|meta| (meta.ctime(), meta.ctime_nsec())).ok();
        let same = latest
            .is_some_and(|latest| latest.identity == info.identity && latest.path == info.path && latest.version == info.version && latest.links == 1)
            && latest_ctime == Some((original.ctime(), original.ctime_nsec()));
        if !same {
            return Err(changed());
        }
        os::rename(&temp, path).map_err(Error::from)
    };
    let done = work();
    if done.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    done
}

/// Lists the artifacts of a bot (and a chat), or one folder of them.
impl Artifacts {
    /// The page of artifacts that the query asks for.
    ///
    /// Files are looked at with neither the state nor the index held: a large collection takes a
    /// while, and whoever changes the state may be recording a file. The caller must not hold the state.
    pub fn list(&self, ws: &Workspace, query: &Value) -> Result<Value> {
        let kind = query.get("kind");
        let valid_kind = kind.is_none_or(|kind| ["files", "media"].contains(&kind.as_str().unwrap_or("")));
        let Some(bot) = query.text("botId").filter(|_| valid_kind) else { refuse!("Choose a bot and a valid filter.") };
        let chat_id = query.filled("chatId");
        let kind = kind.and_then(Value::as_str).filter(|kind| !kind.is_empty());
        let allowed = |row: &Value| row.text("botId") == Some(bot) && chat_id.is_none_or(|chat| row.text("chatId") == Some(chat));
        if let Some(folder) = query.filled("folder") {
            return self.folder_page(ws, bot, chat_id, kind, folder, query.filled("cursor"), &allowed);
        }
        let items = self.present(ws, &allowed);
        let scope = json!([bot, chat_id.unwrap_or(""), kind.unwrap_or(""), ""]);
        let mut after: Option<(f64, String)> = None;
        if let Some(cursor) = query.filled("cursor") {
            let parsed = from_key(cursor).and_then(|key| {
                let parts = key.as_array()?;
                (parts.first()? == &scope).then_some(())?;
                Some((parts.get(1)?.as_f64()?, parts.get(2)?.as_str()?.to_owned()))
            });
            let Some(parsed) = parsed else { refuse!("Invalid artifact cursor.") };
            after = Some(parsed);
        }
        let key = |item: &Value| (time_of(item), item.text("id").unwrap_or("").to_owned());
        let mut sorted: Vec<Value> = items
            .into_iter()
            .filter(|item| kind.is_none_or(|kind| is_media(item) == (kind == "media")))
            .filter(|item| after.as_ref().is_none_or(|(time, id)| by_time((time_of(item), item.text("id").unwrap_or("")), (*time, id)).is_gt()))
            .collect();
        sorted.sort_by(|a, b| by_time((key(a).0, key(a).1.as_str()), (key(b).0, key(b).1.as_str())));
        let next = (sorted.len() > PAGE_SIZE).then(|| {
            let last = &sorted[PAGE_SIZE - 1];
            as_key(&json!([scope, last.at("time"), last.at("id")]))
        });
        sorted.truncate(PAGE_SIZE);
        Ok(json!({"items": sorted, "nextCursor": next}))
    }

    /// The rows that [`Inner::entry`] can come to for `id`, in their order, as an index of their own:
    /// a lookup looks at files, and does so with this index free. It knows no pages, so what turns out
    /// to be a page has none of its versions read.
    fn near(&self, id: &str) -> Inner {
        // A child id names the row of its shared folder.
        let named = match id.strip_prefix("child:") {
            Some(key) => from_key(key).and_then(|key| key.get(0)?.as_str().map(str::to_owned)),
            None => Some(id.to_owned()),
        };
        let path = absolute_file_path(id);
        let real = path.as_ref().and_then(|path| file_details(&path.to_string_lossy()));
        let mut near = Inner::default();
        {
            let inner = self.inner.lock();
            let at = |path: &Path| inner.by_path.get(path.to_string_lossy().as_ref()).into_iter().flatten().copied();
            let mut places: BTreeSet<usize> = named.and_then(|id| inner.position.get(&id).copied()).into_iter().collect();
            places.extend(path.iter().flat_map(|path| path.ancestors()).flat_map(at));
            places.extend(real.iter().flat_map(|real| at(Path::new(&real.path))));
            near.rows = places.into_iter().map(|place| inner.rows[place].clone()).collect();
        }
        near.reindex();
        near
    }

    /// The files of the rows asked for that are still there. The rows of the others leave the index.
    fn present(&self, ws: &Workspace, allowed: &dyn Fn(&Value) -> bool) -> Vec<Value> {
        // The rows before the state: what a row names existed when it was recorded, so what a later
        // state lacks has been deleted.
        let rows: Vec<Arc<Value>> = self.inner.lock().rows.iter().filter(|row| allowed(row)).cloned().collect();
        let state = ws.snapshot();
        let cx = Ctx { ws, state: &state };
        let mut items = Vec::new();
        let mut gone = Vec::new();
        for row in &rows {
            match Inner::root(Some(&self.pages), &cx, row) {
                Some(found) => items.push(found.1),
                None => gone.push(row),
            }
        }
        if !gone.is_empty() {
            let written = self.inner.lock().prune(&gone);
            items.extend(written.iter().filter_map(|row| Inner::root(Some(&self.pages), &cx, row)).map(|found| found.1));
        }
        items
    }

    #[allow(clippy::too_many_arguments)]
    fn folder_page(
        &self,
        ws: &Workspace,
        bot: &str,
        chat_id: Option<&str>,
        kind: Option<&str>,
        folder: &str,
        cursor: Option<&str>,
        allowed: &dyn Fn(&Value) -> bool,
    ) -> Result<Value> {
        let scope = json!([bot, chat_id.unwrap_or(""), kind.unwrap_or(""), folder]);
        let mut after: Option<Name> = None;
        if let Some(cursor) = cursor {
            let parsed = from_key(cursor).and_then(|key| {
                let parts = key.as_array().filter(|parts| parts.len() == 3)?;
                (parts[0] == scope).then_some(())?;
                let kind = match parts[1].as_str()? {
                    "folder" => "folder",
                    "file" => "file",
                    _ => return None,
                };
                let name = parts[2].as_str().filter(|name| !name.is_empty())?;
                Some(Name { kind, name: name.to_owned() })
            });
            let Some(parsed) = parsed else { refuse!("Invalid artifact cursor.") };
            after = Some(parsed);
        }
        // The rows before the state, as in `present`.
        let near = self.near(folder);
        let state = ws.snapshot();
        let cx = &Ctx { ws, state: &state };
        let chat = chat_id.and_then(|id| cx.chat(id));
        enum Parent {
            Row(Arc<Value>),
            Direct,
        }
        let (base, parent) = match near.entry(cx, folder, allowed, None) {
            Some((info, artifact)) if info.is_folder() => {
                let id = artifact.text("id").unwrap_or("");
                let row_id = match id.strip_prefix("child:") {
                    Some(key) => from_key(key).and_then(|key| key.get(0).and_then(Value::as_str).map(str::to_owned)).unwrap_or_default(),
                    None => id.to_owned(),
                };
                let row = near.row_by_id(&row_id).cloned();
                // The shared folder itself is checked once for the whole page, not for each entry.
                let root = row.as_ref().and_then(|row| Inner::root(near.pages(), cx, row));
                match (row, root) {
                    (Some(row), Some(root)) if root.0.is_folder() => (PathBuf::from(&info.path), Parent::Row(row)),
                    _ => return Err(unavailable()),
                }
            }
            _ => match near.direct(cx, folder, chat, Some(bot)) {
                Some((info, _)) if info.is_folder() => (PathBuf::from(info.path), Parent::Direct),
                _ => return Err(unavailable()),
            },
        };
        let mut names: Vec<Name> = Vec::new();
        for entry in std::fs::read_dir(&base).map_err(Error::from)?.flatten() {
            let Ok(kind_of) = entry.file_type() else { continue };
            if !kind_of.is_file() && !kind_of.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let shown = name_kind(&name, kind_of.is_dir());
            if let Some(kind) = kind
                && (["image", "video", "audio"].contains(&shown.kind) != (kind == "media"))
            {
                continue;
            }
            names.push(Name { kind: if shown.kind == "folder" { "folder" } else { "file" }, name });
        }
        names.sort_by(|a, b| by_folder_then_name(&(a.kind, &a.name), &(b.kind, &b.name)));
        let from =
            after.as_ref().map_or(0, |after| names.partition_point(|row| by_folder_then_name(&(row.kind, &row.name), &(after.kind, &after.name)).is_le()));
        let page = &names[from..names.len().min(from + PAGE_SIZE)];
        let mut items = Vec::new();
        for Name { name, .. } in page {
            let path = base.join(name);
            let Some(info) = file_details(&path.to_string_lossy()) else { continue };
            if Path::new(&info.path) != path {
                continue;
            }
            items.push(match &parent {
                Parent::Row(row) => {
                    let mut item = Inner::describe(Some(&self.pages), cx, row, &info);
                    let rel = relative(Path::new(row.text("path").unwrap_or("")), Path::new(&info.path));
                    item.put("id", json!(format!("child:{}", as_key(&json!([row.text("id"), rel])))));
                    item
                }
                Parent::Direct => Inner::direct_artifact(cx, &info, chat, Some(bot)),
            });
        }
        let remaining = names.len().saturating_sub(from + page.len());
        let next = page.last().filter(|_| remaining > 0).map(|last| as_key(&json!([scope, last.kind, last.name])));
        Ok(json!({"items": items, "nextCursor": next, "remaining": remaining}))
    }
}
