//! The marketplaces and what they offer: plugins, agent templates and the version 2 listings. A
//! marketplace is a folder, a GitHub repository or an address with a catalog file; its catalog is
//! kept in `catalog.json` and read again after an hour. A plugin is reviewed as a set of bytes
//! whose SHA-256 is its revision, and only that revision can be kept (`materialize`). It follows
//! `plugin-catalog.mjs`; the files, the sources and the fetching are in `plugin_files` and
//! `plugin_sources`.
//!
//! The catalog works with these files of its folder: `catalog.json` (the marketplaces and the folder
//! plugins, version 1), `marketplaces/` and `plugins/<id>/<revision>/` (read-only copies).

use bk_base::os::OpenOptionsExt as _;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use bk_base::json::truthy;
use bk_base::{Error, Json, Result, Value, js, json};
use futures_util::FutureExt as _;
use futures_util::future::{BoxFuture, Shared};

use crate::catalog_v2::v2_entries;
use crate::first_party::{bundled_templates, contract_of, first_party_marketplace};
use crate::plugin_files::{
    agent_entries, agent_listing, assert_no_symlink_path, assert_string, catalog_entries, fs_error, github_raw_url, hash_files, listing_details,
    listing_from_entry, local_path_is_within, lstat, normalize_author, normalize_metadata, parse_plugin_files, plugin_name, public_preview, read_local_file,
    read_local_files, real_path, resolve, safe_relative_path, sha256_text, write_snapshot,
};
use crate::plugin_sources::{
    Fetch, Fetched, MARKETPLACE_PATHS, Origin, Read, Source, TOO_LARGE, fetch_bytes, fetch_json, fetch_json_conditional, fetch_plain, github_pinned,
    http_status, marketplace_source, next_to_url, normalize_source, read_plugin_source,
};
use crate::util::{locale_compare, parse_json};

/// The name of this contract in what the host says about itself.
pub const PLUGIN_CATALOG_VERSION: &str = "plugins-v1";
/// How long a marketplace's catalog is trusted before it is read again: an hour.
pub const MARKETPLACE_CACHE_TTL: i64 = 60 * 60 * 1000;
/// A person can ask for the catalogs again before the hour is up (the Marketplace's refresh button,
/// a phone's pull down). A marketplace read this recently is not read again.
pub const MARKET_REFRESH: &str = "market-refresh-v1";
/// How recent a read must be not to be repeated on a request to refresh: 15 seconds.
pub const MARKETPLACE_REFRESH_FLOOR: i64 = 15 * 1000;
/// Agent templates in a marketplace (the contract is the phone's `docs/agent-templates.md`). A
/// catalog lists them under `agents`, beside `plugins`; each names a bot template file in the same
/// repository or folder. They are read when someone browses templates, at most once for each read
/// of the catalog, and only read: a template becomes a bot only when a person creates it.
pub const AGENT_TEMPLATES: &str = "agent-templates-v1";
pub use crate::plugin_files::MAX_AGENT_TEMPLATES;
/// The largest template file.
pub const MAX_AGENT_FILE: u64 = 256 * 1024;
const AGENT_FETCH_CONCURRENCY: usize = 24;

/// The category words a catalog may use, with the words shown. Another word is shown as Other.
pub const AGENT_CATEGORIES: [(&str, &str); 12] = [
    ("writing", "Writing"),
    ("research", "Research"),
    ("productivity", "Productivity"),
    ("work", "Work"),
    ("dev", "Development"),
    ("learning", "Learning"),
    ("health", "Health"),
    ("finance", "Finance"),
    ("home", "Home"),
    ("media", "Media"),
    ("life", "Life"),
    ("other", "Other"),
];

/// The words a category is shown with, or nothing for a word that is not one.
pub fn agent_category_name(word: &str) -> Option<&'static str> {
    AGENT_CATEGORIES.iter().find(|(key, _)| *key == word).map(|(_, name)| *name)
}

/// The marketplaces that come with the app.
const BUILT_INS: [(&str, &str, &str); 5] = [
    ("botkins", "Botkins", "promptclickrun/botkins-marketplace"),
    ("awesome-copilot", "GitHub", "github/awesome-copilot"),
    ("copilot-plugins", "Copilot plugins", "github/copilot-plugins"),
    ("claude-plugins-official", "Claude", "anthropics/claude-plugins-official"),
    ("openai-curated", "Codex", "openai/plugins"),
];
/// The most manifests read to say what a catalog's bare entries are.
const DESCRIBED_ENTRIES: usize = 200;

/// Whether a marketplace source a person typed (`owner/repo` or its GitHub address, no other ref) is
/// this repository.
fn same_repo(source: &Value, repo: &str) -> bool {
    const ADDRESS: &str = "https://github.com/";
    let Some(source) = source.as_str() else { return false };
    let text = js::trim(source);
    let text = match text.get(..ADDRESS.len()) {
        Some(head) if head.eq_ignore_ascii_case(ADDRESS) => &text[ADDRESS.len()..],
        _ => text,
    };
    let text = text.strip_suffix('/').unwrap_or(text);
    let text = text.strip_suffix(".git").unwrap_or(text);
    let text = text.strip_suffix("/tree/main").unwrap_or(text);
    text.to_lowercase() == repo.to_lowercase()
}

/// What the catalog needs of the part that reads bot template files (`templates.mjs`).
pub trait Templates: Send + Sync {
    /// A shared template file's text, checked: `parseTemplateFile(text, versions)`.
    fn parse_file(&self, text: &str, versions: &[i64]) -> Result<Value>;
    /// A template's fields, checked: `templateFields(data)`.
    fn fields(&self, data: &Value) -> Result<Value>;
}

/// A marketplace as the catalog keeps it. The fields that are not the marketplace's own are what
/// was read of its catalog the last time.
#[derive(Clone, Debug, Default)]
pub struct Record {
    pub id: String,
    pub name: String,
    pub source: String,
    pub built_in: bool,
    pub count: Option<Value>,
    pub updated_at: Option<i64>,
    pub error: Option<String>,
    pub entries: Option<Vec<Value>>,
    pub agent_entries: Option<Vec<Value>>,
    pub agents: Option<Vec<Value>>,
    pub agents_at: Option<i64>,
    pub agents_commit: Option<String>,
    pub catalog_path: Option<String>,
    pub etag: Option<String>,
    pub v2: Option<Value>,
    pub v2_templates: Option<Value>,
    pub source_info: Option<Origin>,
    pub v2_error: Option<String>,
}

type Loading = Shared<BoxFuture<'static, Result<()>>>;
type LoadingAgents = Shared<BoxFuture<'static, Result<Vec<Value>>>>;

struct Paths {
    dir: PathBuf,
    marketplace_dir: PathBuf,
    plugin_dir: PathBuf,
    state_path: PathBuf,
}

impl Paths {
    fn under(dir: PathBuf) -> Self {
        Self { marketplace_dir: dir.join("marketplaces"), plugin_dir: dir.join("plugins"), state_path: dir.join("catalog.json"), dir }
    }
}

#[derive(Default)]
struct State {
    loaded: bool,
    records: Vec<Record>,
    folders: Vec<Value>,
    loading_markets: HashMap<String, Loading>,
    loading_agents: HashMap<String, LoadingAgents>,
    warming: Option<Loading>,
    /// Template reads that a refresh started on the side.
    on_the_side: Vec<Loading>,
}

impl State {
    fn record(&self, id: &str) -> Option<&Record> {
        self.records.iter().find(|record| record.id == id)
    }
    fn record_mut(&mut self, id: &str) -> Option<&mut Record> {
        self.records.iter_mut().find(|record| record.id == id)
    }
    /// `Map.set`: a record under an id that is there takes its place, else it comes last.
    fn set(&mut self, record: Record) {
        match self.records.iter_mut().find(|kept| kept.id == record.id) {
            Some(kept) => *kept = record,
            None => self.records.push(record),
        }
    }
}

struct Inner {
    fetch: Arc<dyn Fetch>,
    templates: Arc<dyn Templates>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    bundled: Vec<Value>,
    paths: Mutex<Paths>,
    state: Mutex<State>,
    active: Mutex<HashSet<PathBuf>>,
    saving: Mutex<()>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The catalog of one folder. It is cheap to copy; copies share what they know.
#[derive(Clone)]
pub struct PluginCatalog {
    inner: Arc<Inner>,
}

/// What a reading of a marketplace's catalog came to.
enum Reading {
    NotModified { updated_at: i64, catalog_path: Option<String>, etag: Option<String>, source_info: Origin },
    Loaded(Box<Marketplace>),
}

struct Marketplace {
    id: String,
    name: String,
    source: String,
    built_in: bool,
    count: usize,
    updated_at: i64,
    entries: Vec<Value>,
    agent_entries: Vec<Value>,
    source_info: Origin,
    catalog_path: Option<String>,
    etag: Option<String>,
    v2: Option<Value>,
    v2_error: Option<String>,
}

/// A plugin that was resolved from its id.
struct Resolved {
    listing: Value,
    entry: Option<Value>,
    source: Source,
}

/// A plugin read and checked: what a person reviews.
struct Review {
    revision: String,
    files: crate::reading::Files,
    preview: Value,
}

fn text_field(item: &Value, key: &str) -> Option<String> {
    item.text(key).map(str::to_owned)
}

fn array_field(item: &Value, key: &str) -> Option<Vec<Value>> {
    item.get(key).and_then(Value::as_array).cloned()
}

fn record_from_saved(base: Option<&Record>, item: &Value, built_in: bool) -> Record {
    let mut record = base.cloned().unwrap_or_default();
    record.id = item.text("id").unwrap_or_default().to_owned();
    if let Some(name) = item.text("name") {
        record.name = name.to_owned();
    }
    if let Some(source) = item.text("source") {
        record.source = source.to_owned();
    }
    record.built_in = built_in;
    if item.has("count") {
        record.count = Some(item.at("count").clone());
    }
    if let Some(updated_at) = item.get("updatedAt").and_then(bk_base::json::whole) {
        record.updated_at = Some(updated_at);
    }
    if let Some(error) = item.text("error") {
        record.error = Some(error.to_owned());
    }
    record.entries = array_field(item, "entries");
    record.agent_entries = array_field(item, "agentEntries");
    record.agents = array_field(item, "agents");
    record.agents_at = item.get("agentsAt").and_then(bk_base::json::whole);
    record.agents_commit = text_field(item, "agentsCommit");
    record.catalog_path = text_field(item, "catalogPath");
    record.etag = text_field(item, "etag");
    record.v2 = item.get("v2").filter(|v2| truthy(v2)).cloned();
    record.v2_templates = item.get("v2Templates").filter(|saved| saved.text("commit").is_some() && saved.at("list").is_array()).cloned();
    record
}

fn record_to_saved(record: &Record) -> Value {
    let mut item = bk_base::Map::new();
    item.insert("id".into(), Value::from(record.id.as_str()));
    item.insert("name".into(), Value::from(record.name.as_str()));
    item.insert("source".into(), Value::from(record.source.as_str()));
    item.insert("builtIn".into(), Value::Bool(record.built_in));
    if let Some(updated_at) = record.updated_at.filter(|at| *at != 0) {
        item.insert("updatedAt".into(), Value::from(updated_at));
    }
    if let Some(count) = &record.count {
        item.insert("count".into(), count.clone());
    }
    if let Some(error) = record.error.as_ref().filter(|error| !error.is_empty()) {
        item.insert("error".into(), Value::from(error.as_str()));
    }
    if let Some(path) = record.catalog_path.as_ref().filter(|path| !path.is_empty()) {
        item.insert("catalogPath".into(), Value::from(path.as_str()));
    }
    if let Some(etag) = record.etag.as_ref().filter(|etag| !etag.is_empty()) {
        item.insert("etag".into(), Value::from(etag.as_str()));
    }
    if let Some(entries) = &record.entries {
        item.insert("entries".into(), Value::Array(entries.clone()));
    }
    if let Some(entries) = record.agent_entries.as_ref().filter(|entries| !entries.is_empty()) {
        item.insert("agentEntries".into(), Value::Array(entries.clone()));
    }
    if let Some(agents) = record.agents.as_ref().filter(|agents| !agents.is_empty()) {
        item.insert("agents".into(), Value::Array(agents.clone()));
        if let Some(at) = record.agents_at {
            item.insert("agentsAt".into(), Value::from(at));
        }
        if let Some(commit) = record.agents_commit.as_ref().filter(|commit| !commit.is_empty()) {
            item.insert("agentsCommit".into(), Value::from(commit.as_str()));
        }
    }
    if let Some(v2) = &record.v2 {
        item.insert("v2".into(), v2.clone());
    }
    if let Some(v2_templates) = &record.v2_templates {
        item.insert("v2Templates".into(), v2_templates.clone());
    }
    Value::Object(item)
}

/// What a marketplace's text says of it, as a client lists it.
fn marketplace_view(record: &Record) -> Value {
    let mut item = bk_base::Map::new();
    item.insert("id".into(), Value::from(record.id.as_str()));
    item.insert("name".into(), Value::from(record.name.as_str()));
    item.insert("source".into(), Value::from(record.source.as_str()));
    item.insert("builtIn".into(), Value::Bool(record.built_in));
    if let Some(count) = &record.count {
        item.insert("count".into(), count.clone());
    }
    if let Some(updated_at) = record.updated_at.filter(|at| *at != 0) {
        item.insert("updatedAt".into(), Value::from(updated_at));
    }
    if let Some(error) = record.error.as_ref().filter(|error| !error.is_empty()) {
        item.insert("error".into(), Value::from(error.as_str()));
    }
    Value::Object(item)
}

fn marketplace_value(record: &Record) -> Value {
    json!({ "id": record.id, "name": record.name, "builtIn": record.built_in })
}

/// `Number.parseInt(text, 10)` of what a cursor says: its leading digits.
fn parse_int(text: &str) -> f64 {
    let text = js::trim_start(text);
    let (sign, digits) = match text.strip_prefix('-') {
        Some(rest) => (-1.0, rest),
        None => (1.0, text.strip_prefix('+').unwrap_or(text)),
    };
    let digits: String = digits.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() { f64::NAN } else { sign * digits.parse::<f64>().unwrap_or(f64::NAN) }
}

fn writing_error(path: &Path, error: &std::io::Error) -> Error {
    fs_error("open", path, error)
}

impl PluginCatalog {
    /// A catalog of the folder `dir`, which is made when it is first used. Nothing is read yet.
    pub fn new(dir: &Value, fetch: Arc<dyn Fetch>, templates: Arc<dyn Templates>) -> Result<Self> {
        Self::with_clock(dir, fetch, templates, Arc::new(bk_base::now_ms))
    }

    /// The same, with its own clock (milliseconds since 1970), for tests.
    pub fn with_clock(dir: &Value, fetch: Arc<dyn Fetch>, templates: Arc<dyn Templates>, clock: Arc<dyn Fn() -> i64 + Send + Sync>) -> Result<Self> {
        let dir_value = assert_string(dir, "Plugin catalog folder", 2000)?;
        let dir = PathBuf::from(resolve(&dir_value));
        // The templates that come with the app, checked as an imported template is.
        let mut bundled = Vec::new();
        for mut entry in bundled_templates() {
            let mut template = entry.at("template").clone();
            template["instructions"] = entry.at("instructions").clone();
            // A host with no template reader yet keeps the ones that ship with the app as they are written: only what is read from outside needs the check.
            match templates.fields(&template) {
                Ok(fields) => entry["template"] = fields,
                Err(error) if error.code() == Some("UNSUPPORTED") => entry["template"] = template,
                Err(error) => return Err(error),
            }
            bundled.push(entry);
        }
        let state = State {
            records: BUILT_INS
                .iter()
                .map(|(id, name, source)| Record { id: (*id).into(), name: (*name).into(), source: (*source).into(), built_in: true, ..Record::default() })
                .collect(),
            ..State::default()
        };
        Ok(Self {
            inner: Arc::new(Inner {
                fetch,
                templates,
                clock,
                bundled,
                paths: Mutex::new(Paths::under(dir)),
                state: Mutex::new(state),
                active: Mutex::new(HashSet::new()),
                saving: Mutex::new(()),
            }),
        })
    }

    fn now(&self) -> i64 {
        (self.inner.clock)()
    }

    fn state(&self) -> MutexGuard<'_, State> {
        locked(&self.inner.state)
    }

    /// The folder of the catalog (its real place once it is in use).
    pub fn dir(&self) -> PathBuf {
        locked(&self.inner.paths).dir.clone()
    }

    pub(crate) fn plugin_dir(&self) -> PathBuf {
        locked(&self.inner.paths).plugin_dir.clone()
    }

    /// Makes the folders and reads what was kept. Done once; a cache that cannot be read is as if there were none.
    fn init(&self) -> Result<()> {
        let mut state = self.state();
        if state.loaded {
            return Ok(());
        }
        let mut paths = locked(&self.inner.paths);
        fs::create_dir_all(&paths.dir).map_err(|error| fs_error("mkdir", &paths.dir, &error))?;
        let root = real_path(&paths.dir)?;
        if root != paths.dir {
            *paths = Paths::under(root);
        }
        for owned in [&paths.marketplace_dir, &paths.plugin_dir] {
            fs::create_dir_all(owned).map_err(|error| fs_error("mkdir", owned, &error))?;
        }
        for owned in [&paths.marketplace_dir, &paths.plugin_dir] {
            if lstat(owned)?.file_type().is_symlink() {
                return Err(Error::new(format!("Host-owned plugin path contains a symlink: {}", owned.display())));
            }
        }
        if paths.state_path.exists()
            && let Some(saved) = fs::read(&paths.state_path).ok().and_then(|bytes| parse_json(&String::from_utf8_lossy(&bytes)))
        {
            for item in saved.list("marketplaces") {
                if !item.is_object() || item.text("id").is_none() {
                    continue;
                }
                let id = item.text("id").unwrap_or_default();
                let built_in = truthy(item.at("builtIn"));
                let existing = state.record(id).cloned();
                // One a person added before it came with the app becomes the built-in one, when it is the same repository.
                let adopted = !built_in && existing.as_ref().is_some_and(|existing| same_repo(item.at("source"), &existing.source));
                match existing {
                    Some(existing) if built_in || adopted => {
                        let mut record = record_from_saved(Some(&existing), item, true);
                        if adopted {
                            (record.name, record.source) = (existing.name, existing.source);
                        }
                        state.set(record);
                    }
                    _ if !built_in => state.set(record_from_saved(None, item, false)),
                    _ => {}
                }
            }
            for item in saved.list("folders") {
                if item.text("id").is_some() && item.text("path").is_some() {
                    let id = item.text("id").unwrap_or_default().to_owned();
                    match state.folders.iter_mut().find(|kept| kept.text("id") == Some(id.as_str())) {
                        Some(kept) => *kept = item.clone(),
                        None => state.folders.push(item.clone()),
                    }
                }
            }
        }
        state.loaded = true;
        Ok(())
    }

    /// Writes `catalog.json`: the marketplaces and the folder plugins.
    fn save(&self) -> Result<()> {
        // One at a time, from reading what is known to the rename: else reads that finish together can leave an older copy on the disk.
        let _one = locked(&self.inner.saving);
        let state = self.state();
        let document = json!({
            "version": 1,
            "marketplaces": state.records.iter().map(record_to_saved).collect::<Vec<_>>(),
            "folders": state.folders,
        });
        drop(state);
        let state_path = locked(&self.inner.paths).state_path.clone();
        let temp = PathBuf::from(format!("{}.{}.{}.tmp", state_path.display(), std::process::id(), bk_base::uuid()));
        let mut file = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&temp).map_err(|error| writing_error(&temp, &error))?;
        file.write_all(format!("{}\n", js::stringify(&document)).as_bytes()).map_err(|error| writing_error(&temp, &error))?;
        drop(file);
        fs::rename(&temp, &state_path).map_err(|error| fs_error("rename", &temp, &error))
    }

    /// Reads a marketplace's catalog (not the agent templates it names).
    async fn read_marketplace(&self, record: &Record, origin: &Origin, force: bool) -> Result<Reading> {
        let fetch = self.inner.fetch.as_ref();
        let mut catalog_path: Option<String> = None;
        let mut etag: Option<String> = None;
        let mut bytes: Vec<u8> = Vec::new();
        let value: Value;
        match origin {
            Origin::Local { root, path } => {
                let (_, read) = read_local_file(root, path)?;
                value = crate::plugin_files::json_of(&read, path)?;
                bytes = read;
                catalog_path = Some(path.clone());
            }
            Origin::Github { repo, git_ref, path, .. } => {
                let candidates: Vec<String> = match (path, &record.catalog_path) {
                    (Some(path), _) => vec![path.clone()],
                    (None, Some(known)) => std::iter::once(known.clone())
                        .chain(MARKETPLACE_PATHS.iter().filter(|candidate| *candidate != known).map(|candidate| (*candidate).to_owned()))
                        .collect(),
                    (None, None) => MARKETPLACE_PATHS.iter().map(|candidate| (*candidate).to_owned()).collect(),
                };
                let mut found: Option<Value> = None;
                for candidate in candidates {
                    let use_etag = (!force && record.entries.is_some() && record.catalog_path.as_deref() == Some(candidate.as_str()))
                        .then(|| record.etag.clone())
                        .flatten();
                    match fetch_json_conditional(fetch, &github_raw_url(repo, git_ref, &candidate), use_etag.as_deref()).await {
                        Ok((read, read_etag)) => {
                            catalog_path = Some(candidate);
                            etag = read_etag;
                            match read {
                                None => return Ok(Reading::NotModified { updated_at: self.now(), catalog_path, etag, source_info: origin.clone() }),
                                Some(read) => {
                                    found = Some(read);
                                    break;
                                }
                            }
                        }
                        Err(error) if http_status(&error) == Some(404) => {}
                        Err(error) => return Err(error),
                    }
                }
                match found.filter(truthy) {
                    Some(found) => value = found,
                    None => return Err(Error::new("This repository has no marketplace.json.")),
                }
            }
            Origin::Url { url } => {
                let use_etag = (!force && record.entries.is_some()).then(|| record.etag.clone()).flatten();
                let (read, read_etag) = fetch_json_conditional(fetch, url, use_etag.as_deref()).await?;
                etag = read_etag;
                match read {
                    None => return Ok(Reading::NotModified { updated_at: self.now(), catalog_path: None, etag, source_info: origin.clone() }),
                    Some(read) => value = read,
                }
            }
        }
        // Format version 2: the listing is read again at one commit, so each skill folder and
        // template file is read from the same commit as the listing that names it.
        let mut value = value;
        let mut v2: Option<Value> = None;
        let mut v2_error: Option<String> = None;
        if v2_entries(&value).is_some() {
            let outcome: Result<Option<Reading>> = async {
                match origin {
                    Origin::Github { repo, git_ref, .. } => {
                        let pinned = github_pinned(fetch, repo, git_ref).await?;
                        let known = record.v2.as_ref().map(|v2| (v2.text("commit").map(str::to_owned), truthy(v2.at("personalities"))));
                        if let Some((commit, true)) = known
                            && commit.as_deref() == Some(pinned.as_str())
                            && record.entries.is_some()
                            && record.agent_entries.is_some()
                        {
                            return Ok(Some(Reading::NotModified {
                                updated_at: self.now(),
                                catalog_path: catalog_path.clone(),
                                etag: etag.clone(),
                                source_info: origin.clone(),
                            }));
                        }
                        let at_commit = if pinned == *git_ref {
                            value.clone()
                        } else {
                            fetch_json(fetch, &github_raw_url(repo, &pinned, catalog_path.as_deref().unwrap_or_default())).await?
                        };
                        let mut made = json!({ "commit": pinned });
                        if let Some(listed) = v2_entries(&at_commit) {
                            for (key, listing) in listed.as_object().cloned().unwrap_or_default() {
                                made[key.as_str()] = listing;
                            }
                        }
                        value = at_commit;
                        v2 = Some(made);
                    }
                    Origin::Local { .. } => {
                        // A folder has no commit: the hash of its catalog file stands for one.
                        let mut made = json!({ "commit": js::head(&crate::util::sha256_hex(&bytes), 40) });
                        if let Some(listed) = v2_entries(&value) {
                            for (key, listing) in listed.as_object().cloned().unwrap_or_default() {
                                made[key.as_str()] = listing;
                            }
                        }
                        v2 = Some(made);
                    }
                    Origin::Url { .. } => v2_error = Some("Skills, packs and templates are read only from a GitHub repository or a folder.".to_owned()),
                }
                Ok(None)
            }
            .await;
            match outcome {
                Ok(Some(done)) => return Ok(done),
                Ok(None) => {}
                Err(error) => v2_error = Some(error.message().to_owned()),
            }
        }
        let mut entries = catalog_entries(&value);
        let complete = self.describe_entries(&mut entries, origin).await;
        let text = |key: &str| value.text(key).map(str::to_owned);
        let id = text("name").filter(|name| !js::trim(name).is_empty()).map_or_else(|| record.id.clone(), |name| js::trim(&name).to_owned());
        let name = if record.built_in { record.name.clone() } else { text("displayName").or_else(|| text("name")).unwrap_or_else(|| record.name.clone()) };
        Ok(Reading::Loaded(Box::new(Marketplace {
            id,
            name,
            source: record.source.clone(),
            built_in: record.built_in,
            count: entries.len(),
            updated_at: self.now(),
            entries,
            agent_entries: agent_entries(&value),
            source_info: origin.clone(),
            catalog_path,
            // Without its tag the catalog is read whole next time, with the descriptions that failed.
            etag: etag.filter(|_| complete),
            v2,
            v2_error,
        })))
    }

    /// Codex's catalog names its plugins and nothing more: what each one is stands in its manifest. An
    /// entry with no description, in the catalog's own repository, gets the manifest's. One that can't
    /// be read keeps its bare name; the answer is false when a later try may do better (a timeout, a
    /// rate limit).
    async fn describe_entries(&self, entries: &mut [Value], origin: &Origin) -> bool {
        use futures_util::StreamExt as _;
        let Origin::Github { repo, git_ref, .. } = origin else { return true };
        let bare: Vec<(usize, String)> = entries
            .iter()
            .enumerate()
            .filter(|(_, entry)| !truthy(entry.at("description")) && entry.at("source").text("source") == Some("local"))
            .filter_map(|(at, entry)| {
                let path = match normalize_source(entry.at("source"), origin).ok()? {
                    Source::Github { path, .. } => path,
                    // A folder written as an address has no path in the repository.
                    Source::Url { .. } | Source::Local { .. } => "undefined".to_owned(),
                };
                Some((at, github_raw_url(repo, git_ref, &format!("{path}/.codex-plugin/plugin.json"))))
            })
            .take(DESCRIBED_ENTRIES)
            .collect();
        let read: Vec<(usize, Result<Fetched>)> = futures_util::stream::iter(bare.into_iter().rev())
            .map(|(at, url)| {
                let fetch = self.inner.fetch.clone();
                async move { (at, fetch_bytes(fetch.as_ref(), &url, true, None, MAX_AGENT_FILE).await) }
            })
            .buffer_unordered(8)
            .collect()
            .await;
        let mut complete = true;
        for (at, answer) in read {
            let bytes = match answer {
                Ok(Fetched::Bytes { bytes, .. }) => bytes,
                Ok(Fetched::NotModified { .. }) => continue,
                Err(error) => {
                    complete &= http_status(&error) == Some(404) || error.message() == TOO_LARGE;
                    continue;
                }
            };
            let Some(manifest) = parse_json(&String::from_utf8_lossy(&bytes)) else { continue };
            let Some(description) = manifest.text("description") else { continue };
            let entry = &mut entries[at];
            entry["description"] = Value::from(js::head(description, 1000));
            let keywords: Vec<Value> = manifest
                .list("keywords")
                .iter()
                .filter_map(|word| word.as_str().map(js::trim).filter(|word| !word.is_empty()))
                .take(12)
                .map(|word| Value::from(js::head(word, 40)))
                .collect();
            if !keywords.is_empty() {
                entry["keywords"] = Value::Array(keywords);
            }
            if let Some(author) = normalize_author(manifest.at("author")).as_ref().and_then(Value::as_str) {
                entry["author"] = Value::from(js::head(author, 80));
            }
        }
        complete
    }

    /// A marketplace as it is now, read again when it is old. A marketplace that has been read is
    /// given at once and read again in the background (`wait_for_revalidate` waits for that).
    async fn ensure_marketplace(&self, id: &str, force: bool, wait_for_revalidate: bool) -> Result<Record> {
        self.init()?;
        let now = self.now();
        let record = self.state().record(id).cloned().ok_or_else(|| Error::new("That marketplace can't be found."))?;
        let mut force = force;
        // Older caches may have seen the same commit without parsing its personality listings.
        if record.v2.as_ref().is_some_and(|v2| !truthy(v2.at("personalities"))) {
            force = true;
        }
        if !force && record.entries.is_some() && record.updated_at.is_some_and(|at| at != 0 && now - at < MARKETPLACE_CACHE_TTL) {
            return Ok(record);
        }
        let has_cached = record.entries.is_some()
            && record.updated_at.is_some_and(|at| at != 0)
            && (record.entries.as_ref().is_some_and(|entries| !entries.is_empty())
                || (record.agent_entries.as_ref().is_some_and(|entries| !entries.is_empty())
                    && record.agents.as_ref().is_some_and(|agents| !agents.is_empty()))
                || record.error.is_none());
        if !force && !wait_for_revalidate && has_cached {
            let loading = self.start_refresh(id, force, now, true);
            tokio::spawn(async move {
                let _ = loading.await;
            });
            return Ok(record);
        }
        self.start_refresh(id, force, now, false).await?;
        self.state().record(id).cloned().ok_or_else(|| Error::new("That marketplace can't be found."))
    }

    /// The one read of a marketplace that is going on, or a new one.
    fn start_refresh(&self, id: &str, force: bool, now: i64, background: bool) -> Loading {
        let mut state = self.state();
        if let Some(loading) = state.loading_markets.get(id) {
            return loading.clone();
        }
        let (catalog, id_owned) = (self.clone(), id.to_owned());
        let loading: Loading = async move {
            let result = catalog.refresh_record(&id_owned, force, background).await;
            let outcome = match result {
                Ok(()) => Ok(()),
                Err(error) => {
                    if let Some(record) = catalog.state().record_mut(&id_owned) {
                        record.error = Some(error.message().to_owned());
                        record.updated_at = Some(now);
                        if record.entries.is_none() {
                            record.entries = Some(Vec::new());
                        }
                    }
                    catalog.save()
                }
            };
            catalog.state().loading_markets.remove(&id_owned);
            outcome
        }
        .boxed()
        .shared();
        state.loading_markets.insert(id.to_owned(), loading.clone());
        loading
    }

    async fn refresh_record(&self, id: &str, force: bool, background: bool) -> Result<()> {
        let record = self.state().record(id).cloned().ok_or_else(|| Error::new("That marketplace can't be found."))?;
        let origin = match &record.source_info {
            Some(origin) => origin.clone(),
            None => marketplace_source(&Value::from(record.source.as_str()))?,
        };
        match self.read_marketplace(&record, &origin, force).await? {
            Reading::NotModified { updated_at, catalog_path, etag, source_info } => {
                if let Some(record) = self.state().record_mut(id) {
                    record.updated_at = Some(updated_at);
                    record.source_info = Some(source_info);
                    if let Some(path) = catalog_path.filter(|path| !path.is_empty()) {
                        record.catalog_path = Some(path);
                    }
                    if let Some(etag) = etag.filter(|etag| !etag.is_empty()) {
                        record.etag = Some(etag);
                    }
                    // The catalog did not change: keep the cached agent templates fresh without downloading them again.
                    if record.agents.is_some() && record.agents_at.is_some_and(|at| at != 0) {
                        record.agents_at = Some(updated_at);
                    }
                    record.error = None;
                }
                self.save()
            }
            Reading::Loaded(read) => {
                let warm_agents = {
                    let mut state = self.state();
                    let Some(record) = state.record_mut(id) else { return Ok(()) };
                    record.name = read.name;
                    record.source = read.source;
                    record.built_in = read.built_in;
                    record.count = Some(Value::from(read.count));
                    record.updated_at = Some(read.updated_at);
                    record.entries = Some(read.entries);
                    record.agent_entries = Some(read.agent_entries);
                    record.source_info = Some(read.source_info);
                    record.catalog_path = read.catalog_path;
                    record.etag = read.etag;
                    record.v2 = read.v2;
                    record.v2_error = read.v2_error;
                    if let (Some(agents), Some(commit)) = (&record.agents, &record.agents_commit)
                        && record.v2.as_ref().and_then(|v2| v2.text("commit")) == Some(commit.as_str())
                        && agents.len() == record.agent_entries.as_ref().map_or(0, Vec::len)
                    {
                        record.agents_at = Some(read.updated_at);
                    }
                    record.error = None;
                    background
                        && record.agent_entries.as_ref().is_some_and(|entries| !entries.is_empty())
                        && record.agents_at.is_none_or(|at| at == 0 || at < read.updated_at)
                };
                self.save()?;
                // After a background refresh picks up catalog changes, the changed templates are read silently too.
                if warm_agents {
                    let catalog = self.clone();
                    let id = id.to_owned();
                    let reading: Loading = async move {
                        let _ = catalog.ensure_agents(&id, true).await;
                        Ok(())
                    }
                    .boxed()
                    .shared();
                    // Kept before it starts, so that `settled` cannot miss it.
                    let mut state = self.state();
                    state.on_the_side.retain(|read| read.peek().is_none());
                    state.on_the_side.push(reading.clone());
                    tokio::spawn(reading);
                }
                Ok(())
            }
        }
    }

    /// Reads every marketplace, its agent templates and its version 2 templates now, so that the
    /// first look at the Marketplace is quick. Safe to call again: callers at the same time share one run.
    pub async fn warm(&self) -> Result<()> {
        let running = {
            let mut state = self.state();
            if let Some(warming) = &state.warming {
                warming.clone()
            } else {
                let catalog = self.clone();
                let warming: Loading = async move {
                    let outcome = async {
                        catalog.init()?;
                        let ids: Vec<String> = catalog.state().records.iter().map(|record| record.id.clone()).collect();
                        futures_util::future::join_all(ids.iter().map(|id| async {
                            if catalog.ensure_marketplace(id, false, true).await.is_ok() {
                                let _ = futures_util::future::join(catalog.ensure_agents(id, true), catalog.v2_templates_of(id)).await;
                            }
                        }))
                        .await;
                        Ok(())
                    }
                    .await;
                    catalog.state().warming = None;
                    outcome
                }
                .boxed()
                .shared();
                state.warming = Some(warming.clone());
                warming
            }
        };
        running.await
    }

    /// Waits until every read that is going on in the background is done.
    pub async fn settled(&self) {
        loop {
            let (markets, agents, others): (Vec<Loading>, Vec<LoadingAgents>, Vec<Loading>) = {
                let state = self.state();
                let side = state.on_the_side.iter().filter(|read| read.peek().is_none());
                (
                    state.loading_markets.values().cloned().collect(),
                    state.loading_agents.values().cloned().collect(),
                    side.chain(&state.warming).cloned().collect(),
                )
            };
            if markets.is_empty() && agents.is_empty() && others.is_empty() {
                return;
            }
            for loading in markets.into_iter().chain(others) {
                let _ = loading.await;
            }
            for loading in agents {
                let _ = loading.await;
            }
        }
    }

    /// Reads every marketplace again now, without waiting for the hour. One read in the last few
    /// seconds is not repeated. A marketplace that can't be read keeps what it listed before, with
    /// its error; its agent templates are read again at the next browse. Gives the marketplaces as
    /// `marketplaces()` lists them.
    pub async fn refresh(&self) -> Result<Value> {
        self.init()?;
        let now = self.now();
        let records: Vec<Record> = self.state().records.clone();
        let recent = |record: &Record| {
            record.entries.is_some()
                && record.updated_at.is_some_and(|at| at != 0)
                && record.error.is_none()
                && now - record.updated_at.unwrap_or_default() < MARKETPLACE_REFRESH_FLOOR
        };
        let reads = records.iter().map(|record| self.ensure_marketplace(&record.id, !recent(record), true));
        for outcome in futures_util::future::join_all(reads).await {
            outcome?;
        }
        self.marketplaces().await
    }

    /// The marketplaces, the one that comes first being Botkins': `[{ id, name, source, builtIn, count?, updatedAt?, error? }]`.
    pub async fn marketplaces(&self) -> Result<Value> {
        self.init()?;
        let ids: Vec<String> = self.state().records.iter().map(|record| record.id.clone()).collect();
        for outcome in futures_util::future::join_all(ids.iter().map(|id| self.ensure_marketplace(id, false, false))).await {
            outcome?;
        }
        // The marketplaces as they are once all have been seen to: one that is read again in the
        // background may have been read by now, as the JavaScript's records, which are shared, show.
        let state = self.state();
        Ok(Value::Array(ids.iter().filter_map(|id| state.record(id)).map(marketplace_view).collect()))
    }

    /// Adds a marketplace by its source (a folder, an address or `owner/repo#ref`), which must have a catalog.
    pub async fn add_marketplace(&self, source: &Value) -> Result<Value> {
        self.init()?;
        let origin = marketplace_source(source)?;
        let source_text = js::string(source);
        let temporary = Record {
            id: js::head(&sha256_text(&source_text), 16).to_owned(),
            name: source_text.clone(),
            source: source_text.clone(),
            built_in: false,
            ..Record::default()
        };
        let Reading::Loaded(loaded) = self.read_marketplace(&temporary, &origin, true).await? else {
            return Err(Error::new("This repository has no marketplace.json."));
        };
        let id = loaded.id.clone();
        // The marketplace's id goes after the @ in every plugin id, so it is one word too.
        if plugin_name(&Value::from(id.as_str())).is_none() {
            return Err(Error::new("This marketplace's name is not one word of letters, digits, dots, dashes and underscores, so Botkins does not add it."));
        }
        let existing = self.state().record(&id).cloned();
        if existing.as_ref().is_some_and(|existing| existing.built_in || existing.source != source_text) {
            return Err(Error::new(format!("Marketplace id {id} is already registered from another source.")));
        }
        let mut record = existing.clone().unwrap_or_default();
        record.id = id.clone();
        record.name = loaded.name;
        record.source = source_text;
        record.built_in = existing.as_ref().is_some_and(|existing| existing.built_in);
        record.count = Some(Value::from(loaded.count));
        record.updated_at = Some(loaded.updated_at);
        record.entries = Some(loaded.entries);
        record.agent_entries = Some(loaded.agent_entries);
        record.source_info = Some(loaded.source_info);
        record.catalog_path = loaded.catalog_path;
        record.etag = loaded.etag;
        record.v2 = loaded.v2;
        record.v2_error = loaded.v2_error;
        record.agents = None;
        record.agents_at = None;
        record.agents_commit = None;
        record.v2_templates = None;
        let answer = json!({ "id": record.id, "name": record.name, "source": record.source, "builtIn": record.built_in, "count": record.count, "updatedAt": record.updated_at });
        self.state().set(record);
        self.save()?;
        Ok(answer)
    }

    /// Takes a marketplace away. The built-in ones stay.
    pub async fn remove_marketplace(&self, id: &Value) -> Result<()> {
        self.init()?;
        let id = js::string(&Value::from(assert_string(id, "Marketplace id", 300)?.as_str()));
        let Some(record) = self.state().record(&id).cloned() else { return Ok(()) };
        if record.built_in {
            return Err(Error::new("Built-in marketplaces cannot be removed."));
        }
        self.state().records.retain(|kept| kept.id != id);
        self.save()
    }

    /// One template file of a marketplace, read and checked as an imported template is.
    async fn read_agent_file(&self, origin: &Origin, path: &str) -> Result<Value> {
        let fetch = self.inner.fetch.as_ref();
        let bytes = match origin {
            Origin::Local { root, .. } => read_local_file(root, path)?.1,
            Origin::Github { repo, git_ref, .. } => fetch_plain(fetch, &github_raw_url(repo, git_ref, path), MAX_AGENT_FILE).await?,
            Origin::Url { url } => fetch_plain(fetch, &next_to_url(url, path)?, MAX_AGENT_FILE).await?,
        };
        if bytes.len() as u64 > MAX_AGENT_FILE {
            return Err(Error::new("That template file is too large."));
        }
        // `agents` stays format versions 1 and 2: version 3 is listed under `templates`.
        self.inner.templates.parse_file(&String::from_utf8_lossy(&bytes), &[1, 2])
    }

    // ── Format version 2: skills, packs and templates at the catalog's commit ──

    /// Every marketplace, read as `marketplaces()` reads them, the built-in Botkins one first.
    pub async fn v2_records(&self) -> Result<Vec<Record>> {
        self.init()?;
        let ids: Vec<String> = self.state().records.iter().map(|record| record.id.clone()).collect();
        let mut out = Vec::new();
        for outcome in futures_util::future::join_all(ids.iter().map(|id| self.ensure_marketplace(id, false, false))).await {
            out.push(outcome?);
        }
        Ok(out)
    }

    /// One marketplace, read, with the place its files are read from.
    pub async fn v2_record(&self, id: &Value) -> Result<Record> {
        self.init()?;
        let wanted = id.as_str().and_then(|id| self.state().record(id).map(|record| record.id.clone()));
        let Some(wanted) = wanted else { return Err(Error::new("That marketplace can't be found.")) };
        let mut loaded = self.ensure_marketplace(&wanted, false, false).await?;
        if loaded.source_info.is_none() {
            let origin = marketplace_source(&Value::from(loaded.source.as_str()))?;
            loaded.source_info = Some(origin.clone());
            if let Some(record) = self.state().record_mut(&wanted) {
                record.source_info = Some(origin);
            }
        }
        Ok(loaded)
    }

    /// One file of a version 2 catalog at the commit its listing was read at.
    pub async fn v2_file(&self, record: &Record, path: &str, limit: u64) -> Result<Vec<u8>> {
        let origin = match &record.source_info {
            Some(origin) => origin.clone(),
            None => marketplace_source(&Value::from(record.source.as_str()))?,
        };
        let safe = safe_relative_path(&Value::from(path), "catalog path")?;
        let bytes = match &origin {
            Origin::Local { root, .. } => read_local_file(root, &safe)?.1,
            Origin::Github { repo, .. } => {
                let Some(commit) = record.v2.as_ref().and_then(|v2| v2.text("commit")) else {
                    return Err(Error::new("Cannot read properties of undefined (reading 'commit')"));
                };
                fetch_plain(self.inner.fetch.as_ref(), &github_raw_url(repo, commit, &safe), limit).await?
            }
            Origin::Url { .. } => return Err(Error::new("This marketplace's files can't be read.")),
        };
        if bytes.len() as u64 > limit {
            return Err(Error::new("That catalog file is too large."));
        }
        Ok(bytes)
    }

    /// The catalog's plugins by name, for a pack's or a template's `name@range`.
    pub fn plugin_index(record: &Record) -> bk_base::Map {
        let mut index = bk_base::Map::new();
        for entry in record.entries.as_deref().unwrap_or_default() {
            if let Some(name) = plugin_name(entry.at("name")) {
                index.entry(name.clone()).or_insert_with(|| {
                    let mut found = json!({ "name": name });
                    if let Some(version) = entry.text("version") {
                        found["version"] = Value::from(version);
                    }
                    found
                });
            }
        }
        index
    }

    /// One `templates` file: a format version 3 template, checked as an imported template is.
    pub async fn v2_template_file(&self, record: &Record, entry: &Value) -> Result<Value> {
        let bytes = self.v2_file(record, entry.text("source").unwrap_or_default(), MAX_AGENT_FILE).await?;
        self.inner.templates.parse_file(&String::from_utf8_lossy(&bytes), &[3])
    }

    async fn v2_templates_of(&self, id: &str) -> Result<Vec<Value>> {
        let record = self.state().record(id).cloned().ok_or_else(|| Error::new("That marketplace can't be found."))?;
        self.v2_templates(&record).await
    }

    /// A marketplace's `templates` as the Bots list shows them, read once for each commit. A file
    /// that can't be read is left out.
    pub async fn v2_templates(&self, record: &Record) -> Result<Vec<Value>> {
        let Some(v2) = record.v2.as_ref().filter(|v2| !v2.list("templates").is_empty()) else { return Ok(Vec::new()) };
        let commit = v2.text("commit").unwrap_or_default().to_owned();
        if let Some(kept) = record.v2_templates.as_ref().filter(|kept| kept.text("commit") == Some(commit.as_str())) {
            return Ok(kept.list("list").to_vec());
        }
        let marketplace = marketplace_value(record);
        let settled = futures_util::future::join_all(v2.list("templates").iter().map(|entry| async {
            let template = self.v2_template_file(record, entry).await.ok()?;
            let mut agent = entry.clone();
            agent["template"] = template.clone();
            let mut listing = agent_listing(&agent, &marketplace);
            listing["kind"] = Value::from("template");
            listing["format"] = Value::from(3);
            listing["commit"] = Value::from(commit.as_str());
            if truthy(template.at("requires")) {
                listing["requires"] = template.at("requires").clone();
            }
            if let Some(routines) = template.at("bundle").get("routines").filter(|routines| truthy(routines)) {
                listing["routines"] = Value::from(routines.as_array().map_or(0, Vec::len));
            }
            Some(listing)
        }))
        .await;
        let list: Vec<Value> = settled.into_iter().flatten().collect();
        if let Some(kept) = self.state().record_mut(&record.id) {
            kept.v2_templates = Some(json!({ "commit": commit, "list": list }));
        }
        self.save()?;
        Ok(list)
    }

    /// The templates a marketplace offers, read once for each read of its catalog. A file that
    /// can't be read now keeps the copy read before, if there is one; one that was never read is left out.
    async fn ensure_agents(&self, id: &str, wait_for_revalidate: bool) -> Result<Vec<Value>> {
        let record = self.ensure_marketplace(id, false, wait_for_revalidate).await?;
        let entries = record.agent_entries.clone().unwrap_or_default();
        if entries.is_empty() {
            return Ok(Vec::new());
        }
        if let (Some(agents), Some(at)) = (&record.agents, record.agents_at)
            && at != 0
            && at >= record.updated_at.unwrap_or(0)
        {
            return Ok(agents.clone());
        }
        if let (Some(agents), Some(commit)) = (&record.agents, &record.agents_commit)
            && record.v2.as_ref().and_then(|v2| v2.text("commit")) == Some(commit.as_str())
            && agents.len() == entries.len()
        {
            let agents = agents.clone();
            let now = self.now();
            if let Some(kept) = self.state().record_mut(id) {
                kept.agents_at = Some(now);
            }
            return Ok(agents);
        }
        let loading = {
            let mut state = self.state();
            if let Some(loading) = state.loading_agents.get(id) {
                loading.clone()
            } else {
                let (catalog, id_owned, record) = (self.clone(), id.to_owned(), record.clone());
                let loading: LoadingAgents = async move {
                    let outcome = catalog.read_agents(&id_owned, &record, entries).await;
                    catalog.state().loading_agents.remove(&id_owned);
                    outcome
                }
                .boxed()
                .shared();
                state.loading_agents.insert(id.to_owned(), loading.clone());
                loading
            }
        };
        loading.await
    }

    async fn read_agents(&self, id: &str, record: &Record, entries: Vec<Value>) -> Result<Vec<Value>> {
        let before: HashMap<String, Value> = record
            .agents
            .iter()
            .flatten()
            .map(|agent| (format!("{}\0{}", js::string(agent.at("name")), js::string(agent.at("source"))), agent.clone()))
            .collect();
        let origin = match &record.source_info {
            Some(origin) => origin.clone(),
            None => match marketplace_source(&Value::from(record.source.as_str())) {
                Ok(origin) => origin,
                Err(_) => return Ok(record.agents.clone().unwrap_or_default()),
            },
        };
        let pinned = match (&origin, record.v2.as_ref().and_then(|v2| v2.text("commit"))) {
            (Origin::Github { .. }, Some(commit)) => Some(commit.to_owned()),
            _ => None,
        };
        let read_from = match (&origin, &pinned) {
            (Origin::Github { repo, path, url, .. }, Some(commit)) => {
                Origin::Github { repo: repo.clone(), git_ref: commit.clone(), path: path.clone(), url: url.clone() }
            }
            _ => origin,
        };
        use futures_util::StreamExt as _;
        let mut read: Vec<Option<Value>> = vec![None; entries.len()];
        let before = Arc::new(before);
        let count = entries.len();
        let results: Vec<(usize, Option<Value>)> = futures_util::stream::iter(entries.into_iter().enumerate())
            .map(|(index, entry)| {
                let (catalog, origin, before) = (self.clone(), read_from.clone(), before.clone());
                async move {
                    let source = entry.text("source").unwrap_or_default().to_owned();
                    let found = match catalog.read_agent_file(&origin, &source).await {
                        Ok(template) => {
                            let mut agent = entry.clone();
                            agent["template"] = template;
                            Some(agent)
                        }
                        Err(_) => before.get(&format!("{}\0{}", js::string(entry.at("name")), js::string(entry.at("source")))).map(|kept| {
                            let mut agent = entry.clone();
                            agent["template"] = kept.at("template").clone();
                            agent
                        }),
                    };
                    (index, found)
                }
            })
            .buffer_unordered(AGENT_FETCH_CONCURRENCY.min(count))
            .collect()
            .await;
        for (index, found) in results {
            read[index] = found;
        }
        let agents: Vec<Value> = read.into_iter().flatten().collect();
        let now = self.now();
        if let Some(kept) = self.state().record_mut(id) {
            kept.agents = Some(agents.clone());
            kept.agents_at = Some(now);
            kept.agents_commit = pinned;
        }
        self.save()?;
        Ok(agents)
    }

    /// The agent templates of every marketplace (the built-in Botkins catalog first), each in its
    /// catalog's own order: `{ agents, categories }`. `categories` counts what the search and the
    /// marketplace leave, before the category itself narrows the list.
    pub async fn agents(&self, query: &Value) -> Result<Value> {
        self.init()?;
        let options = if query.is_object() { query.clone() } else { json!({}) };
        if let Some(text) = options.get("query")
            && !text.as_str().is_some_and(|text| js::len(text) <= 200 && !text.contains('\0'))
        {
            return Err(Error::new("That search is too long."));
        }
        let text = options.text("query").map(|text| js::trim(text).to_lowercase()).unwrap_or_default();
        let marketplace_filter = if truthy(options.at("marketplace")) { Some(assert_string(options.at("marketplace"), "Marketplace id", 300)?) } else { None };
        let category = if truthy(options.at("category")) { Some(assert_string(options.at("category"), "Category", 300)?) } else { None };
        let matches = |listing: &Value| -> bool {
            if text.is_empty() {
                return true;
            }
            let mut parts: Vec<String> =
                ["name", "role", "summary", "categoryName"].iter().filter(|key| truthy(listing.at(key))).map(|key| js::string(listing.at(key))).collect();
            parts.extend(listing.list("keywords").iter().filter(|keyword| truthy(keyword)).map(js::string));
            parts.join(" ").to_lowercase().contains(&text)
        };
        let mut found: Vec<Value> = Vec::new();
        let first_party = first_party_marketplace();
        // The app's own templates come first, the Home starters before the rest.
        if marketplace_filter.is_none() || marketplace_filter.as_deref() == first_party.text("id") {
            for entry in &self.inner.bundled {
                let listing = bundled_listing(entry);
                if matches(&listing) {
                    found.push(listing);
                }
            }
        }
        let targets: Vec<String> = self
            .state()
            .records
            .iter()
            .filter(|record| marketplace_filter.as_deref().is_none_or(|wanted| record.id == wanted))
            .map(|record| record.id.clone())
            .collect();
        let loaded = futures_util::future::join_all(targets.iter().map(|id| self.ensure_agents(id, false))).await;
        for (id, agents) in targets.iter().zip(loaded) {
            let agents = agents?;
            let Some(record) = self.state().record(id).cloned() else { continue };
            let marketplace = marketplace_value(&record);
            for agent in &agents {
                let listing = agent_listing(agent, &marketplace);
                if matches(&listing) {
                    found.push(listing);
                }
            }
        }
        let mut counts: Vec<(String, u64)> = Vec::new();
        for listing in &found {
            let key = listing.text("category").unwrap_or("other").to_owned();
            match counts.iter_mut().find(|(kept, _)| *kept == key) {
                Some((_, count)) => *count += 1,
                None => counts.push((key, 1)),
            }
        }
        let mut categories: Vec<Value> =
            counts.into_iter().map(|(id, count)| json!({ "id": id, "name": agent_category_name(&id).unwrap_or("Other"), "count": count })).collect();
        categories.sort_by(|a, b| {
            b.at("count")
                .as_u64()
                .cmp(&a.at("count").as_u64())
                .then_with(|| locale_compare(a.text("name").unwrap_or_default(), b.text("name").unwrap_or_default()))
        });
        let agents: Vec<Value> = match &category {
            Some(category) => found.into_iter().filter(|listing| listing.text("category").unwrap_or("other") == category).collect(),
            None => found,
        };
        Ok(json!({ "agents": agents, "categories": categories }))
    }

    /// One template with the instructions and any skill and routine definitions Create a bot shows.
    pub async fn agent_template(&self, id: &Value) -> Result<Value> {
        self.init()?;
        let id = assert_string(id, "Template id", 300)?;
        let (at, units) = (id.rfind('@'), js::len(&id));
        let cut = at.map_or(0, |at| js::len(&id[..at]) + 1);
        let after = js::slice(&id, cut, units).to_owned();
        let name = js::slice(&id, 0, at.map_or(units.saturating_sub(1), |at| js::len(&id[..at]))).to_owned();
        let first_party = first_party_marketplace();
        if Some(after.as_str()) == first_party.text("id") {
            let Some(entry) = self.inner.bundled.iter().find(|item| item.text("name") == Some(name.as_str())) else {
                return Err(Error::new("That template is no longer in Botkins."));
            };
            let mut out = bundled_listing(entry);
            out["instructions"] = entry.at("template").at("instructions").clone();
            if truthy(entry.at("template").at("bundle")) {
                out["bundle"] = entry.at("template").at("bundle").clone();
            }
            return Ok(out);
        }
        let record_id = at.filter(|at| *at > 0).and_then(|_| self.state().record(&after).map(|record| record.id.clone()));
        let Some(record_id) = record_id else { return Err(Error::new("That template can't be found.")) };
        let agents = self.ensure_agents(&record_id, false).await?;
        let record = self.state().record(&record_id).cloned().unwrap_or_default();
        let Some(agent) = agents.iter().find(|item| item.text("name") == Some(name.as_str())) else {
            return Err(Error::new(format!("That template is no longer in {}.", record.name)));
        };
        let mut out = agent_listing(agent, &marketplace_value(&record));
        out["instructions"] = agent.at("template").at("instructions").clone();
        if truthy(agent.at("template").at("bundle")) {
            out["bundle"] = agent.at("template").at("bundle").clone();
        }
        Ok(out)
    }

    fn folder_listing(folder: &Value) -> Value {
        let mut out = json!({ "id": folder.at("id"), "name": folder.at("name"), "marketplace": "folder" });
        for key in ["description", "version", "author", "homepage", "repository", "license", "keywords"] {
            if truthy(folder.at(key)) {
                out[key] = folder.at(key).clone();
            }
        }
        out["installed"] = Value::Bool(true);
        out
    }

    /// The plugins of the marketplaces and the folders added, by name, fifty to a page:
    /// `{ plugins, cursor? }`. `query` is a text, or `{ query?, marketplace?, cursor? }`.
    pub async fn browse(&self, query: &Value) -> Result<Value> {
        self.init()?;
        let options = if query.is_string() {
            json!({ "query": query })
        } else if truthy(query) {
            query.clone()
        } else {
            json!({})
        };
        let text = match options.get("query") {
            None => String::new(),
            Some(text) => match text.as_str().filter(|text| !text.contains('\0') && js::len(text) <= 200) {
                Some(text) => text.to_owned(),
                None => return Err(Error::new("Plugin query must be at most 200 characters.")),
            },
        };
        let marketplace_filter = if truthy(options.at("marketplace")) { Some(assert_string(options.at("marketplace"), "Marketplace id", 300)?) } else { None };
        let cursor = if truthy(options.at("cursor")) { parse_int(&js::string(options.at("cursor"))) } else { 0.0 };
        let offset = if cursor.is_finite() && cursor >= 0.0 { cursor as usize } else { 0 };
        let wanted = text.to_lowercase();
        let haystack = |listing: &Value| -> String {
            let mut parts: Vec<String> = ["name", "description"].iter().filter(|key| truthy(listing.at(key))).map(|key| js::string(listing.at(key))).collect();
            parts.extend(listing.list("keywords").iter().filter(|keyword| truthy(keyword)).map(js::string));
            parts.join(" ").to_lowercase()
        };
        let targets: Vec<String> = self
            .state()
            .records
            .iter()
            .filter(|record| marketplace_filter.as_deref().is_none_or(|wanted| record.id == wanted))
            .map(|record| record.id.clone())
            .collect();
        let loaded = futures_util::future::join_all(targets.iter().map(|id| self.ensure_marketplace(id, false, false))).await;
        let mut records: Vec<Value> = Vec::new();
        for outcome in loaded {
            outcome?;
        }
        let current: Vec<Record> = {
            let state = self.state();
            targets.iter().filter_map(|id| state.record(id).cloned()).collect()
        };
        for marketplace in current {
            for entry in marketplace.entries.as_deref().unwrap_or_default() {
                let Some(listing) = listing_from_entry(entry, &marketplace.id) else { continue };
                if !text.is_empty() && !haystack(&listing).contains(&wanted) {
                    continue;
                }
                records.push(listing);
            }
        }
        let folders = self.state().folders.clone();
        for folder in &folders {
            let listing = Self::folder_listing(folder);
            if (text.is_empty() || haystack(&listing).contains(&wanted)) && marketplace_filter.as_deref().is_none_or(|wanted| wanted == "folder") {
                records.push(listing);
            }
        }
        records.sort_by(|a, b| {
            locale_compare(a.text("name").unwrap_or_default(), b.text("name").unwrap_or_default())
                .then_with(|| locale_compare(a.text("marketplace").unwrap_or_default(), b.text("marketplace").unwrap_or_default()))
        });
        let page: Vec<Value> = records.iter().skip(offset).take(50).cloned().collect();
        let mut out = json!({ "plugins": page });
        if offset + page.len() < records.len() {
            out["cursor"] = Value::from((offset + page.len()).to_string());
        }
        Ok(out)
    }

    async fn resolve_listing(&self, id: &Value) -> Result<Resolved> {
        let id = assert_string(id, "Plugin id", 300)?;
        let folder = self.state().folders.iter().find(|folder| folder.text("id") == Some(id.as_str())).cloned();
        if let Some(folder) = folder {
            return Ok(Resolved {
                listing: Self::folder_listing(&folder),
                entry: Some(folder.at("entry").clone()),
                source: Source::Local { path: PathBuf::from(folder.text("path").unwrap_or_default()) },
            });
        }
        let at = id.rfind('@').filter(|at| *at > 0);
        let Some(at) = at else { return Err(Error::new("Plugin id must be name@marketplace.")) };
        let marketplace_id = &id[at + 1..];
        let known = self.state().record(marketplace_id).map(|record| record.id.clone());
        let Some(known) = known else { return Err(Error::new(format!("Unknown marketplace: {marketplace_id}"))) };
        self.ensure_marketplace(&known, false, false).await?;
        let marketplace = self.state().record(&known).cloned().unwrap_or_default();
        // The same reading as the listing: an entry that the listing leaves out cannot be resolved.
        let wanted = &id[..at];
        let entry = marketplace.entries.as_deref().unwrap_or_default().iter().find(|candidate| {
            listing_from_entry(candidate, &marketplace.id).and_then(|listing| listing.text("name").map(str::to_owned)).as_deref() == Some(wanted)
        });
        let Some(entry) = entry else { return Err(Error::new(format!("Unknown plugin: {id}"))) };
        let Some(listing) = listing_from_entry(entry, &marketplace.id) else { return Err(Error::new(format!("Unknown plugin: {id}"))) };
        let catalog = match &marketplace.source_info {
            Some(origin) => origin.clone(),
            None => marketplace_source(&Value::from(marketplace.source.as_str()))?,
        };
        let source = normalize_source(entry.at("source"), &catalog)?;
        Ok(Resolved { listing, entry: Some(entry.clone()), source })
    }

    async fn review(&self, id: &Value) -> Result<Review> {
        let resolved = self.resolve_listing(id).await?;
        let Read { loaded, parsed } = read_plugin_source(self.inner.fetch.as_ref(), &resolved.source).await?;
        let revision = hash_files(&loaded.files);
        let mut listing = listing_details(&resolved.listing, resolved.entry.as_ref());
        listing["name"] = parsed.at("name").clone();
        for (key, value) in normalize_metadata(parsed.at("manifest")) {
            listing[key.as_str()] = value;
        }
        let preview = public_preview(&parsed, &listing, &revision);
        Ok(Review { revision, files: loaded.files, preview })
    }

    /// What a person reviews before a plugin is installed: its listing with its contents,
    /// settings, warnings and revision.
    pub async fn preview(&self, id: &Value) -> Result<Value> {
        self.init()?;
        Ok(self.review(id).await?.preview)
    }

    /// Keeps a plugin's reviewed bytes in a read-only folder and gives the folder, the preview and
    /// the revision. With `revision`, the bytes must still be the ones that were reviewed.
    pub async fn materialize(&self, id: &Value, revision: Option<&Value>) -> Result<Value> {
        self.init()?;
        if let Some(revision) = revision
            && !revision.as_str().is_some_and(|text| text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        {
            return Err(Error::new("Plugin revision must be a SHA-256 hash."));
        }
        // Hash and install the same in-memory bytes. A preview does not need to keep a second copy of
        // every file or hold an entire plugin in memory indefinitely.
        let review = self.review(id).await?;
        if let Some(revision) = revision.and_then(Value::as_str)
            && review.revision != revision
        {
            return Err(Error::new(format!("Plugin {} changed after revision {revision} was reviewed; preview it again.", js::string(id))));
        }
        let (dir, plugin_dir) = (self.dir(), self.plugin_dir());
        let folder = write_snapshot(&plugin_dir, &dir, &js::string(id), &review.revision, &review.files)?;
        locked(&self.inner.active).insert(folder.clone());
        Ok(json!({ "folder": folder.to_string_lossy(), "preview": review.preview, "revision": review.revision }))
    }

    /// Adds a plugin that is a folder of this computer.
    pub async fn add_folder(&self, folder: &Value) -> Result<Value> {
        self.init()?;
        let folder = assert_string(folder, "Plugin folder", 2000)?;
        if !Path::new(&folder).has_root() {
            return Err(Error::new("Plugin folders must use an absolute path."));
        }
        let source = PathBuf::from(resolve(&folder));
        let info = lstat(&source)?;
        if info.file_type().is_symlink() || !info.is_dir() {
            return Err(Error::new("Plugin folder must be a real directory."));
        }
        let real = real_path(&source)?;
        let dir = self.dir();
        if local_path_is_within(&real, &dir) {
            return Err(Error::new("A plugin folder must be outside the catalog's host-owned folder."));
        }
        let local = read_local_files(&real, false)?;
        let real_text = real.to_string_lossy().into_owned();
        let parsed = parse_plugin_files(&local.files, Some(&real_text))?;
        let path_id = js::head(&sha256_text(&real_text), 12).to_owned();
        let name = parsed.at("name").clone();
        let listing = listing_details(
            &json!({ "id": format!("{}@folder-{path_id}", js::string(&name)), "name": name, "marketplace": "folder" }),
            Some(parsed.at("manifest")),
        );
        let id = js::string(listing.at("id"));
        let revision = hash_files(&local.files);
        let preview = public_preview(&parsed, &listing, &revision);
        let materialized = write_snapshot(&self.plugin_dir(), &dir, &id, &revision, &local.files)?;
        locked(&self.inner.active).insert(materialized.clone());
        let mut item = json!({ "id": id, "path": real_text, "entry": { "name": name, "source": "." }, "name": name });
        for (key, value) in normalize_metadata(parsed.at("manifest")) {
            item[key.as_str()] = value;
        }
        item["installedAt"] = Value::from(self.now());
        {
            let mut state = self.state();
            match state.folders.iter_mut().find(|kept| kept.text("id") == Some(id.as_str())) {
                Some(kept) => *kept = item,
                None => state.folders.push(item),
            }
        }
        self.save()?;
        Ok(json!({ "folder": materialized.to_string_lossy(), "preview": preview, "revision": revision }))
    }

    /// Forgets a folder plugin's listing after the host has uninstalled it. Reviewed and
    /// materialized bytes remain available to already-running sessions; a later `add_folder` makes
    /// the listing again with the same id.
    pub async fn forget_folder(&self, id: &Value) -> Result<()> {
        self.init()?;
        let id = js::string(&Value::from(assert_string(id, "Plugin id", 300)?.as_str()));
        let before = self.state().folders.len();
        self.state().folders.retain(|folder| folder.text("id") != Some(id.as_str()));
        if self.state().folders.len() == before {
            return Ok(());
        }
        self.save()
    }

    /// Takes away the copies that nothing refers to, under the catalog's own folder, and says which.
    /// Callers pass the copies that running sessions still use. The copies this catalog made are
    /// kept too, so that a confirmation that is still open cannot lose its bytes.
    pub async fn prune_snapshots(&self, current_folders: &[Value]) -> Result<Vec<String>> {
        self.init()?;
        let (dir, plugin_dir) = (self.dir(), self.plugin_dir());
        let mut keep: HashSet<PathBuf> = locked(&self.inner.active).clone();
        for folder in current_folders {
            let folder = assert_string(folder, "Snapshot folder", 2000)?;
            let real = PathBuf::from(resolve(&folder));
            if !local_path_is_within(&real, &plugin_dir) {
                return Err(Error::new("Snapshot cleanup may only use folders in the catalog's host-owned folder."));
            }
            assert_no_symlink_path(&real, Some(&dir))?;
            keep.insert(real);
        }
        let mut removed = Vec::new();
        for plugin_entry in sorted_entries(&plugin_dir)? {
            let kind = plugin_entry.file_type().map_err(|error| fs_error("scandir", &plugin_entry.path(), &error))?;
            let name = plugin_entry.file_name().to_string_lossy().into_owned();
            if kind.is_symlink() {
                return Err(Error::new(format!("Host-owned plugin path contains a symlink: {name}")));
            }
            if !kind.is_dir() {
                continue;
            }
            let plugin_folder = plugin_dir.join(&name);
            for revision_entry in sorted_entries(&plugin_folder)? {
                let kind = revision_entry.file_type().map_err(|error| fs_error("scandir", &revision_entry.path(), &error))?;
                let revision_name = revision_entry.file_name().to_string_lossy().into_owned();
                if kind.is_symlink() {
                    return Err(Error::new(format!("Host-owned plugin path contains a symlink: {revision_name}")));
                }
                if !kind.is_dir() {
                    continue;
                }
                let snapshot = plugin_folder.join(&revision_name);
                if keep.contains(&snapshot) {
                    continue;
                }
                let _ = fs::remove_dir_all(&snapshot);
                removed.push(snapshot.to_string_lossy().into_owned());
            }
        }
        Ok(removed)
    }
}

/// The entries of a folder by name (the order a listing gives them in on the systems the JavaScript host ran on).
fn sorted_entries(folder: &Path) -> Result<Vec<fs::DirEntry>> {
    let mut entries: Vec<fs::DirEntry> = fs::read_dir(folder).map_err(|error| fs_error("scandir", folder, &error))?.flatten().collect();
    entries.sort_by_key(fs::DirEntry::file_name);
    Ok(entries)
}

/// A bundled template as a client lists it: a marketplace listing with the template contract's fields.
fn bundled_listing(entry: &Value) -> Value {
    let mut agent = json!({ "name": entry.at("name"), "category": entry.at("category"), "author": "Botkins" });
    if truthy(entry.at("keywords")) {
        agent["keywords"] = entry.at("keywords").clone();
    }
    agent["template"] = entry.at("template").clone();
    let mut listing = agent_listing(&agent, &first_party_marketplace());
    if let Some(contract) = contract_of(entry).as_object() {
        for (key, value) in contract {
            listing[key.as_str()] = value.clone();
        }
    }
    if truthy(entry.at("starter")) {
        listing["starter"] = Value::Bool(true);
    }
    listing
}

/// A copy's check and mark, and the reading of a folder, which need no catalog.
pub use crate::plugin_files::{inspect_plugin, snapshot_stamp, verify_snapshot};
