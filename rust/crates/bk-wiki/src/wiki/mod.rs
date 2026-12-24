//! The wiki: shared Markdown pages about goals, projects, people and how the team works, as plain
//! files that people and bots both read and keep current. Follows desktop/desktop/wiki.mjs.
//!
//! ```text
//! <data>/wiki/WIKI.md                the guide: sections, rules for pages, how bots keep it healthy
//! <data>/wiki/index.md, log.md       the catalog and the log. Botkins writes these itself.
//! <data>/wiki/<section>/<page>.md    a page. Its title is its first "# " heading.
//! <data>/wiki/<section>/_template.md the outline a new page in that section starts from
//! <data>/wiki/.history, .trash       earlier versions of changed pages, and removed pages
//! ```
//!
//! The structure is not fixed. Sections are folders: people and bots add, move and remove them.
//! Pages relate through ordinary Markdown links from the wiki root; "[[Acme]]" is turned into one
//! when saved. The wiki itself knows only files: who may use which page is decided with the state
//! ([`access`]).

pub mod access;
mod changes;
mod export;
mod text;
pub mod tools;

use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::Write as _,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::UNIX_EPOCH,
};

use bk_base::{Json, JsonMut, Map, Result, Value, js, json, now_ms, os::OpenOptionsExt as _, refuse};
use indexmap::IndexMap;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};

pub use changes::Version;
pub use export::ExportFile;
use text::{Hit, Target, Titled, describe, link_targets, named, resolve_target};
pub use text::{clip, fold, humanize, slug};

use crate::{collate::compare, posix, rx::pattern};

pub const GUIDE: &str = "WIKI.md";
pub const INDEX: &str = "index.md";
pub const LOG: &str = "log.md";
/// Characters in one page.
pub const PAGE_MAX: usize = 200_000;
const MAX_PAGES: usize = 5000;
const MAX_DEPTH: usize = 5;
const KEEP_VERSIONS: usize = 20;
const KEEP_TRASH: usize = 500;
/// Characters of a page a mention puts in the prompt.
pub const MENTION_MAX: usize = 8000;
const CHANGED: &str = "This page changed while you were editing it.";
const LOG_HEAD: &str = "# Wiki log\n\nChanges to this wiki, newest first. Botkins keeps this page.\n";

fn is_generated(path: &str) -> bool {
    path == INDEX || path == LOG
}

pub fn is_template(path: &str) -> bool {
    posix::basename(path) == "_template.md"
}

/// A short hash of a page's text, which tells whether it changed.
pub fn hash(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect()
}

fn pad(n: i32) -> String {
    format!("{n:02}")
}

/// "2026-12-21", in this computer's time.
pub fn day(ms: i64) -> String {
    let at = bk_base::time::in_zone(ms, None);
    format!("{}-{}-{}", at.year(), pad(i32::from(at.month())), pad(i32::from(at.day())))
}

/// "20:41", in this computer's time.
pub fn clock(ms: i64) -> String {
    let at = bk_base::time::in_zone(ms, None);
    format!("{}:{}", pad(i32::from(at.hour())), pad(i32::from(at.minute())))
}

/// A path inside the wiki, with forward slashes. Hidden names, "..", and odd characters are refused.
pub fn wiki_path(value: Option<&str>) -> Result<String> {
    pattern!(BAD_PART, r"[\x00-\x1f<>:|?*]|\x22");
    pattern!(LEADING, r"^(\.?/)+");
    let Some(value) = value else { refuse!("Give a wiki path, such as projects/website.md.") };
    let slashed = js::trim(value).nfc().collect::<String>().replace('\\', "/");
    let path = LEADING.replace(&slashed, "").trim_end_matches('/').to_owned();
    let parts: Vec<&str> = path.split('/').collect();
    if path.is_empty()
        || js::len(&path) > 240
        || parts.len() > MAX_DEPTH + 1
        || parts.iter().any(|part| part.is_empty() || *part != js::trim(part) || part.starts_with('.') || BAD_PART.is_match(part))
    {
        refuse!("“{}” isn't a wiki path. Use one such as projects/website.md.", js::head(js::trim(value), 80));
    }
    Ok(path)
}

/// A page's path: a wiki path that ends in .md (added when left off).
pub fn page_path(value: Option<&str>) -> Result<String> {
    pattern!(MD, r"(?i)\.md$");
    let path = wiki_path(value)?;
    Ok(if MD.is_match(&path) { path } else { format!("{path}.md") })
}

use unicode_normalization::UnicodeNormalization;

/// A page as the wiki sees it.
#[derive(Clone, Debug, Default)]
pub struct Page {
    pub path: String,
    pub title: String,
    pub summary: String,
    pub updated_at: i64,
    pub links: Vec<String>,
    pub backlinks: Vec<String>,
    /// Pages it links to that aren't there: `(path, label)`.
    pub missing: Vec<(String, String)>,
    pub template: bool,
    pub content: Arc<str>,
}

impl Page {
    /// The page as the apps get it, with or without its text.
    pub fn to_json(&self, with_content: bool) -> Value {
        let mut out = Map::new();
        out.insert("path".into(), self.path.as_str().into());
        out.insert("title".into(), self.title.as_str().into());
        out.insert("summary".into(), self.summary.as_str().into());
        out.insert("updatedAt".into(), self.updated_at.into());
        out.insert("links".into(), json!(self.links));
        out.insert("backlinks".into(), json!(self.backlinks));
        out.insert("missing".into(), Value::Array(self.missing.iter().map(|(path, label)| json!({"path": path, "label": label})).collect()));
        if self.template {
            out.insert("template".into(), true.into());
        }
        if with_content {
            out.insert("content".into(), (&*self.content).into());
        }
        Value::Object(out)
    }
}

/// Every folder and page, as one look at the files found them.
pub struct Scan {
    pub folders: Vec<String>,
    pub pages: IndexMap<String, Page>,
    /// Every page by its path without letter case: "Projects/Website.md" finds projects/website.md.
    names: HashMap<String, String>,
}

impl Scan {
    /// The path as the wiki spells it, when there is such a page.
    pub fn lookup(&self, path: &str) -> Option<String> {
        self.names.get(&fold(path)).cloned()
    }
}

/// What a read of a file kept, while its time and size stay the same.
struct Raw {
    mtime: f64,
    size: u64,
    content: Arc<str>,
    targets: Vec<Target>,
    title: String,
    summary: String,
}

/// A test of the text about to be stored (the path, then the text), refusing it by an error.
pub type Check<'a> = dyn Fn(&str, &str) -> Result<()> + 'a;
/// Whether a page may be used, given every page.
pub type Allowed<'a> = dyn Fn(&Page, &IndexMap<String, Page>) -> bool + 'a;

/// How a writer changes a page.
#[derive(Default)]
pub struct Writing<'a> {
    /// Who is writing: "You" or a bot's name.
    pub by: Option<&'a str>,
    /// A few words on what changed, for the log.
    pub note: Option<&'a str>,
    /// The `base` of the text the writer started from. A page that changed since is not overwritten.
    pub base: Option<&'a str>,
    /// Called with exactly the text about to be stored; refuses it by an error.
    pub check: Option<&'a Check<'a>>,
}

impl Writing<'_> {
    pub fn by(&self) -> &str {
        self.by.unwrap_or("You")
    }
}

/// The files of the wiki.
pub struct Wiki {
    root: PathBuf,
    cache: Mutex<Arc<HashMap<String, Arc<Raw>>>>,
    revision: AtomicU64,
    changed: Box<dyn Fn() + Send + Sync>,
}

impl Wiki {
    /// Opens the wiki in `<data>/wiki`, making it the first time. `changed` is called after each
    /// change made through Botkins.
    pub fn open(data: &Path, changed: impl Fn() + Send + Sync + 'static) -> Result<Self> {
        let wiki = Self { root: data.join("wiki"), cache: Mutex::default(), revision: AtomicU64::new(1), changed: Box::new(changed) };
        wiki.seed()?;
        Ok(wiki)
    }

    /// Like [`open`](Wiki::open), for a host that has to go on without a wiki it could not seed: the
    /// reason is logged, and the pages that are there can still be read.
    pub fn opened(data: &Path, changed: impl Fn() + Send + Sync + 'static) -> Self {
        let wiki = Self { root: data.join("wiki"), cache: Mutex::default(), revision: AtomicU64::new(1), changed: Box::new(changed) };
        if let Err(error) = wiki.seed() {
            tracing::warn!("the wiki could not be set up: {}", error.message());
        }
        wiki
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Goes up with every change made through Botkins, so the page knows to look again.
    pub fn revision(&self) -> u64 {
        self.revision.load(Ordering::SeqCst)
    }

    // ── files ───────────────────────────────────────────────────────────────────────────────────

    /// Creates the wiki the first time, and puts the guide back if it was removed outside Botkins.
    fn seed(&self) -> Result<()> {
        let fresh = !self.root.exists();
        fs::create_dir_all(&self.root)?;
        if fresh {
            for (section, template) in TEMPLATES {
                fs::create_dir_all(self.root.join(section))?;
                self.put(&format!("{section}/_template.md"), template)?;
            }
        }
        if !self.root.join(GUIDE).exists() {
            self.put(GUIDE, include_str!("seed/WIKI.md"))?;
        }
        // Pages changed outside Botkins since the last run are picked up here.
        self.reindex()?;
        if !self.root.join(LOG).exists() {
            self.put(LOG, LOG_HEAD)?;
        }
        Ok(())
    }

    /// The file behind a wiki path. Refuses a path that leaves the wiki through a link, and one
    /// that names an existing file or folder in another spelling (the file system would open it
    /// anyway).
    pub fn file(&self, path: &str) -> Result<PathBuf> {
        let mut target = self.root.clone();
        target.extend(path.split('/'));
        let root = bk_base::os::realpath(&self.root)?;
        // The nearest folder or file that exists decides where the path really leads.
        let mut probe = target.clone();
        while !probe.exists() {
            match probe.parent() {
                Some(parent) => probe = parent.to_path_buf(),
                None => break,
            }
        }
        let real = bk_base::os::realpath(&probe)?;
        if real != root && !real.starts_with(&root) {
            refuse!("That path leads outside the wiki.");
        }
        let names =
            |path: &Path, base: &Path| -> String { path.strip_prefix(base).map(|rest| rest.to_string_lossy().nfc().collect::<String>()).unwrap_or_default() };
        let (asked, found) = (names(&probe, &self.root), names(&real, &root));
        if asked != found {
            if fold(&asked) == fold(&found) {
                refuse!("The wiki already has {}. Use that spelling.", found.replace(std::path::MAIN_SEPARATOR, "/"));
            }
            refuse!("That path goes through a link.");
        }
        Ok(target)
    }

    /// A folder the wiki keeps for itself (.history, .trash), made if needed. It must not be a link
    /// out of the wiki.
    fn own(&self, dir: &Path) -> Result<PathBuf> {
        let root = bk_base::os::realpath(&self.root)?;
        let inside = |path: &Path| -> Result<()> {
            let real = bk_base::os::realpath(path)?;
            if real != root && !real.starts_with(&root) {
                refuse!("A folder the wiki keeps for itself leads outside the wiki.");
            }
            Ok(())
        };
        // Checked before anything is made there, and again once it exists.
        let mut probe = dir.to_path_buf();
        while !probe.exists() {
            match probe.parent() {
                Some(parent) => probe = parent.to_path_buf(),
                None => break,
            }
        }
        inside(&probe)?;
        fs::create_dir_all(dir)?;
        inside(dir)?;
        Ok(dir.to_path_buf())
    }

    fn put(&self, path: &str, text: &str) -> Result<()> {
        let file = self.file(path)?;
        if let Some(parent) = file.parent() {
            fs::create_dir_all(parent)?;
        }
        // The temporary file is always a new file: something left at that name is removed, never written through.
        let temporary = PathBuf::from(format!("{}.tmp", file.display()));
        remove_any(&temporary);
        let mut out = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temporary)?;
        out.write_all(text.as_bytes())?;
        drop(out);
        bk_base::os::rename(&temporary, &file)?;
        Ok(())
    }

    /// A path as the wiki spells it: an existing page or folder that differs only in letter case is
    /// the same one, so every check and every file operation sees one name for it.
    pub fn canon(&self, path: &str) -> String {
        for fixed in [GUIDE, INDEX, LOG] {
            if fold(path) == fold(fixed) {
                return fixed.to_owned();
            }
        }
        let scan = self.scan();
        if let Some(page) = scan.lookup(path) {
            return page;
        }
        let parts: Vec<&str> = path.split('/').collect();
        for n in (1..=parts.len()).rev() {
            let prefix = fold(&parts[..n].join("/"));
            if let Some(folder) = scan.folders.iter().find(|folder| fold(folder) == prefix) {
                return std::iter::once(folder.as_str()).chain(parts[n..].iter().copied()).collect::<Vec<_>>().join("/");
            }
        }
        path.to_owned()
    }

    /// A checked wiki path as the wiki spells it.
    pub fn at(&self, value: Option<&str>) -> Result<String> {
        Ok(self.canon(&wiki_path(value)?))
    }

    /// A checked page path as the wiki spells it.
    pub fn page_at(&self, value: Option<&str>) -> Result<String> {
        Ok(self.canon(&page_path(value)?))
    }

    /// A page's text, or nothing when there is none (or it can't be read).
    pub fn text(&self, path: &str) -> Option<String> {
        fs::read_to_string(self.file(path).ok()?).ok()
    }

    // ── reading ─────────────────────────────────────────────────────────────────────────────────

    /// Every folder and page. Hidden names are left out; links are never followed.
    pub fn scan(&self) -> Scan {
        // Left where it is: another scan at the same time finds the pages as this one does.
        let old = self.cache.lock().clone();
        let mut found: IndexMap<String, Arc<Raw>> = IndexMap::new();
        let mut folders = Vec::new();
        self.walk(&self.root, "", 0, &old, &mut found, &mut folders);
        *self.cache.lock() = Arc::new(found.iter().map(|(path, raw)| (path.clone(), raw.clone())).collect());
        let names: HashMap<String, String> = found.keys().map(|path| (fold(path), path.clone())).collect();
        let lookup = |path: &str| names.get(&fold(path)).cloned();
        let titled: Vec<Titled> =
            found.iter().filter(|(path, _)| !is_generated(path) && !is_template(path)).map(|(path, raw)| Titled { path, title: &raw.title }).collect();
        let mut pages: IndexMap<String, Page> = IndexMap::new();
        for (path, raw) in &found {
            if is_generated(path) {
                continue;
            }
            let mut links: Vec<String> = Vec::new();
            let mut missing: Vec<(String, String)> = Vec::new();
            for target in &raw.targets {
                let (hit, label) = match target {
                    Target::Name { name, label } => (named(&titled, name).map(|page| Hit { path: page.path.to_owned(), exists: true }), label),
                    Target::Path { target, label } => (resolve_target(path, target, &lookup), label),
                };
                let Some(hit) = hit else { continue };
                if hit.path == *path || is_generated(&hit.path) {
                    continue;
                }
                if hit.exists {
                    if !links.contains(&hit.path) {
                        links.push(hit.path);
                    }
                } else if !missing.iter().any(|(missing, _)| *missing == hit.path) {
                    let label = if label.is_empty() { humanize(&posix::basename(&hit.path)) } else { label.clone() };
                    missing.push((hit.path, label));
                }
            }
            pages.insert(
                path.clone(),
                Page {
                    path: path.clone(),
                    title: raw.title.clone(),
                    summary: raw.summary.clone(),
                    updated_at: js::round(raw.mtime) as i64,
                    links,
                    backlinks: Vec::new(),
                    missing,
                    template: is_template(path),
                    content: raw.content.clone(),
                },
            );
        }
        // A template's links are examples, not relations.
        let relations: Vec<(String, String)> =
            pages.values().filter(|page| !page.template).flat_map(|page| page.links.iter().map(|to| (to.clone(), page.path.clone()))).collect();
        for (to, from) in relations {
            if let Some(page) = pages.get_mut(&to) {
                page.backlinks.push(from);
            }
        }
        Scan { folders, pages, names }
    }

    fn walk(&self, dir: &Path, rel: &str, depth: usize, old: &HashMap<String, Arc<Raw>>, found: &mut IndexMap<String, Arc<Raw>>, folders: &mut Vec<String>) {
        let Ok(read) = fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = read.flatten().collect();
        entries.sort_by(|a, b| compare(&a.file_name().to_string_lossy(), &b.file_name().to_string_lossy()));
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let Ok(kind) = entry.file_type() else { continue };
            // Links are never followed: only real folders and files count.
            if kind.is_dir() {
                if depth >= MAX_DEPTH {
                    continue;
                }
                folders.push(path.clone());
                self.walk(&entry.path(), &path, depth + 1, old, found, folders);
            } else if kind.is_file() && name.to_lowercase().ends_with(".md") && found.len() < MAX_PAGES {
                let Ok(info) = entry.metadata() else { continue };
                if info.len() > (PAGE_MAX as u64) * 4 {
                    continue;
                }
                let mtime = info
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map_or(0.0, |since| since.as_secs() as f64 * 1000.0 + f64::from(since.subsec_nanos()) / 1e6);
                if let Some(raw) = old.get(&path).filter(|raw| raw.mtime == mtime && raw.size == info.len()) {
                    found.insert(path, raw.clone());
                    continue;
                }
                let Ok(content) = fs::read_to_string(entry.path()) else { continue };
                let (title, summary) = describe(&path, &content);
                let targets = link_targets(&content);
                found.insert(path, Arc::new(Raw { mtime, size: info.len(), content: content.into(), targets, title, summary }));
            }
        }
    }

    /// What the Wiki section lists: folders, pages without their text, and records that have no page yet.
    pub fn tree(&self, projects: &[Value]) -> Value {
        let scan = self.scan();
        let has = |folder: &str, name: &str| {
            scan.pages.values().any(|page| {
                !page.template && page.path.starts_with(&format!("{folder}/")) && js::trim(&page.title).to_lowercase() == js::trim(name).to_lowercase()
            })
        };
        let suggested: Vec<Value> = projects
            .iter()
            .filter(|project| !has("projects", project.text("name").unwrap_or_default()))
            .map(|project| json!({"id": project.at("id"), "name": project.at("name")}))
            .collect();
        json!({
            "folders": scan.folders,
            "pages": scan.pages.values().map(|page| page.to_json(false)).collect::<Vec<_>>(),
            "guide": GUIDE,
            "revision": self.revision(),
            "suggested": {"projects": suggested},
        })
    }

    /// One page with its text. index.md and log.md are returned as generated pages. `record` is the
    /// project the page stands for.
    pub fn page(&self, value: Option<&str>, record: impl FnOnce(&Page) -> Option<Value>) -> Result<Value> {
        let path = self.page_at(value)?;
        let scan = self.scan();
        if is_generated(&path) {
            let content = self.text(&path).unwrap_or_default();
            return Ok(json!({
                "path": path,
                "title": if path == INDEX { "Index" } else { "Log" },
                "summary": "",
                "updatedAt": now_ms(),
                "links": [],
                "backlinks": [],
                "missing": [],
                "content": content,
                "base": hash(&content),
                "versions": 0,
                "generated": true,
            }));
        }
        let Some(page) = scan.pages.get(&path) else { refuse!("There is no wiki page at {path}.") };
        let mut out = page.to_json(true);
        out.put("base", hash(&page.content));
        out.put("versions", self.history(&path).len());
        if let Some(record) = record(page) {
            out.put("record", record);
        }
        Ok(out)
    }

    /// Pages that hold every word of the query, best match first: `[{ path, title, snippet }]`.
    /// `allowed` says which pages the asker may use.
    pub fn search(&self, query: Option<&str>, limit: usize, allowed: impl Fn(&Page, &IndexMap<String, Page>) -> bool) -> Result<Vec<Value>> {
        let Some(query) = query.filter(|query| !js::trim(query).is_empty()) else { refuse!("Give some words to search for.") };
        let mut words: Vec<String> = Vec::new();
        for word in query.to_lowercase().split(js::is_space).filter(|word| !word.is_empty()) {
            if !words.iter().any(|seen| seen == word) {
                words.push(word.to_owned());
            }
        }
        words.truncate(12);
        let scan = self.scan();
        let mut hits: Vec<(i64, String, Value)> = Vec::new();
        for page in scan.pages.values() {
            if page.template || !allowed(page, &scan.pages) {
                continue;
            }
            let title = page.title.to_lowercase();
            let body = page.content.to_lowercase();
            let path = page.path.to_lowercase();
            if !words.iter().all(|word| title.contains(word.as_str()) || body.contains(word.as_str()) || path.contains(word.as_str())) {
                continue;
            }
            let mut score = 0;
            for word in &words {
                if title.contains(word.as_str()) {
                    score += 10;
                }
                score += body.matches(word.as_str()).count().min(5) as i64;
            }
            let line =
                page.content.split('\n').find(|line| !heading_line(js::trim(line)) && words.iter().any(|word| line.to_lowercase().contains(word.as_str())));
            let snippet = clip(&js::one_line(line.unwrap_or(&page.summary)), 200);
            hits.push((score, page.title.clone(), json!({"path": page.path, "title": page.title, "snippet": snippet})));
        }
        hits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| compare(&a.1, &b.1)));
        Ok(hits.into_iter().take(limit).map(|(_, _, hit)| hit).collect())
    }
}

/// `/^#\s/.test(line)`.
fn heading_line(line: &str) -> bool {
    let mut chars = line.chars();
    chars.next() == Some('#') && chars.next().is_some_and(js::is_space)
}

/// Removes a file or folder, whatever it is. Nothing is said when there is none.
fn remove_any(path: &Path) {
    match fs::symlink_metadata(path) {
        Ok(info) if info.is_dir() => {
            let _ = fs::remove_dir_all(path);
        }
        Ok(_) => {
            let _ = fs::remove_file(path);
        }
        Err(_) => {}
    }
}

const TEMPLATES: [(&str, &str); 5] = [
    ("goals", include_str!("seed/goals.md")),
    ("projects", include_str!("seed/projects.md")),
    ("people", include_str!("seed/people.md")),
    ("meetings", include_str!("seed/meetings.md")),
    ("playbooks", include_str!("seed/playbooks.md")),
];

// Unix only: its one test takes away the right to read a file.
#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// Pages whose text can't be read any more are known only from an earlier scan.
    #[test]
    fn scans_at_the_same_time_read_no_page_again() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let wiki = Wiki::open(dir.path(), || {}).unwrap();
        let folder = dir.path().join("wiki/goals");
        fs::create_dir_all(&folder).unwrap();
        let pages: Vec<_> = (0..200).map(|at| folder.join(format!("page-{at}.md"))).collect();
        for page in &pages {
            fs::write(page, "# A page\n\nWith a line.\n").unwrap();
        }
        let all = wiki.scan().pages.len();
        assert!(all >= pages.len());
        for page in &pages {
            fs::set_permissions(page, fs::Permissions::from_mode(0o000)).unwrap();
        }
        std::thread::scope(|scope| {
            for _ in 0..6 {
                scope.spawn(|| {
                    for _ in 0..10 {
                        assert_eq!(wiki.scan().pages.len(), all);
                    }
                });
            }
        });
    }
}
