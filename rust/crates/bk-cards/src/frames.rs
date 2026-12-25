//! HTML frames: the rich pages a bot puts in a panel or a chat card (an "html" block). A frame is one
//! self-contained page plus optional data, drawn in a sandbox that reaches nothing but a small bridge.
//! Follows `desktop/desktop/frames.mjs`.
//!
//! ```text
//! <data>/frames/<id>.html, <id>.json         the page as the bot wrote it, and its data
//! <data>/frames/<id>.db (+ -wal/-shm)        the panel's own SQLite database (16 MiB cap)
//! <data>/frames/<id>.versions/v<n>/ + live   versioned panel builds with paired database snapshots
//! state "frames": [{id, owner, botId, …}]    owner is "panel:<panel id>" or "chat:<chat id>"
//! ```

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use bk_base::json::number;
use bk_base::{Json, JsonMut, Map, Result, Value, js, json, refuse, time::now_ms};
use bk_state::{Docs, State};
use parking_lot::Mutex;

use crate::frame_look::{frame_look, light_vars, look_style, scheme_meta};
use crate::fsx::{is_link, private_dir, write_atomic};
use crate::panel_db::PanelDb;
use crate::pattern;
use crate::unshadow::unshadow;
use crate::view_guard::guarded_page;

/// The longest page.
pub const MAX_FRAME_HTML: usize = 300_000;
/// The most JSON a page's data takes.
pub const MAX_FRAME_DATA: usize = 200_000;
/// The most versions a panel keeps.
pub const MAX_FRAME_VERSIONS: usize = 50;
/// The largest HTML file the window renders as a page (a bigger one shows its source).
pub const MAX_FILE_PAGE: usize = 16 * 1024 * 1024;
/// The most opened panels reported at once.
pub const MAX_PANEL_OPEN_FRAMES: usize = 4;

/// What a frame's page may do: run its own inline code and styles, show inline images. Nothing loads
/// from anywhere.
pub const FRAME_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; sandbox allow-scripts";

/// The bridge that runs inside the frame before the bot's page, kept as the JavaScript the apps serve
/// (the app's earlier name filled in, `__DATA__` and `__LOOK__` left for [`frame_page`]).
const BRIDGE: &str = include_str!("../data/frame-bridge.js");

const ROLLBACK_JOURNAL: &str = "rollback.pending.json";
const ROLLBACK_STAGE: &str = ".rollback-stage";

pattern!(VERSION_ID, r"^v[1-9]\d*$");
pattern!(FRAME_ID, r"^[0-9a-f-]{36}$");
pattern!(BRIDGE_SLOT, r"__(DATA|LOOK)__");
pattern!(HEAD_TAG, r"(?i)<head[^>]*>");
pattern!(HTML_TAG, r"(?i)<html[^>]*>");

/// Whether `id` looks like a frame's id.
pub fn is_frame_id(id: &str) -> bool {
    FRAME_ID.is_match(id)
}

/// `normalizePanelFrameId`: an opened panel's frame id as the window reports it, or none.
pub fn normalize_panel_frame_id(frame_id: &Value) -> Option<String> {
    frame_id.as_str().filter(|id| is_frame_id(id)).map(str::to_owned)
}

/// `normalizePanelFrameIds`: the reported ids, each once, at most [`MAX_PANEL_OPEN_FRAMES`].
pub fn normalize_panel_frame_ids(frame_ids: &Value) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    for item in frame_ids.as_array().map_or(&[][..], Vec::as_slice) {
        let Some(id) = normalize_panel_frame_id(item) else { continue };
        if seen.contains(&id) {
            continue;
        }
        seen.push(id);
        if seen.len() >= MAX_PANEL_OPEN_FRAMES {
            break;
        }
    }
    seen
}

fn base_style() -> String {
    // The Ink theme in light, until the app sends the colors in use; in :where(), so any rule of the
    // page's own wins.
    format!(
        ":root{{{}}}:where(:root){{font:14px/1.5 -apple-system,BlinkMacSystemFont,\"Segoe UI\",system-ui,sans-serif}}:where(html,body){{margin:0}}:where(html[data-fullscreen-space]){{box-sizing:border-box;padding-top:var(--inset-top);scroll-padding-top:var(--inset-top)}}",
        light_vars()
    )
}

/// JSON that is safe inside a `<script>`: no way to end the script or start a comment.
fn inline(value: &Value) -> String {
    js::stringify(value).replace('<', "\\u003c").replace('>', "\\u003e").replace('&', "\\u0026").replace('\u{2028}', "\\u2028").replace('\u{2029}', "\\u2029")
}

/// `framePage`: the page as the frame loads it: the bridge and base styles first, then what the bot
/// wrote.
pub fn frame_page(html: &str, data: &Value) -> String {
    let look = frame_look(html);
    let bridge = BRIDGE_SLOT.replace_all(BRIDGE, |caps: &regex::Captures<'_>| if &caps[1] == "DATA" { inline(data) } else { js::quoted(look.as_str()) });
    let head = format!("<meta charset=\"utf-8\">{}<style>{}{}</style><script>{}</script>", scheme_meta(html), base_style(), look_style(look, None), bridge);
    match HEAD_TAG.find(html).or_else(|| HTML_TAG.find(html)) {
        Some(at) => format!("{}{}{}", &html[..at.end()], head, &html[at.end()..]),
        None => format!("<!doctype html><html><head>{head}</head><body>{html}</body></html>"),
    }
}

/// A page and its data as a bot sent them, checked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FrameFields {
    /// The page.
    pub html: String,
    /// Its data as JSON text ("null" when there is none).
    pub json: String,
}

/// `frameFields`: checks an html block's page and data as a bot sent them.
pub fn frame_fields(html: &Value, data: Option<&Value>) -> Result<FrameFields> {
    let Some(page) = html.as_str().filter(|page| !js::trim(page).is_empty()) else { refuse!("An html block needs its page in `html`.") };
    if js::len(page) > MAX_FRAME_HTML {
        refuse!("Keep an html block under {} characters.", js::grouped(MAX_FRAME_HTML as f64));
    }
    let mut json = "null".to_owned();
    if let Some(data) = data {
        json = js::stringify(data);
        if js::len(&json) > MAX_FRAME_DATA {
            refuse!("Keep an html block's data under {} characters of JSON.", js::grouped(MAX_FRAME_DATA as f64));
        }
    }
    Ok(FrameFields { html: page.to_owned(), json })
}

/// `guardedFramePage`: a raw panel page with the guard, the bridge and the base styles on it.
pub fn guarded_frame_page(html: &str, data: &Value) -> String {
    guarded_page(&frame_page(&unshadow(html), data))
}

/// A page file as `page_check` and a card's picture draw it: what the apps' preview puts around it, with
/// their policy, and a viewport as wide as the box.
pub fn page_document(file: &std::path::Path) -> Result<String> {
    let read = std::fs::metadata(file).ok().filter(|meta| meta.len() <= MAX_FILE_PAGE as u64).and_then(|_| std::fs::read(file).ok());
    let Some(bytes) = read else { refuse!("This page is too large to show, or can't be read.") };
    let policy = FRAME_CSP.trim_end_matches("; sandbox allow-scripts");
    Ok(format!(
        "<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"{policy}\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">{}",
        guarded_frame_page(&String::from_utf8_lossy(&bytes), &Value::Null)
    ))
}

/// HTML files the window shows rendered (an artifact's preview). Each is kept in memory under a frame id
/// of its own while its preview is open, and served like a bot's view: same policy, guard and bridge, no
/// data, and no chat to answer into.
pub struct FilePages {
    limit: usize,
    pages: Mutex<Vec<(String, String)>>,
}

impl Default for FilePages {
    fn default() -> Self {
        Self::new(8)
    }
}

impl FilePages {
    /// Keeps at most `limit` pages; the oldest goes first.
    pub fn new(limit: usize) -> Self {
        Self { limit, pages: Mutex::new(Vec::new()) }
    }

    /// Keeps a page and gives its id.
    pub fn add(&self, html: &Value) -> Result<String> {
        let Some(html) = html.as_str() else { refuse!("Choose an HTML file.") };
        if js::len(html) > MAX_FILE_PAGE {
            refuse!("This page is too large to show here.");
        }
        let mut pages = self.pages.lock();
        while pages.len() >= self.limit.max(1) {
            pages.remove(0);
        }
        let id = bk_base::uuid();
        pages.push((id.clone(), html.to_owned()));
        Ok(id)
    }

    /// Whether the id is one of these.
    pub fn has(&self, id: &str) -> bool {
        self.pages.lock().iter().any(|(known, _)| known == id)
    }

    /// The page as the frame loads it, or none for an id that isn't one of these.
    pub fn page(&self, id: &str) -> Option<String> {
        let html = self.pages.lock().iter().find(|(known, _)| known == id).map(|(_, html)| html.clone())?;
        Some(guarded_frame_page(&html, &Value::Null))
    }

    /// Lets a page go.
    pub fn close(&self, id: &str) {
        self.pages.lock().retain(|(known, _)| known != id);
    }
}

/// Where a rollback is stopped, for tests.
#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Interrupt {
    BeforeCommit,
    AfterDb,
    AfterHtml,
    AfterJson,
}

#[cfg(not(test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Interrupt {}

/// One saved version of a panel.
#[derive(Clone, Debug, PartialEq)]
pub struct VersionEntry {
    /// `v1`, `v2`, …
    pub id: String,
    /// Its number.
    pub version: u64,
    /// When it was saved, in ms.
    pub created_at: f64,
    /// What it was called.
    pub title: Option<String>,
    /// The panel's revision at that time.
    pub revision: Option<i64>,
    /// Whether a snapshot of the database is kept with it.
    pub has_db_snapshot: bool,
    /// How big that is.
    pub db_bytes: Option<u64>,
}

impl VersionEntry {
    /// As listed: `live` is added at the end when given.
    pub fn to_value(&self, live: Option<bool>) -> Value {
        let mut out = Map::new();
        out.insert("id".into(), json!(self.id));
        out.insert("version".into(), json!(self.version));
        out.insert("createdAt".into(), number(self.created_at));
        if let Some(title) = &self.title {
            out.insert("title".into(), json!(title));
        }
        if let Some(revision) = self.revision {
            out.insert("revision".into(), json!(revision));
        }
        out.insert("hasDbSnapshot".into(), json!(self.has_db_snapshot));
        if let Some(bytes) = self.db_bytes {
            out.insert("dbBytes".into(), json!(bytes));
        }
        if let Some(live) = live {
            out.insert("live".into(), json!(live));
        }
        Value::Object(out)
    }
}

/// What a finished rollback left in a frame's record.
struct Recovered {
    restored_db: bool,
    live_version: u64,
    remaining: usize,
}

/// What to keep with a new frame.
#[derive(Clone, Debug, Default)]
pub struct CreateOptions {
    /// Gives the panel a database.
    pub sqlite: bool,
    /// Keeps versions: this one is `v1`.
    pub versioned: bool,
    /// The version's title.
    pub title: Option<String>,
    /// The panel's revision (1 when not given).
    pub revision: Option<i64>,
}

/// What to keep with an update.
#[derive(Clone, Debug, Default)]
pub struct UpdateOptions {
    /// Gives the panel a database, when it has none.
    pub sqlite: bool,
    /// The new version's title.
    pub title: Option<String>,
    /// The new version's revision.
    pub revision: Option<i64>,
    /// The title of the version this replaces, when it was never saved as one.
    pub previous_title: Option<String>,
    /// Its revision.
    pub previous_revision: Option<i64>,
}

/// What a version is written with.
struct VersionWrite<'a> {
    html: &'a str,
    json: &'a str,
    title: Option<&'a str>,
    revision: Option<i64>,
    created_at: i64,
    capture_db: bool,
}

/// What an update did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Updated {
    /// The frame.
    pub id: String,
    /// The new version's number.
    pub version: u64,
    /// `v<version>`.
    pub version_id: String,
    /// Whether the panel has a database.
    pub sqlite: bool,
    /// How many versions are kept.
    pub version_count: usize,
}

impl Updated {
    /// As the JavaScript host answers.
    pub fn to_value(&self) -> Value {
        json!({"id": self.id, "version": self.version, "versionId": self.version_id, "sqlite": self.sqlite, "versionCount": self.version_count})
    }
}

/// What a rollback did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RolledBack {
    /// The version now live.
    pub version: u64,
    /// `v<version>`.
    pub version_id: String,
    /// Whether the database was restored too.
    pub restored_db: bool,
    /// The version's title.
    pub title: Option<String>,
}

impl RolledBack {
    /// As the JavaScript host answers.
    pub fn to_value(&self) -> Value {
        let mut out = json!({"version": self.version, "versionId": self.version_id, "restoredDb": self.restored_db});
        if let Some(title) = &self.title {
            out.put("title", title.as_str());
        }
        out
    }
}

fn version_number(version_id: &str) -> u64 {
    version_id.get(1..).and_then(|digits| digits.parse().ok()).unwrap_or(u64::MAX)
}

fn assert_version_id(version_id: &str) -> Result<u64> {
    if !VERSION_ID.is_match(version_id) {
        refuse!("Invalid panel version id.");
    }
    Ok(version_number(version_id))
}

fn assert_safe_child(root: &Path, child: &Path) -> Result<()> {
    let root_real = bk_base::os::realpath(root)?;
    if !child.exists() {
        refuse!("This panel version no longer exists.");
    }
    if is_link(child) {
        refuse!("Invalid panel version path.");
    }
    let child_real = bk_base::os::realpath(child)?;
    if child_real != root_real && !child_real.starts_with(&root_real) {
        refuse!("Invalid panel version path.");
    }
    Ok(())
}

fn read_json_object(path: &Path) -> Option<Map> {
    if !path.exists() || is_link(path) {
        return None;
    }
    match serde_json::from_str::<Value>(&fs::read_to_string(path).ok()?).ok()? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

/// The frames of a workspace: their records live in the state under `frames`, their files in a folder.
pub struct Frames {
    dir: PathBuf,
    /// The panels' databases.
    pub sqlite: PanelDb,
}

impl Frames {
    /// The frames kept under `<data>/frames`.
    pub fn new(data_dir: &Path) -> Self {
        let dir = data_dir.join("frames");
        Self { sqlite: PanelDb::new(&dir), dir }
    }

    /// The folder the files are in.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The state's frame records, an empty list when there are none.
    pub fn all(state: &State) -> &[Value] {
        state.key("frames").as_array().map_or(&[], Vec::as_slice)
    }

    fn all_mut(state: &mut State) -> &mut Vec<Value> {
        let held = state.key_mut("frames");
        if !held.is_array() {
            *held = Value::Array(Vec::new());
        }
        match held {
            Value::Array(items) => items,
            _ => unreachable!("made an array just above"),
        }
    }

    /// Makes sure the state has its list of frames, and finishes any rollback a crash cut short.
    pub fn start(&self, state: &mut State) {
        if !state.key("frames").is_array() {
            Self::all_mut(state);
        }
        self.recover_all_pending_rollbacks(state);
    }

    /// `recoverAllPendingRollbacks`: finishes or discards every interrupted rollback in the folder.
    pub fn recover_all_pending_rollbacks(&self, state: &mut State) {
        let Ok(entries) = fs::read_dir(&self.dir) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(id) = name.strip_suffix(".versions") else { continue };
            if !entry.file_type().is_ok_and(|kind| kind.is_dir()) || !is_frame_id(id) {
                continue;
            }
            let _ = self.recover_pending_rollback(state, id);
        }
    }

    fn versions_dir(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.versions"))
    }

    /// The path of a frame's file, `ext` being `.html` or `.json`.
    pub fn file(&self, id: &str, ext: &str) -> PathBuf {
        self.dir.join(format!("{id}{ext}"))
    }

    /// The frame's record; the same words as the JavaScript when it is gone.
    pub fn get(state: &State, id: &str) -> Result<Value> {
        if is_frame_id(id)
            && let Some(frame) = Self::all(state).iter().find(|frame| frame.text("id") == Some(id))
        {
            return Ok(frame.clone());
        }
        refuse!("This view no longer exists.")
    }

    fn record_mut<'a>(state: &'a mut State, id: &str) -> Option<&'a mut Value> {
        Self::all_mut(state).iter_mut().find(|frame| frame.text("id") == Some(id))
    }

    /// Whether the frame has a database.
    pub fn has_sqlite(&self, state: &State, id: &str) -> bool {
        Self::get(state, id).is_ok_and(|frame| frame.yes("sqlite") || self.sqlite.exists(id))
    }

    /// The current `live` version id (`v2`), or none.
    pub fn read_live_version_id(&self, id: &str) -> Option<String> {
        let live = self.versions_dir(id).join("live");
        if !live.exists() || is_link(&live) {
            return None;
        }
        let raw = fs::read_to_string(&live).ok()?;
        let raw = js::trim(&raw);
        VERSION_ID.is_match(raw).then(|| raw.to_owned())
    }

    /// The version folders, oldest first.
    fn scan_version_entries(&self, id: &str) -> Result<Vec<VersionEntry>> {
        let root = self.versions_dir(id);
        if !root.exists() || is_link(&root) {
            return Ok(Vec::new());
        }
        let root_real = bk_base::os::realpath(&root)?;
        let mut out = Vec::new();
        for entry in fs::read_dir(&root)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let kind = entry.file_type()?;
            if !VERSION_ID.is_match(&name) || kind.is_symlink() || !kind.is_dir() {
                continue;
            }
            let dir = root.join(&name);
            if !bk_base::os::realpath(&dir)?.starts_with(&root_real) {
                continue;
            }
            let html = dir.join("index.html");
            if !html.exists() || is_link(&html) {
                continue;
            }
            let meta = read_json_object(&dir.join("version.json")).unwrap_or_default();
            let db = dir.join("db.sqlite");
            let has_db_snapshot = db.exists() && !is_link(&db);
            let stated = js::to_number(meta.at("createdAt"));
            let created_at = if stated != 0.0 && !stated.is_nan() { stated } else { mtime_ms(&html) };
            out.push(VersionEntry {
                version: version_number(&name),
                id: name,
                created_at,
                title: meta.filled("title").map(str::to_owned),
                revision: meta.at("revision").as_f64().filter(|n| n.fract() == 0.0).map(|n| n as i64),
                has_db_snapshot,
                db_bytes: has_db_snapshot.then(|| fs::metadata(&db).map_or(0, |m| m.len())),
            });
        }
        out.sort_by_key(|entry| entry.version);
        Ok(out)
    }

    fn write_version_dir(&self, id: &str, number: u64, write: &VersionWrite<'_>) -> Result<Value> {
        let root = self.versions_dir(id);
        private_dir(&root)?;
        let version_id = format!("v{number}");
        let dir = root.join(&version_id);
        private_dir(&dir)?;
        write_atomic(&dir.join("index.html"), write.html.as_bytes())?;
        write_atomic(&dir.join("data.json"), write.json.as_bytes())?;
        let mut has_db_snapshot = false;
        let mut db_bytes = None;
        if write.capture_db && self.sqlite.exists(id) {
            db_bytes = Some(self.sqlite.snapshot_to(id, &dir.join("db.sqlite"))?);
            has_db_snapshot = true;
        }
        let mut meta = Map::new();
        meta.insert("id".into(), json!(version_id));
        meta.insert("version".into(), json!(number));
        meta.insert("createdAt".into(), json!(write.created_at));
        if let Some(title) = write.title.filter(|title| !title.is_empty()) {
            meta.insert("title".into(), json!(title));
        }
        if let Some(revision) = write.revision {
            meta.insert("revision".into(), json!(revision));
        }
        meta.insert("hasDbSnapshot".into(), json!(has_db_snapshot));
        if let Some(bytes) = db_bytes {
            meta.insert("dbBytes".into(), json!(bytes));
        }
        let meta = Value::Object(meta);
        write_atomic(&dir.join("version.json"), js::stringify(&meta).as_bytes())?;
        Ok(meta)
    }

    /// Puts a snapshot of the live database into a version's folder.
    fn capture_db_into_version(&self, id: &str, version_id: &str) -> Result<bool> {
        if !VERSION_ID.is_match(version_id) || !self.sqlite.exists(id) {
            return Ok(false);
        }
        let dir = self.versions_dir(id).join(version_id);
        if !dir.exists() || is_link(&dir) {
            return Ok(false);
        }
        let bytes = self.sqlite.snapshot_to(id, &dir.join("db.sqlite"))?;
        let meta_path = dir.join("version.json");
        let mut meta = read_json_object(&meta_path).unwrap_or_else(|| {
            let mut fresh = Map::new();
            fresh.insert("id".into(), json!(version_id));
            fresh.insert("version".into(), json!(version_number(version_id)));
            fresh.insert("createdAt".into(), json!(now_ms()));
            fresh
        });
        meta.insert("hasDbSnapshot".into(), json!(true));
        meta.insert("dbBytes".into(), json!(bytes));
        write_atomic(&meta_path, js::stringify(&Value::Object(meta)).as_bytes())?;
        Ok(true)
    }

    fn prune_old_versions(&self, id: &str, live_id: &str) -> Result<Vec<VersionEntry>> {
        let entries = self.scan_version_entries(id)?;
        if entries.len() <= MAX_FRAME_VERSIONS {
            return Ok(entries);
        }
        let root = self.versions_dir(id);
        let surplus = entries.len() - MAX_FRAME_VERSIONS;
        for old in entries.iter().filter(|entry| entry.id != live_id).take(surplus) {
            let _ = fs::remove_dir_all(root.join(&old.id));
        }
        self.scan_version_entries(id)
    }

    /// `create`: stores a checked page for an owner and gives the frame's id. A versioned (panel) frame
    /// records `v1` with `live = "v1"`; a SQLite frame gets its database.
    pub fn create(&self, state: &mut State, owner: &str, bot_id: Option<&str>, fields: &FrameFields, options: &CreateOptions) -> Result<String> {
        let now = now_ms();
        let id = bk_base::uuid();
        let mut frame = Map::new();
        frame.insert("id".into(), json!(id));
        frame.insert("owner".into(), json!(owner));
        if let Some(bot) = bot_id {
            frame.insert("botId".into(), json!(bot));
        }
        frame.insert("createdAt".into(), json!(now));
        if options.sqlite {
            frame.insert("sqlite".into(), json!(true));
        }
        if options.versioned {
            frame.insert("liveVersion".into(), json!(1));
            frame.insert("versionCount".into(), json!(1));
        }
        private_dir(&self.dir)?;
        write_atomic(&self.file(&id, ".html"), fields.html.as_bytes())?;
        write_atomic(&self.file(&id, ".json"), fields.json.as_bytes())?;
        if options.sqlite {
            self.sqlite.ensure(&id)?;
        }
        Self::all_mut(state).push(Value::Object(frame));
        if options.versioned {
            self.write_version_dir(
                &id,
                1,
                &VersionWrite {
                    html: &fields.html,
                    json: &fields.json,
                    title: options.title.as_deref(),
                    revision: Some(options.revision.unwrap_or(1)),
                    created_at: now,
                    capture_db: options.sqlite,
                },
            )?;
            write_atomic(&self.versions_dir(&id).join("live"), b"v1")?;
        }
        Ok(id)
    }

    /// `update`: changes a panel frame in place, keeping its id. The live database is captured into the
    /// outgoing version, the new build is written as the next version, and `live` moves to it.
    pub fn update(&self, state: &mut State, id: &str, fields: &FrameFields, options: &UpdateOptions) -> Result<Updated> {
        self.recover_pending_rollback(state, id)?;
        let frame = Self::get(state, id)?;
        let now = now_ms();
        private_dir(&self.dir)?;

        // Frames from before versioned builds get a v1 made of what they have.
        let mut entries = self.scan_version_entries(id)?;
        let mut live_id = self.read_live_version_id(id);
        if entries.is_empty() {
            let previous_html = fs::read_to_string(self.file(id, ".html")).unwrap_or_default();
            let previous_json = fs::read_to_string(self.file(id, ".json")).unwrap_or_else(|_| "null".to_owned());
            if !previous_html.is_empty() {
                let created = frame.whole("createdAt").filter(|at| *at != 0).unwrap_or(now);
                self.write_version_dir(
                    id,
                    1,
                    &VersionWrite {
                        html: &previous_html,
                        json: &previous_json,
                        title: options.previous_title.as_deref(),
                        revision: options.previous_revision,
                        created_at: created,
                        capture_db: frame.yes("sqlite") || self.sqlite.exists(id),
                    },
                )?;
                write_atomic(&self.versions_dir(id).join("live"), b"v1")?;
                entries = self.scan_version_entries(id)?;
                live_id = Some("v1".to_owned());
            }
        }

        if options.sqlite && !frame.truthy("sqlite") {
            if let Some(record) = Self::record_mut(state, id) {
                record.put("sqlite", true);
            }
            self.sqlite.ensure(id)?;
        }
        let has_db = frame.yes("sqlite") || options.sqlite || self.sqlite.exists(id);

        if has_db && let Some(live) = &live_id {
            self.capture_db_into_version(id, live)?;
        }

        let next = entries.last().map_or(1, |last| last.version + 1);
        let next_id = format!("v{next}");
        self.write_version_dir(
            id,
            next,
            &VersionWrite {
                html: &fields.html,
                json: &fields.json,
                title: options.title.as_deref(),
                revision: options.revision,
                created_at: now,
                capture_db: has_db,
            },
        )?;
        write_atomic(&self.file(id, ".html"), fields.html.as_bytes())?;
        write_atomic(&self.file(id, ".json"), fields.json.as_bytes())?;
        write_atomic(&self.versions_dir(id).join("live"), next_id.as_bytes())?;

        let remaining = self.prune_old_versions(id, &next_id)?;
        if let Some(record) = Self::record_mut(state, id) {
            record.put("liveVersion", next);
            record.put("versionCount", remaining.len());
            record.put("updatedAt", now);
        }
        Ok(Updated { id: id.to_owned(), version: next, version_id: next_id, sqlite: has_db, version_count: remaining.len() })
    }

    /// `listVersions`: the saved versions, newest first, with the live one marked.
    pub fn list_versions(&self, state: &mut State, id: &str) -> Result<Value> {
        self.recover_pending_rollback(state, id)?;
        self.versions(state, id)
    }

    /// The saved versions as [`list_versions`](Self::list_versions) gives them, without finishing an interrupted rollback first.
    pub fn versions(&self, state: &State, id: &str) -> Result<Value> {
        let frame = Self::get(state, id)?;
        let has_sqlite = self.has_sqlite(state, id);
        let entries = self.scan_version_entries(id)?;
        let live_id = self.read_live_version_id(id);
        if entries.is_empty() {
            let html = self.file(id, ".html");
            if !html.exists() {
                return Ok(json!({"frameId": id, "liveVersion": null, "hasSqlite": has_sqlite, "versions": []}));
            }
            let created = frame.whole("createdAt").filter(|at| *at != 0).map_or_else(|| mtime_ms(&html), |at| at as f64);
            return Ok(json!({
                "frameId": id,
                "liveVersion": 1,
                "hasSqlite": has_sqlite,
                "versions": [{"id": "v1", "version": 1, "createdAt": number(created), "hasDbSnapshot": has_sqlite, "live": true}],
            }));
        }
        let effective = live_id.unwrap_or_else(|| entries.last().map(|entry| entry.id.clone()).unwrap_or_default());
        let mut sorted = entries;
        sorted.sort_by_key(|entry| std::cmp::Reverse(entry.version));
        let versions: Vec<Value> = sorted.iter().map(|entry| entry.to_value(Some(entry.id == effective))).collect();
        Ok(json!({"frameId": id, "liveVersion": version_number(&effective), "hasSqlite": has_sqlite, "versions": versions}))
    }

    /// `recoverPendingRollback`: finishes a rollback that was committed and cut short (wholly the new
    /// state), or discards a stage that never was (wholly the old). Whether anything was finished.
    pub fn recover_pending_rollback(&self, state: &mut State, id: &str) -> Result<bool> {
        match self.recover_files(id, None)? {
            Some(done) => {
                Self::note_recovered(state, id, &done);
                Ok(true)
            }
            None => Ok(false),
        }
    }

    fn recover_files(&self, id: &str, interrupt: Option<Interrupt>) -> Result<Option<Recovered>> {
        let root = self.versions_dir(id);
        if !root.exists() || is_link(&root) {
            return Ok(None);
        }
        let journal_path = root.join(ROLLBACK_JOURNAL);
        let stage = root.join(ROLLBACK_STAGE);
        if !journal_path.exists() {
            if stage.exists() {
                let _ = fs::remove_dir_all(&stage);
            }
            return Ok(None);
        }
        let raw = fs::read_to_string(&journal_path)?;
        let journal: Value = serde_json::from_str(&raw)?;
        if journal.text("frameId") != Some(id) || !journal.text("versionId").is_some_and(|version| VERSION_ID.is_match(version)) {
            let _ = fs::remove_file(&journal_path);
            let _ = fs::remove_dir_all(&stage);
            return Ok(None);
        }
        self.apply_staged_rollback(id, &journal, interrupt).map(Some)
    }

    fn note_recovered(state: &mut State, id: &str, done: &Recovered) {
        if let Some(record) = Self::record_mut(state, id) {
            if done.restored_db {
                record.put("sqlite", true);
            }
            record.put("liveVersion", done.live_version);
            record.put("versionCount", done.remaining);
            record.put("updatedAt", now_ms());
        }
    }

    fn apply_staged_rollback(&self, id: &str, journal: &Value, interrupt: Option<Interrupt>) -> Result<Recovered> {
        let root = self.versions_dir(id);
        let stage = root.join(ROLLBACK_STAGE);
        let journal_path = root.join(ROLLBACK_JOURNAL);
        let mut restored_db = false;
        if journal.yes("hasDbSnap") {
            self.sqlite.restore_from(id, &stage.join("db.sqlite"))?;
            restored_db = true;
        }
        #[cfg(test)]
        if interrupt == Some(Interrupt::AfterDb) {
            refuse!("Simulated interruption after database restore.");
        }
        let html = fs::read_to_string(stage.join("index.html"))?;
        write_atomic(&self.file(id, ".html"), html.as_bytes())?;
        #[cfg(test)]
        if interrupt == Some(Interrupt::AfterHtml) {
            refuse!("Simulated interruption after HTML restore.");
        }
        let data_path = stage.join("data.json");
        let data = if data_path.exists() { fs::read_to_string(&data_path)? } else { "null".to_owned() };
        write_atomic(&self.file(id, ".json"), data.as_bytes())?;
        #[cfg(test)]
        if interrupt == Some(Interrupt::AfterJson) {
            refuse!("Simulated interruption after data restore.");
        }
        let _ = interrupt;
        let version_id = journal.text("versionId").unwrap_or_default();
        write_atomic(&root.join("live"), version_id.as_bytes())?;
        // The generation is fully on disk: the journal and the stage can go.
        let _ = fs::remove_file(&journal_path);
        let _ = fs::remove_dir_all(&stage);
        let remaining = self.scan_version_entries(id)?.len();
        Ok(Recovered { restored_db, live_version: version_number(version_id), remaining })
    }

    /// `rollback`: crash-safely goes back to `version_id`, restoring the page, its data, the paired
    /// database snapshot and the `live` pointer as one generation.
    pub fn rollback(&self, state: &mut State, id: &str, version_id: &str) -> Result<RolledBack> {
        self.rollback_with(state, id, version_id, None)
    }

    pub(crate) fn rollback_with(&self, state: &mut State, id: &str, version_id: &str, interrupt: Option<Interrupt>) -> Result<RolledBack> {
        self.recover_pending_rollback(state, id)?;
        let frame = Self::get(state, id)?;
        let target_number = assert_version_id(version_id)?;
        let root = self.versions_dir(id);
        if !root.exists() || is_link(&root) {
            refuse!("This panel has no saved versions to roll back to.");
        }
        let target = root.join(version_id);
        assert_safe_child(&root, &target)?;
        let html_path = target.join("index.html");
        assert_safe_child(&target, &html_path)?;
        let data_path = target.join("data.json");
        let has_data = data_path.exists() && !is_link(&data_path);
        if has_data {
            assert_safe_child(&target, &data_path)?;
        }
        let db_path = target.join("db.sqlite");
        let has_db_snap = db_path.exists() && !is_link(&db_path);
        if has_db_snap {
            assert_safe_child(&target, &db_path)?;
            self.sqlite.verify_snapshot(&db_path)?;
        }
        let meta = read_json_object(&target.join("version.json")).unwrap_or_default();
        let next_html = fs::read_to_string(&html_path)?;
        let next_json = if has_data { fs::read_to_string(&data_path)? } else { "null".to_owned() };

        // The outgoing live version keeps its database before anything live is touched.
        let current_live = self.read_live_version_id(id);
        if let Some(live) = current_live.as_deref().filter(|live| *live != version_id)
            && (frame.yes("sqlite") || self.sqlite.exists(id))
        {
            self.capture_db_into_version(id, live)?;
        }

        // The complete target generation is staged before the commit point.
        let stage = root.join(ROLLBACK_STAGE);
        let _ = fs::remove_dir_all(&stage);
        private_dir(&stage)?;
        write_atomic(&stage.join("index.html"), next_html.as_bytes())?;
        write_atomic(&stage.join("data.json"), next_json.as_bytes())?;
        if has_db_snap {
            fs::copy(&db_path, stage.join("db.sqlite"))?;
        }
        #[cfg(test)]
        if interrupt == Some(Interrupt::BeforeCommit) {
            refuse!("Simulated interruption before rollback commit.");
        }

        // The single commit point: once the journal is in place, a crash or a restart completes the
        // whole generation; before it, recovery discards the stage and the old state stands.
        let journal = json!({
            "frameId": id,
            "versionId": version_id,
            "version": target_number,
            "hasDbSnap": has_db_snap,
            "previousLive": current_live,
            "createdAt": now_ms(),
        });
        write_atomic(&root.join(ROLLBACK_JOURNAL), js::stringify(&journal).as_bytes())?;
        let done = self.apply_staged_rollback(id, &journal, interrupt)?;
        Self::note_recovered(state, id, &done);
        Ok(RolledBack {
            version: target_number,
            version_id: version_id.to_owned(),
            restored_db: done.restored_db,
            title: meta.filled("title").map(str::to_owned),
        })
    }

    /// The page as a bot wrote it.
    pub fn html(&self, state: &State, id: &str) -> Result<String> {
        Self::get(state, id)?;
        let _ = self.recover_files(id, None);
        Ok(fs::read_to_string(self.file(id, ".html"))?)
    }

    /// The page's data, or null.
    pub fn data(&self, state: &State, id: &str) -> Result<Value> {
        Self::get(state, id)?;
        let _ = self.recover_files(id, None);
        Ok(fs::read_to_string(self.file(id, ".json")).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null))
    }

    /// `page`: the page as the window's frame loads it: the guard first, then the bridge, then what the
    /// bot wrote.
    pub fn page(&self, state: &State, id: &str) -> Result<String> {
        let html = self.html(state, id)?;
        let data = self.data(state, id)?;
        Ok(guarded_frame_page(&html, &data))
    }

    /// Folds every panel database's log into its file before a backup.
    pub fn prepare_backup(&self) -> Result<()> {
        self.sqlite.checkpoint_all(false)
    }

    /// Closes every open database (on shutdown, or before a snapshot is restored).
    pub fn close_all(&self) {
        self.sqlite.close_all();
    }

    /// Takes frames and their files away.
    pub fn remove(&self, state: &mut State, ids: &[String]) {
        let gone: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
        if gone.is_empty() {
            return;
        }
        for id in &gone {
            self.sqlite.remove(id);
            let _ = fs::remove_dir_all(self.versions_dir(id));
            let _ = fs::remove_file(self.file(id, ".html"));
            let _ = fs::remove_file(self.file(id, ".json"));
        }
        let kept: Vec<Value> = Self::all(state).iter().filter(|frame| frame.text("id").is_none_or(|id| !gone.contains(id))).cloned().collect();
        *state.key_mut("frames") = Value::Array(kept);
    }

    /// Takes an owner's frames away, except the ones in `keep`.
    pub fn remove_owner(&self, state: &mut State, owner: &str, keep: &[String]) {
        let ids: Vec<String> = Self::all(state)
            .iter()
            .filter(|frame| frame.text("owner") == Some(owner))
            .filter_map(|frame| frame.text("id"))
            .filter(|id| !keep.iter().any(|k| k == id))
            .map(str::to_owned)
            .collect();
        self.remove(state, &ids);
    }

    /// `chatFor`: the chat a frame's answer goes to: its card's chat, or the chat its panel was made in.
    /// None when that chat is gone. This only looks; it makes no chat.
    pub fn chat_for(state: &State, id: &str) -> Result<Option<String>> {
        let frame = Self::get(state, id)?;
        let owner_text = frame.text("owner").unwrap_or_default().to_owned();
        let mut parts = owner_text.split(':');
        let (kind, owner) = (parts.next().unwrap_or_default(), parts.next().unwrap_or_default());
        let exists =
            |chat_id: &str| !chat_id.is_empty() && state.chats().iter().any(|chat| chat.id == chat_id && chat.panel_id.as_deref().is_none_or(str::is_empty));
        if kind == "chat" {
            return Ok(exists(owner).then(|| owner.to_owned()));
        }
        let panel = state.docs(Docs::Panels).iter().find(|panel| panel.text("id") == Some(owner));
        Ok(panel.and_then(|panel| panel.text("chatId")).filter(|chat| exists(chat)).map(str::to_owned))
    }

    /// `panelOf`: the panel a frame is a view of, or none for a card's view in a chat.
    pub fn panel_of(state: &State, id: &str) -> Result<Option<Value>> {
        let frame = Self::get(state, id)?;
        let owner_text = frame.text("owner").unwrap_or_default().to_owned();
        let mut parts = owner_text.split(':');
        let (kind, owner) = (parts.next().unwrap_or_default(), parts.next().unwrap_or_default());
        if kind != "panel" {
            return Ok(None);
        }
        Ok(state.docs(Docs::Panels).iter().find(|panel| panel.text("id") == Some(owner)).cloned())
    }
}

fn mtime_ms(path: &Path) -> f64 {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0.0, |elapsed| elapsed.as_secs_f64() * 1000.0)
}
