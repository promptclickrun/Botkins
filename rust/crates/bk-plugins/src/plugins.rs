//! The installed plugins of this computer, who they are on for, their settings, and what they start.
//!
//! This follows `desktop/desktop/plugins.mjs`. The JavaScript `Plugins` class reaches into the whole workspace; here that is the
//! small [`PluginHost`] trait (vault, bot list, sign-in, notifications). The rows are kept as JSON in `plugins.json`, so either
//! host can open what the other wrote. Every change goes through one queue, so two installs never run at once.

use bk_base::os::OpenOptionsExt as _;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use async_trait::async_trait;
use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse};

use crate::plugin_catalog::{PluginCatalog, Templates, snapshot_stamp, verify_snapshot};
use crate::plugin_files::fs_error;
use crate::plugin_sources::Fetch;
use crate::reading::{Described, STARTS, describe_starts, folder_reader, plugin_starts, start_warnings};
use crate::runtime::{MIN_SECRET_LENGTH, Session, SessionContext, SharedStops, new_stops, plugin_oauth_servers, plugin_session, prototype_text, secret_field};
use crate::util::{parse_json, sha256_hex, sorted_like_js, v8_json_error};

/// The name of this feature, as Link clients know it.
pub const PLUGINS: &str = "plugins-v1";
/// Named by an app whose description of a plugin is what the plugin starts, and all of it. A client that does not see this name
/// asks first for every plugin, and says to update the app on the computer.
pub const PLUGIN_STARTS: &str = "plugin-starts-v1";

/// Which reading made the description that is kept with an installed plugin (see `reviewOld` in the JavaScript).
const READING: i64 = 3;
/// How long a failed read (of the vault, or of a copy's files) waits before it is tried again.
const RETRY_MS: i64 = 30_000;
/// The most chats whose count of blocks is kept.
const MAX_STOPS: usize = 500;

const NOTE_UNSEEN: &str = "An earlier version of Botkins did not show everything that this plugin starts on this computer. Look at what it starts.";
const NOTE_UNREAD: &str =
    "The installed files of this plugin could not be read, so Botkins cannot show what it starts. Update the plugin to write its files again.";
const NOTE_NEWHOOK: &str = "A hook of this plugin did not run before this version of Botkins and runs now. Look at what it starts.";
const NOTE_LINKED: &str = "This plugin folder was linked for its skills. Botkins now keeps a copy of it and shows what it starts on this computer.";
/// A copy that cannot be read cannot be described or started.
const UNREAD_COPY: &str = "The installed files of this plugin could not be read, so Botkins cannot show what it starts. Update the plugin to write its files again, then switch it on.";
const CHANGED_COPY: &str =
    "The installed files of this plugin are not the files that were reviewed. Update the plugin: Botkins writes its files again and keeps your settings.";
/// The check of the copy could not be done (a read error). That says nothing about the files, so it is not "changed".
const UNREADABLE_COPY: &str = "Botkins could not read the installed files of this plugin to check them. Try again. If it stays so, update the plugin: Botkins writes its files again and keeps your settings.";
/// The catalog's refusal for a revision that is not the source's now. Here the right step is to look again, not to remove the plugin.
const REVISION_CHANGED: &str = "was reviewed; preview it again";
/// Why a tool that the files describe as starting is not started.
const SECRET_IN_LINE: &str = "A word of this tool's command holds the value of a secret setting, so Botkins does not start it.";

/// What Botkins says about a plugin where nobody was shown all that it starts (a row's `note`).
fn note_text(note: &Value) -> Option<&'static str> {
    match note.as_str()? {
        "unseen" => Some(NOTE_UNSEEN),
        "unread" => Some(NOTE_UNREAD),
        "newhook" => Some(NOTE_NEWHOOK),
        "linked" => Some(NOTE_LINKED),
        _ => None,
    }
}

fn limits_for(preview: &Value) -> String {
    let mut limits = vec!["Bots use its skills, slash commands and subagent profiles, and Botkins runs its hooks and MCP servers."];
    if preview.at("contents").at("lspServers").as_array().is_some_and(|list| !list.is_empty()) {
        limits.push("This version skips plugin language servers.");
    }
    limits.join(" ")
}

fn digest(value: &str) -> String {
    sha256_hex(value)[..40].to_owned()
}

/// The id of a linked plugin folder that could not be copied, so a client can show it and remove it.
fn linked_id(path: &str) -> String {
    format!("linked-{}", &sha256_hex(path)[..12])
}

/// One short sentence, with no stack, for the person to read.
fn one_sentence(message: &str) -> String {
    let first = message.split('\n').next().unwrap_or_default();
    let line = js::head(js::trim(first), 299);
    let line = if line.is_empty() { "The folder could not be read" } else { line };
    if line.ends_with(['.', '!', '?']) { line.to_owned() } else { format!("{line}.") }
}

/// Node's `path.basename`.
fn basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches(std::path::is_separator);
    trimmed.rsplit(std::path::is_separator).next().unwrap_or_default()
}

fn folder_of(row: &Value) -> String {
    row.at("folder").as_str().unwrap_or_default().to_owned()
}

/// `row.revision ?? basename(row.folder)`.
fn revision_of(row: &Value) -> String {
    match row.at("revision") {
        Value::Null => basename(&folder_of(row)).to_owned(),
        Value::String(text) => text.clone(),
        other => js::string(other),
    }
}

fn plugin_id(row: &Value) -> &Value {
    row.at("preview").at("id")
}

/// `scoped(r, id)`: on, and for this bot.
fn scoped(row: &Value, bot_id: &str) -> bool {
    row.yes("enabled") && (row.at("bots") == "all" || row.at("bots").as_array().is_some_and(|ids| ids.iter().any(|id| id == bot_id)))
}

/// The same preview with no `starts` mark (an answer carries it, a kept row never does). `None` when there is nothing to take off.
fn unmarked(preview: &Value) -> Option<Value> {
    let map = preview.as_object()?;
    let in_contents = map.get("contents").and_then(Value::as_object).is_some_and(|contents| contents.contains_key("starts"));
    if !map.contains_key("starts") && !in_contents {
        return None;
    }
    let mut rest = map.clone();
    rest.shift_remove("starts");
    if in_contents {
        let mut contents = map.get("contents").and_then(Value::as_object).cloned().unwrap_or_default();
        contents.shift_remove("starts");
        rest.insert("contents".into(), Value::Object(contents));
    }
    Some(Value::Object(rest))
}

/// A row with no mark in its description, and whether it had one.
fn unmarked_row(row: &Value) -> (Value, bool) {
    match row.get("preview").and_then(unmarked) {
        Some(preview) => {
            let mut bare = row.clone();
            bare.put("preview", preview);
            (bare, true)
        }
        None => (row.clone(), false),
    }
}

/// What a description says is not run: a list (earlier shape) or `{ count, items }`.
fn not_run_items(not_run: &Value) -> Vec<Value> {
    match not_run {
        Value::Array(items) => items.clone(),
        other => other.list("items").to_vec(),
    }
}

fn not_run_count(not_run: &Value) -> f64 {
    match not_run {
        Value::Array(items) => items.len() as f64,
        Value::Object(_) => not_run.number("count").unwrap_or(0.0),
        _ => 0.0,
    }
}

/// `item.env?.length || item.envNotSet?.length` as a truth.
fn has_extras(item: &Value) -> bool {
    let long = |field: &Value| match field {
        Value::Array(items) => !items.is_empty(),
        Value::String(text) => !text.is_empty(),
        _ => false,
    };
    long(item.at("env")) || long(item.at("envNotSet"))
}

/// A description kept from `preview`, with what the copy starts as the one reading shows it.
fn refreshed(preview: &Value, fresh: &Described) -> Value {
    let mut rest = preview.as_object().cloned().unwrap_or_default();
    rest.shift_remove("warnings");
    rest.shift_remove("starts");
    let mut contents = preview.at("contents").as_object().cloned().unwrap_or_default();
    contents.shift_remove("notRun");
    contents.shift_remove("starts");
    let others: Vec<String> =
        preview.at("warnings").as_array().map(|list| list.iter().filter_map(|line| line.as_str().map(str::to_owned)).collect()).unwrap_or_default();
    let not_run = fresh.not_run.clone().unwrap_or_else(|| json!([]));
    let warnings = start_warnings(&fresh.mcp_servers, &fresh.hooks, &others, &not_run);
    contents.insert("mcpServers".into(), Value::Array(fresh.mcp_servers.clone()));
    contents.insert("hooks".into(), Value::Array(fresh.hooks.clone()));
    if let Some(shown) = fresh.not_run.as_ref().filter(|shown| not_run_count(shown) > 0.0) {
        contents.insert("notRun".into(), shown.clone());
    }
    rest.insert("contents".into(), Value::Object(contents));
    if !warnings.is_empty() {
        rest.insert("warnings".into(), json!(warnings));
    }
    Value::Object(rest)
}

/// Writes `data` to `file` through a temporary file next to it, flushed, then renamed over it (`writeAtomic` of the JavaScript).
fn write_atomic(file: &Path, data: &str) -> Result<()> {
    const DELAYS_MS: [u64; 5] = [5, 10, 20, 40, 80];
    let temp = PathBuf::from(format!("{}.{}.{}.tmp", file.display(), std::process::id(), bk_base::uuid()));
    let written = (|| {
        let mut handle = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temp).map_err(|error| fs_error("open", &temp, &error))?;
        handle.write_all(data.as_bytes()).map_err(|error| fs_error("write", &temp, &error))?;
        handle.sync_all().map_err(|error| fs_error("fsync", &temp, &error))?;
        drop(handle);
        let mut attempt = 0;
        loop {
            match fs::rename(&temp, file) {
                Ok(()) => return Ok(()),
                // EPERM, EACCES and EBUSY: another program holds the target for a moment.
                Err(error) if attempt < DELAYS_MS.len() && matches!(bk_base::os::errno(&error), Some(1 | 13 | 16)) => {
                    std::thread::sleep(Duration::from_millis(DELAYS_MS[attempt]));
                    attempt += 1;
                }
                Err(error) => return Err(fs_error("rename", &temp, &error)),
            }
        }
    })();
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    written
}

/// A plugin folder that an earlier version linked live, as the skill settings keep it.
#[derive(Clone, Debug, PartialEq)]
pub struct LinkedFolder {
    pub id: String,
    pub path: String,
}

/// What the plugins need of the computer they are on. The JavaScript reaches for the vault, the bot list, the sign-in store,
/// the skill settings and the MCP apps through the workspace; each of those is here as one or two calls.
#[async_trait]
pub trait PluginHost: Send + Sync {
    /// The folder that holds `plugins.json` and `plugin-marketplace/`.
    fn dir(&self) -> PathBuf;
    /// The ids of the bots that exist now.
    fn bot_ids(&self) -> Vec<String>;
    fn vault_locked(&self) -> bool;
    /// What the vault keeps under `reference` (null when nothing). An error says that it could not be read.
    fn vault_get(&self, reference: &str) -> Result<Value>;
    /// Keeps a value and gives the reference to it.
    fn vault_put(&self, value: &str, label: &str, kind: &str, owner: &str) -> Result<String>;
    fn vault_has(&self, reference: &str) -> bool;
    fn vault_remove(&self, reference: &str);
    /// Removes what `owner` kept, except the references in `keep`.
    fn vault_prune(&self, owner: &str, keep: &HashSet<String>);
    /// The plugin folders that were linked live (skill settings).
    fn linked_folders(&self) -> Vec<LinkedFolder>;
    fn remove_folder(&self, id: &str);
    /// The state shown to clients changed.
    fn notify(&self);
    /// Ends the tool connections of one plugin, or of all.
    fn release_server_sessions(&self, plugin_id: Option<&str>);
    /// Takes the plugin's tools out of the tool catalog and stops its programs.
    async fn forget_plugin(&self, id: &str);
    /// The token of a tool of the catalog (`id`, `name` and its direct config), if it has one.
    fn mcp_token(&self, id: &str, name: &str, config: &Value) -> Option<Value>;
    /// One line for the activity of a chat.
    fn plugin_note(&self, chat_id: &str, line: &str);
    fn hill_climber_enabled(&self, bot_id: &str) -> bool;
    /// A tool's sign-in state: `{ signedIn, … }`.
    fn oauth_status(&self, server: &Value) -> Value;
    fn oauth_cancel(&self, id: &str);
    /// The vault entry that holds a tool's sign-in.
    fn oauth_entry(&self, server: &Value) -> String;
    async fn oauth_sign_out(&self, server: &Value) -> Result<()>;
    /// The address the browser was sent back to, for a sign-in a terminal host started.
    fn oauth_answer(&self, id: &str, address: &str);
    async fn oauth_sign_in(&self, server: &Value, client: Option<Value>, options: &SignInOptions) -> Result<()>;
    /// A token for a tool: `options` holds `reason`, `client` and, when asked, `rejectedAccessToken`. Null when there is none.
    async fn oauth_token(&self, server: &Value, options: &Value) -> Result<Value>;
    /// The saved sign-in of a tool (`accessToken`, `refreshToken`).
    fn oauth_read(&self, server: &Value) -> Option<Value>;
    /// Something Botkins does not use, said once for the log.
    fn warn(&self, line: &str) {
        eprintln!("{line}");
    }
    /// The base of a session's context: where it works, and how a plugin's tools and hooks are started.
    fn session_context(&self, dir: &Path, chat_id: &str, bot_id: &str) -> Result<SessionContext> {
        SessionContext::new(dir, chat_id, bot_id)
    }
}

/// What a sign-in is given besides the tool: the values, and the calls back that a window or a terminal makes.
#[derive(Clone, Default)]
pub struct SignInOptions {
    /// `patience`, `redirect` and the like, as they were given.
    pub values: Map,
    /// Opens the address in a browser.
    pub open: Option<Callback>,
    pub finished: Option<Callback>,
    pub followed: Option<Callback>,
    pub answer_redirect: Option<Callback>,
}

/// A call back with what it is told.
pub type Callback = Arc<dyn Fn(&Value) + Send + Sync>;

/// A check that the person who asked is still the one who may (the control socket's `verify`).
pub type Verify = Arc<dyn Fn() -> Result<()> + Send + Sync>;

/// A call's arguments after the credentials were put in, and the check to run in the queue.
pub struct PluginCall {
    pub args: Vec<Value>,
    pub verify: Option<Verify>,
}

/// Turns a call's arguments into the ones the plugins take (saved credentials, a check of who asks).
#[async_trait]
pub trait Credentials: Send + Sync {
    async fn plugin_args(&self, method: &str, args: Vec<Value>) -> Result<PluginCall>;
}

/// What a session of a chat gets from the plugins.
#[derive(Clone, Default)]
pub struct PluginSession {
    pub session: Session,
    /// Each tool's key → the token of its catalog entry (null when it has none).
    pub server_tokens: Map,
}

/// What `session` is asked for.
#[derive(Clone, Copy, Debug, Default)]
pub struct SessionOptions {
    pub skills_only: bool,
    pub live_oauth: bool,
    pub collect_prompts: bool,
}

struct Checked {
    stamp: Option<String>,
    ok: bool,
}

struct Unreadable {
    since: i64,
    last: i64,
}

#[derive(Default)]
struct State {
    records: Vec<Value>,
    /// folder → what the copy starts, as a person is shown it.
    descriptions: HashMap<String, Option<Described>>,
    /// folder → the last check of the copy against its revision.
    checked: HashMap<String, Checked>,
    /// folder → the last check could not be done (a read error).
    unreadable: HashMap<String, Unreadable>,
    /// folder + refs → names of the tools that a secret's value keeps from starting.
    stopped: HashMap<String, Vec<Value>>,
    /// The same key → the time until which a read of the vault that failed is not tried again.
    stopped_failed: HashMap<String, i64>,
    /// chat id → the count of blocks of the turn that runs there, the one used longest ago first.
    stops: Vec<(String, SharedStops)>,
    /// linked plugin folder → why Botkins could not copy it, in the order they failed.
    unadopted: Vec<(String, String)>,
    oauth_schemas: HashMap<String, Vec<Value>>,
    generation: u64,
}

struct Inner {
    host: Arc<dyn PluginHost>,
    catalog: PluginCatalog,
    file: PathBuf,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    state: Mutex<State>,
    /// Every change waits for the one before it.
    queue: Arc<tokio::sync::Mutex<()>>,
}

/// The installed plugins. It is cheap to copy; copies share their state.
#[derive(Clone)]
pub struct Plugins {
    inner: Arc<Inner>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Plugins {
    /// Opens the plugins of the computer `host` is: reads `plugins.json`, looks again at the rows of earlier versions, and starts the
    /// check of every copy and the adoption of linked folders (see [`Plugins::settled`]). Needs a running tokio runtime.
    pub fn new(host: Arc<dyn PluginHost>, fetch: Arc<dyn Fetch>, templates: Arc<dyn Templates>) -> Result<Self> {
        Self::with_clock(host, fetch, templates, Arc::new(bk_base::now_ms))
    }

    /// The same, with its own clock (milliseconds since 1970), for tests.
    pub fn with_clock(
        host: Arc<dyn PluginHost>,
        fetch: Arc<dyn Fetch>,
        templates: Arc<dyn Templates>,
        clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    ) -> Result<Self> {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return Err(Error::system("The plugins need a running tokio runtime.")) };
        let dir = host.dir();
        let catalog = PluginCatalog::with_clock(&Value::from(dir.join("plugin-marketplace").to_string_lossy().as_ref()), fetch, templates, clock.clone())?;
        let file = dir.join("plugins.json");
        let current_bots = host.bot_ids();
        let mut marked = false;
        let mut records = Vec::new();
        if file.exists() {
            let bytes = fs::read(&file).map_err(|error| fs_error("open", &file, &error))?;
            let text = String::from_utf8_lossy(&bytes).into_owned();
            let Some(parsed) = parse_json(&text) else { return Err(Error::new(v8_json_error(&text))) };
            let Some(rows) = parsed.as_array() else { refuse!("The plugins file {} is not a list.", basename(&file.to_string_lossy())) };
            for row in rows {
                if !row.is_object() {
                    refuse!("The plugins file {} holds a row that is not an object.", basename(&file.to_string_lossy()));
                }
                let (bare, had_mark) = unmarked_row(row);
                if had_mark || row.at("bots").as_array().is_some_and(|ids| ids.iter().any(|id| !current_bots.iter().any(|known| id == known.as_str()))) {
                    marked = true;
                }
                records.push(bare);
            }
        }
        let inner = Arc::new(Inner {
            host,
            catalog,
            file,
            clock,
            state: Mutex::new(State { records, ..State::default() }),
            queue: Arc::new(tokio::sync::Mutex::new(())),
        });
        let plugins = Plugins { inner };
        // The one-time look at rows from an older version is made here, before the first answer: nothing of a copy that was not
        // checked may be shown or stored.
        plugins.review_old(marked);
        // What follows does not hold up the start of the app. It holds the queue, so the first change waits for it.
        let Ok(guard) = plugins.inner.queue.clone().try_lock_owned() else { return Err(Error::system("The plugin queue was taken.")) };
        let background = plugins.clone();
        runtime.spawn(async move {
            let _queue = guard;
            let folders: Vec<Value> = background.records().iter().map(|row| row.at("folder").clone()).collect();
            if background.inner.catalog.plugin_dir().exists() {
                let _ = background.inner.catalog.prune_snapshots(&folders).await;
            }
            // (Every copy is checked, not only up to the first bad one.)
            let rows = background.records();
            let results: Vec<bool> = rows.iter().map(|row| background.intact(row)).collect();
            if results.contains(&false) {
                background.inner.host.notify();
            }
            background.adopt_linked(&current_bots).await;
        });
        Ok(plugins)
    }

    /// Waits until everything that is queued has been done.
    pub async fn settled(&self) {
        drop(self.inner.queue.lock().await);
        self.inner.catalog.settled().await;
    }

    /// The catalog of marketplaces under this computer's folder.
    pub fn catalog(&self) -> &PluginCatalog {
        &self.inner.catalog
    }

    /// How many times the rows were changed (a client can tell that its list is old).
    pub fn generation(&self) -> u64 {
        self.state().generation
    }

    fn state(&self) -> MutexGuard<'_, State> {
        locked(&self.inner.state)
    }

    fn now(&self) -> i64 {
        (self.inner.clock)()
    }

    /// The rows now.
    pub fn records(&self) -> Vec<Value> {
        self.state().records.clone()
    }

    /// Looks at the rows without copying them. `look` must not call back into the plugins.
    pub fn with_records<T>(&self, look: impl FnOnce(&[Value]) -> T) -> T {
        look(&self.state().records)
    }

    /// Whether a plugin that is on for this bot has a tool that signs in under the name and address asked for.
    pub fn signs_in(&self, bot_id: &str, request: &Value) -> bool {
        self.records()
            .iter()
            .filter(|row| scoped(row, bot_id))
            .any(|row| self.known_oauth_servers(row).iter().any(|server| server.at("name") == request.at("server") && server.at("url") == request.at("url")))
    }

    /// Reads `plugins.json` again, after a backup of it was put back. A file that cannot be read leaves the rows as they are.
    pub fn reload(&self) {
        let Ok(text) = fs::read_to_string(&self.inner.file) else { return };
        let Some(rows) = parse_json(&text).and_then(|parsed| parsed.as_array().cloned()) else { return };
        if !rows.iter().all(Value::is_object) {
            return;
        }
        let mut state = self.state();
        state.records = rows.iter().map(|row| unmarked_row(row).0).collect();
        state.generation += 1;
    }

    /// What an installed copy starts, as a person is shown it: read from the copy, by the reading the runtime starts things from.
    fn described(&self, row: &Value) -> Option<Described> {
        let folder = folder_of(row);
        if let Some(known) = self.state().descriptions.get(&folder) {
            return known.clone();
        }
        let starts = plugin_starts(&folder_reader(Path::new(&folder)));
        let value = starts.manifest.is_some().then(|| describe_starts(&starts));
        self.state().descriptions.insert(folder, value.clone());
        value
    }

    /// True while the installed copy is the bytes that were reviewed (its hash is its revision). The files are hashed again only when
    /// something below the folder changed since the last hash.
    pub fn intact(&self, row: &Value) -> bool {
        let folder = folder_of(row);
        let stamp = snapshot_stamp(Path::new(&folder));
        if let Some(known) = self.state().checked.get(&folder)
            && known.stamp == stamp
        {
            return known.ok;
        }
        let checked = if stamp.is_none() { Some(false) } else { verify_snapshot(Path::new(&folder), &revision_of(row)) };
        {
            let mut state = self.state();
            state.descriptions.remove(&folder);
            state.oauth_schemas.remove(&folder);
            forget_stopped(&mut state, &folder);
        }
        let Some(ok) = checked else {
            // The check itself failed (a read error), which says nothing about the files. No answer is kept, so the next look tries
            // again. That the check could not be done is kept, so a copy that can never be read is shown as an error, not as ready.
            let now = self.now();
            {
                let mut state = self.state();
                state.checked.remove(&folder);
                let since = state.unreadable.get(&folder).map_or(now, |was| was.since);
                state.unreadable.insert(folder, Unreadable { since, last: now });
            }
            self.inner.host.warn(&format!(
                "Botkins could not check the installed files of the plugin {} this time, so it does not use it now. It tries again at the next look.",
                js::string(plugin_id(row))
            ));
            return false;
        };
        {
            let mut state = self.state();
            state.unreadable.remove(&folder);
            state.checked.insert(folder, Checked { stamp, ok });
        }
        if !ok {
            self.inner
                .host
                .warn(&format!("Botkins does not use the plugin {}: its installed files are not the files that were reviewed.", js::string(plugin_id(row))));
        }
        ok
    }

    /// Says why a copy is not sound: a check that could not be done is not a change of the files.
    pub fn assert_intact(&self, row: &Value) -> Result<()> {
        if self.intact(row) {
            return Ok(());
        }
        let unreadable = self.state().unreadable.contains_key(&folder_of(row));
        Err(Error::new(if unreadable { UNREADABLE_COPY } else { CHANGED_COPY }))
    }

    /// The names of the tools of the copy that the runtime does not start, because a secret setting's value is in their line.
    fn stopped_tools(&self, row: &Value, fresh: &Described) -> Vec<Value> {
        let key = format!("{}\0{}", folder_of(row), js::stringify(row.at("refs")));
        if let Some(names) = self.state().stopped.get(&key) {
            return names.clone();
        }
        // (Public answers are made for every state message: the vault is not opened for each one. A locked vault is asked again later.)
        if self.inner.host.vault_locked() {
            return Vec::new();
        }
        // A read that failed is not tried again for 30 seconds, so a broken vault is not opened for each state message.
        if self.now() < self.state().stopped_failed.get(&key).copied().unwrap_or(0) {
            return Vec::new();
        }
        let mut secrets: Vec<String> = Vec::new();
        for field in row.at("preview").list("config") {
            if !secret_field(field) {
                continue;
            }
            let Some(reference) = row.at("refs").get(js::string(field.at("key"))).filter(|reference| bk_base::json::truthy(reference)) else { continue };
            match self.inner.host.vault_get(&js::string(reference)) {
                Ok(Value::String(value)) if js::len(&value) >= MIN_SECRET_LENGTH => secrets.push(value),
                Ok(_) => {}
                Err(_) => {
                    let until = self.now() + RETRY_MS;
                    self.state().stopped_failed.insert(key, until);
                    return Vec::new();
                }
            }
        }
        self.state().stopped_failed.remove(&key);
        // (`lineOf` is the line the runtime checks: the command and each argument.)
        let names: Vec<Value> = if secrets.is_empty() {
            Vec::new()
        } else {
            fresh
                .mcp_servers
                .iter()
                .filter(|server| {
                    server.text("kind") == Some("local") && {
                        let words = std::iter::once(js::string(server.at("command"))).chain(server.list("args").iter().map(js::string));
                        words.into_iter().any(|word| secrets.iter().any(|secret| word.contains(secret.as_str())))
                    }
                })
                .map(|server| server.at("name").clone())
                .collect()
        };
        self.state().stopped.insert(key, names.clone());
        names
    }

    /// A pending update can still hold a row from before a bot was deleted.
    fn persist(&self, rows: &[Value], removed_bot: Option<&str>) -> Result<Vec<Value>> {
        self.persist_among(rows, removed_bot, self.inner.host.bot_ids())
    }

    /// [`Plugins::persist`] for a caller that has the bots in hand: the host is not asked for them.
    fn persist_among(&self, rows: &[Value], removed_bot: Option<&str>, bots: Vec<String>) -> Result<Vec<Value>> {
        let current: HashSet<String> = bots.into_iter().filter(|id| Some(id.as_str()) != removed_bot).collect();
        let clean: Vec<Value> = rows
            .iter()
            .map(|row| {
                let (mut bare, _) = unmarked_row(row);
                if let Some(ids) = bare.at("bots").as_array() {
                    let kept: Vec<Value> = ids.iter().filter(|id| id.as_str().is_some_and(|id| current.contains(id))).cloned().collect();
                    if kept.len() != ids.len() {
                        bare.put("bots", Value::Array(kept));
                    }
                }
                bare
            })
            .collect();
        write_atomic(&self.inner.file, &js::stringify(&Value::Array(clean.clone())))?;
        Ok(clean)
    }

    /// Takes a deleted bot out of every row.
    pub fn forget_bot(&self, id: &str) {
        self.forget_bot_among(id, self.inner.host.bot_ids());
    }

    /// Puts a bot that came from another computer in the rows its source had it in, by the id or the name of each. A row that is for
    /// every bot, or that is not found, is left as it is. For a caller that holds the workspace's state, and so gives the ids of
    /// the bots there are. Whether a row changed.
    pub fn add_bot_among(&self, bot: &str, wanted: &[Value], bots: Vec<String>) -> bool {
        let mut rows = self.records();
        let mut changed = false;
        for pref in wanted {
            let found = rows.iter_mut().find(|row| row.at("id") == pref.at("id") || row.at("name") == pref.at("name"));
            if let Some(row) = found
                && let Some(ids) = row.as_object_mut().and_then(|fields| fields.get_mut("bots")).and_then(Value::as_array_mut)
                && !ids.iter().any(|known| known.as_str() == Some(bot))
            {
                ids.push(Value::String(bot.to_owned()));
                changed = true;
            }
        }
        if changed && let Ok(written) = self.persist_among(&rows, None, bots) {
            let mut state = self.state();
            state.records = written;
            state.generation += 1;
        }
        changed
    }

    /// [`Plugins::forget_bot`] for a caller that holds the workspace's state, and so gives the ids of the bots there are.
    pub fn forget_bot_among(&self, id: &str, bots: Vec<String>) {
        let rows = self.records();
        if !rows.iter().any(|row| row.at("bots").as_array().is_some_and(|ids| ids.iter().any(|known| known == id))) {
            return;
        }
        if let Ok(written) = self.persist_among(&rows, Some(id), bots) {
            let mut state = self.state();
            state.records = written;
            state.generation += 1;
        }
    }

    /// The descriptions kept from before the one reading are made again from the copies. A plugin that is on and starts anything beyond
    /// what an old description showed gets a note, which is shown as a warning. It stays on. A copy that cannot be read is not marked as
    /// read, so it is looked at again at the next start. `changed` says that the file is to be written again, for a reason found before.
    fn review_old(&self, mut changed: bool) {
        let unseen = |fresh: &Described, before: &Value| {
            let tools = before.at("mcpServers").as_array().cloned().unwrap_or_default();
            let hooks = before.at("hooks").as_array().cloned().unwrap_or_default();
            let tool_unseen = |tool: &Value| {
                if tool.text("kind") == Some("local") {
                    !tools.iter().any(|old| old.at("name") == tool.at("name") && old.text("kind") == Some("local") && old.at("command") == tool.at("command"))
                        || tool.at("args").as_array().is_some_and(|args| !args.is_empty())
                        || bk_base::json::truthy(tool.at("cwd"))
                        || has_extras(tool)
                } else {
                    !tools.iter().any(|old| old.at("name") == tool.at("name") && old.at("url") == tool.at("url"))
                }
            };
            let hook_unseen =
                |hook: &Value| !hooks.iter().any(|old| old.at("command").is_string() && old.at("command") == hook.at("command")) || has_extras(hook);
            fresh.mcp_servers.iter().any(tool_unseen) || fresh.hooks.iter().any(hook_unseen)
        };
        let bots = self.inner.host.bot_ids();
        let mut records = std::mem::take(&mut self.state().records);
        for row in &mut records {
            // Older installs wrote "all" even when nobody chose it. Keep access for the current roster without extending that default
            // to a new bot.
            if row.at("bots") == "all" && row.at("includeFutureBots") != &Value::Bool(true) {
                row.put("bots", json!(bots));
                changed = true;
            }
            // A version up to 0.17.2 switched this plugin off by itself, and the person never chose off. It goes on again, and the
            // reason stays as a warning.
            if bk_base::json::truthy(row.at("heldBack")) {
                if note_text(row.at("heldBack")).is_some() {
                    let held = row.at("heldBack").clone();
                    row.put("note", held);
                }
                if !row.yes("enabled") {
                    row.put("enabled", true);
                }
                row.drop_field("heldBack");
                changed = true;
            }
            if row.whole("reading") == Some(READING) {
                continue;
            }
            // The copy is checked before it is read: a description is never made from bytes that are not the reviewed ones. Such a
            // row is left as it is. (A copy that is gone is not "changed": it falls through to "could not be read" below.)
            if Path::new(&folder_of(row)).exists() && !self.intact(row) {
                continue;
            }
            let Some(fresh) = self.described(row) else {
                if row.at("note") != "unread" {
                    row.put("note", "unread");
                    changed = true;
                }
                continue;
            };
            let complete = row.whole("reading") == Some(2);
            let before = row.at("preview").at("contents").clone();
            if !complete && row.yes("enabled") && unseen(&fresh, &before) {
                row.put("note", "unseen");
            } else if row.yes("enabled") && fresh.newly_run {
                // A hook that earlier versions never ran runs now: a note tells the person.
                row.put("note", "newhook");
            }
            let preview = refreshed(row.at("preview"), &fresh);
            row.put("preview", preview);
            row.put("reading", READING);
            changed = true;
        }
        self.state().records = records.clone();
        if !changed {
            return;
        }
        match self.persist(&records, None) {
            Ok(written) => self.state().records = written,
            // (The rows keep what the look found for this run. The file is not changed, so the next start looks again.)
            Err(_) => self.inner.host.warn(&format!(
                "Botkins could not write the plugins file {}, so it looks at the older plugins again at the next start.",
                basename(&self.inner.file.to_string_lossy())
            )),
        }
    }

    /// Each plugin folder that an earlier version linked live becomes an installed plugin: copied, described, and on as it was, with a
    /// note that is shown as a warning. One that cannot be copied stays in the list, where the person can remove it, and is not used.
    async fn adopt_linked(&self, current_bots: &[String]) {
        for link in self.inner.host.linked_folders() {
            let adopted = async {
                let material = self.inner.catalog.add_folder(&Value::from(link.path.as_str())).await?;
                if !self.records().iter().any(|row| plugin_id(row) == material.at("preview").at("id")) {
                    let row = json!({
                        "folder": material.at("folder"),
                        "preview": material.at("preview"),
                        "revision": material.at("revision"),
                        "sourceFolder": link.path,
                        "enabled": true,
                        "bots": current_bots,
                        "installedAt": self.now(),
                        "refs": {},
                        "reading": READING,
                        "note": "linked",
                    });
                    self.save(Some(row), None, &[])?;
                }
                self.inner.host.remove_folder(&link.id);
                Ok::<(), Error>(())
            };
            match adopted.await {
                Ok(()) => self.state().unadopted.retain(|(path, _)| *path != link.path),
                Err(error) => {
                    // (The link stays, and `list` shows it as a plugin in error, so the person can put the folder right or remove it.)
                    {
                        let mut state = self.state();
                        let reason = one_sentence(error.message());
                        match state.unadopted.iter_mut().find(|(path, _)| *path == link.path) {
                            Some(kept) => kept.1 = reason,
                            None => state.unadopted.push((link.path.clone(), reason)),
                        }
                    }
                    let first = error.message().split('\n').next().unwrap_or_default();
                    self.inner.host.warn(&format!("Botkins does not use the linked plugin folder {}: {}", link.path, js::head(first, 300)));
                }
            }
        }
        if !self.state().unadopted.is_empty() {
            self.inner.host.notify();
        }
    }

    /// The linked plugin folders that could not be copied. A reason is dropped when its link is gone. `links` is asked
    /// only when there is such a folder.
    fn linked_errors(&self, links: impl FnOnce() -> Vec<LinkedFolder>) -> Vec<(LinkedFolder, String, String)> {
        if self.state().unadopted.is_empty() {
            return Vec::new();
        }
        let links = links();
        let mut state = self.state();
        state.unadopted.retain(|(path, _)| links.iter().any(|link| link.path == *path));
        links
            .into_iter()
            .filter_map(|link| {
                let reason = state.unadopted.iter().find(|(path, _)| *path == link.path)?.1.clone();
                let id = linked_id(&link.path);
                Some((link, id, reason))
            })
            .collect()
    }

    /// The row of an installed plugin.
    fn get(&self, id: &Value) -> Result<Value> {
        match self.records().into_iter().find(|row| plugin_id(row) == id) {
            Some(row) => Ok(row),
            None => refuse!("This plugin is no longer installed."),
        }
    }

    fn scope(&self, value: &Value) -> Result<Value> {
        if value == "all" {
            return Ok(value.clone());
        }
        let bots = self.inner.host.bot_ids();
        let Some(ids) =
            value.as_array().filter(|ids| !ids.is_empty() && ids.len() <= 200 && ids.iter().all(|id| bots.iter().any(|known| id == known.as_str())))
        else {
            refuse!("Choose existing bots for this plugin.")
        };
        let mut unique: Vec<Value> = Vec::new();
        for id in ids {
            if !unique.contains(id) {
                unique.push(id.clone());
            }
        }
        Ok(Value::Array(unique))
    }

    /// Writes the rows with `row` put in (or the plugin `remove_id` taken out). New vault entries are written before the atomic index
    /// swap, so earlier values remain usable until commit. A failed edit can only leave an unreferenced encrypted entry.
    fn save(&self, row: Option<Value>, remove_id: Option<&str>, created: &[String]) -> Result<()> {
        let id = match (remove_id, &row) {
            (Some(id), _) => id.to_owned(),
            (None, Some(row)) => js::string(plugin_id(row)),
            (None, None) => refuse!("There is no plugin to keep."),
        };
        let mut next: Vec<Value> = self.records().into_iter().filter(|kept| js::string(plugin_id(kept)) != id).collect();
        if let Some(row) = &row {
            next.push(row.clone());
        }
        let written = match self.persist(&next, None) {
            Ok(written) => written,
            Err(error) => {
                for reference in created {
                    self.inner.host.vault_remove(reference);
                }
                return Err(error);
            }
        };
        {
            let mut state = self.state();
            state.records = written;
            state.stopped.clear();
            state.generation += 1;
        }
        let keep: HashSet<String> =
            row.as_ref().and_then(|row| row.at("refs").as_object()).map(|refs| refs.values().map(js::string).collect()).unwrap_or_default();
        self.inner.host.vault_prune(&format!("plugin:{}", digest(&id)), &keep);
        // Only this plugin's MCP connections and calls are affected.
        self.inner.host.release_server_sessions(Some(&id));
        self.inner.host.notify();
        Ok(())
    }

    /// Puts the settings of `values` in the vault and in `row.refs`. Gives the references it made, so a failed save can take them back.
    fn settings(&self, row: &mut Value, values: &Value) -> Result<Vec<String>> {
        let Some(values) = values.as_object().filter(|values| values.len() <= 32) else { refuse!("Check the plugin settings.") };
        let mut fields: Vec<(String, &Value)> = Vec::new();
        for field in row.at("preview").list("config") {
            let key = js::string(field.at("key"));
            match fields.iter_mut().find(|(known, _)| *known == key) {
                Some(kept) => kept.1 = field,
                None => fields.push((key, field)),
            }
        }
        let entries = crate::util::entries(values);
        for (key, value) in &entries {
            let known = fields.iter().any(|(name, _)| name == *key);
            let bad_value = !value.is_null() && value.as_str().is_none_or(|text| js::len(text) > 4000);
            if !known || prototype_text(key).is_some() || bad_value {
                refuse!("A plugin setting is unknown or invalid.");
            }
        }
        let owner = format!("plugin:{}", digest(&js::string(plugin_id(row))));
        let name = js::string(row.at("preview").at("name"));
        let labels: Vec<(String, String)> = entries
            .iter()
            .map(|(key, _)| {
                ((*key).clone(), fields.iter().find(|(known, _)| known == *key).map_or_else(String::new, |(_, field)| js::string(field.at("label"))))
            })
            .collect();
        let mut refs = row.at("refs").as_object().cloned().unwrap_or_default();
        let mut created: Vec<String> = Vec::new();
        for ((key, value), (_, label)) in entries.iter().zip(&labels) {
            match value.as_str() {
                None | Some("") => {
                    refs.shift_remove(key.as_str());
                }
                Some(text) => match self.inner.host.vault_put(text, &format!("{name} · {label}"), "plugin", &owner) {
                    Ok(reference) => {
                        refs.insert((*key).clone(), Value::from(reference.as_str()));
                        created.push(reference);
                    }
                    Err(error) => {
                        for reference in &created {
                            self.inner.host.vault_remove(reference);
                        }
                        return Err(error);
                    }
                },
            }
        }
        row.put("refs", Value::Object(refs));
        Ok(created)
    }

    /// The values of a plugin's settings: what is saved, else the setting's default.
    fn values(&self, row: &Value) -> Value {
        let mut values = Map::new();
        for field in row.at("preview").list("config") {
            let key = js::string(field.at("key"));
            let value = match row.at("refs").get(&key).filter(|reference| bk_base::json::truthy(reference)) {
                Some(reference) => self.inner.host.vault_get(&js::string(reference)).unwrap_or(Value::Null),
                None => field.at("default").clone(),
            };
            if !value.is_null() {
                values.insert(key, value);
            }
        }
        Value::Object(sorted_like_js(values))
    }

    fn runtime_record(&self, row: &Value) -> Value {
        json!({ "id": plugin_id(row), "revision": revision_of(row), "folder": row.at("folder"), "config": row.at("preview").at("config"), "values": self.values(row) })
    }

    /// The tools of a copy that sign in. Manifests are immutable per revision, so a streaming chat's snapshot does not read a plugin
    /// from disk on every text delta.
    fn oauth_servers(&self, row: &Value) -> Vec<Value> {
        let folder = folder_of(row);
        if let Some(known) = self.state().oauth_schemas.get(&folder) {
            return known.clone();
        }
        let id = js::string(plugin_id(row));
        let servers: Vec<Value> = plugin_oauth_servers(&json!({ "id": plugin_id(row), "folder": folder }))
            .into_iter()
            .map(|mut server| {
                let identity = js::stringify(&json!([plugin_id(row), server.at("manifestName"), server.at("url"), server.at("clientId")]));
                server.put("id", format!("plugin-{}", digest(&identity)));
                server.put("vaultOwner", format!("plugin-oauth:{}", digest(&id)));
                server
            })
            .collect();
        self.state().oauth_schemas.insert(folder, servers.clone());
        servers
    }

    fn known_oauth_servers(&self, row: &Value) -> Vec<Value> {
        self.oauth_servers(row)
    }

    /// An installed plugin as a client is shown it.
    pub fn public(&self, row: &Value) -> Value {
        let preview = row.at("preview");
        let folder = folder_of(row);
        let locked = self.inner.host.vault_locked();
        let config: Vec<Value> = preview
            .list("config")
            .iter()
            .map(|field| {
                let reference = row.at("refs").get(js::string(field.at("key"))).filter(|reference| bk_base::json::truthy(reference));
                // The link resolves a saved credential before the host sees it, so even a field named "account" can hold a credential.
                // Every supplied value stays write-only.
                let set = match reference {
                    Some(reference) => !locked && self.inner.host.vault_has(&js::string(reference)),
                    None => !field.at("default").is_null() && field.at("default") != "",
                };
                let mut shown = field.clone();
                shown.put("set", set);
                shown
            })
            .collect();
        let unavailable = config.iter().any(|field| row.at("refs").get(js::string(field.at("key"))).is_some_and(bk_base::json::truthy) && !field.yes("set"));
        let (changed_copy, unreadable) = {
            let state = self.state();
            (state.checked.get(&folder).is_some_and(|checked| !checked.ok), state.unreadable.contains_key(&folder))
        };
        let mut status = if unavailable || changed_copy || unreadable {
            "error"
        } else if config.iter().any(|field| bk_base::json::truthy(field.at("required")) && !field.yes("set")) {
            "needs-config"
        } else {
            "ready"
        };
        // What the plugin starts is read from the copy, not taken from what was kept at install.
        let fresh = if changed_copy || unreadable { None } else { self.described(row) };
        let held = fresh.as_ref().map(|fresh| self.stopped_tools(row, fresh)).unwrap_or_default();
        let mut not_run: Option<Value> = fresh.as_ref().and_then(|fresh| fresh.not_run.clone());
        if !held.is_empty() {
            let mut items = not_run.as_ref().map(not_run_items).unwrap_or_default();
            items.extend(held.iter().map(|name| json!({ "what": "tool", "name": name, "why": SECRET_IN_LINE })));
            let count = not_run.as_ref().map_or(0.0, not_run_count) + held.len() as f64;
            not_run = Some(if not_run.as_ref().is_some_and(Value::is_array) {
                Value::Array(items)
            } else {
                json!({ "count": bk_base::json::number(count), "items": items })
            });
        }
        // (What nobody was shown comes first. Files that could not be read are said in `detail`, with the way back, not here.)
        let note = if row.at("note") == "unread" { None } else { note_text(row.at("note")) };
        let kept_warnings: Vec<String> =
            preview.at("warnings").as_array().map(|list| list.iter().filter_map(|line| line.as_str().map(str::to_owned)).collect()).unwrap_or_default();
        let mut warnings: Vec<String> = note.iter().map(|line| (*line).to_owned()).collect();
        match &fresh {
            Some(fresh) => warnings.extend(start_warnings(&fresh.mcp_servers, &fresh.hooks, &kept_warnings, &not_run.clone().unwrap_or_else(|| json!([])))),
            None => warnings.extend(kept_warnings),
        }
        let mut servers: Vec<Value> = Vec::new();
        if status == "ready" {
            servers = self.oauth_servers(row);
            if servers.iter().any(|server| !self.inner.host.oauth_status(server).yes("signedIn")) {
                status = "needs-sign-in";
            }
            if !Path::new(&folder).exists() {
                status = "error";
            }
        }
        let mut shown = preview.as_object().cloned().unwrap_or_default();
        shown.shift_remove("warnings");
        shown.shift_remove("starts");
        let mut stored_contents = preview.at("contents").as_object().cloned().unwrap_or_default();
        stored_contents.shift_remove("notRun");
        if fresh.is_some() {
            shown.insert("starts".into(), json!(STARTS));
        }
        if !warnings.is_empty() {
            shown.insert("warnings".into(), json!(warnings));
        }
        shown.insert("installed".into(), json!(true));
        shown.insert("enabled".into(), row.at("enabled").clone());
        shown.insert("bots".into(), row.at("bots").clone());
        shown.insert("installedAt".into(), row.at("installedAt").clone());
        // The revision of the installed copy: the one that a switch-on and a choice of bots are compared with.
        shown.insert("revision".into(), json!(revision_of(row)));
        shown.insert("status".into(), json!(status));
        // The way back for a copy that is changed, gone or not readable is an update: it writes the reviewed files again and keeps the
        // settings. A client offers Update from this mark, not from the words of `detail`.
        if changed_copy || unreadable || (row.at("note") == "unread" && fresh.is_none()) {
            shown.insert("repair".into(), json!("update"));
        }
        if status == "error" {
            let detail = if unavailable {
                "This computer could not open a saved plugin setting."
            } else if unreadable {
                UNREADABLE_COPY
            } else if changed_copy && Path::new(&folder).exists() {
                CHANGED_COPY
            } else if row.at("note") == "unread" {
                NOTE_UNREAD
            } else {
                "The installed plugin files could not be opened."
            };
            shown.insert("detail".into(), json!(detail));
        }
        if status == "needs-sign-in" {
            shown.insert("detail".into(), json!("Sign in to the plugin’s remote tools on this computer."));
        }
        shown.insert("limits".into(), json!(limits_for(preview)));
        let fields: Vec<Value> = config
            .into_iter()
            .map(|mut field| {
                field.drop_field("sentTo");
                if let Some(places) = fresh.as_ref().and_then(|fresh| fresh.sent_for(&js::string(field.at("key")))) {
                    field.put("sentTo", Value::Array(places.clone()));
                }
                field
            })
            .collect();
        shown.insert("config".into(), Value::Array(fields));
        if bk_base::json::truthy(row.at("sourceFolder")) {
            shown.insert("folder".into(), row.at("sourceFolder").clone());
        }
        let mut contents = if fresh.is_some() { stored_contents } else { preview.at("contents").as_object().cloned().unwrap_or_default() };
        if let Some(fresh) = &fresh {
            contents.insert("hooks".into(), Value::Array(fresh.hooks.clone()));
        }
        if let Some(shown_not_run) = not_run.as_ref().filter(|value| not_run_count(value) > 0.0) {
            contents.insert("notRun".into(), shown_not_run.clone());
        }
        let tools: Vec<Value> = match &fresh {
            Some(fresh) => fresh.mcp_servers.clone(),
            None => preview.at("contents").list("mcpServers").to_vec(),
        };
        let tools: Vec<Value> = tools
            .into_iter()
            .map(|mut tool| {
                if let Some(auth) = servers.iter().find(|auth| auth.at("manifestName") == tool.at("name")) {
                    tool.put("serverId", auth.at("id").clone());
                }
                tool
            })
            .collect();
        contents.insert("mcpServers".into(), Value::Array(tools));
        shown.insert("contents".into(), Value::Object(contents));
        Value::Object(shown)
    }

    /// A copy whose last check could not be done is checked again here, not more than once in 30 seconds for a folder, and the error
    /// goes when the check works.
    fn recheck(&self, row: &Value) {
        let last = self.state().unreadable.get(&folder_of(row)).map(|was| was.last);
        if last.is_some_and(|last| self.now() - last >= RETRY_MS) {
            self.intact(row);
        }
    }

    /// Every installed plugin as a client is shown it, and then the linked folders that could not be copied.
    pub fn list(&self) -> Vec<Value> {
        self.list_with(|| self.inner.host.linked_folders())
    }

    /// `list`, for a caller that has the host's state and so reads the linked folders from it itself.
    pub fn list_with(&self, links: impl FnOnce() -> Vec<LinkedFolder>) -> Vec<Value> {
        let rows = self.records();
        for row in &rows {
            self.recheck(row);
        }
        let mut shown: Vec<Value> = rows.iter().map(|row| self.public(row)).collect();
        for (link, id, reason) in self.linked_errors(links) {
            shown.push(json!({
                "id": id,
                "name": basename(&link.path),
                "marketplace": "folder",
                "installed": true,
                "enabled": false,
                "bots": "all",
                "status": "error",
                "detail": format!("This plugin folder was linked for its skills. Botkins could not copy it, so it is not used: {reason} Put the folder right and start Botkins again, or remove it."),
                "folder": link.path,
                "config": [],
                "contents": { "skills": [], "agents": [], "commands": [], "mcpServers": [], "hooks": [] },
                "limits": "",
            }));
        }
        shown
    }

    /// A page of what the marketplaces offer, with the plugins that are installed marked.
    pub async fn browse(&self, query: &Value) -> Result<Value> {
        let mut page = self.inner.catalog.browse(query).await?;
        let rows = self.records();
        if let Some(list) = page.get_mut("plugins").and_then(Value::as_array_mut) {
            for plugin in list {
                if rows.iter().any(|row| plugin_id(row) == plugin.at("id")) {
                    plugin.put("installed", true);
                }
            }
        }
        Ok(page)
    }

    /// What a plugin of a marketplace would be, for a person to look at before an install.
    pub async fn preview(&self, id: &Value) -> Result<Value> {
        self.inner.catalog.preview(id).await
    }

    /// An install and an update name the revision of the plugin as the person saw it; a source that is another one now is refused by the
    /// catalog. The app holds the rule itself: a call with no revision is refused, whoever makes it.
    fn reviewed(options: &Value) -> Result<()> {
        if !options
            .at("revision")
            .as_str()
            .is_some_and(|revision| revision.len() == 64 && revision.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
        {
            refuse!("Look at the plugin first. An install or an update names the revision that was looked at.");
        }
        Ok(())
    }

    /// Runs `work` when every change before it is done.
    async fn serialized(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.inner.queue.lock().await
    }

    /// Installs a plugin of a marketplace.
    pub async fn install(&self, id: &Value, options: &Value, verify: Option<&Verify>) -> Result<Value> {
        let _queue = self.serialized().await;
        run_verify(verify)?;
        Self::reviewed(options)?;
        if self.records().iter().any(|row| plugin_id(row) == id) {
            refuse!("This plugin is already installed.");
        }
        let bots = match options.get("bots") {
            None => json!([]),
            Some(bots) => self.scope(bots)?,
        };
        let material = self.inner.catalog.materialize(id, options.get("revision")).await?;
        run_verify(verify)?;
        let future = bots == "all";
        let mut row = json!({
            "folder": material.at("folder"), "preview": material.at("preview"), "revision": material.at("revision"), "enabled": true,
            "bots": bots, "includeFutureBots": future, "installedAt": self.now(), "refs": {}, "reading": READING,
        });
        let config = if options.at("config").is_null() { json!({}) } else { options.at("config").clone() };
        let created = self.settings(&mut row, &config)?;
        self.save(Some(row.clone()), None, &created)?;
        Ok(self.public(&row))
    }

    /// Adds a plugin from a folder on this computer. It arrives switched on, as an installed plugin does: the window and the phone warn
    /// the person before they add it. `options.enabled: false` adds it switched off (the control socket, which cannot know that a person
    /// saw the warning).
    pub async fn add_folder(&self, path: &Value, options: &Value) -> Result<Value> {
        let _queue = self.serialized().await;
        let bots = match options.get("bots") {
            None => json!([]),
            Some(bots) => self.scope(bots)?,
        };
        let material = self.inner.catalog.add_folder(path).await?;
        if self.records().iter().any(|row| plugin_id(row) == material.at("preview").at("id")) {
            refuse!("This folder is already installed.");
        }
        let future = bots == "all";
        let row = json!({
            "folder": material.at("folder"), "preview": material.at("preview"), "revision": material.at("revision"), "sourceFolder": path,
            "enabled": options.at("enabled") != &Value::Bool(false), "bots": bots, "includeFutureBots": future, "installedAt": self.now(), "refs": {}, "reading": READING,
        });
        self.save(Some(row.clone()), None, &[])?;
        Ok(self.public(&row))
    }

    /// Changes a plugin's settings.
    pub async fn configure(&self, id: &Value, values: &Value, verify: Option<&Verify>) -> Result<()> {
        let _queue = self.serialized().await;
        run_verify(verify)?;
        let mut row = self.get(id)?;
        let created = self.settings(&mut row, values)?;
        self.save(Some(row), None, &created)
    }

    /// A yes that names the revision it was given for. The compare is made inside the queue, so an update that is under way finishes
    /// first, and the old yes is not used for the new version. `options` is nothing, or `{ revision }` with a 64-character hash.
    fn looked_at(row: &Value, options: &Value) -> Result<()> {
        if options.is_null() {
            return Ok(());
        }
        if !options.is_object() {
            refuse!("Check the plugin request.");
        }
        Self::looked_at_revision(row, options.get("revision"))
    }

    fn looked_at_revision(row: &Value, revision: Option<&Value>) -> Result<()> {
        let Some(revision) = revision else { return Ok(()) };
        if !revision.as_str().is_some_and(|text| text.len() == 64 && text.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))) {
            refuse!("Check the plugin request.");
        }
        if revision.as_str() != Some(revision_of(row).as_str()) {
            refuse!("This plugin is not the one that was looked at: its revision is another one now. Look at it again.");
        }
        Ok(())
    }

    /// Chooses the bots a plugin is on for.
    pub async fn set_bots(&self, id: &Value, bots: &Value, options: &Value) -> Result<()> {
        let _queue = self.serialized().await;
        let mut row = self.get(id)?;
        Self::looked_at(&row, options)?;
        let scope = self.scope(bots)?;
        row.put("bots", scope);
        row.put("includeFutureBots", bots == "all");
        self.save(Some(row), None, &[])
    }

    /// Puts back a saved list of bots. Only a pack can restore a saved list, which may be empty after deleting the last bot.
    pub async fn restore_bots(&self, id: &Value, previous: &Value, next: &Value, revision: Option<&Value>) -> Result<()> {
        let _queue = self.serialized().await;
        let mut row = self.get(id)?;
        Self::looked_at_revision(&row, revision)?;
        let current: HashSet<String> = self.inner.host.bot_ids().into_iter().collect();
        let expected = if next == "all" {
            next.clone()
        } else {
            let Some(ids) = next.as_array() else { refuse!("next.filter is not a function") };
            Value::Array(ids.iter().filter(|bot| bot.as_str().is_some_and(|bot| current.contains(bot))).cloned().collect())
        };
        if row.at("bots") != &expected {
            refuse!("The plugin's bot selection changed during installation.");
        }
        row.put("bots", previous.clone());
        row.put("includeFutureBots", false);
        self.save(Some(row), None, &[])
    }

    /// Switches a plugin on or off.
    pub async fn set_enabled(&self, id: &Value, enabled: &Value, options: &Value, verify: Option<&Verify>) -> Result<()> {
        let _queue = self.serialized().await;
        run_verify(verify)?;
        let Some(enabled) = enabled.as_bool() else { refuse!("Choose on or off.") };
        let before = self.get(id)?;
        Self::looked_at(&before, options)?;
        // (A switch by the person, on or off, is their own choice: the note about what nobody was shown is done with.)
        let mut row = before;
        row.drop_field("heldBack");
        row.drop_field("note");
        if enabled && row.whole("reading") != Some(READING) {
            // The copy is checked before it is read. (A copy that is gone is "could not be read", below.)
            if Path::new(&folder_of(&row)).exists() {
                self.assert_intact(&row)?;
            }
            // A copy that could not be read at the start is read again now, not from what was kept.
            self.state().descriptions.remove(&folder_of(&row));
            let Some(fresh) = self.described(&row) else { refuse!("{UNREAD_COPY}") };
            row.put("reading", READING);
            let preview = refreshed(row.at("preview"), &fresh);
            row.put("preview", preview);
        }
        // The one refusal of a switch-on: the installed files are not the reviewed ones. A switch-on with no revision is not refused:
        // the window, the phone and the command line warn before it, and a revision that is named is compared (`looked_at`).
        if enabled {
            self.assert_intact(&row)?;
        }
        row.put("enabled", enabled);
        self.save(Some(row), None, &[])
    }

    /// Writes a plugin's files again from its source (to the revision the person looked at), and keeps its settings.
    pub async fn update(&self, id: &Value, options: &Value, verify: Option<&Verify>) -> Result<Value> {
        let _queue = self.serialized().await;
        run_verify(verify)?;
        Self::reviewed(options)?;
        let before = self.get(id)?;
        let folder = folder_of(&before);
        // The way back that a client offers is an update. Where the update cannot work either, the person is told the next step.
        let repairing = self.state().checked.get(&folder).is_some_and(|checked| !checked.ok)
            || self.state().unreadable.contains_key(&folder)
            || before.at("note") == "unread";
        let material = match self.inner.catalog.materialize(id, options.get("revision")).await {
            Ok(material) => material,
            // (Not for the catalog's refusal of a revision that is another one now: there the step is to look again.)
            Err(error) if repairing && !error.message().contains(REVISION_CHANGED) => {
                return Err(Error::new(format!("{} If the plugin cannot be updated, remove it.", error.message())));
            }
            Err(error) => return Err(error),
        };
        run_verify(verify)?;
        let mut refs = Map::new();
        for field in material.at("preview").list("config") {
            let key = js::string(field.at("key"));
            let held = before.at("refs").get(&key).filter(|reference| bk_base::json::truthy(reference));
            let old_matches =
                before.at("preview").list("config").iter().any(|old| old.at("key") == field.at("key") && old.get("secret") == field.get("secret"));
            if let Some(held) = held
                && old_matches
            {
                refs.insert(key, held.clone());
            }
        }
        // (A plugin whose files could not be read has files that can be read now: that note, and the mark that an update is the way
        // back, are done with. It stays on or off as the person has it.)
        let mut row = before.clone();
        let note = row.at("note").clone();
        row.drop_field("heldBack");
        row.drop_field("note");
        if bk_base::json::truthy(&note) && note != "unread" {
            row.put("note", note);
        }
        row.put("folder", material.at("folder").clone());
        row.put("revision", material.at("revision").clone());
        row.put("preview", material.at("preview").clone());
        row.put("refs", Value::Object(sorted_like_js(refs)));
        row.put("reading", READING);
        let previous = self.known_oauth_servers(&before);
        // The folder is the same one when the source did not change. The files were written again, so what was cached about the old
        // files is dropped and the copy is checked again.
        {
            let mut state = self.state();
            let new_folder = folder_of(&row);
            state.checked.remove(&new_folder);
            state.descriptions.remove(&new_folder);
            state.oauth_schemas.remove(&new_folder);
        }
        self.assert_intact(&row)?;
        let current: HashSet<String> = self.known_oauth_servers(&row).iter().map(|server| js::string(server.at("id"))).collect();
        self.save(Some(row.clone()), None, &[])?;
        for server in previous {
            if current.contains(&js::string(server.at("id"))) {
                continue;
            }
            self.inner.host.oauth_cancel(&js::string(server.at("id")));
            self.inner.host.vault_remove(&self.inner.host.oauth_entry(&server));
        }
        if folder_of(&before) != folder_of(&row) {
            self.state().oauth_schemas.remove(&folder_of(&before));
        }
        Ok(self.public(&row))
    }

    /// Removes a plugin (or a linked folder that could not be copied).
    pub async fn uninstall(&self, id: &Value, verify: Option<&Verify>) -> Result<()> {
        let _queue = self.serialized().await;
        run_verify(verify)?;
        if let Some((link, _, _)) = self.linked_errors(|| self.inner.host.linked_folders()).into_iter().find(|(_, linked, _)| id == linked.as_str()) {
            self.inner.host.remove_folder(&link.id);
            self.state().unadopted.retain(|(path, _)| *path != link.path);
            self.inner.host.notify();
            return Ok(());
        }
        let row = self.get(id)?;
        let text = js::string(id);
        // A missing source or damaged manifest must still be removable.
        for server in self.known_oauth_servers(&row) {
            self.inner.host.oauth_cancel(&js::string(server.at("id")));
        }
        self.save(None, Some(&text), &[])?;
        // Its MCP servers' catalog rows go with it, and its programs are stopped before uninstall goes on.
        self.inner.host.forget_plugin(&text).await;
        self.inner.host.vault_prune(&format!("plugin-oauth:{}", digest(&text)), &HashSet::new());
        {
            let mut state = self.state();
            state.oauth_schemas.remove(&folder_of(&row));
            state.unreadable.remove(&folder_of(&row));
        }
        if bk_base::json::truthy(row.at("sourceFolder")) {
            self.inner.catalog.forget_folder(id).await?;
        }
        Ok(())
    }

    /// Every tool of an installed plugin that signs in, in the order of the rows.
    pub fn oauth_tools(&self) -> Vec<Value> {
        self.records().iter().flat_map(|row| self.known_oauth_servers(row)).collect()
    }

    /// The tool with this sign-in id, if an installed plugin has it.
    pub fn auth_server(&self, id: &str) -> Option<Value> {
        self.oauth_tools().into_iter().find(|server| server.at("id") == id)
    }

    /// Stops a sign-in that is under way.
    pub fn cancel_sign_in(&self, id: &str) {
        self.inner.host.oauth_cancel(id);
    }

    /// Takes the saved sign-in of a plugin's tool away.
    pub async fn sign_out(&self, id: &str) -> Result<()> {
        let Some(server) = self.auth_server(id) else { refuse!("This plugin sign-in is unavailable.") };
        self.inner.host.oauth_sign_out(&server).await?;
        self.inner.host.release_server_sessions(None);
        self.inner.host.notify();
        Ok(())
    }

    /// The address the browser was sent back to, for a sign-in a terminal host started.
    pub fn answer_sign_in(&self, id: &str, address: &str) {
        self.inner.host.oauth_answer(id, address);
    }

    /// The tool of a plugin that signs in, for a sign-in to start: the tool's address and client id are read from the copy's files, so
    /// the copy is checked first, as a switch-on and a session check it. Every way in to a plugin's sign-in goes through this.
    pub fn sign_in_server(&self, id: &str) -> Result<Value> {
        for row in self.records() {
            let Some(server) = self.known_oauth_servers(&row).into_iter().find(|entry| entry.at("id") == id) else { continue };
            self.assert_intact(&row)?;
            return Ok(server);
        }
        refuse!("This plugin sign-in is unavailable.")
    }

    /// Signs in to a plugin's tool. Gives the sign-in state with `type: "oauth"`.
    pub async fn sign_in(&self, id: &str, options: &SignInOptions) -> Result<Value> {
        let server = self.sign_in_server(id)?;
        let client = server.filled("clientId").map(|client| json!({ "clientId": client }));
        self.inner.host.oauth_sign_in(&server, client, options).await?;
        self.signed_in(id, &server)
    }

    /// What follows a sign-in of a plugin's tool, however it was made: the sign-in is kept only for a tool that is
    /// still installed, and the sessions that began without it are released.
    pub fn signed_in(&self, id: &str, server: &Value) -> Result<Value> {
        if self.auth_server(id).is_none() {
            self.inner.host.vault_remove(&self.inner.host.oauth_entry(server));
            refuse!("The plugin changed during sign-in.");
        }
        self.inner.host.release_server_sessions(None);
        self.inner.host.notify();
        let mut answer = json!({ "type": "oauth" });
        if let Some(status) = self.inner.host.oauth_status(server).as_object() {
            for (key, value) in status {
                answer.put(key, value.clone());
            }
        }
        answer.put("clientSecret", false);
        Ok(answer)
    }

    /// A token for a tool of a plugin that is on for this bot. `request` holds `server`, `url`, and perhaps `serverId`, `reason` and
    /// `rejectedAccessToken`. Null when no plugin of the bot has such a tool.
    pub async fn token(&self, bot_id: &str, request: &Value) -> Result<Value> {
        for row in self.records().iter().filter(|row| scoped(row, bot_id)) {
            let found = self.known_oauth_servers(row).into_iter().find(|server| {
                server.at("name") == request.at("server")
                    && server.at("url") == request.at("url")
                    && (request.get("serverId").is_none() || request.at("serverId") == server.at("id"))
            });
            let Some(server) = found else { continue };
            if request.get("serverId").is_some() && !self.intact(row) {
                return Ok(Value::Null);
            }
            let mut options = Map::new();
            if let Some(reason) = request.get("reason") {
                options.insert("reason".into(), reason.clone());
            }
            if let Some(client) = server.filled("clientId") {
                options.insert("client".into(), json!({ "clientId": client }));
            }
            if request.get("serverId").is_some()
                && let Some(rejected) = request.get("rejectedAccessToken")
            {
                options.insert("rejectedAccessToken".into(), rejected.clone());
            }
            return self.inner.host.oauth_token(&server, &Value::Object(options)).await;
        }
        Ok(Value::Null)
    }

    /// A plugin server's saved sign-in tokens, for redaction only: never handed to the server or a model. Bound to the plugin server's
    /// name and URL, as `token` is.
    pub fn saved_tokens(&self, bot_id: &str, request: &Value) -> Vec<String> {
        for row in self.records().iter().filter(|row| scoped(row, bot_id)) {
            let found =
                self.known_oauth_servers(row).into_iter().find(|server| server.at("name") == request.at("server") && server.at("url") == request.at("url"));
            let Some(server) = found else { continue };
            let saved = self.inner.host.oauth_read(&server);
            return ["accessToken", "refreshToken"]
                .iter()
                .filter_map(|field| saved.as_ref().and_then(|saved| saved.filled(field)).map(str::to_owned))
                .collect();
        }
        Vec::new()
    }

    /// The count of blocks of the chat's turn, made when there is none. At most 500 chats are kept: the one used longest ago is dropped.
    pub fn stops_for(&self, chat_id: &str) -> SharedStops {
        let mut state = self.state();
        let stops = match state.stops.iter().position(|(chat, _)| chat == chat_id) {
            Some(index) => state.stops.remove(index).1,
            None => new_stops(),
        };
        state.stops.push((chat_id.to_owned(), stops.clone()));
        if state.stops.len() > MAX_STOPS {
            state.stops.remove(0);
        }
        stops
    }

    /// A new turn starts in this chat (not a retry of one that runs): the plugins' blocks are counted again from none.
    pub fn turn_started(&self, chat_id: &str) {
        let Some(stops) = self.state().stops.iter().find(|(chat, _)| chat == chat_id).map(|(_, stops)| stops.clone()) else { return };
        let mut stops = locked(&stops);
        stops.plugins.clear();
        stops.total = 0;
        stops.told_total = false;
    }

    /// Whether any plugin runs for this bot (Botkins Router keeps such a turn on its parent, where the plugin's hooks run).
    pub fn has_for(&self, bot_id: &str) -> bool {
        self.records().iter().any(|row| scoped(row, bot_id))
    }

    /// Whether every one of these plugins may still run for this bot as the revision that gave the hooks: installed, on, for this bot,
    /// ready, its copy intact, and still that revision. A hook that fires after its turn asks first. An update under the same id is
    /// another revision, and its predecessor's hooks then run no more. `plugins` is `[{ id, revision }]`.
    pub fn authorizes(&self, bot_id: &str, plugins: &Value) -> bool {
        let Some(held) = plugins.as_array().filter(|list| !list.is_empty()) else { return false };
        held.iter().all(|held| {
            let rows = self.records();
            let Some(row) = rows.iter().find(|row| plugin_id(row) == held.at("id")) else { return false };
            held.at("revision").as_str().is_some_and(|revision| revision == revision_of(row))
                && scoped(row, bot_id)
                && self.intact(row)
                && self.public(row).at("status") == "ready"
        })
    }

    /// What a chat of a bot gets from the plugins that are on for it: folders of skills, tools, hooks. A copy that is no longer the
    /// reviewed bytes is not used, and the app shows why.
    pub fn session(&self, bot_id: &str, chat_id: &str, options: SessionOptions) -> Result<PluginSession> {
        let scoped_rows: Vec<Value> = self.records().into_iter().filter(|row| scoped(row, bot_id)).collect();
        let before: Vec<Option<bool>> = scoped_rows.iter().map(|row| self.checked_ok(row)).collect();
        let sound: Vec<&Value> = scoped_rows.iter().filter(|row| self.intact(row)).collect();
        if scoped_rows.iter().zip(&before).any(|(row, was)| *was != Some(false) && self.checked_ok(row) == Some(false)) {
            self.inner.host.notify();
        }
        let rows: Vec<Value> = sound.into_iter().filter(|row| self.public(row).at("status") == "ready").cloned().collect();
        if rows.is_empty() {
            return Ok(PluginSession::default());
        }
        let plugins: Vec<Value> = rows
            .iter()
            .map(|row| if options.skills_only { json!({ "id": plugin_id(row), "folder": row.at("folder") }) } else { self.runtime_record(row) })
            .collect();
        let dir = self.inner.host.dir();
        let mut context = self.inner.host.session_context(&dir, chat_id, bot_id)?;
        context.core_hill_climber = self.inner.host.hill_climber_enabled(bot_id);
        context.collect_prompts = options.collect_prompts;
        context.skills_only = options.skills_only;
        let host = self.inner.host.clone();
        let chat = chat_id.to_owned();
        context.note = Some(Arc::new(move |line: &str| host.plugin_note(&chat, line)));
        context.stops = Some(self.stops_for(chat_id));
        // The runtime asks again before each hook starts. The app is told the first time the copy is found changed.
        let held: HashMap<String, Value> = rows.iter().map(|row| (js::string(plugin_id(row)), row.clone())).collect();
        let this = self.clone();
        context.intact = Some(Arc::new(move |id: &str| {
            let Some(row) = held.get(id) else { return false };
            let was = this.checked_ok(row);
            let ok = this.intact(row);
            if !ok && was != Some(false) {
                this.inner.host.notify();
            }
            ok
        }));
        let mut session = plugin_session(&Value::Array(plugins), &context)?;
        if options.live_oauth && !options.skills_only {
            for row in &rows {
                for credential in self.known_oauth_servers(row) {
                    let Some(server) = session.mcp_servers.get_mut(js::string(credential.at("name")).as_str()) else { continue };
                    let has_authorization =
                        server.at("headers").as_object().is_some_and(|headers| headers.keys().any(|name| name.to_lowercase() == "authorization"));
                    if server.text("type") == Some("http") && server.at("url") == credential.at("url") && !has_authorization {
                        server.put("oauthId", credential.at("id").clone());
                    }
                }
            }
        }
        // Each MCP server's token, taken here together with its config, before any wait: a plugin saved, uninstalled or signed out of
        // after this turn began never gets this config opened.
        let mut server_tokens = Map::new();
        for (name, origin) in crate::util::entries(&session.server_origins) {
            let id = format!("plugin-mcp:{}:{}", js::string(origin.at("pluginId")), js::string(origin.at("name")));
            let config = session.mcp_servers.get(name.as_str()).cloned().unwrap_or(Value::Null);
            server_tokens.insert(name.clone(), self.inner.host.mcp_token(&id, name, &config).unwrap_or(Value::Null));
        }
        Ok(PluginSession { session, server_tokens })
    }

    fn checked_ok(&self, row: &Value) -> Option<bool> {
        self.state().checked.get(&folder_of(row)).map(|checked| checked.ok)
    }
}

fn forget_stopped(state: &mut State, folder: &str) {
    let prefix = format!("{folder}\0");
    state.stopped.retain(|key, _| !key.starts_with(&prefix));
    state.stopped_failed.retain(|key, _| !key.starts_with(&prefix));
}

fn run_verify(verify: Option<&Verify>) -> Result<()> {
    match verify {
        Some(verify) => verify(),
        None => Ok(()),
    }
}

/// The calls of `pluginHandlers`: what a window, a phone or a terminal asks of the plugins, by name (`plugins.<call>`). The calls that
/// carry settings or a choice of who may ask go through `credentials` first. `None` when the name is no plugin call.
pub async fn plugin_handler(plugins: &Plugins, credentials: &dyn Credentials, method: &str, args: Vec<Value>) -> Option<Result<Value>> {
    let arg = |args: &[Value], index: usize| args.get(index).cloned().unwrap_or(Value::Null);
    let catalog = plugins.catalog();
    match method {
        "plugins.marketplaces" => return Some(catalog.marketplaces().await),
        "plugins.addMarketplace" => return Some(catalog.add_marketplace(&arg(&args, 0)).await),
        "plugins.removeMarketplace" => return Some(catalog.remove_marketplace(&arg(&args, 0)).await.map(|()| Value::Null)),
        "plugins.refresh" => return Some(catalog.refresh().await),
        "plugins.browse" | "plugins.preview" | "plugins.install" | "plugins.addFolder" | "plugins.configure" | "plugins.setBots" | "plugins.setEnabled"
        | "plugins.update" | "plugins.uninstall" => {}
        _ => return None,
    }
    let call = match credentials.plugin_args(method, args).await {
        Ok(call) => call,
        Err(error) => return Some(Err(error)),
    };
    let (args, verify) = (call.args, call.verify);
    let verify = verify.as_ref();
    Some(match method {
        "plugins.browse" => plugins.browse(&arg(&args, 0)).await,
        "plugins.preview" => plugins.preview(&arg(&args, 0)).await,
        "plugins.install" => plugins.install(&arg(&args, 0), &arg(&args, 1), verify).await,
        "plugins.addFolder" => plugins.add_folder(&arg(&args, 0), &arg(&args, 1)).await,
        "plugins.configure" => plugins.configure(&arg(&args, 0), &arg(&args, 1), verify).await.map(|()| Value::Null),
        "plugins.setBots" => plugins.set_bots(&arg(&args, 0), &arg(&args, 1), &arg(&args, 2)).await.map(|()| Value::Null),
        "plugins.setEnabled" => plugins.set_enabled(&arg(&args, 0), &arg(&args, 1), &arg(&args, 2), verify).await.map(|()| Value::Null),
        "plugins.update" => plugins.update(&arg(&args, 0), &arg(&args, 1), verify).await,
        _ => plugins.uninstall(&arg(&args, 0), verify).await.map(|()| Value::Null),
    })
}
