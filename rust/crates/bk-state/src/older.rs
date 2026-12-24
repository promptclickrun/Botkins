//! `workspace.json`, the one file an earlier version kept everything in: brought into the database
//! once, when the workspace is opened, and written again for whoever goes back to such a version.
//!
//! Follows `desktop/desktop/workspace-file.mjs` and the migration and export of
//! `workspace-sqlite.mjs`: the same file gives the same rows. A big file is read once and taken
//! apart record by record, so it is never all in memory twice over.

use std::{
    collections::HashSet,
    fmt::Write as _,
    fs,
    io::{BufWriter, Write},
    path::{Path, PathBuf},
    time::Instant,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, now_ms};
use rusqlite::{Connection, params, types::Value as Sql};
use serde::{
    Deserialize, Deserializer,
    de::{MapAccess, Visitor},
};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};

use crate::schema;

const DATABASE: &str = "workspace.db";
const FILE: &str = "workspace.json";
/// Where the progress of turns under way was kept, beside the file.
const CHECKPOINTS: &str = "turn-checkpoints";
/// Held by whoever brings a folder's file in or writes it again: one process at a time. It stays,
/// since a lock on a file that was removed keeps nobody out.
const HELD: &str = ".workspace.lock";

/// The keys of the file that this version knows. Anything else is put aside (`archived-records.json`).
const WORKSPACE_FIELDS: [&str; 43] = [
    "apps",
    "board",
    "bots",
    "channels",
    "chats",
    "claudeArtifacts",
    "feedBriefs",
    "frames",
    "mcpServers",
    "mediaPass",
    "panels",
    "hostDispatch",
    "nodeHost",
    "outgoingDispatches",
    "detachedQuestions",
    "pendingMessages",
    "proactive",
    "projects",
    "runs",
    "sections",
    "settings",
    "skills",
    "spaces",
    "tasks",
    "templates",
    "toolPolicies",
    "toolUsage",
    "inboxTodos",
    "interactionGroups",
    "newBotOff",
    "notes",
    "improvementMatters",
    "mcpTasks",
    "workflows",
    "workflowRuns",
    "workflowWebhookSeen",
    "workflowGithubActions",
    "workflowGithubCursors",
    "workflowGithubDeliveries",
    "workflowGithubRuns",
    "workflowGithubSeen",
    "githubAgent",
    "decisionCalls",
];
const PROJECT_FIELDS: [&str; 22] = [
    "id",
    "name",
    "description",
    "folder",
    "color",
    "todos",
    "artifacts",
    "lastUsed",
    "createdAt",
    "folders",
    "mode",
    "jobSetup",
    "coordinator",
    "brief",
    "channel",
    "goals",
    "channelHistory",
    "repo",
    "defaultPipelineId",
    "shipBypassRules",
    "coordinatorBotId",
    "path",
];
const OWNER_MODEL_FIELDS: [&str; 4] = ["model", "provider", "source", "reasoningEffort"];
/// Keys that have tables of their own.
const TABLE_KEYS: [&str; 13] =
    ["bots", "chats", "runs", "tasks", "notes", "projects", "spaces", "panels", "workflows", "workflowRuns", "turnCheckpointBase", "toolPolicies", "toolUsage"];
const MENTION_KINDS: [&str; 4] = ["board", "file", "project", "wiki"];

/// Brings `workspace.json` of this folder into `workspace.db`, and renames the file to
/// `workspace.json.migrated-<time>`. Nothing is done when the database is there already, or when
/// there is no file. A dry run reads and checks everything and changes nothing.
pub fn migrate(folder: &Path, dry_run: bool) -> Result<Value> {
    let _held = (!dry_run && folder.join(FILE).exists()).then(|| hold(folder)).transpose()?;
    bring(folder, dry_run)
}

/// What opening a workspace does first: brings an earlier version's file in when it is all there is.
/// Whoever is doing that for this folder right now is waited for.
pub(crate) fn bring_in(folder: &Path) -> Result<()> {
    if !folder.join(FILE).exists() {
        return Ok(());
    }
    let _held = hold(folder)?;
    if !folder.join(DATABASE).exists() {
        let done = bring(folder, false)?;
        tracing::info!(counts = %done["counts"], "brought workspace.json into the database");
    }
    Ok(())
}

/// Waits until no other process is at this folder's file, and keeps the others out while held.
fn hold(folder: &Path) -> Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(false);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let held = options.open(folder.join(HELD))?;
    held.lock()?;
    Ok(held)
}

/// What is said of a folder that has its database already.
fn there(folder: &Path, dry_run: bool) -> Result<Value> {
    let (file, database) = (folder.join(FILE), folder.join(DATABASE));
    let connection = schema::open(&database).map_err(broken)?;
    let counts = count(&connection).map_err(broken)?;
    Ok(json!({
        "status": "already-migrated", "dryRun": dry_run, "dir": folder.display().to_string(), "jsonPath": file.display().to_string(),
        "dbPath": database.display().to_string(), "hasJson": file.exists(), "dbBytes": bytes_of(&database), "counts": counts.value(),
    }))
}

/// The migration itself. Unless it is a dry run, the folder is held.
fn bring(folder: &Path, dry_run: bool) -> Result<Value> {
    let (file, database) = (folder.join(FILE), folder.join(DATABASE));
    let shown = |path: &Path| path.display().to_string();
    if database.exists() {
        return there(folder, dry_run);
    }
    if !file.exists() {
        return Ok(json!({
            "status": "empty", "dryRun": dry_run, "dir": shown(folder), "jsonPath": shown(&file), "dbPath": shown(&database),
            "hasJson": false, "counts": Counts::default().value(),
        }));
    }
    let started = Instant::now();
    let text = text_of(&file)?;
    let checkpoints = Checkpoints::read(folder, &text)?;
    let workspace = read(&text, &checkpoints)?;
    if !dry_run {
        workspace.archive(folder)?;
    }
    let read_ms = tenths(started);
    let importing = Instant::now();
    if dry_run {
        let mut memory = schema::open(Path::new(":memory:")).map_err(broken)?;
        let counts = workspace.import(&mut memory)?;
        return Ok(json!({
            "status": "dry-run", "dryRun": true, "dir": shown(folder), "jsonPath": shown(&file), "dbPath": shown(&database), "jsonBytes": text.len(),
            "counts": counts.value(), "readMs": read_ms, "importMs": tenths(importing), "totalMs": tenths(started),
        }));
    }

    let at = now_ms();
    let temporary = folder.join(format!("{DATABASE}.migrating-{}-{at}", std::process::id()));
    let made = (|| {
        let mut connection = schema::open(&temporary).map_err(broken)?;
        let counts = workspace.import(&mut connection)?;
        // All of it goes into the one file, so that one rename puts the whole database in place.
        for pragma in ["PRAGMA wal_checkpoint(TRUNCATE)", "PRAGMA journal_mode = DELETE"] {
            connection.query_row(pragma, [], |_| Ok(())).map_err(broken)?;
        }
        connection.close().map_err(|(_, error)| broken(error))?;
        private(&temporary);
        remove_beside(&temporary);
        let ours = publish(&temporary, &database)?;
        private(&database);
        Ok::<_, Error>(ours.then_some(counts))
    })();
    let counts = match made {
        Ok(Some(counts)) => counts,
        // One was made meanwhile by someone who doesn't hold the folder: it stays, and so does the file.
        Ok(None) => {
            remove_database(&temporary);
            return there(folder, false);
        }
        Err(error) => {
            remove_database(&temporary);
            return Err(error);
        }
    };
    let (import_ms, db_bytes) = (tenths(importing), bytes_of(&database));
    // Opened once while the folder is still held: two processes that switch a database to its WAL at
    // the same moment don't wait for each other. It makes the index for searching as well.
    drop(schema::open(&database));
    let backup_name = format!("{FILE}.migrated-{at}");
    let backup = folder.join(&backup_name);
    if let Err(error) = fs::rename(&file, &backup)
        && file.exists()
    {
        // Never leave both: the next start would open the database and hide what an older version
        // writes to the file from now on.
        remove_database(&database);
        return Err(error.into());
    }
    // What the checkpoints held is in the database now.
    let _ = fs::remove_dir_all(folder.join(CHECKPOINTS));
    Ok(json!({
        "status": "migrated", "dryRun": false, "dir": shown(folder), "jsonPath": shown(&file), "dbPath": shown(&database),
        "backupPath": shown(&backup), "backupName": backup_name, "jsonBytes": text.len(), "dbBytes": db_bytes, "counts": counts.value(),
        "readMs": read_ms, "importMs": import_ms, "totalMs": tenths(started),
    }))
}

/// Puts `made` in place as `database`, unless there is one: it is never written over. Whether it was.
fn publish(made: &Path, database: &Path) -> std::io::Result<bool> {
    match fs::hard_link(made, database) {
        Ok(()) => {
            let _ = fs::remove_file(made);
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        // A disk without such links: the folder is held, so a look and a rename do.
        Err(_) if !database.exists() => fs::rename(made, database).map(|()| true),
        Err(_) => Ok(false),
    }
}

/// Writes what `workspace.db` of this folder holds as a `workspace.json`, for a backup or for going
/// back to a version that reads one. It goes to `<folder>/workspace.json` unless `out` says, and
/// never over what a workspace lives on.
pub fn export(folder: &Path, out: Option<&Path>) -> Result<Value> {
    let database = folder.join(DATABASE);
    if !database.exists() {
        return Err(Error::new(format!("No {DATABASE} found in {}.", folder.display())));
    }
    let started = Instant::now();
    let out = out.map_or_else(|| folder.join(FILE), Path::to_path_buf);
    let connection = schema::open(&database).map_err(broken)?;
    fs::create_dir_all(parent_of(&out))?;
    spare(folder, &out)?;
    let _held = hold(folder)?;
    let temporary = beside(&out, &format!(".export-{}-{}.tmp", std::process::id(), now_ms()));
    let written = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut to = BufWriter::new(options.open(&temporary)?);
        // One look at the database: a host that runs meanwhile doesn't change what is written.
        let look = connection.unchecked_transaction().map_err(broken)?;
        write_state(&look, &mut to)?;
        let counts = count(&look).map_err(broken)?;
        to.into_inner().map_err(|error| error.into_error())?.sync_all()?;
        fs::rename(&temporary, &out)?;
        private(&out);
        Ok::<_, Error>(counts)
    })();
    let counts = match written {
        Ok(counts) => counts,
        Err(error) => {
            let _ = fs::remove_file(&temporary);
            return Err(error);
        }
    };
    Ok(json!({
        "status": "exported", "dir": folder.display().to_string(), "dbPath": database.display().to_string(), "outPath": out.display().to_string(),
        "bytes": bytes_of(&out), "elapsedMs": tenths(started), "counts": counts.value(),
    }))
}

fn parent_of(path: &Path) -> &Path {
    path.parent().filter(|parent| !parent.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."))
}

/// Says no to an export onto a database or what SQLite keeps beside it, onto the file of a folder
/// Botkins runs on, and onto the file beside another workspace's database.
fn spare(folder: &Path, out: &Path) -> Result<()> {
    let name = out.file_name().map(|name| name.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    let refused = |why: &str| Err(Error::new(format!("{} {why}", out.display())));
    if name == HELD || ["", "-wal", "-shm", "-journal"].iter().any(|end| name.strip_suffix(end) == Some(DATABASE)) {
        return refused("belongs to a workspace's database. Choose another file.");
    }
    if name == FILE {
        let parent = parent_of(out);
        if running(parent) {
            return refused("belongs to a workspace Botkins is running on. Quit Botkins first, or choose another file.");
        }
        if !same(parent, folder) && parent.join(DATABASE).exists() {
            return refused("belongs to another workspace. Choose another file.");
        }
    }
    Ok(())
}

/// Whether a host runs on this data folder: it holds `<root>/run/host.lock` for as long as it does.
fn running(folder: &Path) -> bool {
    let real = bk_base::os::realpath(folder).ok();
    [Some(folder), real.as_deref()].into_iter().flatten().any(|folder| {
        let lock = parent_of(folder).join("run").join("host.lock");
        fs::OpenOptions::new().write(true).open(lock).is_ok_and(|lock| lock.try_lock().is_err())
    })
}

/// Whether two paths are one folder, however they are written.
fn same(one: &Path, other: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        matches!((fs::metadata(one), fs::metadata(other)), (Ok(one), Ok(other)) if one.dev() == other.dev() && one.ino() == other.ino())
    }
    #[cfg(not(unix))]
    {
        matches!((bk_base::os::realpath(one), bk_base::os::realpath(other)), (Ok(one), Ok(other)) if one == other)
    }
}

/// What the workspace of this folder is kept in, and how big it is (`botkins workspace status`).
pub fn status(folder: &Path) -> Result<Value> {
    let (file, database) = (folder.join(FILE), folder.join(DATABASE));
    let shown = |path: &Path| path.display().to_string();
    if database.exists() {
        let connection = schema::open(&database).map_err(broken)?;
        let counts = count(&connection).map_err(broken)?;
        let mode: String = connection.query_row("PRAGMA journal_mode", [], |row| row.get(0)).map_err(broken)?;
        return Ok(json!({
            "backend": "sqlite", "dir": shown(folder), "path": shown(&database), "bytes": bytes_of(&database),
            "walBytes": bytes_of(&beside(&database, "-wal")), "journalMode": mode, "counts": counts.value(),
        }));
    }
    if file.exists() {
        return Ok(json!({"backend": "json", "dir": shown(folder), "path": shown(&file), "bytes": bytes_of(&file)}));
    }
    Ok(json!({"backend": "none", "dir": shown(folder)}))
}

fn broken(error: rusqlite::Error) -> Error {
    Error::system(format!("workspace database: {error}"))
}

fn unreadable(what: impl std::fmt::Display) -> Error {
    Error::system(format!("{FILE} couldn't be read: {what}"))
}

fn tenths(since: Instant) -> Value {
    bk_base::json::number((since.elapsed().as_secs_f64() * 10_000.0).round() / 10.0)
}

fn bytes_of(path: &Path) -> u64 {
    fs::metadata(path).map_or(0, |file| file.len())
}

fn beside(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn remove_beside(database: &Path) {
    for suffix in ["-wal", "-shm"] {
        let _ = fs::remove_file(beside(database, suffix));
    }
}

fn remove_database(database: &Path) {
    let _ = fs::remove_file(database);
    remove_beside(database);
}

fn private(path: &Path) {
    let _ = bk_base::os::chmod(path, 0o600);
}

/// The file's words. Bytes that aren't UTF-8 are replaced, as the app's own reading does.
fn text_of(path: &Path) -> Result<String> {
    let bytes = fs::read(path)?;
    Ok(String::from_utf8(bytes).unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned()))
}

// ── taking the file apart ───────────────────────────────────────────────────────────────────────

/// An object's fields in their order, each still as it is written. A key that comes twice has the
/// later value in the earlier place, as `JSON.parse` has it.
#[derive(Clone, Default)]
struct Fields<'a>(Vec<(String, &'a RawValue)>);

impl<'a> Fields<'a> {
    fn of(raw: &'a str) -> Result<Self> {
        serde_json::from_str(raw).map_err(unreadable)
    }

    fn get(&self, key: &str) -> Option<&'a RawValue> {
        self.0.iter().find(|(name, _)| name == key).map(|(_, value)| *value)
    }

    /// A field's value, or null.
    fn value(&self, key: &str) -> Result<Value> {
        self.get(key).map_or(Ok(Value::Null), |raw| value(raw.get()))
    }

    /// A field that is text.
    fn text(&self, key: &str) -> Result<Option<String>> {
        match self.get(key).filter(|raw| raw.get().starts_with('"')) {
            Some(raw) => Ok(value(raw.get())?.as_str().map(str::to_owned)),
            None => Ok(None),
        }
    }

    fn remove(&mut self, key: &str) {
        self.0.retain(|(name, _)| name != key);
    }

    /// The object written again, without these fields.
    fn written(&self, without: &[&str]) -> String {
        let mut out = String::from("{");
        for (key, value) in self.0.iter().filter(|(key, _)| !without.contains(&key.as_str())) {
            if out.len() > 1 {
                out.push(',');
            }
            let _ = write!(out, "{}:{}", js::quoted(key), value.get());
        }
        out.push('}');
        out
    }
}

impl<'de: 'a, 'a> Deserialize<'de> for Fields<'a> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct Read;
        impl<'de> Visitor<'de> for Read {
            type Value = Vec<(String, &'de RawValue)>;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<Self::Value, A::Error> {
                let mut out: Self::Value = Vec::new();
                while let Some((key, value)) = map.next_entry::<String, &'de RawValue>()? {
                    match out.iter_mut().find(|(name, _)| *name == key) {
                        Some(held) => held.1 = value,
                        None => out.push((key, value)),
                    }
                }
                Ok(out)
            }
        }
        deserializer.deserialize_map(Read).map(Fields)
    }
}

fn value(raw: &str) -> Result<Value> {
    js::parse(raw).map_err(unreadable)
}

fn items(raw: &RawValue) -> Result<Vec<&RawValue>> {
    serde_json::from_str(raw.get()).map_err(unreadable)
}

/// The items of a list of the file, or none when it isn't there. What isn't a list is refused.
fn list<'a>(state: &Fields<'a>, key: &str) -> Result<Vec<&'a RawValue>> {
    match state.get(key).filter(|raw| raw.get() != "null") {
        Some(raw) => items(raw).map_err(|_| unreadable(format!("{key} isn't a list"))),
        None => Ok(Vec::new()),
    }
}

fn is_object(raw: &str) -> bool {
    raw.starts_with('{')
}

// ── the progress of turns that were under way ───────────────────────────────────────────────────

/// The checkpoints of the last full save, by the place of their run.
#[derive(Default)]
struct Checkpoints(Vec<(usize, String)>);

impl Checkpoints {
    fn read(folder: &Path, text: &str) -> Result<Self> {
        let state = Fields::of(text)?;
        let base = state.value("turnCheckpointBase")?;
        let mut out = Vec::new();
        if !truthy(&base) {
            return Ok(Self(out));
        }
        for (at, run) in list(&state, "runs")?.into_iter().enumerate() {
            let run = Fields::of(run.get())?;
            if run.text("status")?.as_deref() != Some("Working") {
                continue;
            }
            let name = digest(&js::stringify(&json!([base, run.value("id")?])));
            match fs::read(folder.join(CHECKPOINTS).join(name + ".json")) {
                Ok(bytes) => out.push((at, String::from_utf8_lossy(&bytes).into_owned())),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(Self(out))
    }
}

fn digest(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A chat of the file: its fields but for the messages, and those.
struct ChatIn<'a> {
    fields: Fields<'a>,
    messages: Vec<&'a RawValue>,
}

/// Puts what a turn had done when the app last ran in place of what the full save had of it. A
/// checkpoint that doesn't fit is passed over: the full save stands then.
fn restore<'a>(checkpoints: &'a Checkpoints, runs: &mut [Fields<'a>], chats: &mut [ChatIn<'a>]) -> Result<()> {
    for (at, record) in &checkpoints.0 {
        let Ok(record) = Fields::of(record) else { continue };
        let (Some(data), Ok(Some(sum))) = (record.get("data"), record.text("digest")) else { continue };
        if sum != digest(data.get()) && !value(data.get()).is_ok_and(|data| sum == digest(&js::stringify(&data))) {
            continue;
        }
        let Ok(saved) = Fields::of(data.get()) else { continue };
        let (Some(run), Some(chat)) = (saved.get("run"), saved.get("chat")) else { continue };
        let (Ok(run), Ok(chat)) = (Fields::of(run.get()), Fields::of(chat.get())) else { continue };
        let Some(messages) = saved.get("messages").and_then(|messages| items(messages).ok()) else { continue };
        let Some(existing) = runs.get(*at) else { continue };
        let chat_id = existing.value("chatId")?;
        let Some(place) = chats.iter().position(|held| held.fields.value("id").is_ok_and(|id| id == chat_id)) else { continue };
        let held = &chats[place];
        let from = saved.value("from")?;
        let from = from.as_u64().filter(|from| *from <= held.messages.len() as u64);
        let fits = run.value("id")? == existing.value("id")?
            && run.value("chatId")? == chat_id
            && run.value("status")? == "Working"
            && chat.value("id")? == held.fields.value("id")?
            && chat.value("botId")? == held.fields.value("botId")?;
        let spoken = messages.iter().all(|message| value(message.get()).is_ok_and(|message| message.at("role").is_string()));
        let (Some(from), true, true) = (from, fits, spoken) else { continue };
        let mut kept = held.messages[..usize::try_from(from).unwrap_or(0)].to_vec();
        kept.extend(messages);
        runs[*at] = run;
        chats[place] = ChatIn { fields: chat, messages: kept };
    }
    Ok(())
}

// ── the workspace as the file has it ────────────────────────────────────────────────────────────

/// A record that stays as it is written, or one that was changed on the way in.
enum Record<'a> {
    Kept(&'a str),
    Changed(String),
}

impl Record<'_> {
    fn text(&self) -> &str {
        match self {
            Self::Kept(text) => text,
            Self::Changed(text) => text,
        }
    }
}

struct Workspace<'a> {
    /// The keys that aren't collections with tables, as they are to be kept.
    keys: Vec<(String, Record<'a>)>,
    bots: Vec<Record<'a>>,
    chats: Vec<ChatIn<'a>>,
    runs: Vec<Fields<'a>>,
    /// The other collections that have tables; `None` for one that isn't in the file.
    projects: Option<Vec<Record<'a>>>,
    spaces: Option<Vec<&'a RawValue>>,
    panels: Option<Vec<&'a RawValue>>,
    tasks: Option<Vec<&'a RawValue>>,
    workflows: Option<Vec<&'a RawValue>>,
    workflow_runs: Option<Vec<&'a RawValue>>,
    notes: Vec<&'a RawValue>,
    policies: Value,
    usage: Value,
    /// Fields that this version doesn't know, put aside.
    recovery: Map,
}

/// Takes the fields that aren't `supported` out of a record. Those with something in them come back.
fn extras(record: &mut Map, supported: &[&str]) -> Map {
    let unknown: Vec<String> = record.keys().filter(|key| !supported.contains(&key.as_str())).cloned().collect();
    let mut out = Map::new();
    for key in unknown {
        if let Some(value) = record.shift_remove(&key).filter(|value| !value.is_null() && value.as_array().is_none_or(|list| !list.is_empty())) {
            out.insert(key, value);
        }
    }
    out
}

/// A reference in a message to something that no longer can be referred to stays as a label (in
/// what was sent) or goes (in what waits to be sent). Whether anything was changed.
fn restore_mentions(message: &mut Value, sent: bool) -> bool {
    let Some(mentions) = message.get("mentions").and_then(Value::as_array) else { return false };
    let known = |mention: &Value| mention.text("kind").is_some_and(|kind| MENTION_KINDS.contains(&kind));
    if mentions.iter().all(known) {
        return false;
    }
    let kept: Vec<Value> = mentions
        .iter()
        .enumerate()
        .filter_map(|(at, mention)| {
            if known(mention) {
                Some(mention.clone())
            } else {
                mention.text("label").filter(|_| sent).map(|label| json!({"kind": "label", "id": at.to_string(), "label": label}))
            }
        })
        .collect();
    if let Some(map) = message.as_object_mut() {
        if kept.is_empty() {
            map.drop_field("mentions");
        } else {
            map.put("mentions", kept);
        }
    }
    true
}

/// `{[scopeId]: {[target]: {scope, updatedAt}}}` with only what is a level of access. Whether a
/// target is one there is was looked at when the app saved it; the tools crate reads what is left.
fn scopes(raw: &Value) -> Map {
    let mut out = Map::new();
    for (id, targets) in raw.as_object().into_iter().flatten() {
        let id = js::trim(id);
        let Some(targets) = targets.as_object().filter(|_| !id.is_empty() && js::len(id) <= 160) else { continue };
        let mut kept = Map::new();
        for (target, entry) in targets {
            let target = js::trim(target);
            let level = if entry.is_string() { entry } else { entry.at("scope") };
            let level = js::trim(&js::string(level)).to_lowercase();
            if target.is_empty() || js::len(target) > 100 || !matches!(level.as_str(), "off" | "read" | "write") {
                continue;
            }
            let at = if entry.is_object() { js::to_number(entry.at("updatedAt")) } else { f64::NAN };
            let at = if at.is_finite() && at > 0.0 { at.floor() } else { 0.0 };
            kept.insert(target.to_owned(), json!({"scope": level, "updatedAt": bk_base::json::number(at)}));
        }
        if !kept.is_empty() {
            out.insert(id.to_owned(), Value::Object(kept));
        }
    }
    out
}

/// Early workspaces granted access to groups of projects as well as to projects. The projects of a
/// granted group are granted one by one, when the group, its records and the projects agree.
fn restore_project_grants(state: &Fields<'_>, retired: &Map, bots: &mut [Value]) -> Result<()> {
    if state.get("spaces").is_some() || retired.len() != 1 {
        return Ok(());
    }
    let Some((section, rows)) = retired.iter().next() else { return Ok(()) };
    let Some(rows) = rows.as_array().filter(|rows| !rows.is_empty()) else { return Ok(()) };
    if !section.ends_with('s') || !rows.iter().all(|row| row.filled("id").is_some() && row.text("name").is_some()) {
        return Ok(());
    }
    let parent = format!("{}Id", &section[..section.len() - 1]);
    let records: HashSet<&str> = rows.iter().filter_map(|row| row.text("id")).collect();
    let projects = list(state, "projects")?.into_iter().map(|project| value(project.get())).collect::<Result<Vec<_>>>()?;
    for bot in bots {
        let Some(access) = bot.get_mut("access") else { continue };
        let Some(listed) = access.get(section).and_then(Value::as_array) else { continue };
        let granted: HashSet<String> = listed.iter().filter_map(Value::as_str).filter(|id| records.contains(id)).map(str::to_owned).collect();
        if granted.is_empty() {
            continue;
        }
        let mut all: Vec<Value> = access.list("projects").to_vec();
        all.extend(
            projects.iter().filter(|project| project.text(&parent).is_some_and(|id| granted.contains(id))).filter_map(|project| project.get("id").cloned()),
        );
        let mut seen: Vec<Value> = Vec::new();
        for id in all {
            if !seen.contains(&id) {
                seen.push(id);
            }
        }
        if let Some(access) = access.as_object_mut() {
            access.put("projects", seen);
        }
    }
    Ok(())
}

/// `readWorkspace`: the file with what a turn left in its checkpoints, without the sections and grants
/// this version doesn't know. Unlike there, a project keeps every field a later version gave it.
fn read<'a>(text: &'a str, checkpoints: &'a Checkpoints) -> Result<Workspace<'a>> {
    let mut state = Fields::of(text)?;
    for key in ["bots", "chats"] {
        if !state.get(key).is_some_and(|raw| raw.get().starts_with('[')) {
            return Err(unreadable(format!("{key} isn't a list")));
        }
    }
    let mut runs = list(&state, "runs")?
        .into_iter()
        .map(|run| if is_object(run.get()) { Fields::of(run.get()) } else { Err(unreadable("a run isn't an object")) })
        .collect::<Result<Vec<_>>>()?;
    let mut chats = Vec::new();
    for chat in list(&state, "chats")? {
        if !is_object(chat.get()) {
            return Err(unreadable("a chat isn't an object"));
        }
        let mut fields = Fields::of(chat.get())?;
        let messages = fields.get("messages").filter(|raw| raw.get().starts_with('[')).ok_or_else(|| unreadable("a chat has no list of messages"))?;
        let messages = items(messages)?;
        fields.remove("messages");
        chats.push(ChatIn { fields, messages });
    }
    restore(checkpoints, &mut runs, &mut chats)?;
    // It only says which checkpoints belong to this save.
    state.remove("turnCheckpointBase");

    let mut recovery = Map::new();
    let mut retired = Map::new();
    for (key, raw) in &state.0 {
        if !WORKSPACE_FIELDS.contains(&key.as_str()) {
            let found = value(raw.get())?;
            if !found.is_null() && found.as_array().is_none_or(|list| !list.is_empty()) {
                retired.insert(key.clone(), found);
            }
        }
    }
    state.0.retain(|(key, _)| WORKSPACE_FIELDS.contains(&key.as_str()));
    let mut bot_values = Vec::new();
    let bot_texts = list(&state, "bots")?;
    for bot in &bot_texts {
        let bot = value(bot.get())?;
        if !bot.is_object() {
            return Err(unreadable("a bot isn't an object"));
        }
        bot_values.push(bot);
    }
    let mut grants_restored = vec![false; bot_values.len()];
    // By what a project named its group in each section that is gone: "areas" by "areaId".
    let groups: Vec<String> = retired.keys().filter_map(|section| section.strip_suffix('s')).map(|one| format!("{one}Id")).collect();
    if !retired.is_empty() {
        let before = bot_values.clone();
        restore_project_grants(&state, &retired, &mut bot_values)?;
        grants_restored = before.iter().zip(&bot_values).map(|(before, after)| before != after).collect();
        recovery.put("sections", Value::Object(retired));
    }

    let mut projects = None;
    let mut put_aside = Vec::new();
    if state.get("projects").is_some() {
        let mut kept = Vec::new();
        for project in list(&state, "projects")? {
            if !is_object(project.get()) {
                return Err(unreadable("a project isn't an object"));
            }
            // A field that this version doesn't know is a later version's, and stays: whoever goes back to that
            // one finds it again. Only what named a group of projects of a section that is gone is put aside.
            let named_group = |key: &str| !PROJECT_FIELDS.contains(&key) && groups.iter().any(|group| group == key);
            let fields = Fields::of(project.get())?;
            if !fields.0.iter().any(|(key, _)| named_group(key)) {
                kept.push(Record::Kept(project.get()));
                continue;
            }
            let Value::Object(mut map) = value(project.get())? else { return Err(unreadable("a project isn't an object")) };
            let known: Vec<String> = map.keys().filter(|key| !named_group(key)).cloned().collect();
            let extra = extras(&mut map, &known.iter().map(String::as_str).collect::<Vec<_>>());
            if !extra.is_empty() {
                let mut entry = Map::new();
                if let Some(id) = map.get("id") {
                    entry.put("id", id.clone());
                }
                entry.put("fields", Value::Object(extra));
                put_aside.push(Value::Object(entry));
            }
            kept.push(Record::Changed(js::stringify(&Value::Object(map))));
        }
        projects = Some(kept);
    }
    if !put_aside.is_empty() {
        recovery.put("projects", put_aside);
    }

    let mut bots = Vec::new();
    let mut grants = Vec::new();
    for (at, mut bot) in bot_values.into_iter().enumerate() {
        if !bot.truthy("access") {
            bots.push(if grants_restored[at] { Record::Changed(js::stringify(&bot)) } else { Record::Kept(bot_texts[at].get()) });
            continue;
        }
        let id = bot.get("id").cloned();
        let mut access = bot.object("access").cloned().unwrap_or_default();
        let extra = extras(&mut access, &["all", "projects"]);
        if !extra.is_empty() {
            let mut entry = Map::new();
            if let Some(id) = id {
                entry.put("id", id);
            }
            entry.put("fields", Value::Object(extra));
            grants.push(Value::Object(entry));
        }
        let listed = access.get("projects").filter(|list| list.is_array()).cloned().unwrap_or_else(|| json!([]));
        if let Some(map) = bot.as_object_mut() {
            map.put("access", json!({"all": access.get("all") == Some(&Value::Bool(true)), "projects": listed}));
        }
        bots.push(Record::Changed(js::stringify(&bot)));
    }
    if !grants.is_empty() {
        recovery.put("grants", grants);
    }

    let policies = state.value("toolPolicies")?;
    let usage = state.value("toolUsage")?;
    let spread = |key: &str| -> Result<Option<Vec<&'a RawValue>>> {
        match state.get(key) {
            Some(raw) if raw.get().starts_with('[') => Ok(Some(items(raw)?)),
            _ => Ok(None),
        }
    };
    let (spaces, panels, tasks) = (spread("spaces")?, spread("panels")?, spread("tasks")?);
    let (workflows, workflow_runs, notes) = (spread("workflows")?, spread("workflowRuns")?, spread("notes")?.unwrap_or_default());

    let mut keys = Vec::new();
    for (key, raw) in &state.0 {
        if TABLE_KEYS.contains(&key.as_str()) {
            continue;
        }
        let record = match key.as_str() {
            "settings" => settings(raw)?,
            "pendingMessages" => queues(raw)?,
            _ => Record::Kept(raw.get()),
        };
        keys.push((key.clone(), record));
    }
    Ok(Workspace { keys, bots, chats, runs, projects, spaces, panels, tasks, workflows, workflow_runs, notes, policies, usage, recovery })
}

/// The owner-only model choices keep only a choice's fields, and streaming is on or off.
fn settings(raw: &RawValue) -> Result<Record<'_>> {
    let Value::Object(mut settings) = value(raw.get())? else { return Ok(Record::Kept(raw.get())) };
    let mut changed = false;
    if let Some(found) = settings.get("realtimeComputerUse")
        && !found.is_boolean()
    {
        settings.put("realtimeComputerUse", false);
        changed = true;
    }
    for key in ["computerUseModel", "avatarModel"] {
        if let Some(Value::Object(choice)) = settings.get_mut(key)
            && choice.keys().any(|field| !OWNER_MODEL_FIELDS.contains(&field.as_str()))
        {
            extras(choice, &OWNER_MODEL_FIELDS);
            changed = true;
        }
    }
    Ok(if changed { Record::Changed(js::stringify(&Value::Object(settings))) } else { Record::Kept(raw.get()) })
}

fn queues(raw: &RawValue) -> Result<Record<'_>> {
    let mut queues = value(raw.get())?;
    let mut changed = false;
    for queue in queues.as_object_mut().into_iter().flat_map(|queues| queues.values_mut()) {
        for message in queue.as_array_mut().into_iter().flatten() {
            changed |= restore_mentions(message, false);
        }
    }
    Ok(if changed { Record::Changed(js::stringify(&queues)) } else { Record::Kept(raw.get()) })
}

// ── putting it in ───────────────────────────────────────────────────────────────────────────────

/// How many records of each kind there are.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Counts {
    bots: u64,
    chats: u64,
    messages: u64,
    routines: u64,
    runs: u64,
    run_steps: u64,
    tasks: u64,
    notes: u64,
    projects: u64,
    spaces: u64,
    panels: u64,
    workflows: u64,
    workflow_runs: u64,
    kv_keys: u64,
}

impl Counts {
    fn parts(self) -> [(&'static str, u64); 14] {
        [
            ("bots", self.bots),
            ("chats", self.chats),
            ("messages", self.messages),
            ("routines", self.routines),
            ("runs", self.runs),
            ("runSteps", self.run_steps),
            ("tasks", self.tasks),
            ("notes", self.notes),
            ("projects", self.projects),
            ("spaces", self.spaces),
            ("panels", self.panels),
            ("workflows", self.workflows),
            ("workflowRuns", self.workflow_runs),
            ("kvKeys", self.kv_keys),
        ]
    }

    fn value(self) -> Value {
        Value::Object(self.parts().into_iter().map(|(name, count)| (name.to_owned(), count.into())).collect())
    }
}

fn count(connection: &Connection) -> rusqlite::Result<Counts> {
    let of = |table: &str| connection.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get::<_, i64>(0).map(|count| count.unsigned_abs()));
    Ok(Counts {
        bots: of("bots")?,
        chats: of("chats")?,
        messages: of("messages")?,
        routines: of("routines")?,
        runs: of("runs")?,
        run_steps: of("run_steps")?,
        tasks: of("tasks")?,
        notes: of("notes")?,
        projects: of("projects")?,
        spaces: of("spaces")?,
        panels: of("panels")?,
        workflows: of("workflows")?,
        workflow_runs: of("workflow_runs")?,
        kv_keys: of("kv WHERE key NOT LIKE '\\_\\_%' ESCAPE '\\'")?,
    })
}

/// A key for each row: its id, or its place when it has none, told apart when two are the same.
#[derive(Default)]
struct Keys(HashSet<String>);

impl Keys {
    fn take(&mut self, id: Option<String>, at: usize, prefix: &str) -> String {
        let base = id.filter(|id| !id.is_empty()).unwrap_or_else(|| format!("{prefix}-{at}"));
        let mut key = base.clone();
        let mut count = 2;
        while !self.0.insert(key.clone()) {
            key = format!("{base}#{count}");
            count += 1;
        }
        key
    }
}

/// A number as its column takes it.
fn number(value: &Value) -> Sql {
    match (bk_base::json::whole(value), value.as_f64()) {
        (Some(whole), _) => whole.into(),
        (None, Some(number)) => number.into(),
        _ => Sql::Null,
    }
}

fn text(value: &Value) -> Sql {
    value.as_str().map_or(Sql::Null, |text| text.to_owned().into())
}

impl Workspace<'_> {
    /// Keeps a copy of what was put aside, beside the workspace.
    fn archive(&self, folder: &Path) -> Result<()> {
        if self.recovery.is_empty() {
            return Ok(());
        }
        let text = js::stringify_indented(&Value::Object(self.recovery.clone()), 2) + "\n";
        for number in 1.. {
            let name = if number == 1 { "archived-records.json".to_owned() } else { format!("archived-records-{number}.json") };
            let file = folder.join(name);
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            match options.open(&file) {
                Ok(mut made) => return Ok(made.write_all(text.as_bytes())?),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
            // A start before this one may have written it and then not got further.
            let same = fs::symlink_metadata(&file).is_ok_and(|held| held.is_file() && held.len() == text.len() as u64);
            if same && fs::read_to_string(&file).is_ok_and(|held| held == text) {
                break;
            }
        }
        Ok(())
    }

    /// Fills an empty database in one transaction, and checks that every record arrived.
    fn import(&self, connection: &mut Connection) -> Result<Counts> {
        let transaction = connection.transaction().map_err(broken)?;
        let expected = self.fill(&transaction)?;
        let found = count(&transaction).map_err(broken)?;
        let wrong: Vec<String> = expected
            .parts()
            .into_iter()
            .zip(found.parts())
            .filter(|(expected, found)| expected.1 != found.1)
            .map(|((name, expected), (_, found))| format!("{name}: expected {expected}, got {found}"))
            .collect();
        if !wrong.is_empty() {
            return Err(Error::new(format!("Workspace SQLite migration count mismatch: {}", wrong.join("; "))));
        }
        transaction.commit().map_err(broken)?;
        Ok(found)
    }

    /// Writes the rows, and says how many of each kind the file has.
    fn fill(&self, to: &Connection) -> Result<Counts> {
        let mut expected = Counts::default();
        // The index for searching messages is made from the rows when the workspace is opened.
        to.execute_batch("DELETE FROM messages_fts; DELETE FROM messages_fts_doc; DELETE FROM kv WHERE key = '__messages_fts_v1';").map_err(broken)?;

        let mut keys = Keys::default();
        for (at, bot) in self.bots.iter().enumerate() {
            let fields = Fields::of(bot.text())?;
            let id = keys.take(fields.text("id")?, at, "bot");
            expected.bots += 1;
            to.prepare_cached("INSERT INTO bots (id, sort_order, name, data) VALUES (?1, ?2, ?3, ?4)")
                .and_then(|mut statement| statement.execute(params![id, at as i64, text(&fields.value("name").unwrap_or_default()), bot.text()]))
                .map_err(broken)?;
        }

        if let Some(projects) = &self.projects {
            let mut keys = Keys::default();
            for (at, project) in projects.iter().enumerate() {
                let fields = Fields::of(project.text())?;
                let id = keys.take(fields.text("id")?, at, "proj");
                expected.projects += 1;
                to.prepare_cached("INSERT INTO projects (id, sort_order, name, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5)")
                    .and_then(|mut statement| {
                        let (name, made) = (text(&fields.value("name").unwrap_or_default()), number(&fields.value("createdAt").unwrap_or_default()));
                        statement.execute(params![id, at as i64, name, made, project.text()])
                    })
                    .map_err(broken)?;
            }
        }

        if let Some(spaces) = &self.spaces {
            let mut keys = Keys::default();
            for (at, space) in spaces.iter().enumerate() {
                let space = space.get();
                let fields = if is_object(space) { Fields::of(space)? } else { Fields::default() };
                let id = keys.take(fields.text("id")?, at, "space");
                expected.spaces += 1;
                let builtin = i64::from(truthy(&fields.value("builtin")?));
                to.prepare_cached("INSERT INTO spaces (id, sort_order, name, builtin, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
                    .and_then(|mut statement| {
                        let (name, made) = (text(&fields.value("name").unwrap_or_default()), number(&fields.value("createdAt").unwrap_or_default()));
                        statement.execute(params![id, at as i64, name, builtin, made, space])
                    })
                    .map_err(broken)?;
            }
        }

        if let Some(panels) = &self.panels {
            let mut keys = Keys::default();
            for (at, panel) in panels.iter().enumerate() {
                expected.panels += 1;
                if !is_object(panel.get()) {
                    continue;
                }
                let fields = Fields::of(panel.get())?;
                let id = keys.take(fields.text("id")?, at, "panel");
                let of = |key: &str| fields.value(key).unwrap_or_default();
                to.prepare_cached("INSERT INTO panels (id, sort_order, space_id, bot_id, chat_id, updated_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
                    .and_then(|mut statement| {
                        statement.execute(params![
                            id,
                            at as i64,
                            text(&of("spaceId")),
                            text(&of("botId")),
                            text(&of("chatId")),
                            number(&of("updatedAt")),
                            panel.get()
                        ])
                    })
                    .map_err(broken)?;
            }
        }

        let mut keys = Keys::default();
        for (at, chat) in self.chats.iter().enumerate() {
            let fields = &chat.fields;
            let id = keys.take(fields.text("id")?, at, "chat");
            expected.chats += 1;
            expected.messages += chat.messages.len() as u64;
            let of = |key: &str| fields.value(key).unwrap_or_default();
            to.prepare_cached("INSERT INTO chats (id, sort_order, bot_id, created_at, archived, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
                .and_then(|mut statement| {
                    statement.execute(params![
                        id,
                        at as i64,
                        text(&of("botId")),
                        number(&of("time")),
                        i64::from(truthy(&of("archived"))),
                        fields.written(&["schedules"])
                    ])
                })
                .map_err(broken)?;
            for (seq, message) in chat.messages.iter().enumerate() {
                let mut found = value(message.get())?;
                if found.is_null() {
                    return Err(unreadable("a message is empty"));
                }
                let changed = restore_mentions(&mut found, true).then(|| js::stringify(&found));
                to.prepare_cached("INSERT INTO messages (chat_id, seq, run_id, role, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
                    .and_then(|mut statement| {
                        let data = changed.as_deref().unwrap_or_else(|| message.get());
                        statement.execute(params![id, seq as i64, text(found.at("runId")), text(found.at("role")), number(found.at("time")), data])
                    })
                    .map_err(broken)?;
            }
            if let Some(schedules) = fields.get("schedules").filter(|raw| raw.get().starts_with('[')) {
                let mut named = Keys::default();
                for (seq, schedule) in items(schedules)?.into_iter().enumerate() {
                    let found = value(schedule.get())?;
                    let sid = named.take(found.text("id").map(str::to_owned), seq, "sched");
                    expected.routines += 1;
                    to.prepare_cached("INSERT INTO routines (id, chat_id, seq, name, enabled, next_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
                        .and_then(|mut statement| {
                            statement.execute(params![
                                sid,
                                id,
                                seq as i64,
                                text(found.at("name")),
                                i64::from(!found.no("enabled")),
                                number(found.at("nextAt")),
                                schedule.get()
                            ])
                        })
                        .map_err(broken)?;
                }
            }
        }

        let mut keys = Keys::default();
        for (at, run) in self.runs.iter().enumerate() {
            let id = keys.take(run.text("id")?, at, "run");
            expected.runs += 1;
            let of = |key: &str| run.value(key).unwrap_or_default();
            to.prepare_cached("INSERT INTO runs (id, sort_order, chat_id, status, created_at, finished_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
                .and_then(|mut statement| {
                    statement.execute(params![
                        id,
                        at as i64,
                        text(&of("chatId")),
                        text(&of("status")),
                        number(&of("time")),
                        number(&of("finished")),
                        run.written(&["steps"])
                    ])
                })
                .map_err(broken)?;
            let Some(steps) = run.get("steps").filter(|raw| raw.get().starts_with('[')) else { continue };
            let mut named = Keys::default();
            for (seq, step) in items(steps)?.into_iter().enumerate() {
                expected.run_steps += 1;
                if !is_object(step.get()) {
                    continue;
                }
                let step = Fields::of(step.get())?;
                let sid = named.take(step.text("id")?, seq, "step");
                let of = |key: &str| step.value(key).unwrap_or_default();
                to.prepare_cached("INSERT INTO run_steps (run_id, id, seq, name, status, started_at, finished_at, input, output, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)")
                    .and_then(|mut statement| {
                        statement.execute(params![
                            id, sid, seq as i64, text(&of("name")), text(&of("status")), number(&of("started")), number(&of("finished")),
                            text(&of("input")), text(&of("output")), step.written(&["input", "output", "more"])
                        ])
                    })
                    .map_err(broken)?;
            }
        }

        if let Some(tasks) = &self.tasks {
            let mut keys = Keys::default();
            for (at, task) in tasks.iter().enumerate() {
                expected.tasks += 1;
                if !is_object(task.get()) {
                    continue;
                }
                let fields = Fields::of(task.get())?;
                let id = keys.take(fields.text("id")?, at, "task");
                let of = |key: &str| fields.value(key).unwrap_or_default();
                to.prepare_cached(
                    "INSERT INTO tasks (id, sort_order, bot_id, chat_id, status, priority, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )
                .and_then(|mut statement| {
                    statement.execute(params![
                        id,
                        at as i64,
                        text(&of("botId")),
                        text(&of("chatId")),
                        text(&of("status")),
                        text(&of("priority")),
                        number(&of("createdAt")),
                        task.get()
                    ])
                })
                .map_err(broken)?;
            }
        }

        let mut keys = Keys::default();
        for (at, note) in self.notes.iter().enumerate() {
            if !is_object(note.get()) {
                continue;
            }
            expected.notes += 1;
            let fields = Fields::of(note.get())?;
            let id = keys.take(fields.text("id")?, at, "note");
            let of = |key: &str| fields.value(key).unwrap_or_default();
            to.prepare_cached(
                "INSERT INTO notes (id, sort_order, task_id, project_id, bot_id, kind, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )
            .and_then(|mut statement| {
                statement.execute(params![
                    id,
                    at as i64,
                    text(&of("taskId")),
                    text(&of("projectId")),
                    text(&of("botId")),
                    text(&of("kind")),
                    number(&of("at")),
                    note.get()
                ])
            })
            .map_err(broken)?;
        }

        if let Some(workflows) = &self.workflows {
            let mut keys = Keys::default();
            for (at, workflow) in workflows.iter().enumerate() {
                expected.workflows += 1;
                if !is_object(workflow.get()) {
                    continue;
                }
                let fields = Fields::of(workflow.get())?;
                let id = keys.take(fields.text("id")?, at, "wf");
                let of = |key: &str| fields.value(key).unwrap_or_default();
                let enabled = i64::from(of("enabled") != Value::Bool(false));
                to.prepare_cached("INSERT INTO workflows (id, sort_order, name, enabled, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
                    .and_then(|mut statement| statement.execute(params![id, at as i64, text(&of("name")), enabled, number(&of("createdAt")), workflow.get()]))
                    .map_err(broken)?;
            }
        }

        if let Some(runs) = &self.workflow_runs {
            let mut keys = Keys::default();
            for (at, run) in runs.iter().enumerate() {
                expected.workflow_runs += 1;
                if !is_object(run.get()) {
                    continue;
                }
                let fields = Fields::of(run.get())?;
                let id = keys.take(fields.text("id")?, at, "wfr");
                let of = |key: &str| fields.value(key).unwrap_or_default();
                to.prepare_cached("INSERT INTO workflow_runs (id, sort_order, workflow_id, status, created_at, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
                    .and_then(|mut statement| {
                        statement.execute(params![id, at as i64, text(&of("workflowId")), text(&of("status")), number(&of("startedAt")), run.get()])
                    })
                    .map_err(broken)?;
            }
        }

        for (key, record) in &self.keys {
            expected.kv_keys += 1;
            to.execute("INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)", params![key, record.text()]).map_err(broken)?;
        }
        self.fill_tools(to)?;
        // An empty collection is told from one that was never there.
        let empty = [
            ("projects", self.projects.as_ref().is_some_and(Vec::is_empty)),
            ("spaces", self.spaces.as_ref().is_some_and(Vec::is_empty)),
            ("panels", self.panels.as_ref().is_some_and(Vec::is_empty)),
            ("tasks", self.tasks.as_ref().is_some_and(Vec::is_empty)),
            ("workflows", self.workflows.as_ref().is_some_and(Vec::is_empty)),
            ("workflowRuns", self.workflow_runs.as_ref().is_some_and(Vec::is_empty)),
        ];
        for (name, _) in empty.into_iter().filter(|(_, empty)| *empty) {
            to.execute("INSERT OR REPLACE INTO kv (key, value) VALUES (?1, '1')", [format!("__empty_{name}")]).map_err(broken)?;
        }
        Ok(expected)
    }

    /// The tool choices and counts, which have tables of their own.
    fn fill_tools(&self, to: &Connection) -> Result<()> {
        for (bot, entry) in self.policies.as_object().into_iter().flatten() {
            if bot.is_empty() || bot == "routines" || bot == "spaces" || !entry.is_object() {
                continue;
            }
            for (scope, list) in [("family", "families"), ("tool", "tools")] {
                for (target, setting) in entry.object(list).into_iter().flatten() {
                    if let Some(setting @ ("always" | "deferred" | "off")) = setting.as_str() {
                        to.execute(
                            "INSERT OR REPLACE INTO bot_tool_policy (bot_id, scope, target, setting) VALUES (?1, ?2, ?3, ?4)",
                            [bot.as_str(), scope, target, setting],
                        )
                        .map_err(broken)?;
                    }
                }
            }
        }
        for (kind, key) in [("routine", "routines"), ("space", "spaces")] {
            for (id, targets) in scopes(self.policies.at(key)) {
                for (target, entry) in targets.as_object().into_iter().flatten() {
                    to.execute(
                        "INSERT OR REPLACE INTO scope_tool_policy (scope_kind, scope_id, target, level, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![kind, id, target, entry.text("scope"), number(entry.at("updatedAt"))],
                    )
                    .map_err(broken)?;
                }
            }
        }
        for (bot, tools) in self.usage.as_object().into_iter().flatten() {
            for (tool, stats) in tools.as_object().into_iter().flatten() {
                if bot.is_empty() || tool.is_empty() || !stats.is_object() {
                    continue;
                }
                let whole = |value: &Value| {
                    let number = js::to_number(value);
                    if number.is_finite() { number.floor().max(0.0) as i64 } else { 0 }
                };
                let last = if stats.at("lastUsed").is_null() { stats.at("last_used") } else { stats.at("lastUsed") };
                to.execute(
                    "INSERT OR REPLACE INTO tool_usage (bot_id, tool, count, last_used) VALUES (?1, ?2, ?3, ?4)",
                    params![bot, tool, whole(stats.at("count")), whole(last)],
                )
                .map_err(broken)?;
            }
        }
        Ok(())
    }
}

// ── writing the file again ──────────────────────────────────────────────────────────────────────

/// An object's text with one more field at its end.
fn with_field(to: &mut impl Write, object: &str, more: impl FnOnce(&mut dyn Write) -> Result<()>) -> Result<()> {
    let open = object.trim_end().strip_suffix('}').ok_or_else(|| Error::system("a row of the workspace isn't an object"))?;
    to.write_all(open.as_bytes())?;
    if open.trim_end() != "{" {
        to.write_all(b",")?;
    }
    more(to)?;
    to.write_all(b"}")?;
    Ok(())
}

/// The rows a statement gives, one after another with commas between.
fn write_rows(look: &Connection, to: &mut dyn Write, sql: &str, of: &[&str]) -> Result<usize> {
    let mut statement = look.prepare_cached(sql).map_err(broken)?;
    let mut rows = statement.query(rusqlite::params_from_iter(of)).map_err(broken)?;
    let mut count = 0;
    while let Some(row) = rows.next().map_err(broken)? {
        if count > 0 {
            to.write_all(b",")?;
        }
        to.write_all(row.get_ref(0).map_err(broken)?.as_str().map_err(|error| Error::system(error.to_string()))?.as_bytes())?;
        count += 1;
    }
    Ok(count)
}

/// Each row's id and data, in order.
fn each(look: &Connection, sql: &str, mut work: impl FnMut(usize, String, String) -> Result<()>) -> Result<()> {
    let mut statement = look.prepare(sql).map_err(broken)?;
    let mut rows = statement.query([]).map_err(broken)?;
    let mut at = 0;
    while let Some(row) = rows.next().map_err(broken)? {
        work(at, row.get(0).map_err(broken)?, row.get(1).map_err(broken)?)?;
        at += 1;
    }
    Ok(())
}

/// The state as the app has it (`exportState`), written as it is read.
fn write_state(look: &Connection, to: &mut impl Write) -> Result<()> {
    to.write_all(b"{\"bots\":[")?;
    write_rows(look, to, "SELECT data FROM bots ORDER BY sort_order, rowid", &[])?;
    to.write_all(b"],\"chats\":[")?;
    each(look, "SELECT id, data FROM chats ORDER BY sort_order, rowid", |at, id, data| {
        if at > 0 {
            to.write_all(b",")?;
        }
        with_field(to, &data, |to| {
            to.write_all(b"\"messages\":[")?;
            write_rows(look, to, "SELECT data FROM messages WHERE chat_id = ?1 ORDER BY seq", &[&id])?;
            to.write_all(b"]")?;
            let routines: i64 = look.query_row("SELECT COUNT(*) FROM routines WHERE chat_id = ?1", [&id], |row| row.get(0)).map_err(broken)?;
            if routines > 0 {
                to.write_all(b",\"schedules\":[")?;
                write_rows(look, to, "SELECT data FROM routines WHERE chat_id = ?1 ORDER BY seq", &[&id])?;
                to.write_all(b"]")?;
            }
            Ok(())
        })
    })?;
    to.write_all(b"],\"runs\":[")?;
    each(look, "SELECT id, data FROM runs ORDER BY sort_order, rowid", |at, id, data| {
        if at > 0 {
            to.write_all(b",")?;
        }
        let steps: i64 = look.query_row("SELECT COUNT(*) FROM run_steps WHERE run_id = ?1", [&id], |row| row.get(0)).map_err(broken)?;
        if steps == 0 {
            return Ok(to.write_all(data.as_bytes())?);
        }
        with_field(to, &data, |to| {
            to.write_all(b"\"steps\":[")?;
            let mut statement = look.prepare_cached("SELECT data, input, output FROM run_steps WHERE run_id = ?1 ORDER BY seq").map_err(broken)?;
            let mut rows = statement.query([&id]).map_err(broken)?;
            let mut at = 0;
            while let Some(row) = rows.next().map_err(broken)? {
                if at > 0 {
                    to.write_all(b",")?;
                }
                at += 1;
                let data: String = row.get(0).map_err(broken)?;
                let (input, output): (Option<String>, Option<String>) = (row.get(1).map_err(broken)?, row.get(2).map_err(broken)?);
                let more: Vec<String> = [("input", input), ("output", output)]
                    .into_iter()
                    .filter_map(|(name, text)| text.map(|text| format!("\"{name}\":{}", js::quoted(&text))))
                    .collect();
                if more.is_empty() {
                    to.write_all(data.as_bytes())?;
                } else {
                    let mut object = Vec::new();
                    with_field(&mut object, &data, |to| Ok(to.write_all(more.join(",").as_bytes())?))?;
                    to.write_all(&object)?;
                }
            }
            Ok(to.write_all(b"]")?)
        })
    })?;
    to.write_all(b"]")?;

    let mut empty = HashSet::new();
    each(look, "SELECT key, value FROM kv ORDER BY rowid", |_, key, value| {
        if let Some(name) = key.strip_prefix("__empty_") {
            empty.insert(name.to_owned());
        } else if !key.starts_with("__") {
            write!(to, ",{}:{value}", js::quoted(&key))?;
        }
        Ok(())
    })?;
    for (key, table) in [
        ("projects", "projects"),
        ("spaces", "spaces"),
        ("panels", "panels"),
        ("tasks", "tasks"),
        ("notes", "notes"),
        ("workflows", "workflows"),
        ("workflowRuns", "workflow_runs"),
    ] {
        let count: i64 = look.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0)).map_err(broken)?;
        if count > 0 || empty.contains(key) {
            write!(to, ",\"{key}\":[")?;
            write_rows(look, to, &format!("SELECT data FROM {table} ORDER BY sort_order, rowid"), &[])?;
            to.write_all(b"]")?;
        }
    }
    let (policies, usage) = tools(look).map_err(broken)?;
    for (key, value) in [("toolPolicies", policies), ("toolUsage", usage)] {
        if !value.is_empty() {
            write!(to, ",\"{key}\":{}", js::stringify(&Value::Object(value)))?;
        }
    }
    to.write_all(b"}")?;
    Ok(())
}

/// The tool choices and counts as the state has them.
fn tools(look: &Connection) -> rusqlite::Result<(Map, Map)> {
    let mut policies = Map::new();
    let mut statement = look.prepare("SELECT bot_id, scope, target, setting FROM bot_tool_policy ORDER BY bot_id, scope, target")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let (bot, scope, target, setting): (String, String, String, String) = (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
        let entry = policies.entry(bot).or_insert_with(|| json!({"families": {}, "tools": {}}));
        let list = if scope == "family" { "families" } else { "tools" };
        if let Some(list) = entry.get_mut(list).and_then(Value::as_object_mut) {
            list.insert(target, setting.into());
        }
    }
    let mut scoped = [Map::new(), Map::new()];
    let mut statement = look.prepare("SELECT scope_kind, scope_id, target, level, updated_at FROM scope_tool_policy ORDER BY scope_kind, scope_id, target")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let (kind, id, target, level, at): (String, String, String, String, i64) = (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?);
        let bucket = &mut scoped[usize::from(kind != "routine")];
        bucket.object_mut(&id).insert(target, json!({"scope": level, "updatedAt": at}));
    }
    for (name, bucket) in ["routines", "spaces"].into_iter().zip(scoped) {
        if !bucket.is_empty() {
            policies.insert(name.into(), Value::Object(bucket));
        }
    }
    let mut usage = Map::new();
    let mut statement = look.prepare("SELECT bot_id, tool, count, last_used FROM tool_usage ORDER BY bot_id, count DESC, tool ASC")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let (bot, tool, count, last): (String, String, i64, i64) = (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
        usage.object_mut(&bot).insert(tool, json!({"count": count, "lastUsed": last}));
    }
    Ok((policies, usage))
}
