//! Reads and installs the skills a marketplace lists itself, for its templates and packs: previews the manifest and pins every file by its
//! Git blob.
//!
//! This follows `desktop/desktop/skills-catalog.mjs`. A skill is looked at first ([`SkillsCatalog::listing_preview`]): its manifest is read
//! and each of its files is pinned by the blob id Git gives it. Installing asks for those pinned files again and refuses any that is not the
//! reviewed one. What keeps the skills on this computer is the [`SkillIntegrations`] trait; the network is [`SkillsFetch`].

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use async_trait::async_trait;
use bk_base::os::MetadataExt as _;
use bk_base::{Error, Json, Map, Result, Value, js, json, refuse};
use sha1::{Digest as _, Sha1};
use tokio::time::Instant;

use crate::install_bots::install_bots;
use crate::plugin_files::{fs_error, lstat, real_path};
use crate::skill_format::{parse_skill, slug};
use crate::skill_import::{MAX_ENTRIES, MAX_SKILLS, MAX_UNPACKED, SkillFolders, check_path, import_files};
use crate::util::{cmp_utf16, parse_json, sorted_like_js, v8_json_error};

const PREVIEW_TTL_MS: i64 = 10 * 60_000;
/// How many previews are kept; the one kept longest is dropped.
const CACHE_SIZE: usize = 64;
const TIMED_OUT: &str = "The operation was aborted due to timeout";

/// An answer of the network: the status, and the body up to one byte more than was allowed.
pub struct Answer {
    pub status: u16,
    pub body: Vec<u8>,
}

/// Reads an address. The one the program uses is [`HttpSkillsFetch`]; a test gives its own.
#[async_trait]
pub trait SkillsFetch: Send + Sync {
    /// Asks for `url` with this `Accept` header. A body longer than `max` need not be read past `max + 1` bytes. An answer that is not there
    /// by `deadline` is the error "The operation was aborted due to timeout".
    async fn get(&self, url: &str, accept: &str, max: usize, deadline: Instant) -> Result<Answer>;
}

/// The program's own way to read an address: HTTPS by `reqwest`, following redirects as `fetch` does.
pub struct HttpSkillsFetch {
    client: reqwest::Client,
}

impl HttpSkillsFetch {
    pub fn new() -> Result<Self> {
        let client = reqwest::Client::builder().user_agent("Botkins-skills-catalog/1.0").build().map_err(|error| Error::system(error.to_string()))?;
        Ok(Self { client })
    }
}

#[async_trait]
impl SkillsFetch for HttpSkillsFetch {
    async fn get(&self, url: &str, accept: &str, max: usize, deadline: Instant) -> Result<Answer> {
        let read = async {
            let mut response = self.client.get(url).header("Accept", accept).send().await.map_err(|_| Error::new("fetch failed"))?;
            let status = response.status().as_u16();
            let mut body = Vec::new();
            if (200..300).contains(&status) {
                while let Some(chunk) = response.chunk().await.map_err(|_| Error::new("terminated"))? {
                    body.extend_from_slice(&chunk);
                    if body.len() > max {
                        break;
                    }
                }
            }
            Ok(Answer { status, body })
        };
        tokio::time::timeout_at(deadline, read).await.unwrap_or_else(|_| Err(Error::new(TIMED_OUT)))
    }
}

/// What keeps the skills of this computer: the shared skills, each bot's own, and what was installed from a marketplace.
pub trait SkillIntegrations: SkillFolders + Send + Sync {
    /// The workspace state (its `bots` say which bots exist).
    fn state(&self) -> Value;
    /// What a marketplace listing installed under this skill name (`skillState.listings`).
    fn listing_of(&self, name: &str) -> Option<Value>;
    fn remember_listing(&self, name: &str, meta: &Value);
    /// The names of the shared skills now.
    fn skill_names(&self) -> Vec<String>;
    /// Whether a bot can take the skill (it refuses with the reason).
    fn check_bot_catalog_skill(&self, bot_id: &str, files: &[(String, Vec<u8>)], meta: &Value) -> Result<()>;
    fn install_bot_catalog_skill(&self, bot_id: &str, files: &[(String, Vec<u8>)], executable: &HashSet<String>, meta: &Value) -> Result<()>;
    /// The skills changed.
    fn changed(&self);
}

/// A file's Git blob id: what a folder catalog's files are pinned by, as a repository's are.
pub fn blob_id(bytes: &[u8]) -> String {
    let mut hash = Sha1::new();
    hash.update(format!("blob {}\0", bytes.len()));
    hash.update(bytes);
    crate::util::hex(&hash.finalize())
}

/// One file of a skill, pinned by its blob, at `path` inside the skill.
#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub path: String,
    pub sha: String,
    pub size: u64,
    pub executable: bool,
}

fn safe_size(value: &Value) -> Option<u64> {
    let number = value.as_f64().filter(|_| value.is_number())?;
    (number.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&number)).then_some(number as u64)
}

fn is_sha(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_mode(text: &str) -> bool {
    text == "100644" || text == "100755"
}

fn file_entry(path: &str, item: &Value) -> Result<Entry> {
    check_path(path)?;
    let (mode, sha) = (js::string(item.at("mode")), js::string(item.at("sha")));
    match safe_size(item.at("size")) {
        Some(size) if is_mode(&mode) && is_sha(&sha) => Ok(Entry { path: path.to_owned(), sha, size, executable: mode == "100755" }),
        _ => refuse!("This skill contains an unsupported file."),
    }
}

/// `item.path`, which a Git tree always has as a text.
fn path_of<'a>(item: &'a Value, variable: &str) -> Result<&'a str> {
    match item.get("path").and_then(Value::as_str) {
        Some(path) => Ok(path),
        None => refuse!("{variable}.path.startsWith is not a function"),
    }
}

/// Every file below `prefix` in a Git tree, within the import's limits.
fn files_under(tree: &[Value], prefix: &str) -> Result<Vec<Entry>> {
    let mut entries: Vec<Entry> = Vec::new();
    let mut total: u64 = 0;
    for item in tree {
        let path = path_of(item, "item")?;
        if !path.starts_with(prefix) || item.at("type") == "tree" {
            continue;
        }
        let entry = file_entry(js::slice(path, js::len(prefix), js::len(path)), item)?;
        total += entry.size;
        if total > MAX_UNPACKED as u64 || entries.len() >= MAX_ENTRIES {
            refuse!("This catalog skill is too large.");
        }
        entries.push(entry);
    }
    Ok(entries)
}

/// A skill folder of a catalog folder, as a Git tree lists it.
pub struct LocalTree {
    pub tree: Vec<Value>,
    pub blobs: HashMap<String, Vec<u8>>,
}

const LINK_REFUSED: &str = "This catalog skill contains a symbolic link, so it isn't installed.";

/// A skill folder in a catalog folder on this computer, as a Git tree lists one: every regular file with its mode, size and blob id. A
/// link anywhere below the catalog's folder is refused.
pub fn local_tree(root: &Path, path: &str) -> Result<LocalTree> {
    let mut folder = real_path(root)?;
    for part in path.split('/') {
        check_path(part)?;
        folder = folder.join(part);
        match std::fs::symlink_metadata(&folder) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => refuse!("The skill's folder is not in the catalog."),
            Err(error) => return Err(fs_error("lstat", &folder, &error)),
            Ok(info) if info.file_type().is_symlink() => refuse!("{LINK_REFUSED}"),
            Ok(_) => {}
        }
    }
    let mut out = LocalTree { tree: Vec::new(), blobs: HashMap::new() };
    let mut total: u64 = 0;
    visit(&folder, path, &mut out, &mut total)?;
    Ok(out)
}

fn visit(dir: &Path, prefix: &str, out: &mut LocalTree, total: &mut u64) -> Result<()> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map_err(|error| fs_error("scandir", dir, &error))?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort_by(|a, b| cmp_utf16(a, b));
    for name in names {
        if name == ".git" {
            continue;
        }
        let full = dir.join(&name);
        let rel = format!("{prefix}/{name}");
        let info = lstat(&full)?;
        if info.file_type().is_symlink() {
            refuse!("{LINK_REFUSED}");
        }
        if info.is_dir() {
            visit(&full, &rel, out, total)?;
            continue;
        }
        if !info.is_file() {
            refuse!("This skill contains an unsupported file.");
        }
        *total += info.len();
        if *total > MAX_UNPACKED as u64 || out.tree.len() >= MAX_ENTRIES {
            refuse!("This catalog skill is too large.");
        }
        let bytes = std::fs::read(&full).map_err(|error| fs_error("open", &full, &error))?;
        let sha = blob_id(&bytes);
        let mode = if info.mode() & 0o111 != 0 { "100755" } else { "100644" };
        out.tree.push(json!({ "path": rel, "type": "blob", "mode": mode, "size": bytes.len(), "sha": sha }));
        out.blobs.insert(sha, bytes);
    }
    Ok(())
}

/// What a preview keeps until the skill is installed.
#[derive(Clone)]
struct Preview {
    /// The marketplace listing it came from.
    listing: Value,
    base: String,
    /// The folder of a catalog on this computer.
    local: Option<PathBuf>,
    entries: Vec<Entry>,
    bytes: Vec<u8>,
    skill_id: String,
}

struct Kept<T> {
    value: T,
    expires: i64,
}

struct Cache<T> {
    rows: Vec<(String, Kept<T>)>,
}

impl<T: Clone> Cache<T> {
    fn new() -> Self {
        Self { rows: Vec::new() }
    }
    fn put(&mut self, key: &str, value: T, ttl: i64, now: i64) {
        let kept = Kept { value, expires: now + ttl };
        match self.rows.iter_mut().find(|(known, _)| known == key) {
            Some(row) => row.1 = kept,
            None => {
                if self.rows.len() >= CACHE_SIZE {
                    self.rows.remove(0);
                }
                self.rows.push((key.to_owned(), kept));
            }
        }
    }
    fn get(&self, key: &str, now: i64) -> Option<T> {
        self.rows.iter().find(|(known, _)| known == key).filter(|(_, kept)| kept.expires > now).map(|(_, kept)| kept.value.clone())
    }
}

struct Inner {
    integrations: Arc<dyn SkillIntegrations>,
    fetch: Arc<dyn SkillsFetch>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    previews: Mutex<Cache<Preview>>,
}

/// The catalog. It is cheap to copy; copies share their previews.
#[derive(Clone)]
pub struct SkillsCatalog {
    inner: Arc<Inner>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// An install that is ready: what it is called, what it would replace, and the step that does it.
pub struct Plan {
    pub name: String,
    pub conflicts: Vec<String>,
    commit: Box<dyn FnOnce() -> Result<Value> + Send>,
}

impl Plan {
    /// Installs the skill: `{ added, conflicts, bots? }`.
    pub fn commit(self) -> Result<Value> {
        (self.commit)()
    }
}

impl SkillsCatalog {
    pub fn new(integrations: Arc<dyn SkillIntegrations>, fetch: Arc<dyn SkillsFetch>) -> Self {
        Self::with_clock(integrations, fetch, Arc::new(bk_base::now_ms))
    }

    /// The same, with its own clock (milliseconds since 1970), for tests.
    pub fn with_clock(integrations: Arc<dyn SkillIntegrations>, fetch: Arc<dyn SkillsFetch>, clock: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Self { inner: Arc::new(Inner { integrations, fetch, clock, previews: Mutex::new(Cache::new()) }) }
    }

    fn now(&self) -> i64 {
        (self.inner.clock)()
    }

    async fn fetch_bytes(&self, url: &str, max: usize, deadline: Instant, raw: bool) -> Result<Vec<u8>> {
        let accept = if raw { "application/vnd.github.raw+json" } else { "application/json" };
        let answer = self.inner.fetch.get(url, accept, max, deadline).await?;
        if !(200..300).contains(&answer.status) {
            refuse!("The skills catalog request failed (HTTP {}).", answer.status);
        }
        if answer.body.len() > max {
            refuse!("The catalog response is too large.");
        }
        Ok(answer.body)
    }

    async fn json(&self, url: &str, limit: usize, deadline: Instant) -> Result<Value> {
        let bytes = self.fetch_bytes(url, limit, deadline, false).await?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        match parse_json(&text) {
            Some(value) => Ok(value),
            None => Err(Error::new(v8_json_error(&text))),
        }
    }

    /// A SKILL.md's bytes, by its blob.
    async fn read_blob(&self, base: &str, entry: &Value, deadline: Instant) -> Result<Vec<u8>> {
        let (mode, sha) = (js::string(entry.at("mode")), js::string(entry.at("sha")));
        match safe_size(entry.at("size")).filter(|size| *size <= 256_000) {
            Some(size) if is_mode(&mode) && is_sha(&sha) => self.fetch_bytes(&format!("{base}blobs/{sha}"), size as usize, deadline, true).await,
            _ => refuse!("Cannot preview this SKILL.md."),
        }
    }

    fn keep_preview(&self, preview: Preview) -> String {
        let token = bk_base::uuid();
        locked(&self.inner.previews).put(&token, preview, PREVIEW_TTL_MS, self.now());
        token
    }

    /// The tree of a repository at a commit: its files, as Git lists them.
    async fn repository_tree(&self, base: &str, reference: &str, limit: usize, deadline: Instant) -> Result<Vec<Value>> {
        let answer = self.json(&format!("{base}trees/{reference}?recursive=1"), limit, deadline).await?;
        if answer.is_null() {
            refuse!("Cannot read properties of null (reading 'truncated')");
        }
        match answer.get("tree").and_then(Value::as_array) {
            Some(tree) if !bk_base::json::truthy(answer.at("truncated")) => Ok(tree.clone()),
            _ => refuse!("The repository file list is incomplete."),
        }
    }

    /// A marketplace's own skill listing: its folder at the catalog's commit, from the catalog's GitHub repository or its folder on this
    /// computer. Every file is pinned by its blob id; `pins` (`{ path: blob }`) is what an update is compared with.
    pub async fn listing_preview(&self, item: &Value) -> Result<Value> {
        let deadline = Instant::now() + Duration::from_secs(20);
        let source = item.at("source");
        let commit = js::string(item.at("commit"));
        let path = js::string(item.at("path"));
        let (tree, base, local): (Vec<Value>, String, Option<LocalTree>) = if source.at("type") == "github" {
            let repo = js::string(source.at("repo"));
            let (owner, name) = repo.split_once('/').map_or((repo.as_str(), ""), |(owner, rest)| (owner, rest.split('/').next().unwrap_or_default()));
            let base = format!("https://api.github.com/repos/{owner}/{name}/git/");
            let tree = self.repository_tree(&base, &commit, 16 * 1024 * 1024, deadline).await?;
            (tree, base, None)
        } else {
            let local = local_tree(Path::new(&js::string(source.at("root"))), &path)?;
            (local.tree.clone(), String::new(), Some(local))
        };
        let prefix = format!("{path}/");
        // A link anywhere in the skill's folder refuses the whole skill: nothing is installed from it.
        for file in &tree {
            if path_of(file, "f")?.starts_with(&prefix) && (file.at("type") == "symlink" || file.at("mode") == "120000" || file.at("type") == "commit") {
                refuse!("This catalog skill contains a symbolic link or a submodule, so it isn't installed.");
            }
        }
        let item_name = js::string(item.at("name"));
        let manifest_path = format!("{prefix}SKILL.md");
        let Some(manifest) = tree.iter().find(|file| file.at("path") == manifest_path.as_str()) else {
            refuse!("{item_name} is not at {}@{}.", js::string(item.at("catalogName")), js::head(&commit, 7));
        };
        let entries = files_under(&tree, &prefix)?;
        let bytes = match &local {
            Some(local) => local.blobs.get(&js::string(manifest.at("sha"))).cloned().unwrap_or_default(),
            None => self.read_blob(&base, manifest, deadline).await?,
        };
        if blob_id(&bytes) != js::string(manifest.at("sha")) {
            refuse!("A file of this skill isn't the one the catalog lists.");
        }
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let parsed = parse_skill(&text, Some(&item_name));
        let name = parsed.text("name").unwrap_or_default().to_owned();
        if slug(&name) != item_name {
            refuse!("This skill's SKILL.md names {name}, not {item_name}.");
        }
        let root = (source.at("type") == "local").then(|| PathBuf::from(js::string(source.at("root"))));
        let executable: Vec<Value> = entries.iter().filter(|entry| entry.executable).map(|entry| Value::from(entry.path.as_str())).collect();
        let size: u64 = entries.iter().map(|entry| entry.size).sum();
        let files: Vec<Value> = entries.iter().map(|entry| Value::from(entry.path.as_str())).collect();
        let pins = sorted_like_js(entries.iter().map(|entry| (entry.path.clone(), Value::from(entry.sha.as_str()))).collect());
        let token = self.keep_preview(Preview { listing: item.clone(), base, local: root, entries, bytes, skill_id: item_name });
        let mut shown = Map::new();
        let author = if item.at("author").is_null() { item.at("catalogName") } else { item.at("author") };
        let repo = if source.at("repo").is_null() { item.at("catalogName") } else { source.at("repo") };
        for (key, value) in [
            ("author", Some(author)),
            ("license", item.get("license")),
            ("repo", Some(repo)),
            ("commit", item.get("commit")),
            ("path", item.get("path")),
            ("catalog", item.get("catalog")),
            ("version", item.get("version")),
        ] {
            if let Some(value) = value {
                shown.insert(key.into(), value.clone());
            }
        }
        if bk_base::json::truthy(source.at("repo")) {
            shown.insert("url".into(), Value::from(format!("https://github.com/{}/tree/{commit}/{path}", js::string(source.at("repo")))));
        }
        Ok(
            json!({ "name": parsed.at("name"), "description": parsed.at("description"), "text": text, "token": token, "source": shown, "files": files, "executable": executable, "size": size, "pins": pins }),
        )
    }

    /// The bytes of every pinned file of a preview, each checked against its blob id.
    async fn pinned_files(&self, preview: &Preview, deadline: Instant) -> Result<Vec<(String, Vec<u8>)>> {
        let local = match &preview.local {
            Some(root) => Some(local_tree(root, &js::string(preview.listing.at("path")))?),
            None => None,
        };
        let mut files = Vec::new();
        for entry in &preview.entries {
            let bytes = if entry.path == "SKILL.md" {
                Some(preview.bytes.clone())
            } else if let Some(local) = &local {
                local.blobs.get(&entry.sha).cloned()
            } else {
                Some(self.fetch_bytes(&format!("{}blobs/{}", preview.base, entry.sha), entry.size as usize, deadline, true).await?)
            };
            // A folder catalog can change after its review: a file that isn't the reviewed one refuses the install.
            match bytes {
                Some(bytes) if blob_id(&bytes) == entry.sha => files.push((entry.path.clone(), bytes)),
                _ => refuse!("A file of this skill changed after the review. Open it again."),
            }
        }
        Ok(files)
    }

    /// Fetches and verifies a previewed skill's pinned files and checks conflicts and preconditions without changing anything on disk or in
    /// the workspace state. Call [`Plan::commit`] to install it. `replace` is the list of skill names to replace (nothing when absent);
    /// `options` may hold `bots`, which an install must name.
    pub async fn prepare(&self, token: &str, replace: Option<&Value>, options: &Value) -> Result<Plan> {
        let Some(preview) = locked(&self.inner.previews).get(token, self.now()) else { refuse!("Open the preview again before installing.") };
        let integrations = self.inner.integrations.clone();
        let bots = install_bots(&integrations.state(), options.at("bots"))?;
        let deadline = Instant::now() + Duration::from_secs(40);
        let files = self.pinned_files(&preview, deadline).await?;
        let executable: HashSet<String> = preview.entries.iter().filter(|entry| entry.executable).map(|entry| entry.path.clone()).collect();
        let skill_id = preview.skill_id.clone();
        let meta_files: Map = sorted_like_js(preview.entries.iter().map(|entry| (entry.path.clone(), Value::from(entry.sha.as_str()))).collect());
        let mut meta = Map::new();
        for key in ["catalog", "name", "version", "commit"] {
            if let Some(value) = preview.listing.get(key) {
                meta.insert(key.into(), value.clone());
            }
        }
        meta.insert("files".into(), Value::Object(meta_files));
        let meta = Value::Object(meta);
        let meta_name = js::string(meta.at("name"));
        if bots != "all" {
            let ids: Vec<String> = bots.as_array().map(|ids| ids.iter().map(js::string).collect()).unwrap_or_default();
            for id in &ids {
                integrations.check_bot_catalog_skill(id, &files, &meta)?;
            }
            return Ok(Plan {
                name: meta_name.clone(),
                conflicts: Vec::new(),
                commit: Box::new(move || {
                    for id in &ids {
                        integrations.install_bot_catalog_skill(id, &files, &executable, &meta)?;
                    }
                    Ok(json!({ "added": [meta_name], "conflicts": [], "bots": ids }))
                }),
            });
        }
        let replace_list: Vec<String> = match replace.map_or(Some(Vec::new()), |value| {
            value
                .as_array()
                .filter(|list| list.len() <= MAX_SKILLS && list.iter().all(Value::is_string))
                .map(|list| list.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect())
        }) {
            Some(list) => list,
            None => refuse!("Choose the skills to replace."),
        };
        // The same listing installed again is its update: it replaces its own folder without asking.
        let meta_catalog = meta.get("catalog").cloned();
        let again: Vec<String> = if same_catalog(&*integrations, &meta_name, meta_catalog.as_ref()) { vec![meta_name.clone()] } else { Vec::new() };
        let mut effective = replace_list.clone();
        for name in &again {
            if !effective.contains(name) {
                effective.push(name.clone());
            }
        }
        let text = String::from_utf8_lossy(&preview.bytes).into_owned();
        let parsed = parse_skill(js::head(&text, 60_000), Some(&skill_id));
        let id = slug(parsed.text("name").unwrap_or_default());
        let name = match parsed.text("name") {
            Some(name) if !name.is_empty() => name.to_owned(),
            _ => id.clone(),
        };
        let existing = integrations.skill_names().into_iter().find(|skill| *skill == name || slug(skill) == id);
        let conflicts: Vec<String> = existing.filter(|existing| !effective.contains(existing)).into_iter().collect();
        Ok(Plan {
            name: name.clone(),
            conflicts,
            commit: Box::new(move || {
                let current_again: Vec<String> =
                    if same_catalog(&*integrations, &meta_name, meta_catalog.as_ref()) { vec![meta_name.clone()] } else { Vec::new() };
                let mut names = replace_list.clone();
                for name in current_again {
                    if !names.contains(&name) {
                        names.push(name);
                    }
                }
                let result = import_files(&*integrations, &files, &skill_id, Some(&json!(names)), &executable, Some(&bots))?;
                if let Some(added) = result.list("added").first() {
                    integrations.remember_listing(&js::string(added), &meta);
                    integrations.changed();
                }
                Ok(result)
            }),
        })
    }

    /// Installs a previewed skill. A marketplace listing can go to chosen bots only (`{ bots: [ids] }`), into each bot's own skills;
    /// otherwise it joins the shared skills.
    pub async fn install(&self, token: &str, replace: Option<&Value>, options: &Value) -> Result<Value> {
        let plan = self.prepare(token, replace, options).await?;
        if !plan.conflicts.is_empty() {
            return Ok(json!({ "added": [], "conflicts": plan.conflicts }));
        }
        plan.commit()
    }
}

/// `listings[name]?.catalog === catalog`: a name with no listing counts as equal when the catalog names none either.
fn same_catalog(integrations: &dyn SkillIntegrations, name: &str, catalog: Option<&Value>) -> bool {
    let own = integrations.listing_of(name);
    own.as_ref().and_then(|own| own.get("catalog")) == catalog
}
